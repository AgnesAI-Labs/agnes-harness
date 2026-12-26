#!/bin/bash
# Run from the repository root. Keep the signing directory outside the checkout.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../../.."
root=$(pwd -P)
if command -v brew >/dev/null && [[ -x "$(brew --prefix openssl@3)/bin/openssl" ]]; then
  export PATH="$(brew --prefix openssl@3)/bin:$PATH"
fi
keys=${AGH_CU_LOCAL_KEYS:?Set AGH_CU_LOCAL_KEYS to a private absolute path outside the checkout}
[[ $(uname -s) == Darwin && "$keys" == /* && ! -L "$keys" ]] || exit 1
mkdir -p "$keys"
keys=$(cd "$keys" && pwd -P)
[[ "$keys/" != "$root/"* && -O "$keys" && $(stat -f %Lp "$keys") == 700 ]] || exit 1
export AGH_CU_PUBLIC_KEY="$keys/manifest.pub"
export AGH_CU_LOCAL_MANIFEST_KEY="$keys/manifest.pem"
if [[ ! -e "$keys/code.pem" ]]; then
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
run() (umask 022; node tools/toolchain/run.mjs "$@")
work=$(mktemp -d)
work=$(cd "$work" && pwd -P)
export AGH_CU_LOCAL_KEYCHAIN="$work/sign.keychain-db"
previous=()
cleanup() {
  if [[ -n "${previous[0]:-}" ]]; then
    security list-keychains -d user -s "${previous[@]}" || true
  fi
  security delete-keychain "$AGH_CU_LOCAL_KEYCHAIN" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
# On hosted macOS the user search list may exclude newly created keychains.
if [[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted ]]; then
  while IFS= read -r path; do
    [[ -n "$path" ]] && previous+=("$path")
  done < <(security list-keychains -d user | sed -E 's/^[[:space:]]*"//;s/"$//')
  [[ -n "${previous[0]:-}" ]]
fi
password=$(openssl rand -hex 24)
openssl pkcs12 -export -legacy -inkey "$keys/code.pem" -in "$keys/cert.pem" -out "$work/code.p12" -passout "pass:$password"
security create-keychain -p "$password" "$AGH_CU_LOCAL_KEYCHAIN"
if [[ -n "${previous[0]:-}" ]]; then
  security list-keychains -d user -s "$AGH_CU_LOCAL_KEYCHAIN" "${previous[@]}"
fi
security set-keychain-settings -lut 7200 "$AGH_CU_LOCAL_KEYCHAIN"
security unlock-keychain -p "$password" "$AGH_CU_LOCAL_KEYCHAIN"
security import "$work/code.p12" -k "$AGH_CU_LOCAL_KEYCHAIN" -P "$password" -T /usr/bin/codesign
security set-key-partition-list -S apple-tool:,apple: -s -k "$password" "$AGH_CU_LOCAL_KEYCHAIN" >/dev/null
unset password
security find-identity -p codesigning "$AGH_CU_LOCAL_KEYCHAIN" | grep -F "$fingerprint" >/dev/null
if [[ -n "${previous[0]:-}" ]]; then
  # Check private-key access before spending time on the Swift build.
  echo "int main(void) { return 0; }" | /usr/bin/clang -x c - -o "$work/probe"
  codesign --force --sign "$fingerprint" --timestamp=none "$work/probe"
fi
run --filter @agnes/cua-macos build:native --configuration local
run --filter @agnes/cua-macos stage --configuration local
run --filter @agnes/cua-macos verify --configuration local
args=(--distribution desktop --output-dir "${AGH_CU_DESKTOP_RUNTIME:?}")
if [[ -n "${AGH_CU_DESKTOP_VERSION:-}" ]]; then args+=(--version "$AGH_CU_DESKTOP_VERSION"); fi
run --filter @agnes/cli build:local "${args[@]}"
umask 022
node packages/desktop/scripts/package.mjs
