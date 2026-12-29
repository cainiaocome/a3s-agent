# a3s-agent

Sandbox agent images for [a3s](https://github.com/cainiaocome/a3s).

Each subfolder is a self-contained agent image. The first agent is [`adam/`](adam/),
based on Node.js 24 with the Pi coding agent (`@earendil-works/pi-coding-agent@1.12.0`)
and common coding tools installed.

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
