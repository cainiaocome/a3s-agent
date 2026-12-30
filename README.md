# a3s-agent

Sandbox agent projects for [a3s](https://github.com/cainiaocome/a3s).

Each subfolder is a self-contained agent project. The `Dockerfile` defines the sandbox
environment, and the folder may also contain custom runtime code, scripts, extensions or
configuration. Agents are not limited to invoking a CLI directly: a project can use Pi's
RPC mode, Pi's TypeScript SDK, or any other runtime that implements the small a3s agent
runtime protocol.

The first agent is [`adam/`](adam/), based on Node.js 24. Its runtime (`src/agent.ts`)
embeds Pi through the TypeScript SDK and speaks the a3s JSONL protocol. The image also
includes Pi (`@earendil-works/pi-coding-agent@1.12.0`), the CoralBricks provider extension
(`pi-coralbricks-provider@1.0.51`), and basic CLI tools (`bash`, `curl`, `git`, `jq`,
`procps`, `python3`, `ripgrep`).

## Documentation

Detailed docs live in [`docs/`](docs/README.md):

- [Agent projects](docs/agent-projects.md) — folder layout, Dockerfile/runtime conventions, adding and publishing agents.
- [Runtime protocol](docs/runtime-protocol.md) — agent-side protocol contract, persistence, Pi SDK/RPC guidance and debugging.
- [Adam](docs/adam.md) — image/runtime deep dive, Pi/CoralBricks setup, event mapping and troubleshooting.
- [Development](docs/development.md) — local checks, image workflow, live smoke testing and common failures.

## Adam layout

```text
adam/
├── Dockerfile          Sandbox environment, Pi + CoralBricks + shared CLI tools
├── .dockerignore
├── package.json        Marks the runtime code as ESM
├── run                 Executable wrapper: runs agent.ts with Node 24
└── src/
    └── agent.ts        Custom agent code using the Pi TypeScript SDK
```

The image installs the runtime under `/opt/a3s/agent/` and exposes `/opt/a3s/agent/run`.
The orchestrator invokes that path by default (an agent config can override it with
`runtime: ["command", "arg", ...]`).

Adam contains no model/provider credentials. Supply Pi settings and secrets per agent
through the orchestrator agent config: put `settings.json` (with `defaultProvider`,
`defaultModel`, `defaultThinkingLevel`) in the `files` map under
`/root/.pi/agent/settings.json`, and put `CORALBRICKS_API_KEY` in the `env` map. See
`examples/orchestrator/agent.adam.json` and `docs/orchestrator.md` in the parent
repository.

## Agent runtime protocol

Each user message in a session starts the agent runtime inside the symlinked sandbox
container with one request file argument:

```bash
<runtime-command...> /workspace/.a3s/requests/<message-id>.json
```

Environment variables include:

- `A3S_AGENT_ID`, `A3S_AGENT_NAME`, `A3S_WORKSPACE=/workspace`
- `A3S_SESSION_ID`, `A3S_SESSION_TITLE`, `A3S_MESSAGE_ID`
- `A3S_SESSION_DIR` — persistent directory for this session (store runtime/Pi session state here)
- `A3S_SYSTEM_PROMPT_FILE` — orchestrator-managed system/role prompt file
- `A3S_REQUEST_FILE` — same path as argv[1]

Request JSON:

```json
{
  "protocolVersion": 1,
  "sessionId": "ses_...",
  "messageId": "msg_...",
  "message": "The user's message",
  "sessionTitle": "Optional session title",
  "agentId": "agt_...",
  "agentName": "Adam",
  "systemPromptFile": "/workspace/.a3s/system-prompt.md",
  "sessionDir": "/workspace/.a3s/sessions/ses_...",
  "cwd": "/workspace"
}
```

Rules:

- Read the request from argv[1] or `A3S_REQUEST_FILE`; keep per-session state under
  `A3S_SESSION_DIR` so consecutive messages continue the same conversation.
- Print **only** normalized JSONL events to stdout (one JSON object per line, `\n`
  framing). Send diagnostics to stderr.
- Exit `0` after a completed turn, or non-zero (and emit an `error` event) on failure.
- The orchestrator appends the user event, persists runtime events, streams live deltas
  over SSE and records token usage. The runtime should not print its own transcript UI.

Normalized stdout events:

| `type` | Fields | Meaning |
| --- | --- | --- |
| `delta` | `kind` (`text`/`thinking`), `text` | Live streaming chunk (not persisted) |
| `assistant` | `text` | Completed assistant message |
| `thinking` | `text` | Completed thinking block |
| `tool_start` | `toolName`, `toolCallId`, `args` | Tool call started |
| `tool_result` | `toolName`, `toolCallId`, `result`, `isError`, `durationMs` | Tool call finished |
| `status` | `text` | Progress/status line (retries, compaction, etc.) |
| `log` | `text` | Diagnostic/log line shown in transcript |
| `error` | `text` | Turn error |
| `usage` | `usage`: `{input,output,cacheRead,cacheWrite,totalTokens,cost}` | Usage for this turn |

Adam's `src/agent.ts` is a complete reference implementation: it loads or creates a Pi
session in `A3S_SESSION_DIR`, appends `A3S_SYSTEM_PROMPT_FILE` to Pi's system prompt,
maps Pi SDK events to the protocol above, and emits per-turn token/cost deltas.

## Images

Images are built and published to GitHub Container Registry by GitHub Actions
(`.github/workflows/images.yml`):

- `ghcr.io/<owner>/a3s-agent/adam`

The workflow runs on pushes to `main`, release tags, and manual dispatch.

## Add an agent

1. Create `<name>/` with a `Dockerfile` (and optional `.dockerignore`, runtime code,
   scripts, configuration or extensions).
2. Ensure the image exposes the agent runtime at `/opt/a3s/agent/run` (recommended), or
   set `runtime` in the orchestrator agent config to the command that implements the
   protocol.
3. Add an entry to `matrix.include` in `.github/workflows/images.yml`.
4. Use the published image as an orchestrator agent's sandbox image
   (`ghcr.io/<owner>/a3s-agent/<name>:<tag>`).
