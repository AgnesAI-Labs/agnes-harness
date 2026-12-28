#!/usr/bin/env bash
# Builds the commit that is checked out here for linux/x64 (glibc 2.28 or later), in Docker.
# Result: bench/arena/out/agh-linux-x64.tar.gz, with the CLI, a Node runtime and this folder's tools.
# Packages and node_modules are cached in the Docker volume `agh-bench-build`.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(git -C "$HERE" rev-parse --show-toplevel)"
COMMIT="$(git -C "$REPO" rev-parse HEAD)"
NODE_VERSION="$(tr -d '[:space:]' <"$REPO/.node-version")"
PLATFORM=linux/amd64

[ -z "$(git -C "$REPO" status --porcelain)" ] || echo "build.sh: uncommitted changes are not part of the build" >&2

SOURCE="$(mktemp -d)"
trap 'rm -rf "$SOURCE"' EXIT
# A checkout, not an archive: the build takes its commit from Git, and every log names it.
git init -q "$SOURCE"
git -C "$SOURCE" fetch -q --depth 1 "$REPO" "$COMMIT"
git -C "$SOURCE" checkout -q --detach FETCH_HEAD
[ "$(git -C "$SOURCE" rev-parse HEAD)" = "$COMMIT" ]

# Both images are named by the Node version and stay; with them a build needs no registry. To make them
# again, remove them with `docker image rm`.
NATIVE="agnes-native-glibc228:$NODE_VERSION-x64"
BUILDER="agh-bench-builder:$NODE_VERSION"
have() { docker image inspect "$1" >/dev/null 2>&1; }
have "$BUILDER" || have "$NATIVE" ||
  docker build --platform "$PLATFORM" --build-arg "NODE_VERSION=$NODE_VERSION" -t "$NATIVE" "$SOURCE/tools/native"
have "$BUILDER" ||
  docker build --platform "$PLATFORM" --build-arg "NODE_VERSION=$NODE_VERSION" -t "$BUILDER" \
    -f "$HERE/Dockerfile.builder" "$HERE"

mkdir -p "$HERE/out"
docker run --rm --platform "$PLATFORM" \
  -e AGNES_NATIVE_BUILDER=glibc228 -e npm_config_store_dir=/work/pnpm-store -e "COMMIT=$COMMIT" \
  -v "$SOURCE:/export:ro" -v agh-bench-build:/work -v "$HERE/out:/out" \
  "$BUILDER" bash -euo pipefail -c '
    git config --global --add safe.directory "*"
    mkdir -p /work/src && cd /work/src
    find . -mindepth 1 -maxdepth 1 ! -name node_modules -exec rm -rf {} +
    cp -a /export/. .
    [ "$(git rev-parse HEAD)" = "$COMMIT" ]
    node tools/toolchain/run.mjs install --frozen-lockfile
    node tools/toolchain/run.mjs --filter @agnes/cli build:local
    rm -rf /work/stage && mkdir -p /work/stage/agh/runtime
    cp -a packages/cli/dist/local/. /work/stage/agh/
    cp /usr/local/bin/node /work/stage/agh/runtime/node
    cp -a bench /work/stage/agh/bench
    /work/stage/agh/runtime/node /work/stage/agh/agnes.mjs --version
    tar -czf /out/agh-linux-x64.tar.gz -C /work/stage agh
  '
echo "built $COMMIT: $HERE/out/agh-linux-x64.tar.gz"
