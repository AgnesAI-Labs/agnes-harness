#!/usr/bin/env bash
# Build AGH for linux/x64 (glibc >= 2.28) directly from this checkout inside Docker.
# Output: tools/arena-lite25/out/agh-linux-x64.tar.gz (packages/cli/dist/local + Node runtime).
# Incremental pnpm store and node_modules are cached in Docker volume `fh-agh-build`.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$HERE/../.." && pwd)"
NODE_VERSION="$(tr -d '[:space:]' < "$REPO_ROOT/.node-version")"
PLATFORM="linux/amd64"

STAGE_SRC="$(mktemp -d)"
trap 'rm -rf "$STAGE_SRC"' EXIT

if git -C "$REPO_ROOT" rev-parse --verify HEAD >/dev/null 2>&1; then
  git -C "$REPO_ROOT" archive HEAD | tar -x -C "$STAGE_SRC"
else
  tar --exclude=node_modules --exclude=.git --exclude=dist -cf - -C "$REPO_ROOT" . | tar -x -C "$STAGE_SRC"
fi

docker build --platform "$PLATFORM" --build-arg "NODE_VERSION=$NODE_VERSION" \
  -t "agnes-native-glibc228:$NODE_VERSION-x64" "$STAGE_SRC/tools/native"

docker build --platform "$PLATFORM" --build-arg "NODE_VERSION=$NODE_VERSION" \
  -t "fh-agh-builder:$NODE_VERSION" -f "$HERE/Dockerfile.builder" "$HERE"

mkdir -p "$HERE/out"

docker run --rm --platform "$PLATFORM" \
  -e "AGNES_NATIVE_BUILDER=glibc228" \
  -e "npm_config_store_dir=/work/pnpm-store" \
  -v "$STAGE_SRC:/export:ro" \
  -v "fh-agh-build:/work" \
  -v "$HERE/out:/out" \
  "fh-agh-builder:$NODE_VERSION" bash -euo pipefail -c '
    mkdir -p /work/src && cd /work/src
    find . -mindepth 1 -maxdepth 1 ! -name node_modules -exec rm -rf {} +
    cp -a /export/. .
    node tools/toolchain/run.mjs install --frozen-lockfile
    node tools/toolchain/run.mjs --filter @agnes/cli build:local
    rm -rf /work/stage && mkdir -p /work/stage/agh/runtime
    cp -a packages/cli/dist/local/. /work/stage/agh/
    cp /usr/local/bin/node /work/stage/agh/runtime/node
    /work/stage/agh/runtime/node /work/stage/agh/agnes.mjs --version
    tar -czf /out/agh-linux-x64.tar.gz -C /work/stage agh
    ls -lh /out/agh-linux-x64.tar.gz
  '

echo "Built artifact: $HERE/out/agh-linux-x64.tar.gz"
