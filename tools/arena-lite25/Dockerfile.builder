# Extends AGH's glibc-2.28 native builder image (tools/native/Dockerfile) with Corepack
# (for the pinned pnpm version in packageManager) and CA certificates for `build:local`.
ARG NODE_VERSION
FROM node:${NODE_VERSION}-bullseye AS node
FROM agnes-native-glibc228:${NODE_VERSION}-x64
COPY --from=node /usr/local/lib/node_modules/corepack /usr/local/lib/node_modules/corepack
RUN apt-get -o Acquire::Check-Valid-Until=false update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 CI=1
WORKDIR /work/src
