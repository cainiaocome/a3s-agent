# Agent projects

An agent project is a folder under this repository containing a `Dockerfile` and any
custom code needed to run that agent inside an OpenSandbox container. The orchestrator
does not require a particular language or CLI; it only requires that the image can be
started and exposes a runtime command implementing the a3s runtime protocol.

## Folder anatomy

```text
<agent-name>/
├── Dockerfile          # Required: defines sandbox environment + copies runtime code
├── .dockerignore       # Optional: exclude node_modules, .git, logs, etc.
├── package.json        # Optional: language/project metadata (Adam marks ESM)
├── run                 # Recommended: executable runtime entrypoint
├── src/                # Optional: custom runtime source code (e.g. agent.ts)
└── scripts/ config/    # Optional: extra files baked into the image
```

Example (`adam/`):

```text
adam/
├── Dockerfile
├── .dockerignore
├── package.json
├── run
└── src/agent.ts
```

The orchestrator passes agent `files`/`env` at runtime through the API; those are not
part of the image repository unless they are static runtime assets the agent always
needs.

## Dockerfile conventions

1. Choose a base image with the tools the runtime needs (Adam uses
   `node:24-bookworm-slim`).
2. Install runtime dependencies and whatever CLI tools the agent should have inside its
   sandbox. Adam keeps basic tools: `bash`, `ca-certificates`, `curl`, `git`, `jq`,
   `procps`, `python3`, `ripgrep`.
3. Install Pi or other agent framework versions with pinned versions and retry logic
   where registry propagation can be flaky (see Adam's npm retries/min-release-age).
4. Copy custom runtime code into a stable location, for example `/opt/a3s/agent/`, and
   make the entrypoint executable.
5. Keep provider extensions/settings as image assets where appropriate (Adam bakes in the
   `pi-coralbricks-provider` extension), but **never bake credentials**.
6. Set `HOME` (Adam uses `/root`), create `/workspace` and any config dirs, set
   `WORKDIR /workspace`, and include a harmless default CMD like
   `["tail", "-f", "/dev/null"]` because OpenSandbox replaces the entrypoint with a
   keep-alive command when creating sandboxes. The image should still be usable
   standalone.

### Runtime entrypoint

- Recommended: expose `/opt/a3s/agent/run` as an executable in the image.
- The orchestrator invokes that path by default; an agent config can override it:

  ```json
  {
    "name": "MyAgent",
    "image": "ghcr.io/cainiaocome/a3s-agent/myagent:latest",
    "runtime": ["python3", "/opt/a3s/myagent/runtime.py"]
  }
  ```

- Runtime command resolution: use `agent.runtime` argv prefix if provided, otherwise
  `["/opt/a3s/agent/run"]`. The orchestrator appends the request JSON file path as the
  final argument.

### Dependencies and import resolution

- For Node/Python/other runtimes, ensure imports resolve from the runtime's working
  directory. Adam installs Pi globally and symlinks the package into
  `/opt/a3s/agent/node_modules/@earendil-works/pi-coding-agent` so TypeScript ESM
  resolution finds `@earendil-works/pi-coding-agent` from `/opt/a3s/agent/agent.ts`.
- If you install dependencies locally in a project, copy the lockfile and install with a
  deterministic command; keep `.dockerignore` excluding local `node_modules`/caches.
- Prefer pinning exact versions/checksums for reproducible images.

## Packaging custom code

- Copy **source/runtime files** needed inside the container, not the whole repository
  blindly if unnecessary.
- Preserve executable bits (`chmod +x` in Dockerfile is explicit and safe across build
  contexts).
- Keep runtime code self-contained under `/opt/a3s/agent` (or your chosen path) and
  reference it from the runtime command.
- Do not store secrets in image layers: Docker image layers are inspectable by anyone
  who can pull the image. Supply credentials through agent `env` only.
- Do not rely on files returned verbatim by the orchestrator API for secrets; `files`
  are for settings/workspace assets.

## Image build and publishing

Images are built and pushed by GitHub Actions in `.github/workflows/images.yml`:

- Triggers: pushes to `main`, tags `v*`, pull requests (build only, no push), manual
  `workflow_dispatch`.
- Matrix entries under `jobs.build.strategy.matrix.include`:

  ```yaml
  - name: adam
    context: ./adam
    image: adam
  ```

- Published image naming: `ghcr.io/<owner>/a3s-agent/<image>` where `<owner>` is the
  lowercased repository owner and `<image>` is the matrix `image` value.
- Tags: `latest` on default branch, `sha-<short>`, branch name, semver `v*` tags and
  major/minor tags.
- Workflow permissions: `contents: read`, `packages: write`; logs into GHCR with
  `GITHUB_TOKEN` on non-PR events.
- Build context is the agent folder (`context: ./adam`), so the Dockerfile can
  `COPY` files relative to that folder.

## Adding a new agent

1. Create `agent/<name>/` (in the repo root: `agent/` submodule) with a `Dockerfile`
   and optional `.dockerignore` and custom runtime code.
2. Provide `/opt/a3s/agent/run` (recommended) implementing the
   [runtime protocol](runtime-protocol.md), or plan to set `runtime` in agent config.
3. Add a matrix entry in `.github/workflows/images.yml`:

   ```yaml
   - name: <name>
     context: ./<name>
     image: <name>
   ```

4. Commit and push in the agent repository. GitHub Actions builds
   `ghcr.io/cainiaocome/a3s-agent/<name>`.
5. Update the superproject gitlink if desired.
6. Create/configure the agent through the orchestrator API/Cockpit with `image` set to
   the new image (and optional `runtime`, `env`, `files`, resource settings).
7. Test with a smoke session (e.g. `POST /api/v1/sessions` with
   `{"agentId":"...","message":"Reply with exactly OK"}`), inspect events/usage via
   `GET /api/v1/sessions/{id}`, and verify multi-turn context with a follow-up message.

## Agent configuration supplied by the orchestrator

The image supplies the environment; the orchestrator API supplies per-agent runtime
configuration. Key fields:

- `image` — the published image tag/digest.
- `runtime` — optional argv prefix (default `/opt/a3s/agent/run`).
- `env` — env vars injected into sandbox/runtime; put provider credentials here.
- `files` — files uploaded into the sandbox at creation (`path`, `content`, `mode`,
  `owner`, `group`); put Pi `settings.json`/`models.json` and workspace files here.
- `resourceLimits`/`resourceRequests`, `metadata`, `extensions`, `platform`,
  `entrypoint` — OpenSandbox creation options.
- `systemPrompt` — written to `/workspace/.a3s/system-prompt.md` and passed to the
  runtime.

Changing sandbox fields (`image`, `entrypoint`, `env`, `files`, resource/metadata/
extensions/platform) stops the existing sandbox so the next start/message recreates it
with the new config. `systemPrompt` and `runtime` changes apply to later turns without
recreating the sandbox.

## Tools and environment expectations

- Work happens in `/workspace`.
- Runtime-managed directories under `/workspace/.a3s/`:
  - `sessions/<session-id>/` — persistent per-session runtime state
  - `requests/<message-id>.json` — per-turn request file
  - `system-prompt.md` — orchestrator-managed role/system prompt
- Provide the CLI tools your agent's tools/skills expect (Adam's Pi tools use shell and
  file tools; `bash`, `curl`, `git`, `jq`, `procps`, `python3`, `ripgrep` are installed).
- The image runs in a container with network access determined by the Docker host; no
  egress sidecar is configured by this stack.
