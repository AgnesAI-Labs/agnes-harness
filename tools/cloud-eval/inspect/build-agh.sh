#!/bin/bash
# Build the AGH standalone runtime (SEA) for Linux inside a Debian 11 Node 24 container on the eval host,
# the way CI's SEA job does. The source is a `git archive` of the commit under test, put in $SRC first:
#   git archive bb4b55ad6 | ssh mbp 'mkdir -p ~/eval-31-inspect/agh-src && tar -x -C ~/eval-31-inspect/agh-src'
# Usage: build-agh.sh arm64|x64   Output: $ROOT/agh-out/agnes-linux-<arch>.tar.gz
set -euo pipefail
export PATH=/Applications/Docker.app/Contents/Resources/bin:$PATH
ARCH=${1:?arm64 or x64}
case "$ARCH" in arm64) PLATFORM=linux/arm64 ;; x64) PLATFORM=linux/amd64 ;; *) echo "bad arch" >&2; exit 2 ;; esac
ROOT="${EVAL31_ROOT:-$HOME/eval-31-inspect}"
SRC=$ROOT/agh-src
OUT=$ROOT/agh-out
mkdir -p "$OUT"
NAME="eval31-agh-build-$ARCH"
docker rm -f "$NAME" >/dev/null 2>&1 || true
docker run --platform "$PLATFORM" --name "$NAME" \
  -e COREPACK_NPM_REGISTRY=https://mirrors.cloud.tencent.com/npm \
  -e npm_config_registry=https://mirrors.cloud.tencent.com/npm/ \
  -e ARCH="$ARCH" \
  -v "$SRC":/src:ro -v "$OUT":/out \
  node:24.20.0-bullseye bash -c '
set -euxo pipefail
cp -a /src /build && cd /build
corepack enable && corepack prepare pnpm@10.34.5 --activate
pnpm install --frozen-lockfile --ignore-scripts
pnpm --filter @agnes/host build:native
pnpm --filter @agnes/system-node build:native
pnpm --filter @agnes/cli build:sea
ls -la packages/cli/dist/sea
tar --exclude="sea-loader-smoke-*" -czf /out/agnes-linux-$ARCH.tar.gz -C packages/cli/dist/sea .
ls -la /out
'
docker rm "$NAME" >/dev/null
echo BUILD-OK
