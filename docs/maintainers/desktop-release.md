# Release the desktop app

English | [简体中文](desktop-release.zh-CN.md)

[Release checks](release.md) · [Versioning](versioning.md) · [Desktop installation](../guide/install.md#desktop)

Merging `develop` into `main` runs the standard [ci](../../.github/workflows/ci.yml) checks and does not build or publish desktop installers. Use this guide to prepare a desktop version, trigger the cloud build, smoke-test the Draft Release, and publish the update to users.

## Prerequisites

Confirm these requirements before you start a release:

- You have permission on `AgnesAI-Labs/agnes-harness` to push tags, run GitHub Actions workflows, and publish GitHub Releases.
- The GitHub repository secret `AGH_DESKTOP_UPDATE_SIGNING_KEY` holds the Ed25519 PKCS#8 private key that signs `desktop-update.json` and matches the SPKI public key for `DEFAULT_KEY_ID` in [keys.mjs](../../packages/desktop/src/updater/keys.mjs).
- Configure macOS signing using one of these repository secrets (both are separate from `AGH_DESKTOP_UPDATE_SIGNING_KEY`):
	- **Recommended (`release` mode)**: `AGH_MACOS_RELEASE_SIGNING_BUNDLE` holds a single-line base64 JSON bundle containing an Apple Developer ID Application `.p12`, its password, leaf certificate PEM, Ed25519 manifest keypair, and Apple Notarization credentials (App Store Connect API key `.p8` or Apple ID app-specific password).
	- **Fallback (`fixed` mode)**: `AGH_MACOS_LOCAL_SIGNING_BUNDLE` holds a single-line base64 JSON bundle of four self-signed local signing files (`code.pem`, `cert.pem`, `manifest.pem`, and `manifest.pub`) for environments without an Apple Developer account.
	- **Priority and fail-closed rule**: `release-desktop.yml` selects `release` > `fixed` > `ephemeral` (dry-run only). If `AGH_MACOS_RELEASE_SIGNING_BUNDLE` is set but invalid or expired, `preflight` fails immediately and never downgrades to `fixed` or `ephemeral`.
- For macOS signing bundle packing and encrypted offline backup, install OpenSSL 3 via Homebrew (`brew install openssl@3`); stock macOS `/usr/bin/openssl` is LibreSSL and lacks Ed25519 keygen and `-pbkdf2`.
- For local builds or end-to-end verification, run `mise trust` and `mise install` at the repository root so Node matches `.node-version` and pnpm matches `package.json`.
- For local Windows installer builds, install Inno Setup 6 (`ISCC.exe`) or set `ISCC_PATH`.

## Configure Apple Developer ID release signing (recommended)

Production macOS releases sign `AGH Computer Use.app`, `Agnes Harness.app`, and `Agnes-Harness-macos-<arch>.dmg` with an Apple **Developer ID Application** certificate (`AGH_CU_BUILD=release`), submit both the helper, the outer app, and the DMG to Apple Notarization, staple the notarization tickets, and verify Gatekeeper (`spctl`).

This eliminates the first-install macOS Gatekeeper warning and preserves Accessibility and Screen Recording permissions across automatic updates. Existing users upgrading from an earlier self-signed build grant Accessibility and Screen Recording one time on the transition release.

Complete this one-time setup on a trusted macOS machine outside the repository:

1. Obtain a **Developer ID Application** certificate from the Apple Developer portal, install it in Keychain Access, and export the certificate with its private key to an external `.p12` file (for example, `$HOME/.local/share/agnes-apple-release-v1/dev-id.p12`). Write the `.p12` password to a mode `0600` file outside the repository.
2. Prepare Apple Notarization credentials using either method:
	- **App Store Connect API Key (recommended)**: create an API key in App Store Connect, download the `.p8` file to a mode `0600` path outside the repository, and record its **Key ID** and **Issuer ID** (UUID).
	- **Apple ID app-specific password**: generate an app-specific password at `account.apple.com` and write it to a mode `0600` file outside the repository.
3. Generate the Ed25519 manifest keypair (`manifest.pem` and `manifest.pub`) in a private directory outside the repository:

```sh
node packages/desktop/scripts/mac-release-signing.mjs --generate-manifest-key \
	--out-dir "$HOME/.local/share/agnes-apple-release-v1"
```

4. Pack all inputs into a single-line base64 JSON bundle file outside the repository (mode `0600`) and record the printed `teamId`, `fingerprint`, and `validTo`.

With an App Store Connect API Key (recommended):

```sh
node packages/desktop/scripts/mac-release-signing.mjs --pack \
	--p12 "$HOME/.local/share/agnes-apple-release-v1/dev-id.p12" \
	--p12-password-file "$HOME/.local/share/agnes-apple-release-v1/p12.pass" \
	--manifest-dir "$HOME/.local/share/agnes-apple-release-v1" \
	--notary-key-file "$HOME/.local/share/agnes-apple-release-v1/AuthKey.p8" \
	--notary-key-id "<KEY_ID>" \
	--notary-issuer-id "<ISSUER_UUID>" \
	--out-file "$HOME/.local/share/agnes-apple-release-v1.b64"
```

Or with an Apple ID and app-specific password:

```sh
node packages/desktop/scripts/mac-release-signing.mjs --pack \
	--p12 "$HOME/.local/share/agnes-apple-release-v1/dev-id.p12" \
	--p12-password-file "$HOME/.local/share/agnes-apple-release-v1/p12.pass" \
	--manifest-dir "$HOME/.local/share/agnes-apple-release-v1" \
	--apple-id "<APPLE_ID_EMAIL>" \
	--apple-password-file "$HOME/.local/share/agnes-apple-release-v1/apple.pass" \
	--out-file "$HOME/.local/share/agnes-apple-release-v1.b64"
```

5. Upload the bundle as a repository administrator to `AGH_MACOS_RELEASE_SIGNING_BUNDLE`, then remove the temporary plaintext bundle file:

```sh
gh secret set AGH_MACOS_RELEASE_SIGNING_BUNDLE --repo AgnesAI-Labs/agnes-harness < "$HOME/.local/share/agnes-apple-release-v1.b64"
rm -f "$HOME/.local/share/agnes-apple-release-v1.b64"
```

6. Create an encrypted offline backup of the signing directory with OpenSSL 3 and store the archive, Team ID, and SHA-1 fingerprint in the maintainer vault:

```sh
COPYFILE_DISABLE=1 tar -C "$HOME/.local/share" -cf - agnes-apple-release-v1 | \
	"$(brew --prefix openssl@3)/bin/openssl" enc -aes-256-cbc -pbkdf2 -salt -out "$HOME/.local/share/agnes-apple-release-v1.tar.enc"
```

Never commit `.p12`, `.p8`, `.pem`, password files, `.b64` bundles, or `.tar.enc` backups to the repository.

## Configure fixed macOS local signing keys

When `AGH_MACOS_RELEASE_SIGNING_BUNDLE` is not configured, cloud desktop releases fall back to `AGH_MACOS_LOCAL_SIGNING_BUNDLE` and reuse one 5-year self-signed certificate across `arm64`, `x64`, and future versions. Reusing the same certificate leaf SHA-1 fingerprint preserves macOS Accessibility and Screen Recording permissions across automatic updates, but does not remove the first-install macOS Gatekeeper prompt.

Complete this one-time setup on a trusted macOS machine outside the repository:

1. Generate the four signing files in a private directory outside the repository and record the printed SHA-1 fingerprint and expiry date:

```sh
node packages/desktop/scripts/mac-local-signing-keys.mjs --generate \
	--out-dir "$HOME/.local/share/agnes-release-signing-v1"
```

2. Pack the four files into a single-line base64 JSON bundle file outside the repository (created with mode `0600`):

```sh
node packages/desktop/scripts/mac-local-signing-keys.mjs --pack \
	--dir "$HOME/.local/share/agnes-release-signing-v1" \
	--out-file "$HOME/.local/share/agnes-release-signing-v1.b64"
```

3. Upload the bundle as a repository administrator to `AGH_MACOS_LOCAL_SIGNING_BUNDLE`, then remove the temporary plaintext bundle file:

```sh
gh secret set AGH_MACOS_LOCAL_SIGNING_BUNDLE --repo AgnesAI-Labs/agnes-harness < "$HOME/.local/share/agnes-release-signing-v1.b64"
rm -f "$HOME/.local/share/agnes-release-signing-v1.b64"
```

4. Create an encrypted offline backup of the four signing files with OpenSSL 3 and store the archive and SHA-1 fingerprint in the maintainer vault:

```sh
COPYFILE_DISABLE=1 tar -C "$HOME/.local/share" -cf - agnes-release-signing-v1 | \
	"$(brew --prefix openssl@3)/bin/openssl" enc -aes-256-cbc -pbkdf2 -salt -out "$HOME/.local/share/agnes-release-signing-v1.tar.enc"
```

Never commit signing keys, `.b64` bundles, or `.tar.enc` backups to the repository.

## Prepare the version on `main`

For the initial `0.1.1` release, [release-version.mjs](../../packages/cli/tools/release-version.mjs) and [release-notes.json](../../packages/desktop/release-notes.json) already contain `0.1.1`. For every subsequent release, complete these steps before tagging:

1. Set `PUBLIC_PACKAGE_VERSION` in [release-version.mjs](../../packages/cli/tools/release-version.mjs) to the new strict three-part SemVer version (for example, `'0.1.2'`).
2. Add matching `en` and `zh-CN` user-facing bullet lists under that exact version key in [release-notes.json](../../packages/desktop/release-notes.json).
3. Run the documentation and desktop verification commands locally, open a pull request to `develop`, and wait for CI to pass.
4. Merge `develop` into `main` and wait for the `ci` workflow on `main` to pass.

## Run a dry-run rehearsal

Run a dry run before your first tag or after any change to [release-desktop.yml](../../.github/workflows/release-desktop.yml) or the packaging scripts. A dry run builds all three installers and validates signing and notarization without creating or modifying a GitHub Release.

1. Open GitHub **Actions**, select **Release Desktop**, and click **Run workflow**.
2. Choose the `main` branch, keep **dry_run** set to `true`, and leave **version** empty to use `PUBLIC_PACKAGE_VERSION`.
3. Wait for all five jobs to pass: `preflight`, `build-macos-arm64`, `build-macos-x64`, `build-windows-x64`, and `publish-manifest`.
4. Confirm `preflight` outputs `macos_signing_mode=release` with your expected `teamId` and 40-character SHA-1 fingerprint (or `macos_signing_mode=fixed` when using the self-signed fallback).
5. Confirm `build-macos-arm64`, `build-macos-x64`, and `publish-manifest` verify matching `teamId` and SHA-1 fingerprint parity, and in `release` mode verify `codesign`, `stapler validate`, and `spctl` on both `.app` and `.dmg`.
6. Confirm `publish-manifest` succeeds with `--require-builtin-key`, which verifies that `AGH_DESKTOP_UPDATE_SIGNING_KEY` matches the public key committed in [keys.mjs](../../packages/desktop/src/updater/keys.mjs).

## Trigger the Draft Release with a tag

The [Release Desktop](../../.github/workflows/release-desktop.yml) workflow creates a real Draft Release only when you push a `desktop-v<X.Y.Z>` tag or manually run the workflow with **dry_run** set to `false`.

1. Fetch the latest `main` commit and confirm `PUBLIC_PACKAGE_VERSION` equals the version you plan to tag:

```sh
git fetch origin main
git checkout origin/main
node -e "import('./packages/cli/tools/release-version.mjs').then(m => console.log(m.PUBLIC_PACKAGE_VERSION))"
```

2. Create and push the matching tag (replace `0.1.1` with the target version):

```sh
git tag desktop-v0.1.1
git push origin desktop-v0.1.1
```

3. Monitor the **Release Desktop** run in GitHub **Actions**. The workflow performs these steps automatically:
	- `preflight` checks strict three-part SemVer, verifies that the tag matches `PUBLIC_PACKAGE_VERSION`, computes a shared monotonic `macos_release_sequence`, validates `AGH_MACOS_RELEASE_SIGNING_BUNDLE` (or falls back to `AGH_MACOS_LOCAL_SIGNING_BUNDLE` only when the release secret is unset), rejects tags that already have a published release, and creates a GitHub Draft Release.
	- `build-macos-arm64` (`macos-15`), `build-macos-x64` (`macos-15-intel`), and `build-windows-x64` (`windows-latest`) build native helpers, package the desktop app, build the platform installers, and upload them to the Draft Release. In `release` mode, both macOS jobs restore credentials to `$RUNNER_TEMP/agh-release-signing`, run [package-release-cu.sh](../../packages/desktop/scripts/package-release-cu.sh) inside an isolated temporary keychain to sign and notarize the helper, desktop app, and DMG, verify both `.app` and `.dmg` with [mac-release-signing.mjs](../../packages/desktop/scripts/mac-release-signing.mjs), and remove the temporary key directory on exit.
	- `publish-manifest` verifies that both macOS jobs produced matching Team ID and SHA-1 fingerprint values, signs and self-verifies `desktop-update.json` and `SHA256SUMS.txt` using `AGH_DESKTOP_UPDATE_SIGNING_KEY`, and uploads both files to the Draft Release.

## Smoke-test and publish the release

The workflow leaves the release in Draft so end users do not receive unverified packages.

1. Open the Draft Release on GitHub **Releases** and confirm all five fixed assets are present:
	- `Agnes-Harness-macos-arm64.dmg`
	- `Agnes-Harness-macos-x64.dmg`
	- `Agnes-Harness-windows-x64-setup.exe`
	- `SHA256SUMS.txt`
	- `desktop-update.json`
2. Download the installer for each available test machine and verify a fresh launch, the version and short commit in **Settings** and **Diagnostics**, and the [Desktop Computer Use checks](release.md#desktop-computer-use-checks).
3. On the Draft Release page, review the release notes, select **Set as the latest release**, and click **Publish release**.

Once published as Latest, desktop clients running `0.1.1` or newer check `https://github.com/AgnesAI-Labs/agnes-harness/releases/latest/download/desktop-update.json` 15 seconds after startup and every 6 hours. Each client verifies the Ed25519 signature, downloads the matching platform installer in the background, verifies its SHA-256 checksum, and shows an install prompt in the sidebar. Users on `0.1.0` do not have the updater and must install `0.1.1` manually once.

## Build and test installers locally

Run every repository command through `mise exec -- node tools/toolchain/run.mjs` from the repository root.

### macOS bundle and DMG

Build the desktop bundle and DMG for your Mac architecture (`arm64` or `x64`):

```sh
mise exec -- node tools/toolchain/run.mjs install --frozen-lockfile --ignore-scripts
mise exec -- node tools/toolchain/run.mjs --filter @agnes/host build:native
mise exec -- node tools/toolchain/run.mjs --filter @agnes/system-node build:native
mise exec -- node tools/toolchain/run.mjs --filter @agnes/cli build:local --distribution desktop --version 0.1.1
mise exec -- node tools/toolchain/run.mjs --filter @agnes/desktop package
mise exec -- node packages/desktop/scripts/installer-macos.mjs --arch arm64
```

The installer script writes the DMG to `packages/desktop/dist/installers/Agnes-Harness-macos-<arch>.dmg`.

### Windows bundle and Inno Setup installer

Run these commands in PowerShell on Windows:

```pwsh
mise exec -- node tools/toolchain/run.mjs install --frozen-lockfile --ignore-scripts
./.github/scripts/prepare-windows-native.ps1 -CacheRoot "$env:TEMP/agnes-node-headers"
mise exec -- node tools/toolchain/run.mjs --filter @agnes/host build:native
mise exec -- node tools/toolchain/run.mjs --filter @agnes/system-node build:native
mise exec -- node tools/toolchain/run.mjs --filter @agnes/cli build:local --distribution desktop --version 0.1.1
mise exec -- node tools/toolchain/run.mjs --filter @agnes/desktop package
mise exec -- node packages/desktop/scripts/installer-windows.mjs --version 0.1.1
```

The installer script writes `packages/desktop/dist/installers/Agnes-Harness-windows-x64-setup.exe`.

### Automated macOS update verification

Run the real macOS end-to-end updater test to build `0.1.1` and `0.1.2` in an isolated temporary directory and test tampered-DMG rejection, Ed25519 manifest verification, busy-task blocking, AppTranslocation fallback, and atomic `.app` replacement:

```sh
mise exec -- node packages/desktop/scripts/test-update-e2e.mjs
```

### Manual local update feed overrides

To test the updater UI against a local loopback server without touching GitHub Releases, launch the packaged binary with these environment variables:

| Variable | Purpose |
| --- | --- |
| `AGH_DESKTOP_UPDATE_FEED_URL` | Exact `http://127.0.0.1:<port>/desktop-update.json` URL. Non-loopback overrides are rejected. |
| `AGH_DESKTOP_UPDATE_PUBLIC_KEY` | Temporary Ed25519 SPKI PEM or raw 32-byte base64 public key matching the local test feed. |
| `AGH_DESKTOP_USER_DATA` | Absolute path to an isolated temporary data directory. |
| `AGH_DESKTOP_PORT` | Free local port between `1024` and `65535` to avoid colliding with a running desktop instance. |

## Rotate the Ed25519 signing key

Follow a two-release overlap so existing desktop clients trust the new key before you switch signing to it:

1. Generate a new keypair offline with a distinct key identifier:

```sh
node packages/desktop/scripts/release-manifest.mjs --generate-keypair --key-id agh-desktop-ed25519-2026-02
```

2. Add the new SPKI public key to `DESKTOP_UPDATE_PUBLIC_KEYS` in [keys.mjs](../../packages/desktop/src/updater/keys.mjs) while keeping the old key entry and `DEFAULT_KEY_ID` unchanged.
3. Ship one desktop release signed with the old key so clients receive the updated key map.
4. Update `DEFAULT_KEY_ID` in [keys.mjs](../../packages/desktop/src/updater/keys.mjs) to the new key identifier, replace the GitHub repository secret `AGH_DESKTOP_UPDATE_SIGNING_KEY` with the new PKCS#8 private key, and keep the old private key in your offline backup until the rollout finishes. Never commit a private key to the repository.

## Troubleshoot release failures

| Symptom | Fix |
| --- | --- |
| Tag version does not match `PUBLIC_PACKAGE_VERSION` | Update `PUBLIC_PACKAGE_VERSION` in [release-version.mjs](../../packages/cli/tools/release-version.mjs) on `main`, or delete the mistaken tag and push a matching tag. |
| Release is already published | `preflight` refuses to overwrite a live GitHub Release. Bump `PUBLIC_PACKAGE_VERSION` to the next patch version and push a new tag. |
| Missing or mismatched `AGH_DESKTOP_UPDATE_SIGNING_KEY` | Update the repository secret, run a dry run on `main`, and confirm `publish-manifest` passes `--require-builtin-key`. |
| Invalid or expired `AGH_MACOS_RELEASE_SIGNING_BUNDLE` | `preflight` fails closed and never falls back to `fixed`. Repack a valid Developer ID `.p12`, manifest keypair, and notarization credentials with `mac-release-signing.mjs --pack`, update the secret, and rerun a dry run to confirm `macos_signing_mode=release`. |
| Missing, malformed, or expired `AGH_MACOS_LOCAL_SIGNING_BUNDLE` | `preflight` fails before creating a Draft Release. Configure `AGH_MACOS_RELEASE_SIGNING_BUNDLE` or repack valid fallback keys with `mac-local-signing-keys.mjs --pack`, update the secret, and rerun a dry run. |
| Apple Notarization fails or times out | Inspect the `notarytool` submission ID in the macOS job log, check `xcrun notarytool log <id>` for missing hardened runtime or timestamp issues, confirm App Store Connect API key or Apple ID credentials are still active, and rerun the workflow. |
| macOS signing certificate expires in fewer than 90 days | `preflight` prints a warning without blocking the release. Renew the Developer ID Application certificate (or local certificate) and repack the secret before the expiry date. |
| macOS `arm64` and `x64` signing Team ID or fingerprint mismatch | Confirm the macOS signing secret was not modified during the run, inspect both macOS verification logs, and rerun the workflow. |
| macOS updater falls back to manual install | Expected when running from `/Volumes/`, macOS AppTranslocation, or a read-only folder. Move `Agnes Harness.app` to a writable directory such as `/Applications` and retry. |
