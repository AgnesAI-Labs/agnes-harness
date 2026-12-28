#!/bin/bash
set -euo pipefail
umask 077
cd "$(dirname "$0")/../../.."
root=$(pwd -P)

if command -v brew >/dev/null && [[ -x "$(brew --prefix openssl@3)/bin/openssl" ]]; then
  export PATH="$(brew --prefix openssl@3)/bin:$PATH"
fi

keys=${AGH_CU_RELEASE_KEYS:?Set AGH_CU_RELEASE_KEYS to a private absolute path outside the checkout}
release_sequence=${AGH_CU_RELEASE_SEQUENCE:?Set AGH_CU_RELEASE_SEQUENCE to a strictly increasing build number}
desktop_version=${AGH_CU_DESKTOP_VERSION:?Set AGH_CU_DESKTOP_VERSION}
release_arch=${AGH_RELEASE_ARCH:?Set AGH_RELEASE_ARCH to arm64 or x64}

[[ "$release_arch" == arm64 || "$release_arch" == x64 ]] || {
  echo "Unsupported AGH_RELEASE_ARCH '${release_arch}'. Expected arm64 or x64." >&2
  exit 1
}
[[ $(uname -s) == Darwin && "$keys" == /* && ! -L "$keys" && -d "$keys" ]] || {
  echo "AGH_CU_RELEASE_KEYS must be an existing non-symlink absolute directory on macOS." >&2
  exit 1
}
keys=$(cd "$keys" && pwd -P)
[[ "$keys/" != "$root/"* && -O "$keys" && $(stat -f %Lp "$keys") == 700 ]] || {
  echo "AGH_CU_RELEASE_KEYS must be outside the repo, owned by current user, and mode 0700." >&2
  exit 1
}

for req_file in code.p12 p12.pass cert.pem manifest.pem manifest.pub metadata.json; do
  [[ -f "$keys/$req_file" && ! -L "$keys/$req_file" ]] || {
    echo "Missing required release signing file: ${req_file}" >&2
    exit 1
  }
done

read_meta() {
  node -e "const m = JSON.parse(require('node:fs').readFileSync(process.argv[1], 'utf8')); const v = m[process.argv[2]]; process.stdout.write(typeof v === 'string' ? v : '');" "$keys/metadata.json" "$1"
}

IDENTITY=$(read_meta identity)
TEAM_ID=$(read_meta teamId)
FINGERPRINT=$(read_meta fingerprint)
NOTARY_MODE=$(read_meta notaryMode)
NOTARY_KEY_ID=$(read_meta notaryKeyId)
NOTARY_ISSUER_ID=$(read_meta notaryIssuerId)
APPLE_ID=$(read_meta appleId)

[[ -n "$IDENTITY" && -n "$TEAM_ID" && -n "$FINGERPRINT" && -n "$NOTARY_MODE" ]] || {
  echo "Incomplete metadata.json in AGH_CU_RELEASE_KEYS." >&2
  exit 1
}

IFS= read -r P12_PASS < "$keys/p12.pass" || true
[[ -n "$P12_PASS" ]] || {
  echo "Empty p12.pass in AGH_CU_RELEASE_KEYS." >&2
  exit 1
}

work=$(mktemp -d)
work=$(cd "$work" && pwd -P)
KEYCHAIN="$work/release-sign.keychain-db"
PROFILE="agh-release-notary-$$"

previous_list=()
while IFS= read -r path; do
  [[ -n "$path" ]] && previous_list+=("$path")
done < <(security list-keychains -d user | sed -E 's/^[[:space:]]*"//;s/"$//')
previous_default=$(security default-keychain -d user | sed -E 's/^[[:space:]]*"//;s/"$//' || true)

cleanup() {
  if [[ -n "${previous_default:-}" ]]; then
    security default-keychain -d user -s "$previous_default" >/dev/null 2>&1 || true
  fi
  if [[ -n "${previous_list[0]:-}" ]]; then
    security list-keychains -d user -s "${previous_list[@]}" >/dev/null 2>&1 || true
  fi
  security delete-keychain "$KEYCHAIN" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

KC_PASS=$(openssl rand -hex 24)
security create-keychain -p "$KC_PASS" "$KEYCHAIN"
if [[ -n "${previous_list[0]:-}" ]]; then
  security list-keychains -d user -s "$KEYCHAIN" "${previous_list[@]}"
else
  security list-keychains -d user -s "$KEYCHAIN"
fi
security default-keychain -d user -s "$KEYCHAIN"
security set-keychain-settings -lut 7200 "$KEYCHAIN"
security unlock-keychain -p "$KC_PASS" "$KEYCHAIN"
security import "$keys/code.p12" -k "$KEYCHAIN" -P "$P12_PASS" -T /usr/bin/codesign -T /usr/bin/security
unset P12_PASS
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$KC_PASS" "$KEYCHAIN" >/dev/null
unset KC_PASS

identities=$(security find-identity -v -p codesigning "$KEYCHAIN")
if ! printf '%s\n' "$identities" | grep -Fq "$FINGERPRINT"; then
  g2_cer="$work/DeveloperIDG2CA.cer"
  g2_sha256="f16cd3c54c7f83cea4bf1a3e6a0819c8aaa8e4a1528fd144715f350643d2df3a"
  /usr/bin/curl -fsSL "https://www.apple.com/certificateauthority/DeveloperIDG2CA.cer" -o "$g2_cer"
  actual_g2_sha256=$(/usr/bin/shasum -a 256 "$g2_cer" | awk '{print $1}')
  if [[ "$actual_g2_sha256" != "$g2_sha256" ]]; then
    echo "Downloaded DeveloperIDG2CA.cer SHA-256 mismatch: expected=${g2_sha256} actual=${actual_g2_sha256}." >&2
    exit 1
  fi
  security import "$g2_cer" -k "$KEYCHAIN" -T /usr/bin/codesign
  identities=$(security find-identity -v -p codesigning "$KEYCHAIN")
fi
if ! printf '%s\n' "$identities" | grep -Fq "$FINGERPRINT" || ! printf '%s\n' "$identities" | grep -Fq "$IDENTITY"; then
  echo "Expected valid Developer ID identity '${IDENTITY}' (${FINGERPRINT}) not found in temporary keychain:" >&2
  printf '%s\n' "$identities" >&2
  exit 1
fi

if [[ "$NOTARY_MODE" == "api-key" ]]; then
  [[ -f "$keys/notary-key.p8" && ! -L "$keys/notary-key.p8" && -n "$NOTARY_KEY_ID" && -n "$NOTARY_ISSUER_ID" ]] || {
    echo "Missing api-key notarization credentials in AGH_CU_RELEASE_KEYS." >&2
    exit 1
  }
  /usr/bin/xcrun notarytool store-credentials "$PROFILE" \
    --key "$keys/notary-key.p8" \
    --key-id "$NOTARY_KEY_ID" \
    --issuer "$NOTARY_ISSUER_ID" \
    --keychain "$KEYCHAIN" \
    --validate
elif [[ "$NOTARY_MODE" == "apple-id" ]]; then
  [[ -f "$keys/notary-password.txt" && ! -L "$keys/notary-password.txt" && -n "$APPLE_ID" ]] || {
    echo "Missing apple-id notarization credentials in AGH_CU_RELEASE_KEYS." >&2
    exit 1
  }
  IFS= read -r APPLE_PASS < "$keys/notary-password.txt" || true
  [[ -n "$APPLE_PASS" ]] || {
    echo "Empty notary-password.txt in AGH_CU_RELEASE_KEYS." >&2
    exit 1
  }
  /usr/bin/xcrun notarytool store-credentials "$PROFILE" \
    --apple-id "$APPLE_ID" \
    --password "$APPLE_PASS" \
    --team-id "$TEAM_ID" \
    --keychain "$KEYCHAIN" \
    --validate
  unset APPLE_PASS
else
  echo "Unsupported notaryMode '${NOTARY_MODE}'." >&2
  exit 1
fi

echo "int main(void) { return 0; }" | /usr/bin/clang -x c - -o "$work/probe"
/usr/bin/codesign --force --sign "$IDENTITY" --timestamp --options runtime "$work/probe"
/usr/bin/codesign --verify --strict "$work/probe"
/usr/bin/xcrun notarytool history --keychain-profile "$PROFILE" --output-format json >/dev/null

export AGH_CU_BUILD=release
export AGH_CU_TEAM_ID="$TEAM_ID"
export AGH_CU_RELEASE_SEQUENCE="$release_sequence"
export AGH_CU_PUBLIC_KEY="$keys/manifest.pub"
export AGH_CU_RELEASE_MANIFEST_KEY="$keys/manifest.pem"
export AGH_CU_DEVELOPER_ID="$IDENTITY"
export AGH_CU_NOTARY_PROFILE="$PROFILE"
export AGH_CU_MANIFEST_SIGNER="$root/packages/desktop/scripts/mac-release-manifest-signer.mjs"
export AGH_CU_DESKTOP_SIGNER="$root/packages/desktop/scripts/mac-desktop-signer.mjs"
export AGH_CU_DESKTOP_RUNTIME="$work/runtime"

run() (umask 022; node tools/toolchain/run.mjs "$@")

run --filter @agnes/cua-macos build:native --configuration release
run --filter @agnes/cua-macos stage --configuration release
run --filter @agnes/cua-macos verify --configuration release
run --filter @agnes/cli build:local --distribution desktop --output-dir "$AGH_CU_DESKTOP_RUNTIME" --version "$desktop_version"
run --filter @agnes/desktop package

installer_meta=$(
  umask 022
  node packages/desktop/scripts/installer-macos.mjs \
    --arch "$release_arch" \
    --sign-identity "$IDENTITY" \
    --notary-profile "$PROFILE" \
    --team-id "$TEAM_ID" \
    --json
)
if [[ -n "${AGH_RELEASE_INSTALLER_META_OUT:-}" ]]; then
  (umask 022; printf '%s\n' "$installer_meta" > "$AGH_RELEASE_INSTALLER_META_OUT")
else
  printf '%s\n' "$installer_meta"
fi
