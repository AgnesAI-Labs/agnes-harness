#!/bin/bash
# Build the AGH linux-x64 standalone runtime the way CI's "SEA (linux-x64)" job does,
# inside an x86 Debian 11 Node 24 container on this Mac. Output: ~/tb-pk/agh-out/agnes-linux-x64.tar.gz
set -euo pipefail
export PATH=/usr/local/bin:/Applications/Docker.app/Contents/Resources/bin:$PATH
SRC=$HOME/tb-pk/agh-src-RSI
OUT=$HOME/tb-pk/agh-out-RSI
REPO=$HOME/Documents/02-Work/kiwi/agens-harness-b
COMMIT=$(git -C "$REPO" rev-parse "${1:-863a9b82d}^{commit}")

rm -rf "$SRC" && mkdir -p "$SRC" "$OUT"
git -C "$REPO" archive "$COMMIT" | tar -x -C "$SRC"
git -C "$SRC" init -q && git -C "$SRC" config gc.auto 0
git -C "$SRC" add -A
git -C "$SRC" -c gc.auto=0 -c user.name=tb-pk -c user.email=tb-pk@localhost commit -qm "source at $COMMIT"
echo "source: $COMMIT ($(git -C "$REPO" log -1 --format='%s' "$COMMIT"))"

docker rm -f agh-build-RSI >/dev/null 2>&1 || true
docker run --platform linux/amd64 --name agh-build-RSI \
  -e COREPACK_NPM_REGISTRY=https://mirrors.cloud.tencent.com/npm \
  -e npm_config_registry=https://mirrors.cloud.tencent.com/npm/ \
  -v "$SRC":/src:ro -v "$OUT":/out \
  node:24.20.0-bullseye bash -c '
set -euxo pipefail
cp -a /src /build && cd /build
corepack enable && corepack prepare pnpm@10.34.5 --activate
pnpm --version
pnpm install --frozen-lockfile --ignore-scripts
pnpm --filter @agnes/host build:native
pnpm --filter @agnes/system-node build:native
pnpm --filter @agnes/cli build:sea
tar --exclude="sea-loader-smoke-*" -czf /out/agnes-linux-x64.tar.gz -C packages/cli/dist/sea .
ls -la /out
'
echo BUILD-OK
