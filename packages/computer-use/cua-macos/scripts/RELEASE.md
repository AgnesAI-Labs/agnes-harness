# Signed AGH Computer Use builds for macOS

For the self-signed GitHub Actions pipeline see [Desktop packaging](../../README.md#desktop-installers). The steps below cover the separate Apple Developer ID channel.

Use a clean, isolated macOS runner for each architecture. The following release steps
write build outputs. Both stage and Desktop packaging submit software to Apple.
Only run those steps in an authorized signing job. They do not publish the output.

## Runner inputs

Supply these through protected build configuration outside the checkout. Never put
credentials, keys or keychain exports into the bundle or pass them as CLI arguments.

| Build variable | Required value |
| --- | --- |
| `AGH_CU_TEAM_ID` | Pinned 10-character Apple team |
| `AGH_CU_RELEASE_SEQUENCE` | Positive decimal integer of up to nine digits, no leading zeroes. Allocate a strictly increasing value for each release, including rollbacks. Also used as CFBundleVersion. |
| `AGH_CU_PUBLIC_KEY` | Absolute path to the pinned release-1 Ed25519 SPKI public key in canonical PEM with LF endings |
| `AGH_CU_DEVELOPER_ID` | Full Developer ID Application identity for that team in the existing signing keychain |
| `AGH_CU_NOTARY_PROFILE` | Existing notarytool keychain profile name |
| `AGH_CU_MANIFEST_SIGNER` | Absolute executable path. The signer receives key ID release-1 as its only argument and exact UTF-8 manifest bytes on stdin. Return exactly 64 raw Ed25519 signature bytes on stdout. |
| `AGH_CU_DESKTOP_SIGNER` | Absolute executable path for Desktop only. Receives the staged app path and full identity. Sign the nested code inside out and then the app in place with reviewed Electron and Node entitlements, hardened runtime and secure timestamps. |

The first three values are sufficient for verify and CLI assembly. Pin the public
key independently of the downloaded artifacts. Key rotation or revocation requires
updating trusted builds. The signer controls the private key. No keychain setup or
credential import is performed by these scripts.

## Build on the target Mac

Run from the repository root with the pinned toolchain. Stop at any failure.

```sh
set -e
node tools/toolchain/run.mjs --filter @agnes/cua-macos build:native --configuration release
node tools/toolchain/run.mjs --filter @agnes/cua-macos stage --configuration release
node tools/toolchain/run.mjs --filter @agnes/cua-macos verify --configuration release
AGH_CU_BUILD=release node tools/toolchain/run.mjs --filter @agnes/cli build:local --distribution desktop
AGH_CU_BUILD=release node tools/toolchain/run.mjs --filter @agnes/desktop package
```

SwiftPM uses a private scratch directory and `-Xswiftc -DAGH_RELEASE`. Raw builds
are unsigned intermediates. Stage sets the helper ID to `ai.agnes.computer-use`,
signs the app, waits for accepted notarization, staples and verifies it, then
creates the ZIP and detached signature. See Apple's [code signing requirements](https://developer.apple.com/documentation/technotes/tn3127-inside-code-signing-requirements)
and [notarization guide](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution).

The signed set in `dist/native/darwin-<arch>/release/staged` contains exactly
`helper.zip`, `manifest.json` and `manifest.sig`. Schema 1 binds the helper build
`<provider-version>+release`, protocol 2, contract hash, release sequence, team,
bundle identity, capability set `macos-ax-v1`, sizes and archive SHA-256. Verification
checks the Host archive policy before extraction and checks the extracted app again.

CLI assembly embeds the verified bytes and trust pins in the CLI and worker. It
copies the same three files to `native/agh-cu/darwin-<arch>` and records channel,
helperBuild, teamId, keyId, releaseSequence and manifestSha256 in the macCua field
of desktop-runtime.json. Desktop verifies the runtime before and after copying
and after external signing. The outer app must also pass notarization and Gatekeeper.

`AGH_CU_BUILD` is build-only. Default off excludes the helper. Debug is confined to
local workspace dev builds. The legacy `--with-mac-cua` flag selects debug and
cannot override explicit off or release. Debug has a separate bundle ID ending in
`.debug`, an ephemeral key and mac-development-runtime.json. This procedure covers
local CLI and Desktop assembly. SEA, npm, installation, TCC and upgrade acceptance
require separate checks.

## Local debug builds

A local debug build with a pinned signing certificate declares `macos-ax-v1`.
The CLI pins its certificate fingerprint and build sequence. The installer verifies
the manifest, archive, signer and registered owner. The launcher verifies the same
signer and executable digest again before starting the broker. Desktop approval,
device permissions and the single-use operation permit still apply.

Ad hoc builds declare `diagnostics-v1` and cannot open an execution lease.
Leave all three debug variables unset for ad hoc signing. Rebuilding can change
the identity macOS uses for Accessibility and Screen Recording. Reuse the same
verified build for ordinary testing. To test upgrades, configure the same inputs
for build, stage, verify and CLI assembly on the build runner.

| Debug variable | Value |
| --- | --- |
| `AGH_CU_DEBUG_IDENTITY` | Full 40-hex SHA-1 fingerprint of an existing code signing certificate. Its private key must be available to codesign. |
| `AGH_CU_DEBUG_KEYCHAIN` | Optional absolute path to the signing keychain, including one outside the search list. |
| `AGH_CU_DEBUG_SEQUENCE` | Positive integer up to nine digits, default 1. Increase it for every changed build, including a rebuild of an older version for rollback. |

The keychain and sequence require an explicit identity. Invalid inputs or
signing failures stop the build. Only the debug bundle ID and pinned leaf
certificate are accepted for this mode. No trust settings or keychain search
lists are changed. Release jobs ignore the debug variables.

Use an isolated install scope. An existing ad hoc copy must be removed with
its matching build before switching to a signed build. A signed debug scope
retains its identity and sequence after uninstall. If the signer changes,
use the original certificate or a separate scope. After each switch check both
permissions again in System Settings and in the plugin. A successful signature
check does not establish whether macOS retained either permission.
