# Release the desktop app

English | [简体中文](desktop-release.zh-CN.md)

[Release checks](release.md) · [Versioning](versioning.md) · [Desktop installation](../guide/install.md#desktop)

Merging `develop` into `main` runs the standard [ci](../../.github/workflows/ci.yml) checks and does not build or publish desktop installers. Use this guide to prepare a desktop version, trigger the cloud build, smoke-test the Draft Release, and publish the update to users.

## Prerequisites

Confirm these requirements before you start a release:

- You have permission on `AgnesAI-Labs/agnes-harness` to push tags, run GitHub Actions workflows, and publish GitHub Releases.
- The GitHub repository secret `AGH_DESKTOP_UPDATE_SIGNING_KEY` holds the Ed25519 PKCS#8 private key that signs `desktop-update.json` and matches the SPKI public key for `DEFAULT_KEY_ID` in [keys.mjs](../../packages/desktop/src/updater/keys.mjs).
- The GitHub repository secret `AGH_MACOS_LOCAL_SIGNING_BUNDLE` holds the single-line base64 JSON bundle of the four fixed macOS local signing files (`code.pem`, `cert.pem`, `manifest.pem`, and `manifest.pub`) used to sign `Agnes Harness.app` and `AGH Computer Use.app`. This secret is separate from `AGH_DESKTOP_UPDATE_SIGNING_KEY`.
- For macOS fixed signing key generation and encrypted backup, install OpenSSL 3 via Homebrew (`brew install openssl@3`); stock macOS `/usr/bin/openssl` is LibreSSL and lacks Ed25519 keygen and `-pbkdf2`.
- For local builds or end-to-end verification, run `mise trust` and `mise install` at the repository root so Node matches `.node-version` and pnpm matches `package.json`.
- For local Windows installer builds, install Inno Setup 6 (`ISCC.exe`) or set `ISCC_PATH`.

## Configure fixed macOS local signing keys

Cloud desktop releases reuse one 5-year self-signed certificate across `arm64`, `x64`, and future versions. Reusing the same certificate leaf SHA-1 fingerprint preserves macOS Accessibility and Screen Recording permissions across automatic updates.

This setup does not remove the first-install macOS Gatekeeper prompt for unsigned or self-signed applications. If the project later switches to an Apple Developer ID certificate and notarization, existing macOS users will grant Accessibility and Screen Recording one time on that transition release.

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

Run a dry run before your first tag or after any change to [release-desktop.yml](../../.github/workflows/release-desktop.yml) or the packaging scripts. A dry run builds all three installers and validates signing without creating or modifying a GitHub Release.

1. Open GitHub **Actions**, select **Release Desktop**, and click **Run workflow**.
2. Choose the `main` branch, keep **dry_run** set to `true`, and leave **version** empty to use `PUBLIC_PACKAGE_VERSION`.
3. Wait for all five jobs to pass: `preflight`, `build-macos-arm64`, `build-macos-x64`, `build-windows-x64`, and `publish-manifest`.
4. Confirm `preflight` outputs `macos_signing_mode=fixed` with your expected 40-character SHA-1 fingerprint, and confirm `build-macos-arm64`, `build-macos-x64`, and `publish-manifest` verify that same fingerprint.
5. Confirm `publish-manifest` succeeds with `--require-builtin-key`, which verifies that `AGH_DESKTOP_UPDATE_SIGNING_KEY` matches the public key committed in [keys.mjs](../../packages/desktop/src/updater/keys.mjs).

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
	- `preflight` checks strict three-part SemVer, verifies that the tag matches `PUBLIC_PACKAGE_VERSION`, validates `AGH_MACOS_LOCAL_SIGNING_BUNDLE` (failing before creating a Draft Release if the secret is missing, invalid, or expired), rejects tags that already have a published release, and creates a GitHub Draft Release.
	- `build-macos-arm64` (`macos-15`), `build-macos-x64` (`macos-15-intel`), and `build-windows-x64` (`windows-latest`) build native helpers, package the desktop app, build the platform installers, and upload them to the Draft Release. Both macOS jobs restore the fixed signing keys into `$RUNNER_TEMP/agh-desktop-signing`, verify the signed `.app` bundle fingerprint with [mac-local-signing-keys.mjs](../../packages/desktop/scripts/mac-local-signing-keys.mjs), and remove the temporary key directory on exit.
	- `publish-manifest` verifies that both macOS jobs produced the expected fixed SHA-1 fingerprint, signs and self-verifies `desktop-update.json` and `SHA256SUMS.txt` using `AGH_DESKTOP_UPDATE_SIGNING_KEY`, and uploads both files to the Draft Release.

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
| Missing, malformed, or expired `AGH_MACOS_LOCAL_SIGNING_BUNDLE` | `preflight` fails before creating a Draft Release. Repack valid signing files with `mac-local-signing-keys.mjs --pack` (or generate a new key set if expired), update the repository secret, and confirm a dry run reports `macos_signing_mode=fixed`. |
| macOS signing certificate expires in fewer than 90 days | `preflight` prints a warning without blocking the release. Schedule a certificate replacement or Apple Developer ID migration before the expiry date. |
| macOS `arm64` and `x64` signing fingerprint mismatch | Confirm `AGH_MACOS_LOCAL_SIGNING_BUNDLE` was not modified during the run, inspect both macOS verification logs, and rerun the workflow. |
| macOS updater falls back to manual install | Expected when running from `/Volumes/`, macOS AppTranslocation, or a read-only folder. Move `Agnes Harness.app` to a writable directory such as `/Applications` and retry. |
