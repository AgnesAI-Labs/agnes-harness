# #29 Superagent ticket chains: the AGH daemon under test, on Linux.
# Build stage: Debian 11 + Node 24.20.0 (the CI SEA job's base), `build:local` of the source in agh-src.tar.gz.
# Run stage: Debian 12 (git >= 2.32, which Superagent needs), the built runtime, gh, lark-cli, sqlite3, python3.
# Build with ../build-image.sh; nothing secret goes into the image.
FROM node:24.20.0-bullseye AS build
ARG NPM_REGISTRY=https://mirrors.cloud.tencent.com/npm/
ENV npm_config_registry=$NPM_REGISTRY COREPACK_NPM_REGISTRY=https://mirrors.cloud.tencent.com/npm
COPY agh-src.tar.gz /tmp/agh-src.tar.gz
RUN mkdir -p /opt/agh && tar -xzf /tmp/agh-src.tar.gz -C /opt/agh && rm /tmp/agh-src.tar.gz
WORKDIR /opt/agh
RUN git init -q && git add -A && git -c user.name=b -c user.email=b@localhost commit -qm src
RUN corepack enable && corepack prepare pnpm@10.34.5 --activate
RUN pnpm install --frozen-lockfile --ignore-scripts
RUN pnpm --filter @agnes/host build:native && pnpm --filter @agnes/system-node build:native
RUN pnpm --filter @agnes/cli build:local && test -f packages/cli/dist/local/daemon.mjs

FROM python:3.12-slim
ARG GH_VERSION=2.79.0
ARG LARK_CLI_VERSION=1.0.100
ARG NPM_REGISTRY=https://mirrors.cloud.tencent.com/npm/
RUN apt-get update \
  && apt-get install -y --no-install-recommends git sqlite3 procps jq curl ca-certificates tini perl less \
  && rm -rf /var/lib/apt/lists/*
COPY --from=build /usr/local/bin/node /usr/local/bin/node
COPY --from=build /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
  && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
  && node --version && npm --version
RUN arch=$(dpkg --print-architecture) \
  && curl -fsSL "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_${arch}.tar.gz" \
     | tar -xz -C /opt \
  && ln -s "/opt/gh_${GH_VERSION}_linux_${arch}/bin/gh" /usr/local/bin/gh && gh --version
RUN npm install -g --registry "$NPM_REGISTRY" "@larksuite/cli@${LARK_CLI_VERSION}" && (lark-cli --version || true)
# The daemon runs as the unprivileged user sa (Superagent's "dedicated system user"), which owns the runtime as on a
# developer machine; sa-ops/ goes into packages/cli so that it resolves @agnes/sdk and tsx.
RUN useradd -m -u 1000 -s /bin/bash sa && mkdir -p /eval /eval-tools && chown sa /eval
COPY --from=build --chown=1000:1000 /opt/agh /opt/agh
RUN mkdir -p /opt/agh/packages/cli/sa-ops && chown sa /opt/agh/packages/cli/sa-ops
USER sa
ENV LANG=C.UTF-8 GH_NO_UPDATE_NOTIFIER=1 GH_PROMPT_DISABLED=1
WORKDIR /home/sa
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["sleep", "infinity"]
