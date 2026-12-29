FROM node:24-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive
ENV HOME=/root
ENV PI_SKIP_VERSION_CHECK=1
ENV PI_OFFLINE=0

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
        if npm install -g --ignore-scripts --no-fund --no-audit --min-release-age=1 @earendil-works/pi-coding-agent@1.12.0; then \
            break; \
        fi; \
        if [ "$attempt" = "5" ]; then \
            exit 1; \
        fi; \
        sleep $((attempt * 10)); \
    done; \
    npm cache clean --force; \
    pi --version

RUN mkdir -p /workspace /root/.pi/agent
WORKDIR /workspace

# OpenSandbox replaces the entrypoint with `tail -f /dev/null` when creating the
# sandbox. Keeping a harmless default command makes the image usable standalone.
CMD ["tail", "-f", "/dev/null"]
