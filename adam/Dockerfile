FROM node:24-bookworm-slim

ARG PI_VERSION=1.12.0
ARG CORALBRICKS_PROVIDER_VERSION=1.0.51

ENV DEBIAN_FRONTEND=noninteractive \
    HOME=/root \
    PI_SKIP_VERSION_CHECK=1 \
    PI_OFFLINE=0

# Basic tools the coding agent should have inside its sandbox.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        bash \
        ca-certificates \
        curl \
        git \
        jq \
        procps \
        python3 \
        ripgrep \
    && rm -rf /var/lib/apt/lists/*

# Pi's transitive dependency ranges can briefly point at npm versions that are
# still propagating to registry mirrors. Retry the install before failing.
RUN set -eux; \
    npm config set fetch-retries 5; \
    npm config set fetch-retry-mintimeout 20000; \
    npm config set fetch-retry-maxtimeout 120000; \
    for attempt in 1 2 3 4 5; do \
        if npm install -g --ignore-scripts --no-fund --no-audit --min-release-age=1 "@earendil-works/pi-coding-agent@${PI_VERSION}"; then \
            break; \
        fi; \
        if [ "$attempt" = "5" ]; then \
            exit 1; \
        fi; \
        sleep $((attempt * 10)); \
    done; \
    pi --version

# Bake in the CoralBricks Pi provider extension. Provider/model/thinking and
# the API key are supplied per agent through the orchestrator files/env maps.
RUN set -eux; \
    mkdir -p /tmp/coralbricks /root/.pi/agent/extensions/pi-coralbricks-provider; \
    for attempt in 1 2 3 4 5; do \
        if (cd /tmp/coralbricks && npm pack --silent "pi-coralbricks-provider@${CORALBRICKS_PROVIDER_VERSION}"); then \
            break; \
        fi; \
        if [ "$attempt" = "5" ]; then \
            exit 1; \
        fi; \
        sleep $((attempt * 10)); \
    done; \
    tar -xzf "/tmp/coralbricks/pi-coralbricks-provider-${CORALBRICKS_PROVIDER_VERSION}.tgz" \
        --strip-components=1 \
        -C /root/.pi/agent/extensions/pi-coralbricks-provider; \
    test -f /root/.pi/agent/extensions/pi-coralbricks-provider/index.ts; \
    rm -rf /tmp/coralbricks /root/.npm; \
    npm cache clean --force

# Agent runtime code lives beside the Dockerfile and is copied into the image.
# Adam uses Pi's TypeScript SDK through the a3s runtime protocol instead of
# having the orchestrator hardcode a Pi CLI invocation.
RUN mkdir -p /opt/a3s/agent/node_modules/@earendil-works \
    && ln -s /usr/local/lib/node_modules/@earendil-works/pi-coding-agent \
        /opt/a3s/agent/node_modules/@earendil-works/pi-coding-agent
COPY package.json /opt/a3s/agent/package.json
COPY src/agent.ts /opt/a3s/agent/agent.ts
COPY run /opt/a3s/agent/run
RUN chmod +x /opt/a3s/agent/run

RUN mkdir -p /workspace /root/.pi/agent && chmod 700 /root/.pi/agent
WORKDIR /workspace

# OpenSandbox replaces the entrypoint with `tail -f /dev/null` when creating the
# sandbox. Keeping a harmless default command makes the image usable standalone.
CMD ["tail", "-f", "/dev/null"]
