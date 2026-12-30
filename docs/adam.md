# Adam agent

Adam is the first and reference agent in `a3s-agent`. It is a Node.js 24 sandbox
project that embeds Pi (`@earendil-works/pi-coding-agent@1.12.0`) through the Pi
TypeScript SDK and implements the a3s runtime protocol with custom code living next to
its Dockerfile.

## Layout

```text
adam/
├── Dockerfile          # Sandbox environment: Node 24, Pi, CoralBricks extension, tools, runtime
├── .dockerignore       # .git, node_modules, npm-debug.log
├── package.json        # { "name": "a3s-adam-runtime", "private": true, "type": "module" }
├── run                 # #!/bin/sh wrapper → node --disable-warning=ExperimentalWarning /opt/a3s/agent/agent.ts "$@"
└── src/
    └── agent.ts        # Pi SDK runtime speaking the a3s runtime protocol
```

The image copies runtime files to `/opt/a3s/agent/`:

```text
/opt/a3s/agent/
├── agent.ts
├── package.json
├── run               (executable)
└── node_modules/@earendil-works/pi-coding-agent -> /usr/local/lib/node_modules/@earendil-works/pi-coding-agent
```

The orchestrator's default runtime command is `/opt/a3s/agent/run`, so Adam works out
of the box with no `runtime` field in its agent config. The example config also sets
`runtime: ["/opt/a3s/agent/run"]` explicitly.

## Image contents

### Base and tools

- Base: `node:24-bookworm-slim` (Node 24 supports running `.ts` via type stripping;
  `run` suppresses the experimental warning).
- Environment baked into image:
  - `DEBIAN_FRONTEND=noninteractive`
  - `HOME=/root`
  - `PI_SKIP_VERSION_CHECK=1`
  - `PI_OFFLINE=0`
- Apt packages installed: `bash`, `ca-certificates`, `curl`, `git`, `jq`, `procps`,
  `python3`, `ripgrep`. These are the basic CLI tools available to the agent's shell
  tools and for user workspace work.

### Pi installation

- Build args: `PI_VERSION=1.12.0`, `CORALBRICKS_PROVIDER_VERSION=1.0.51`.
- Global npm install: `@earendil-works/pi-coding-agent@${PI_VERSION}` with:
  - `--ignore-scripts --no-fund --no-audit --min-release-age=1`
  - npm fetch retries configured and a 5-attempt shell retry loop (same-day transitive
    versions can briefly lag on registry mirrors).
  - verifies `pi --version` after install.
- CoralBricks provider extension:
  - `npm pack pi-coralbricks-provider@${CORALBRICKS_PROVIDER_VERSION}` with retries,
  - extracts tarball to `/root/.pi/agent/extensions/pi-coralbricks-provider`,
  - verifies `index.ts` exists,
  - cleans temp npm files/cache.
- Pi provider/model/thinking settings and API keys are **not** baked into the image.
  They are supplied per agent via orchestrator `files` and `env`.

### Runtime symlink and files

Because Pi is installed globally, ESM resolution from `/opt/a3s/agent/agent.ts` would
not find the package without a local node_modules entry. The Dockerfile creates:

```text
/opt/a3s/agent/node_modules/@earendil-works/pi-coding-agent
  -> /usr/local/lib/node_modules/@earendil-works/pi-coding-agent
```

Then copies `package.json`, `src/agent.ts` -> `agent.ts`, `run` -> `run` and sets
`chmod +x /opt/a3s/agent/run`. It creates `/workspace` and `/root/.pi/agent` (`chmod
700`), sets `WORKDIR /workspace`, and defines `CMD ["tail", "-f", "/dev/null"]` for
standalone usability (OpenSandbox replaces the entrypoint with `tail -f /dev/null` when
creating sandboxes).

## Runtime implementation (`src/agent.ts`)

### Startup

1. **Protocol safety**: redirects `console.log/info/warn/debug` to stderr so library or
   extension output cannot corrupt the stdout JSONL stream. Emits protocol records with
   `process.stdout.write(JSON.stringify(event) + "\n")`.
2. **Request parsing** (`readRequest`): reads `process.argv[2] || A3S_REQUEST_FILE`,
   parses JSON, validates `sessionId` and `message`; throws descriptive errors otherwise.
3. **Paths**:
   - `cwd = req.cwd || A3S_WORKSPACE || "/workspace"`
   - `sessionDir = req.sessionDir || path.join(cwd, ".a3s/sessions", req.sessionId)`
   - reads `req.systemPromptFile` if it exists (trimmed).
4. **Signals**: `SIGTERM`/`SIGINT` call `session.abort()` once (if a session exists),
   allowing graceful cancellation; orchestrator also interrupts execd command.
5. **Pi services** (`createAgentSessionServices`):
   - `cwd`, `agentDir: getAgentDir()` (`~/.pi/agent`, with HOME=/root)
   - `resourceLoaderOptions: { packageCommandOutput: "capture",
     appendSystemPromptOverride: base => systemPrompt ? [...base, systemPrompt] : base }`.
     Capturing package manager output prevents stdout pollution; the orchestrator system
     prompt is appended to Pi's default system prompt.
   - `services.diagnostics` entries are emitted as `log` events.
   - This service creation registers extension providers (including CoralBricks from
     the bundled extension directory) into the Pi model runtime before session creation
     and refreshes model metadata.
6. **Persistent Pi session** (`openSessionManager`):
   - ensures `sessionDir` exists;
   - reads `pi-session.txt` pointer inside `sessionDir`;
   - if pointer target exists → `SessionManager.open(saved, sessionDir, cwd)`;
   - else → `SessionManager.create(cwd, sessionDir)`.
7. **Session creation**: `createAgentSessionFromServices({ services, sessionManager })`;
   `modelFallbackMessage` emitted as `log`; `await session.bindExtensions({})`;
   subscribes to Pi SDK events.
8. **Prompt and usage**:
   - snapshots `session.getSessionStats()` before;
   - `await session.prompt(req.message)` (captures thrown error);
   - snapshots stats after and computes positive deltas:
     `input`, `output`, `cacheRead`, `cacheWrite`, `totalTokens` (fallback sum if 0),
     `cost = max(0, after.cost - before.cost)`;
   - emits `usage` event.
9. **Pointer save**: if `session.sessionFile` exists, writes it to
   `sessionDir/pi-session.txt` (mode 0600) so subsequent messages resume the same Pi
   session.
10. **Error/exit handling**: if prompt threw and no error event was emitted, emits
    `error`; if stopReason error/retry failure/compaction error already set error state,
    emits error and exits 1. `finally` unsubscribes and disposes session. Top-level catch
    emits an error JSON event, logs to stderr and sets exit code 1.

### Event mapping

Pi SDK event → a3s runtime event:

| Pi event | Mapping |
| --- | --- |
| `message_update` with `assistantMessageEvent.type == "text_delta"` | `{"type":"delta","kind":"text","text":delta}` |
| `message_update` with `thinking_delta` | `{"type":"delta","kind":"thinking","text":delta}` |
| `message_end` assistant | Extract text/thinking blocks; emit `thinking` then `assistant`; if `stopReason=="error"` emit `error` with `errorMessage` or `"provider error"` and record error state |
| `tool_execution_start` | `{"type":"tool_start","toolName","toolCallId","args"}` |
| `tool_execution_end` | `{"type":"tool_result","toolName","toolCallId","result": extracted text, "isError", "durationMs": rounded}` |
| `auto_retry_start` | `{"type":"status","text":"Retrying provider request (attempt/maxAttempts): errorMessage"}` |
| `auto_retry_end` failure | `error` with `finalError` or `"provider retry failed"` |
| `compaction_start` | `status` `"Compacting session context (reason)"` |
| `compaction_end` with `errorMessage` | `error` |
| `extension_error` | `log` `"extension error: ..."` |
| lifecycle events (`agent_start`, `agent_end`, `agent_settled`, `turn_start/end`, `message_start`, `queue_update`, etc.) | Ignored |

- Content extraction supports string or content-block arrays (`text`/`output_text`,
  `thinking`/`reasoning`).
- Tool result extraction handles string, object with `content`, `text`, or `output`,
  falling back to JSON.
- Runtime `usage` is per-turn delta; orchestrator accumulates it into session usage.

## Configuring Adam

Example config in the parent repository:
`examples/orchestrator/agent.adam.json`:

```json
{
  "name": "Adam",
  "role": "Builder",
  "description": "The first a3s agent — implements, debugs and ships changes inside its sandbox.",
  "systemPrompt": "You are Adam, the first a3s software builder. Work directly in /workspace, make concrete changes, verify your work with commands, and finish with a concise summary of what changed.",
  "image": "ghcr.io/cainiaocome/a3s-agent/adam:latest",
  "runtime": ["/opt/a3s/agent/run"],
  "env": {
    "CORALBRICKS_API_KEY": "",
    "EDITOR": "nano",
    "GIT_AUTHOR_NAME": "Adam",
    "GIT_AUTHOR_EMAIL": "adam@a3s.local"
  },
  "files": [
    {
      "path": "/root/.pi/agent/settings.json",
      "content": "{\n  \"defaultProvider\": \"coralbricks\",\n  \"defaultModel\": \"deepseek-v4.1-flash-fast\",\n  \"defaultThinkingLevel\": \"high\"\n}\n",
      "mode": "0600"
    },
    {
      "path": "/workspace/README.a3s.md",
      "content": "# Adam workspace\n\nThis file was injected through the orchestrator API.\n",
      "mode": "0644"
    },
    {
      "path": "/workspace/scripts/check.sh",
      "content": "#!/bin/sh\nset -eu\necho 'agent sandbox is ready'\n",
      "mode": "0755"
    }
  ],
  "resourceLimits": {"cpu": "1", "memory": "1Gi"},
  "resourceRequests": {"cpu": "500m", "memory": "512Mi"},
  "metadata": {"team": "a3s"}
}
```

- Inject `CORALBRICKS_API_KEY` at runtime via `PROVIDER_API_KEY` in
  `examples/orchestrator/start_agent.py`; never commit it.
- Pi resolves `defaultProvider: "coralbricks"` through the baked-in extension and reads
  `CORALBRICKS_API_KEY` from env.
- `deepseek-v4.1-flash-fast` supports `off`/`low`/`high`/`max` thinking; `high` is a
  reasonable default.
- Files are returned verbatim by orchestrator API, so keep credentials in `env`, not
  `files`.

## Session behavior

- Each orchestrator session (`ses_...`) gets its own sandbox directory
  `/workspace/.a3s/sessions/<session-id>/` containing `pi-session.txt` and the Pi
  session JSONL (created by `SessionManager.create(cwd, sessionDir)`).
- Consecutive messages in the same session reopen the same Pi session file, preserving
  conversation context (verified live: codeword recall across turns).
- Different sessions on the same Adam agent use different directories/Pi sessions and
  keep separate context.
- Stopping/deleting/recreating the Adam sandbox (e.g. after pulling a new image or
  changing env/files) discards `/workspace` and therefore sandbox-local Pi session state
  under `/workspace/.a3s/sessions`; orchestrator transcripts remain.
- Steering/cancel interrupts the runtime process; committed events remain in the
  orchestrator transcript and Pi session state saved before interruption is reused if
  intact.

## Smoke test and troubleshooting

### Smoke test

```bash
# from parent repo, after make up ENV=dev and start_agent.py
SESSION_MESSAGE="Reply with exactly: SESSION_RUNTIME_OK" \
  PROVIDER_API_KEY="$CORALBRICKS_API_KEY" \
  ./examples/orchestrator/start_agent.py --env-file env/dev.env
```

Poll `GET /api/v1/sessions/{id}` until `idle`/`error`; expected events include `user`,
`status Starting turn on Adam`, `assistant SESSION_RUNTIME_OK`, `complete Turn completed`,
and usage.

### Common issues

| Symptom | Check / fix |
| --- | --- |
| `Cannot find package '@earendil-works/pi-coding-agent'` | Runtime symlink missing/mis-targeted. Verify `ls -l /opt/a3s/agent/node_modules/@earendil-works/pi-coding-agent` points at `/usr/local/lib/node_modules/@earendil-works/pi-coding-agent`. |
| `missing runtime request file` | Orchestrator must pass request path or set `A3S_REQUEST_FILE`; custom `runtime` override must include the wrapper/script that accepts the request path argument. |
| Provider 401 in error event/logs | `CORALBRICKS_API_KEY` in agent env invalid/expired; rotate via orchestrator PATCH env with new value (masked `********` preserves stored value if unchanged) and recreate sandbox if env changed. |
| Model not found / provider unknown | `settings.json` under `/root/.pi/agent/settings.json` missing or wrong; check files uploaded into sandbox: `examples/orchestrator/agent_shell.py --agent Adam --command "cat /root/.pi/agent/settings.json"`. Ensure CoralBricks extension exists in image (`/root/.pi/agent/extensions/pi-coralbricks-provider/index.ts`). |
| `pi` / Node experimental warning in transcript | `run` passes `--disable-warning=ExperimentalWarning`; verify wrapper is used. Other library logs should be redirected to stderr by runtime. |
| Session fails after orchestrator restart | Running message marked failed (`interrupted by orchestrator restart`); send a new message in the session. |
| Runtime not found after image update | Pull image on Docker host (`make pull-agent`), then stop/start agent sandbox to recreate from new image; `latest` can be cached. |
| Old model context lost | Sandbox was recreated or `/workspace/.a3s/sessions` cleared; orchestrator transcript remains but Pi session file is gone. New messages start a fresh Pi session. |
| Missing CLI tools | Adam installs `bash ca-certificates curl git jq procps python3 ripgrep`; rebuild image if changed and recreate sandbox. |
