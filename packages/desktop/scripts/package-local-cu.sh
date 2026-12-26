#!/bin/bash
# Run from the repository root. Keep the signing directory outside the checkout.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../../.."
root=$(pwd -P)
keys=${AGH_CU_LOCAL_KEYS:?Set AGH_CU_LOCAL_KEYS to a private absolute path outside the checkout}
[[ $(uname -s) == Darwin && "$keys" == /* && ! -L "$keys" ]] || exit 1
mkdir -p "$keys"
keys=$(cd "$keys" && pwd -P)
[[ "$keys/" != "$root/"* && -O "$keys" && $(stat -f %Lp "$keys") == 700 ]] || exit 1
export AGH_CU_PUBLIC_KEY="$keys/manifest.pub"
export AGH_CU_LOCAL_MANIFEST_KEY="$keys/manifest.pem"
if [[ ! -e "$keys/code.pem" ]]; then
  [[ "${GITHUB_ACTIONS:-}" != true || "${AGH_CU_EPHEMERAL:-}" == true ]] || exit 1
  [[ ! -e "$keys/cert.pem" && ! -e "$AGH_CU_LOCAL_MANIFEST_KEY" && ! -e "$AGH_CU_PUBLIC_KEY" ]] || exit 1
  openssl req -new -newkey rsa:3072 -nodes -x509 -days 1825 -subj '/CN=Agnes Harness Local Desktop' \
    -addext 'basicConstraints=critical,CA:false' -addext 'keyUsage=critical,digitalSignature' \
    -addext 'extendedKeyUsage=critical,codeSigning' -keyout "$keys/code.pem" -out "$keys/cert.pem"
  openssl genpkey -algorithm ED25519 -out "$AGH_CU_LOCAL_MANIFEST_KEY"
  openssl pkey -in "$AGH_CU_LOCAL_MANIFEST_KEY" -pubout -out "$AGH_CU_PUBLIC_KEY"
fi
fingerprint=$(openssl x509 -in "$keys/cert.pem" -noout -fingerprint -sha1 | cut -d= -f2 | tr -d :)
export AGH_CU_LOCAL_IDENTITY="$fingerprint"
export AGH_CU_BUILD=local
: "${AGH_CU_RELEASE_SEQUENCE:?Set a strictly increasing build number}"
run() (
  umask 022
  if [[ "${GITHUB_ACTIONS:-}" == true ]]; then
    node tools/toolchain/run.mjs "$@"
  else
    mise exec -- node tools/toolchain/run.mjs "$@"
  fi
)
case ${1:-build} in
  build) run --filter @agnes/cua-macos build:native --configuration local ;;
  restage|repack) ;;
  *) exit 1 ;;
esac
work=$(mktemp -d)
export AGH_CU_LOCAL_KEYCHAIN="$work/sign.keychain-db"
trap 'security delete-keychain "$AGH_CU_LOCAL_KEYCHAIN" >/dev/null 2>&1 || true; rm -rf "$work"' EXIT
password=$(openssl rand -hex 24)
openssl pkcs12 -export -legacy -inkey "$keys/code.pem" -in "$keys/cert.pem" -out "$work/code.p12" -passout "pass:$password"
security create-keychain -p "$password" "$AGH_CU_LOCAL_KEYCHAIN"
security unlock-keychain -p "$password" "$AGH_CU_LOCAL_KEYCHAIN"
security import "$work/code.p12" -k "$AGH_CU_LOCAL_KEYCHAIN" -P "$password" -T /usr/bin/codesign
security set-key-partition-list -S apple-tool:,apple: -s -k "$password" "$AGH_CU_LOCAL_KEYCHAIN" >/dev/null
unset password
if [[ ${1:-build} != repack ]]; then
  run --filter @agnes/cua-macos stage --configuration local
  run --filter @agnes/cua-macos verify --configuration local
  run --filter @agnes/cli build:local --distribution desktop
fi
run --filter @agnes/desktop package
