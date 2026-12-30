# a3s-agent documentation

Documentation for the agent repository [`cainiaocome/a3s-agent`](https://github.com/cainiaocome/a3s-agent).
Each subfolder under this repository is a self-contained agent project: a Dockerfile
defining the sandbox environment plus optional custom runtime code, scripts, configs or
extensions.

## Guides

- [Agent projects](agent-projects.md) — project anatomy, Dockerfile conventions, runtime
  entrypoint, packaging, adding a new agent and publishing images.
- [Runtime protocol](runtime-protocol.md) — complete contract between an agent runtime
  and the orchestrator, event schema, state persistence, Pi SDK/RPC guidance and
  debugging tips.
- [Adam](adam.md) — deep dive into the reference agent: image contents, Pi setup,
  CoralBricks extension, TypeScript SDK runtime, session persistence, event mapping and
  configuration.
- [Development](development.md) — building/testing agents, image workflow, version
  pinning, smoke checks and troubleshooting.

## Current agents

| Agent | Folder | Image | Runtime |
| --- | --- | --- | --- |
| Adam | [`../adam/`](../adam/) | `ghcr.io/<owner>/a3s-agent/adam` | Custom TypeScript using Pi TypeScript SDK (`@earendil-works/pi-coding-agent@1.12.0`) + CoralBricks provider extension |

## Runtime contract at a glance

```bash
# Orchestrator invokes the agent's runtime command per session message:
<runtime command...> /workspace/.a3s/requests/<message-id>.json
```

- Default command: `/opt/a3s/agent/run`; override per agent with orchestrator agent
  config `runtime: ["command", "arg", ...]`.
- Request JSON path is argv[1] and `A3S_REQUEST_FILE`; session context/id/message and
  other fields are in the JSON and `A3S_*` env vars (see
  [Runtime protocol](runtime-protocol.md)).
- Keep per-session state under `A3S_SESSION_DIR`.
- Emit normalized JSONL events on stdout (`delta`, `assistant`, `thinking`,
  `tool_start`, `tool_result`, `status`, `log`, `error`, `usage`); send logs to stderr.
- Exit `0` on success, non-zero on failure (emit an `error` event for user-facing
  errors).

Never bake provider credentials into an agent image or repository. Credentials and Pi
settings are supplied per agent through the orchestrator agent `env` and `files` maps.
See the parent repository documentation for stack architecture, deployment and API.
