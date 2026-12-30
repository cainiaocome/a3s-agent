# Runtime protocol (agent author guide)

This is the contract an agent image implements so the a3s orchestrator can run sessions
with it. The same wire protocol is described from the orchestrator side in the
orchestrator repository's `docs/runtime-protocol.md` and the parent stack docs.

## Invocation model

For every user message in a session, the orchestrator starts one runtime process inside
the agent's OpenSandbox container:

```bash
<runtime-command...> /workspace/.a3s/requests/<message-id>.json
```

- Default runtime command: `/opt/a3s/agent/run`.
- An agent config can override it with `runtime: ["command", "arg", ...]`; the request
  path is appended as the final argument.
- Working directory: `/workspace`.
- The runtime is short-lived per message. Conversation continuity relies on state stored
  in `A3S_SESSION_DIR` (the orchestrator reuses the same session directory across
  messages in one session).

## Request file

Path: `/workspace/.a3s/requests/<message-id>.json` (also `A3S_REQUEST_FILE`; argv[1]).

```json
{
  "protocolVersion": 1,
  "sessionId": "ses_ab12cd34ef56",
  "messageId": "msg_9a8b7c6d5e4f",
  "message": "The user's message",
  "sessionTitle": "Optional title",
  "agentId": "agt_112233445566",
  "agentName": "Adam",
  "systemPromptFile": "/workspace/.a3s/system-prompt.md",
  "sessionDir": "/workspace/.a3s/sessions/ses_ab12cd34ef56",
  "cwd": "/workspace"
}
```

- `message` is the trimmed user message.
- `systemPromptFile` points to an orchestrator-managed file rewritten per run; it
  contains the agent's configured `systemPrompt` or a default prompt.
- `sessionDir` is created before invocation; write all persistent session state there.

## Environment

The runtime receives agent `env`, HOME/workspace defaults, and these reserved values
(set after agent env for the run):

| Variable | Value |
| --- | --- |
| `A3S_AGENT_ID` | Agent id (`agt_...`). |
| `A3S_AGENT_NAME` | Agent display name. |
| `A3S_WORKSPACE` | `/workspace`. |
| `A3S_SESSION_ID` | Session id (`ses_...`). |
| `A3S_SESSION_TITLE` | Current session title (may be empty). |
| `A3S_MESSAGE_ID` | Current message id (`msg_...`). |
| `A3S_SESSION_DIR` | `/workspace/.a3s/sessions/<session-id>`. |
| `A3S_SYSTEM_PROMPT_FILE` | `/workspace/.a3s/system-prompt.md`. |
| `A3S_REQUEST_FILE` | `/workspace/.a3s/requests/<message-id>.json`. |
| `NO_COLOR` | `1`. |

The sandbox is also created with `A3S_AGENT_ID`, `A3S_AGENT_NAME`,
`A3S_WORKSPACE=/workspace`, `HOME=/root` and the agent's `env`.

## Output rules

- **stdout = protocol only.** One JSON object per line, terminated by `\n` (`\r\n` is
  tolerated). Never print logs/banners/stack traces to stdout; send diagnostics to
  stderr. If using a library/CLI that prints to stdout, redirect or capture it.
- **stderr = logs.** Each stderr line is persisted as a `log` transcript event (except
  the benign Pi warning prefix `Warning: No project session found with id`), and a tail
  is appended to failure messages.
- **Exit code** `0` = turn completed; non-zero = failed. Also emit an `error` event for
  user-visible failure reasons. A runtime that emits `error` is treated as failed even
  if it exits 0.
- The orchestrator adds the `user` event, a `Starting turn on <agent>` status event, and
  `complete`/`error`/cancelled status events itself. Do not print duplicate user/complete
  records.

## Event records

All records are JSON objects with `type` (unknown types are ignored). See the full
table in the orchestrator docs; summary:

| `type` | Required fields | Purpose |
| --- | --- | --- |
| `delta` | `text`; optional `kind` (`text` default or `thinking`) | Live streaming chunk for the cockpit; not persisted. |
| `assistant` | `text` | Completed assistant message (persisted). |
| `thinking` | `text` | Completed thinking block (persisted). |
| `tool_start` | `toolName`, `toolCallId`, `args` | Tool call started (persisted as tool card). |
| `tool_result` | `toolName`, `toolCallId`, `result`, `isError`, `durationMs` | Tool call finished (persisted/correlated by `toolCallId`). |
| `status` | `text` | Progress line (retries, compaction, etc.). |
| `log` | `text` | Diagnostic log line in transcript. |
| `error` | `text` | Turn failure; sets error state. |
| `usage` | `usage: {input,output,cacheRead,cacheWrite,totalTokens,cost}` | Turn usage; added to session totals. |

Notes:

- `delta` is only for live display. Emit complete `assistant`/`thinking` records too;
  completed records replace live streaming text in the UI.
- For `tool_result`, prefer `result` as the extracted text string. An object with
  `content`/`text`/`output` is accepted too; the orchestrator extracts/truncates.
- Emit one `usage` record per turn with the turn's usage delta (not cumulative session
  totals). If `totalTokens` is 0 it is computed from input/output/cache fields.
- Text truncation limits applied by the orchestrator: assistant 30,000 bytes, thinking
  12,000, tool args 16,000, tool result 12,000, status/log 4,000, error 8,000. Keep
  payloads reasonable.

## Session persistence

Because each message starts a new process, store conversation state under
`A3S_SESSION_DIR`. Recommended pattern:

1. `mkdir -p "$A3S_SESSION_DIR"`.
2. Look for a pointer/state file inside it (e.g. `pi-session.txt` for a Pi session file).
3. Open existing state if valid, otherwise create new state.
4. Prompt/run the conversation.
5. Save any new session path/state back into `A3S_SESSION_DIR`.

If the sandbox is recreated (agent stop/start, image/config change), the sandbox
filesystem under `/workspace` is replaced, so runtime state is lost even though the
orchestrator's transcript persists. Do not store important orchestrator-level state only
in the sandbox.

## Reference implementations

### Adam: Pi TypeScript SDK (in this repository)

`adam/src/agent.ts`:

- reads request from argv[1]/`A3S_REQUEST_FILE`, validates `sessionId`/`message`;
- redirects `console.log/info/warn/debug` to stderr so stdout stays protocol-only;
- reads `systemPromptFile` if present;
- creates Pi services with `createAgentSessionServices({ cwd, agentDir: getAgentDir(),
  resourceLoaderOptions: { packageCommandOutput: "capture",
  appendSystemPromptOverride: base => systemPrompt ? [...base, systemPrompt] : base } })`
  (registers bundled extensions such as CoralBricks provider before session creation);
- opens/creates `SessionManager` under `sessionDir` using a `pi-session.txt` pointer;
- creates session via `createAgentSessionFromServices`, calls
  `session.bindExtensions({})`, subscribes to Pi events and maps them to a3s events;
- snapshots `session.getSessionStats()` before and after `session.prompt(req.message)`
  to emit a per-turn `usage` delta;
- saves `session.sessionFile` pointer, disposes session, sets non-zero exit code on
  errors/abort signal.

Event mapping used by Adam:

- `message_update` with `assistantMessageEvent.type` `text_delta` / `thinking_delta` →
  `delta` (`kind: text` / `thinking`).
- `message_end` for assistant messages → extract text/thinking content blocks →
  `thinking`/`assistant`; `stopReason: "error"` → `error`.
- `tool_execution_start` / `tool_execution_end` → `tool_start` / `tool_result`
  (extract result content/text, `isError`, `durationMs` rounded ms).
- `auto_retry_start` / `auto_retry_end` → `status` / `error`.
- `compaction_start` / `compaction_end` → `status` / `error`.
- `extension_error` → `log`.
- Other lifecycle events ignored.

### Pi RPC mode wrapper

You can instead write a wrapper that spawns `pi --mode rpc` per message (or keeps it
alive for one turn), sends:

```json
{"id":"req-1","type":"prompt","message":"..."}
```

reads Pi JSONL records from its stdout, translates Pi session events (`message_update`,
`message_end`, `tool_execution_start/end`, retries, compaction) into a3s events on the
wrapper's own stdout, and exits after `agent_settled` (or on error/abort). Remember:
Pi's `prompt` command response only acknowledges acceptance; wait for run events to
finish the turn. Keep Pi's process streams separate from the wrapper's protocol output.

### Minimal Python runtime

```python
#!/usr/bin/env python3
import json, os, sys
req_path = sys.argv[1] if len(sys.argv) > 1 else os.environ["A3S_REQUEST_FILE"]
req = json.load(open(req_path))
session_dir = req["sessionDir"]
os.makedirs(session_dir, exist_ok=True)
# load/create your own state under session_dir
print(json.dumps({"type": "assistant", "text": "OK"}), flush=True)
print(json.dumps({"type": "usage", "usage": {
    "input": 10, "output": 1, "cacheRead": 0, "cacheWrite": 0,
    "totalTokens": 11, "cost": 0.0
}}), flush=True)
```

## Cancellation and signals

The orchestrator cancels a run by cancelling the execd command (and attempting execd
interrupt) when a session is cancelled, steered, stopped, deleted or the orchestrator
shuts down. Runtimes should:

- avoid writing half-finished state that cannot be reopened; flush/save state
  incrementally where practical;
- handle `SIGTERM`/`SIGINT` by aborting the active model/tool operation and exiting
  promptly if possible;
- expect that no final `usage` event may be recorded for a cancelled turn.

## Testing your runtime

Inside the sandbox (after starting the agent from the orchestrator):

```bash
# Inspect runtime files
ls -l /opt/a3s/agent
# Inspect a request written for a previous message
cat /workspace/.a3s/requests/<message-id>.json
# Run the runtime manually against a request file (credentials are in env)
/opt/a3s/agent/run /workspace/.a3s/requests/<message-id>.json
```

From outside, use `POST /api/v1/agents/{id}/exec` or
`examples/orchestrator/agent_shell.py --agent <name> --command "..."` in the parent
repository. Verify:

- `GET /api/v1/sessions/{id}` shows message `completed`, assistant events and usage;
- a second message in the same session continues prior context;
- invalid request/provider failures produce `error` events and failed messages;
- stdout has no non-JSON lines (or only intentional malformed-line logs).

## Common pitfalls

- **Non-JSON stdout**: debugging prints corrupt the protocol stream. Redirect library
  logs/console.log to stderr.
- **Module resolution**: if custom code imports a globally installed package, create a
  local `node_modules` symlink (see Adam's Dockerfile) or install dependencies locally.
- **No persistence**: creating a new session every message loses conversation context;
  save/reopen state under `A3S_SESSION_DIR`.
- **Cumulative vs per-turn usage**: Adam emits delta usage from before/after stats;
  emitting cumulative session totals would inflate orchestrator totals.
- **Ignoring cancellation**: long blocking calls should respond to signals/context;
  orchestrator still kills/interrupts the execd process but state may be inconsistent.
- **Secrets**: never print env values in logs/events; the orchestrator redacts API
  responses but transcript logs are shown to cockpit users.
