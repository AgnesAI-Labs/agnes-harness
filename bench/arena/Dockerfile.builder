# The glibc 2.28 image of tools/native with Corepack, for the pinned pnpm, and Git, for the build's commit.
ARG NODE_VERSION
FROM node:${NODE_VERSION}-bullseye AS node
FROM agnes-native-glibc228:${NODE_VERSION}-x64
COPY --from=node /usr/local/lib/node_modules/corepack /usr/local/lib/node_modules/corepack
RUN apt-get -o Acquire::Check-Valid-Until=false update \
    && apt-get install -y --no-install-recommends ca-certificates git \
    && rm -rf /var/lib/apt/lists/*
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 CI=1
WORKDIR /work/src
