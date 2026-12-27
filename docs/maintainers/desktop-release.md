# Release the desktop app

English | [简体中文](desktop-release.zh-CN.md)

[Release checks](release.md) · [Versioning](versioning.md) · [Desktop installation](../guide/install.md#desktop)

Merging `develop` into `main` runs the standard [ci](../../.github/workflows/ci.yml) checks and does not build or publish desktop installers. Use this guide to prepare a desktop version, trigger the cloud build, smoke-test the Draft Release, and publish the update to users.

## Prerequisites

Confirm these requirements before you start a release:

- You have permission on `AgnesAI-Labs/agnes-harness` to push tags, run GitHub Actions workflows, and publish GitHub Releases.
- The GitHub repository secret `AGH_DESKTOP_UPDATE_SIGNING_KEY` holds the Ed25519 PKCS#8 private key that matches the SPKI public key for `DEFAULT_KEY_ID` in [keys.mjs](../../packages/desktop/src/updater/keys.mjs).
- For local builds or end-to-end verification, run `mise trust` and `mise install` at the repository root so Node matches `.node-version` and pnpm matches `package.json`.
- For local Windows installer builds, install Inno Setup 6 (`ISCC.exe`) or set `ISCC_PATH`.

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
4. Confirm `publish-manifest` succeeds with `--require-builtin-key`, which verifies that `AGH_DESKTOP_UPDATE_SIGNING_KEY` matches the public key committed in [keys.mjs](../../packages/desktop/src/updater/keys.mjs).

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
	- `preflight` checks strict three-part SemVer, verifies that the tag matches `PUBLIC_PACKAGE_VERSION`, rejects tags that already have a published release, and creates a GitHub Draft Release.
	- `build-macos-arm64` (`macos-15`), `build-macos-x64` (`macos-15-intel`), and `build-windows-x64` (`windows-latest`) build native helpers, package the desktop app, build the platform installers, and upload them to the Draft Release.
	- `publish-manifest` signs and self-verifies `desktop-update.json` and `SHA256SUMS.txt` using `AGH_DESKTOP_UPDATE_SIGNING_KEY` and uploads both files to the Draft Release.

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
| macOS updater falls back to manual install | Expected when running from `/Volumes/`, macOS AppTranslocation, or a read-only folder. Move `Agnes Harness.app` to a writable directory such as `/Applications` and retry. |
