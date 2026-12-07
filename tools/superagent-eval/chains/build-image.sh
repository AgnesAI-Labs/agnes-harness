#!/bin/bash
# Builds the Linux image for the 12 ticket chains (image/Dockerfile) on the Docker host.
# Usage: build-image.sh <agh-src.tar.gz> [image tag]
#   agh-src.tar.gz = `git archive --format=tar.gz -o agh-src.tar.gz <commit>` of agnes-harness (arm A: bb4b55ad6)
# On an Apple-silicon host the image is linux/arm64; on an x64 Linux host it is linux/amd64 (the host's own).
set -euo pipefail
export PATH=/usr/local/bin:/Applications/Docker.app/Contents/Resources/bin:$PATH
SRC=${1:?usage: build-image.sh <agh-src.tar.gz> [tag]}
TAG=${2:-sa-chains:arm-a}
HERE=$(cd "$(dirname "$0")" && pwd)
CTX=$(mktemp -d)
trap 'rm -rf "$CTX"' EXIT
cp "$SRC" "$CTX/agh-src.tar.gz"
cp "$HERE/image/Dockerfile" "$CTX/"
# The default buildx builder on some hosts is a docker-container driver that hangs; use the plain docker driver of the
# current context (its builder has the context's name).
BUILDX_BUILDER="$(docker context show)" docker build --progress=plain -t "$TAG" "$CTX"
docker image inspect "$TAG" --format '{{.Id}} {{.Architecture}} {{.Size}}'
echo BUILD-OK
