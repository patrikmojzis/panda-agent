# syntax=docker/dockerfile:1.7

ARG PLAYWRIGHT_VERSION=1.64.1
ARG UBUNTU_MIRROR=http://mirrors.digitalocean.com/ubuntu

FROM ubuntu:24.04 AS node-base
ARG UBUNTU_MIRROR
ARG NODE_MAJOR=24

ENV DEBIAN_FRONTEND=noninteractive
ENV SHELL=/bin/bash
ENV TZ=UTC
WORKDIR /app

RUN --mount=type=cache,id=panda-apt-cache,target=/var/cache/apt,sharing=locked \
  --mount=type=cache,id=panda-apt-lists,target=/var/lib/apt/lists,sharing=locked \
  set -eux; \
  apt_retry() { \
    attempts=0; \
    until "$@"; do \
      attempts=$((attempts + 1)); \
      if [ "$attempts" -ge 5 ]; then \
        return 1; \
      fi; \
      echo "apt command failed, retrying in 5s ($attempts/5)..." >&2; \
      sleep 5; \
    done; \
  }; \
  rm -f /etc/apt/apt.conf.d/docker-clean; \
  if [ -f /etc/apt/sources.list.d/ubuntu.sources ]; then \
    sed -i "s|http://archive.ubuntu.com/ubuntu|${UBUNTU_MIRROR}|g; s|http://security.ubuntu.com/ubuntu|${UBUNTU_MIRROR}|g" /etc/apt/sources.list.d/ubuntu.sources; \
  elif [ -f /etc/apt/sources.list ]; then \
    sed -i "s|http://archive.ubuntu.com/ubuntu|${UBUNTU_MIRROR}|g; s|http://security.ubuntu.com/ubuntu|${UBUNTU_MIRROR}|g" /etc/apt/sources.list; \
  fi; \
  apt_retry apt-get update; \
  apt_retry apt-get install -y --no-install-recommends \
    bash \
    ca-certificates \
    curl \
    gnupg \
    tzdata \
    xz-utils; \
  case "$NODE_MAJOR" in 20|22|24) ;; *) echo "Unsupported NODE_MAJOR: $NODE_MAJOR" >&2; exit 1 ;; esac; \
  mkdir -p /etc/apt/keyrings; \
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key \
    | gpg --dearmor -o /etc/apt/keyrings/nodesource.gpg; \
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_${NODE_MAJOR}.x nodistro main" \
    > /etc/apt/sources.list.d/nodesource.list; \
  apt_retry apt-get update; \
  apt_retry apt-get install -y --no-install-recommends nodejs; \
  corepack enable; \
  corepack prepare pnpm@10.33.0 --activate

FROM node-base AS build

RUN --mount=type=cache,id=panda-apt-cache,target=/var/cache/apt,sharing=locked \
  --mount=type=cache,id=panda-apt-lists,target=/var/lib/apt/lists,sharing=locked \
  set -eux; \
  apt_retry() { \
    attempts=0; \
    until "$@"; do \
      attempts=$((attempts + 1)); \
      if [ "$attempts" -ge 5 ]; then \
        return 1; \
      fi; \
      echo "apt command failed, retrying in 5s ($attempts/5)..." >&2; \
      sleep 5; \
    done; \
  }; \
  apt_retry apt-get update; \
  apt_retry apt-get install -y --no-install-recommends \
    build-essential \
    git \
    python3

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json ./
COPY patches ./patches
COPY apps/control-ui/package.json ./apps/control-ui/package.json
RUN --mount=type=cache,id=panda-pnpm-store,target=/pnpm/store,sharing=locked \
  pnpm install --frozen-lockfile --store-dir /pnpm/store

COPY src ./src
COPY apps/control-ui ./apps/control-ui
RUN --mount=type=cache,id=panda-pnpm-store,target=/pnpm/store,sharing=locked \
  pnpm build \
  && pnpm control:build

FROM node-base AS prod-deps

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches ./patches
RUN --mount=type=cache,id=panda-pnpm-store,target=/pnpm/store,sharing=locked \
  pnpm install --prod --frozen-lockfile --ignore-scripts --filter panda --store-dir /pnpm/store

FROM node-base AS app

RUN --mount=type=cache,id=panda-apt-cache,target=/var/cache/apt,sharing=locked \
  --mount=type=cache,id=panda-apt-lists,target=/var/lib/apt/lists,sharing=locked \
  apt-get -o Acquire::Retries=4 update \
  && apt-get -o Acquire::Retries=4 install -y --no-install-recommends ffmpeg

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/apps/control-ui/dist ./control-ui
COPY docs/agents ./docs/agents
COPY examples/apps ./examples/apps
COPY examples/mcp ./examples/mcp

RUN ln -sf /app/dist/app/cli.js /usr/local/bin/panda \
  && chmod +x /app/dist/app/cli.js

ENV PANDA_CONTROL_UI_DIR=/app/control-ui

EXPOSE 8080 8094

ENTRYPOINT ["panda"]
CMD ["--help"]

FROM node-base AS bash-runner

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist

RUN ln -sf /app/dist/app/cli.js /usr/local/bin/panda-app \
  && chmod +x /app/dist/app/cli.js
RUN mkdir -p /usr/local/lib/panda-agent-command-shim
COPY scripts/agent-command-shim/routes.generated.sh /usr/local/lib/panda-agent-command-shim/routes.generated.sh
COPY scripts/agent-command-shim/panda /usr/local/bin/panda
RUN chmod +x /usr/local/bin/panda

RUN --mount=type=cache,id=panda-apt-cache,target=/var/cache/apt,sharing=locked \
  --mount=type=cache,id=panda-apt-lists,target=/var/lib/apt/lists,sharing=locked \
  set -eux; \
  apt_retry() { \
    attempts=0; \
    until "$@"; do \
      attempts=$((attempts + 1)); \
      if [ "$attempts" -ge 5 ]; then \
        return 1; \
      fi; \
      echo "apt command failed, retrying in 5s ($attempts/5)..." >&2; \
      sleep 5; \
    done; \
  }; \
  mkdir -p /etc/apt/keyrings; \
  curl -fsSL https://pgp.mongodb.com/server-8.0.asc \
    | gpg --dearmor -o /etc/apt/keyrings/mongodb-server-8.0.gpg; \
  echo "deb [ arch=amd64,arm64 signed-by=/etc/apt/keyrings/mongodb-server-8.0.gpg ] https://repo.mongodb.org/apt/ubuntu noble/mongodb-org/8.0 multiverse" \
    > /etc/apt/sources.list.d/mongodb-org-8.0.list; \
  apt_retry apt-get update; \
  apt_retry apt-get install -y --no-install-recommends \
    bc \
    build-essential \
    dnsutils \
    ffmpeg \
    file \
    git \
    jq \
    less \
    libreoffice-nogui \
    mongodb-mongosh \
    netcat-openbsd \
    poppler-utils \
    python3 \
    python-is-python3 \
    python3-pip \
    python3-venv \
    redis-server \
    ripgrep \
    sqlite3 \
    tree \
    unzip \
    wget \
    whois \
    zip

EXPOSE 8080

ENTRYPOINT ["panda-app"]
CMD ["bash-server"]

FROM ubuntu:24.04 AS workspace-runner
ARG UBUNTU_MIRROR

ENV DEBIAN_FRONTEND=noninteractive
ENV SHELL=/bin/bash
ENV TZ=UTC
ENV PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
WORKDIR /workspace

RUN --mount=type=cache,id=panda-apt-cache,target=/var/cache/apt,sharing=locked \
  --mount=type=cache,id=panda-apt-lists,target=/var/lib/apt/lists,sharing=locked \
  set -eux; \
  apt_retry() { \
    attempts=0; \
    until "$@"; do \
      attempts=$((attempts + 1)); \
      if [ "$attempts" -ge 5 ]; then \
        return 1; \
      fi; \
      echo "apt command failed, retrying in 5s ($attempts/5)..." >&2; \
      sleep 5; \
    done; \
  }; \
  rm -f /etc/apt/apt.conf.d/docker-clean; \
  if [ -f /etc/apt/sources.list.d/ubuntu.sources ]; then \
    sed -i "s|http://archive.ubuntu.com/ubuntu|${UBUNTU_MIRROR}|g; s|http://security.ubuntu.com/ubuntu|${UBUNTU_MIRROR}|g" /etc/apt/sources.list.d/ubuntu.sources; \
  elif [ -f /etc/apt/sources.list ]; then \
    sed -i "s|http://archive.ubuntu.com/ubuntu|${UBUNTU_MIRROR}|g; s|http://security.ubuntu.com/ubuntu|${UBUNTU_MIRROR}|g" /etc/apt/sources.list; \
  fi; \
  mkdir -p /etc/apt/keyrings; \
  apt_retry apt-get update; \
  apt_retry apt-get install -y --no-install-recommends \
    bash \
    bc \
    build-essential \
    ca-certificates \
    curl \
    dnsutils \
    ffmpeg \
    file \
    git \
    gnupg \
    jq \
    less \
    libreoffice-nogui \
    netcat-openbsd \
    poppler-utils \
    python3 \
    python-is-python3 \
    python3-pip \
    python3-venv \
    redis-server \
    ripgrep \
    sqlite3 \
    tree \
    unzip \
    wget \
    whois \
    zip; \
  curl -fsSL https://pgp.mongodb.com/server-8.0.asc \
    | gpg --dearmor -o /etc/apt/keyrings/mongodb-server-8.0.gpg; \
  echo "deb [ arch=amd64,arm64 signed-by=/etc/apt/keyrings/mongodb-server-8.0.gpg ] https://repo.mongodb.org/apt/ubuntu noble/mongodb-org/8.0 multiverse" \
    > /etc/apt/sources.list.d/mongodb-org-8.0.list; \
  apt_retry apt-get update; \
  apt_retry apt-get install -y --no-install-recommends mongodb-mongosh

CMD ["sleep", "infinity"]

FROM workspace-runner AS workspace

FROM bash-runner AS runner

FROM mcr.microsoft.com/playwright:v${PLAYWRIGHT_VERSION}-noble AS browser-runner

WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist

RUN ln -sf /app/dist/app/cli.js /usr/local/bin/panda \
  && chmod +x /app/dist/app/cli.js \
  && mkdir -p /home/pwuser/.panda/browser-runner \
  && chown -R pwuser:pwuser /home/pwuser/.panda

USER pwuser

EXPOSE 8080

ENTRYPOINT ["panda"]
CMD ["browser-runner"]

FROM app AS final
