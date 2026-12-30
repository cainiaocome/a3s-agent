# Development and publishing

Guide for changing or adding agents in `a3s-agent`.

## Prerequisites

- Docker Buildx for local image builds if needed; official builds run in GitHub
  Actions.
- Node.js 24 (or compatible Node with TypeScript type stripping) and `node --check` for
  syntax checks.
- Access to the GitHub repository and GHCR for image publishing; workflow uses
  `GITHUB_TOKEN` (`packages: write`).
- For live end-to-end testing: running `a3s` stack in the parent repository,
  `ORCHESTRATOR_API_KEY`, and a provider API key (never commit it).

## Local syntax/checks

For Adam's TypeScript runtime:

```bash
node --check adam/src/agent.ts
# or in the image runtime environment:
node --disable-warning=ExperimentalWarning --check adam/src/agent.ts
```

For a Python runtime: `python3 -m py_compile path/to/runtime.py`. For shell wrappers:
`sh -n adam/run`. Also check `adam/Dockerfile` and `.dockerignore`.

Build an agent image locally if Docker is available:

```bash
docker build -t a3s-agent/adam:dev ./adam
docker run --rm -it --entrypoint /bin/sh a3s-agent/adam:dev -c 'ls -l /opt/a3s/agent && /opt/a3s/agent/run'
# The runtime exits with an error event because no request file is supplied unless
# you provide one; this still verifies imports/module resolution and wrapper behavior.
```

On a remote Docker host, prefix with `DOCKER_HOST=...` or use the parent repo's
`make pull-agent`.

## Image workflow

`.github/workflows/images.yml`:

- Triggered on push to `main`, tags `v*`, pull requests to `main`, and manual
  `workflow_dispatch`.
- Permissions: `contents: read`, `packages: write`.
- Concurrency group per ref with cancel-in-progress.
- Matrix job `build`, name from `matrix.name`; each entry supplies `name`, `context`,
  `image`:

  ```yaml
  matrix:
    include:
      - name: adam
        context: ./adam
        image: adam
  ```

- Steps: checkout, Buildx setup, GHCR login on non-PR events using `GITHUB_TOKEN`,
  derive lowercase owner and image repository
  `ghcr.io/${owner}/a3s-agent/<image>`, metadata tags:
  - `latest` on default branch
  - `sha-<short>` (7-char commit)
  - branch ref
  - semver version + major.minor from `v*` tags
- Build and push with `docker/build-push-action@v6`, `push` only for non-PR events,
  GitHub Actions cache `type=gha` with scope `matrix.name`.

Pushing to `main` builds and publishes `latest` plus `sha-...`. For deterministic
deployments pin a `sha-...` or semver tag in agent config.

## Adding an agent

1. Create `agent/<name>/` with `Dockerfile` and optional `.dockerignore`, runtime code,
   scripts/configs.
2. Implement runtime protocol:
   - accept request file path as argv[1] / `A3S_REQUEST_FILE`;
   - persist session state under `A3S_SESSION_DIR`;
   - emit normalized JSONL events on stdout, logs on stderr;
   - exit 0/non-zero appropriately.
   See [Runtime protocol](runtime-protocol.md).
3. Recommended: provide executable `/opt/a3s/agent/run` in the image (or document the
   `runtime` override).
4. Add matrix entry in `.github/workflows/images.yml`.
5. Update `README.md`, `docs/README.md` current agents table, and add
   `docs/<agent>.md` if the agent has notable setup/config.
6. Commit and push in the `agent` repository; watch the image workflow.
7. In the parent repository, pull image on Docker host and create agent via API/example;
   run live smoke session(s) as described in [Adam](adam.md) or runtime docs.

## Version pinning and dependency hygiene

- Pin Pi and extension versions in `Dockerfile` build args (`PI_VERSION`,
  `CORALBRICKS_PROVIDER_VERSION` in Adam).
- npm transitive dependencies can occasionally reference versions still propagating to
  mirrors. Adam configures fetch retries, retries `npm install` up to 5 times, and uses
  `--min-release-age=1` (local dev npm may use `min-release-age=7`; adjust mirrors/retries
  accordingly if builds hit `E404`/`ETARGET`).
- Keep `.dockerignore` excluding `.git`, `node_modules`, debug logs and build artifacts to
  keep build contexts small and avoid leaking local files into images.
- Do not copy secrets/.env files into images; supply credentials via orchestrator env.
- Keep runtime source files and wrapper executable in the repository so images are
  reproducible from Git.

## Live testing against the stack

From the parent repository (after `make up ENV=dev`):

```bash
# 1. Pull the freshly built image to the sandbox host (if not automatic)
make pull-agent ENV=dev IMAGE=ghcr.io/cainiaocome/a3s-agent/adam:latest

# 2. Create/start the agent (example script injects provider key in memory)
PROVIDER_API_KEY="$CORALBRICKS_API_KEY" \
  SESSION_MESSAGE="Reply with exactly: SMOKE_OK" \
  ./examples/orchestrator/start_agent.py --env-file env/dev.env

# 3. Resolve the created session/agent IDs from API output and poll
# GET /api/v1/sessions/<id> until status is idle/error; inspect events/usage.
# 4. Send a follow-up in the same session to verify context persistence.
```

When updating an existing agent image with a mutable tag, recreate the sandbox so the
new image and runtime are used:

```bash
# using parent repo env + API key
curl -fsS -X POST -H "X-API-Key: $ORCHESTRATOR_API_KEY" \
  "$BASE/api/v1/agents/<agent-id>/stop"
curl -fsS -X POST -H "X-API-Key: $ORCHESTRATOR_API_KEY" \
  "$BASE/api/v1/agents/<agent-id>/start"
```

Inspect runtime files inside a running sandbox via the parent repo's shell helper:

```bash
./examples/orchestrator/agent_shell.py --agent Adam --command \
  "ls -l /opt/a3s/agent /opt/a3s/agent/node_modules/@earendil-works && node --version"
./examples/orchestrator/agent_shell.py --agent Adam --command \
  "cat /workspace/.a3s/requests/<message-id>.json"
```

If runtime logs are needed, use the session transcript `log` events or run the runtime
manually inside the shell with a request file (env credentials are already in the
sandbox environment).

## Troubleshooting builds and runtime

| Problem | Resolution |
| --- | --- |
| npm `ETARGET`/`E404` during `npm install -g` or `npm pack` | Registry propagation delay; Adam retries up to 5 times and uses `--min-release-age=1`. Increase retries or pin a version available on the registry. |
| Build fails at `test -f .../index.ts` | `pi-coralbricks-provider` package layout changed or pack failed; inspect tar extraction `--strip-components=1` target. |
| Runtime cannot import Pi package | Ensure local symlink `node_modules/@earendil-works/pi-coding-agent` points to global install path (see Adam Dockerfile). |
| Node TypeError / syntax error in `.ts` | Node 24 supports type stripping; avoid TypeScript features requiring transform (enums, namespaces, parameter properties). Run `node --check`. |
| `ExperimentalWarning: Type Stripping` in logs | Wrapper should pass `--disable-warning=ExperimentalWarning`; verify `run` script. |
| `missing runtime request file` in transcript | Runtime invoked without request arg and `A3S_REQUEST_FILE`; custom `runtime` command must accept appended request path. |
| Provider 401 / model not found | Configure `settings.json`/`models.json` via orchestrator `files` and provider key via `env`; rotate key and recreate sandbox after env change. |
| Session has no assistant output | Check `log`/`error` events and stderr; run `/opt/a3s/agent/run <request.json>` manually inside sandbox. |
| Image update not observed | Pull new image on Docker host and stop/start agent sandbox; mutable `latest` may be cached. |
| Old Pi context lost | Sandbox was recreated (filesystem reset); orchestrator transcript remains but `A3S_SESSION_DIR` state is gone. |

## Commit and secret rules

- Never commit provider keys, tokens, `.env` files, private keys or secret-bearing test
  fixtures in `a3s-agent` (public repository, no git-crypt). Use placeholders only.
- Before commit/push inspect staged diffs; do not use `git add -A` blindly.
- If a secret is accidentally committed/pushed: assume compromise, rotate it, notify the
  maintainer and follow repository incident rules in `AGENTS.md`.

## Documentation

Update docs when changing runtime code or Dockerfile:

- `agent/README.md` — project overview and quick links.
- `agent/docs/runtime-protocol.md` — wire contract/event behavior.
- `agent/docs/adam.md` — Adam image/runtime details/config/troubleshooting.
- `agent/docs/agent-projects.md` — project layout/adding agents.
- Parent repository docs (`docs/agent-runtime.md`, `docs/orchestrator.md`, etc.) where
  the stack-level contract or examples change.
