# a3s-agent

Sandbox agent images for [a3s](https://github.com/cainiaocome/a3s).

Each subfolder is a self-contained agent image. The first agent is [`adam/`](adam/),
based on Node.js 24 with the Pi coding agent (`@earendil-works/pi-coding-agent@1.12.0`),
the CoralBricks provider extension (`pi-coralbricks-provider@1.0.51`), and basic CLI
tools (`bash`, `curl`, `git`, `jq`, `procps`, `python3`, `ripgrep`).

Adam contains no model/provider credentials. Supply Pi settings and secrets per agent
through the orchestrator agent config: put `settings.json` (with `defaultProvider`,
`defaultModel`, `defaultThinkingLevel`) in the `files` map under
`/root/.pi/agent/settings.json`, and put `CORALBRICKS_API_KEY` in the `env` map. See
`examples/orchestrator/agent.adam.json` in the parent repository.

## Images

Images are built and published to GitHub Container Registry by GitHub Actions
(`.github/workflows/images.yml`):

- `ghcr.io/<owner>/a3s-agent/adam`

The workflow runs on pushes to `main`, release tags, and manual dispatch.

## Add an agent

1. Create `<name>/Dockerfile` (and optional `<name>/.dockerignore`).
2. Add an entry to `matrix.include` in `.github/workflows/images.yml`.
3. Use the published image as an orchestrator agent's sandbox image
   (`ghcr.io/<owner>/a3s-agent/<name>:<tag>`).
