#!/bin/bash
# Build the AGH linux standalone runtime (SEA) for the WorkBuddy task containers, the way CI's SEA job does,
# inside a Debian 11 Node 24 container on the eval host. On an Apple-silicon host the container (and so the
# runtime) is linux-arm64, the same architecture Docker builds the WorkBuddy task images for there; pass
# PLATFORM=linux/amd64 for an x64 runtime.
# Usage: build-agh.sh <source dir> <out dir>    (source dir = `git archive <commit>` of agnes-harness)
# Output: <out dir>/agnes-linux.tar.gz and <out dir>/agnes-linux.tar.gz.sha256
set -euo pipefail
export PATH=/usr/local/bin:/Applications/Docker.app/Contents/Resources/bin:$PATH
SRC=$(cd "$1" && pwd)
OUT=$(mkdir -p "$2" && cd "$2" && pwd)
PLATFORM="${PLATFORM:-linux/arm64}"
NAME="agh-build-h2eval"
docker rm -f $NAME >/dev/null 2>&1 || true
docker run --platform "$PLATFORM" --name $NAME \
  -e COREPACK_NPM_REGISTRY=https://mirrors.cloud.tencent.com/npm \
  -e npm_config_registry=https://mirrors.cloud.tencent.com/npm/ \
  -v "$SRC":/src:ro -v "$OUT":/out \
  node:24.20.0-bullseye bash -c '
set -euxo pipefail
cp -a /src /build && cd /build
git init -q && git add -A && git -c user.name=b -c user.email=b@localhost commit -qm src
corepack enable && corepack prepare pnpm@10.34.5 --activate
pnpm install --frozen-lockfile --ignore-scripts
pnpm --filter @agnes/host build:native
pnpm --filter @agnes/system-node build:native
pnpm --filter @agnes/cli build:sea
tar --exclude="sea-loader-smoke-*" -czf /out/agnes-linux.tar.gz -C packages/cli/dist/sea .
ls -la /out packages/cli/dist/sea
'
docker rm $NAME >/dev/null
(cd "$OUT" && shasum -a 256 agnes-linux.tar.gz > agnes-linux.tar.gz.sha256 && cat agnes-linux.tar.gz.sha256)
echo BUILD-OK
