#!/bin/bash
# Package the verified application without modifying its nested signatures.
set -euo pipefail
cd "$(dirname "$0")/../dist"
arch=$(uname -m)
if [[ "$arch" == x86_64 ]]; then arch=x64; fi
bundle="bundles/Agnes Harness-darwin-$arch/Agnes Harness.app"
name="Agnes-Harness-CU-macos-$arch.dmg"
runtime=Contents/Resources/runtime
payload=bundled-plugins/computer-use/native/agh-cu/darwin-$arch
work=$(mktemp -d)
cleanup() {
  if [[ -e "$work/mount/Agnes Harness.app" ]]; then
    hdiutil detach "$work/mount" || return
  fi
  rm -rf "$work"
}
trap cleanup EXIT
codesign --verify --deep --strict "$bundle"
metadata="$bundle/$runtime/desktop-runtime.json"
[[ $(plutil -extract macCua.channel raw -o - "$metadata") == local ]]
mkdir "$work/image" "$work/mount"
ditto "$bundle" "$work/image/Agnes Harness.app"
ln -s /Applications "$work/image/Applications"
hdiutil create -volname "Agnes Harness" -srcfolder "$work/image" -fs HFS+ -format UDZO "$work/$name"
hdiutil verify "$work/$name"
hdiutil attach -readonly -nobrowse -mountpoint "$work/mount" "$work/$name"
app="$work/mount/Agnes Harness.app"
codesign --verify --deep --strict "$app"
for path in desktop-runtime.json bundled-plugins/computer-use/index.mjs native/bin/darwin-$arch/agh-cua-animator "$payload"/{helper.zip,manifest.json,manifest.sig}; do
  cmp "$bundle/$runtime/$path" "$app/$runtime/$path"
done
if [[ "${GITHUB_ACTIONS:-}" == true ]]; then
  ditto "$app" "$RUNNER_TEMP/Agnes Harness.app"
  codesign --verify --deep --strict "$RUNNER_TEMP/Agnes Harness.app"
fi
hdiutil detach "$work/mount"
mv "$work/$name" "$name"
shasum -a 256 "$name" > "$name.sha256"
cat "$name.sha256"
