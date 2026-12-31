# Release the desktop app

English | [简体中文](desktop-release.zh-CN.md)

[Release checks](release.md) · [Versioning](versioning.md) · [Desktop installation](../guide/install.md#desktop)

Merging a release branch into `main` runs the standard [ci](../../.github/workflows/ci.yml) checks and does not build or publish desktop installers. Use this guide to freeze a `release/v<X.Y.Z>` branch, publish signed QA test installers to a private QA repository, promote to `main` after QA sign-off, trigger the Draft Release, publish the update to users, and sync `develop`.

## Prerequisites

Confirm these requirements before you start a release:

- You have permission on `AgnesAI-Labs/agnes-harness` to push tags, run GitHub Actions workflows, and publish GitHub Releases.
- The GitHub repository secret `AGH_DESKTOP_UPDATE_SIGNING_KEY` holds the Ed25519 PKCS#8 private key that signs `desktop-update.json` and matches the SPKI public key for `DEFAULT_KEY_ID` in [keys.mjs](../../packages/desktop/src/updater/keys.mjs).
- Configure macOS signing using one of these repository secrets (both are separate from `AGH_DESKTOP_UPDATE_SIGNING_KEY`):
	- **Recommended (`release` mode)**: `AGH_MACOS_RELEASE_SIGNING_BUNDLE` holds a single-line base64 JSON bundle containing an Apple Developer ID Application `.p12`, its password, leaf certificate PEM, Ed25519 manifest keypair, and Apple Notarization credentials (App Store Connect API key `.p8` or Apple ID app-specific password).
	- **Fallback (`fixed` mode)**: `AGH_MACOS_LOCAL_SIGNING_BUNDLE` holds a single-line base64 JSON bundle of four self-signed local signing files (`code.pem`, `cert.pem`, `manifest.pem`, and `manifest.pub`) for environments without an Apple Developer account.
	- **Priority and fail-closed rule**: `release-desktop.yml` selects `release` > `fixed` > `ephemeral` (`dry-run` mode only). Both `release` and `qa` modes require `AGH_MACOS_RELEASE_SIGNING_BUNDLE` or `AGH_MACOS_LOCAL_SIGNING_BUNDLE`. If `AGH_MACOS_RELEASE_SIGNING_BUNDLE` is set but invalid or expired, `preflight` fails immediately and never downgrades to `fixed` or `ephemeral`.
- For private QA installer delivery (`mode: qa`), configure two repository secrets targeting a dedicated **Private** GitHub repository:
	- `AGH_QA_RELEASE_REPO`: `<owner>/<repo>` slug of the private QA repository. Initialize its default branch with at least one commit so release tags can attach, store it as a repository secret so workflow logs mask the repository name, and keep Immutable Releases disabled on that repository so same-commit reruns and cleanup jobs can overwrite or delete old QA assets.
	- `AGH_QA_RELEASE_TOKEN`: fine-grained personal access token or single-repository GitHub App token scoped strictly to that private repository with `Contents: Read and write` and `Metadata: Read-only` permissions. Grant QA engineers `Read` access on the private QA repository to download test builds.
- For optional Feishu/Lark QA release notifications (`mode: qa`), configure these repository secrets:
	- `AGH_QA_FEISHU_WEBHOOK_URL` (optional): custom Feishu/Lark group bot webhook URL used to post a completion card after a private QA release publishes. Leave unset to skip Feishu notifications without failing the workflow.
	- `AGH_QA_FEISHU_WEBHOOK_SECRET` (optional): signing secret for the custom Feishu/Lark bot. Recommended when `AGH_QA_FEISHU_WEBHOOK_URL` is configured with signature verification enabled.
- For macOS signing bundle packing and encrypted offline backup, install OpenSSL 3 via Homebrew (`brew install openssl@3`); stock macOS `/usr/bin/openssl` is LibreSSL and lacks Ed25519 keygen and `-pbkdf2`.
- For local builds or end-to-end verification, run `mise trust` and `mise install` at the repository root so Node matches `.node-version` and pnpm matches `package.json`.
- For local Windows installer builds, install Inno Setup 6 (`ISCC.exe`) or set `ISCC_PATH`.

## Configure Apple Developer ID release signing (recommended)

Production macOS releases sign `AGH Computer Use.app`, `Agnes Harness.app`, and `Agnes-Harness-macos-<arch>.dmg` with an Apple **Developer ID Application** certificate (`AGH_CU_BUILD=release`), submit the helper, the outer app, and the DMG to Apple Notarization, staple the notarization tickets, and verify Gatekeeper (`spctl`).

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

## Freeze a release branch and prepare the version

Every release freezes on `release/v<X.Y.Z>` so `develop` stays open for the next release. Complete these steps before handing the build to QA:

1. Fetch the latest `develop` and cut `release/v<X.Y.Z>` from a green `develop` commit (for example, `release/v0.1.2`):

```sh
git fetch origin develop
git checkout -b release/v0.1.2 origin/develop
git push -u origin release/v0.1.2
```

2. Open a pull request into `release/v<X.Y.Z>` that updates `PUBLIC_PACKAGE_VERSION` in [release-version.mjs](../../packages/cli/tools/release-version.mjs) to the strict three-part SemVer version (for example, `'0.1.2'`) and adds matching `en` and `zh-CN` entries in [release-notes.json](../../packages/desktop/release-notes.json).
3. Wait for CI to pass and merge the preparation PR into `release/v<X.Y.Z>`.

## Build QA test installers and run a dry-run rehearsal

Manual runs of [release-desktop.yml](../../.github/workflows/release-desktop.yml) select one of three mutually exclusive `mode` values:

- `qa` (default): requires production macOS signing and `AGH_DESKTOP_UPDATE_SIGNING_KEY`, verifies that the repository in `AGH_QA_RELEASE_REPO` is private, uploads all five release assets to a Draft prerelease `qa-v<X.Y.Z>-<short_sha>` in that private repository, and promotes it out of Draft only after every platform build and manifest verification passes. It uploads zero public Actions artifacts and never touches public GitHub Releases.
- `dry-run`: builds all three installers and runs signing and manifest self-verification with zero uploads. When production signing secrets are absent, it allows ephemeral macOS and Ed25519 keys for workflow or fork rehearsals.
- `release`: matches a `desktop-v<X.Y.Z>` tag push, requires `version` to equal `PUBLIC_PACKAGE_VERSION`, and creates or updates the public Draft Release.

Complete these steps on `release/v<X.Y.Z>` to deliver signed candidate installers to QA:

1. Open GitHub **Actions**, select **Release Desktop**, and click **Run workflow**.
2. Choose the `release/v<X.Y.Z>` branch, keep **mode** set to `qa` (or choose `dry-run` for a zero-upload rehearsal), and leave **version** empty to use `PUBLIC_PACKAGE_VERSION`.
3. Also run the **ci** workflow manually on `release/v<X.Y.Z>` with **browsers** enabled to cover full Web E2E checks.
4. Wait for all five desktop jobs to pass: `preflight`, `build-macos-arm64`, `build-macos-x64`, `build-windows-x64`, and `publish-manifest`.
5. Confirm `preflight` verifies that the target QA repository is private, checks that `AGH_DESKTOP_UPDATE_SIGNING_KEY` is configured, and outputs `macos_signing_mode=release` with your expected `teamId` and 40-character SHA-1 fingerprint (or `macos_signing_mode=fixed` when using the self-signed fallback).
6. Confirm `build-macos-arm64`, `build-macos-x64`, and `publish-manifest` verify matching `teamId` and SHA-1 fingerprint parity, and in `release` signing mode verify `codesign`, `stapler validate`, and `spctl` on both `.app` and `.dmg`.
7. Confirm `publish-manifest` succeeds with `--require-builtin-key`, which verifies that `AGH_DESKTOP_UPDATE_SIGNING_KEY` matches the public key committed in [keys.mjs](../../packages/desktop/src/updater/keys.mjs). In `qa` mode, `desktop-update.json` validates the production manifest format and keypair against `desktop-v<X.Y.Z>`. To test the updater UI locally, use the loopback `AGH_DESKTOP_UPDATE_FEED_URL` override in [Manual local update feed overrides](#manual-local-update-feed-overrides).
8. Download all five assets from the private QA repository prerelease `qa-v<X.Y.Z>-<short_sha>` (promoted from Draft to Prerelease only after all five files upload):
	- `Agnes-Harness-macos-arm64.dmg`
	- `Agnes-Harness-macos-x64.dmg`
	- `Agnes-Harness-windows-x64-setup.exe`
	- `SHA256SUMS.txt`
	- `desktop-update.json`
9. Fix any QA-reported bugs through pull requests targeting `release/v<X.Y.Z>`, and re-run **Release Desktop** with **mode** set to `qa` when QA needs updated installers. Rerunning on the same commit resets `qa-v<X.Y.Z>-<short_sha>` to Draft, overwrites assets with `--clobber`, and re-publishes it only after every check passes.

## Promote to `main` after QA sign-off

1. Once QA signs off on `release/v<X.Y.Z>`, open a pull request from `release/v<X.Y.Z>` into `main` referencing the QA sign-off, private QA tag (`qa-v<X.Y.Z>-<short_sha>`), workflow run link, and full CI link.
2. Merge the release PR into `main` using **Squash and merge** so `main` keeps one release commit per version, and wait for the `ci` workflow on `main` to pass.

## Trigger the Draft Release with a tag

The [Release Desktop](../../.github/workflows/release-desktop.yml) workflow creates a real Draft Release only when you push a `desktop-v<X.Y.Z>` tag or manually run the workflow with **mode** set to `release`.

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
	- `preflight` checks strict three-part SemVer, verifies that the tag matches `PUBLIC_PACKAGE_VERSION`, computes a shared monotonic `macos_release_sequence`, validates `AGH_MACOS_RELEASE_SIGNING_BUNDLE` (or falls back to `AGH_MACOS_LOCAL_SIGNING_BUNDLE` only when the release secret is unset), checks that `AGH_DESKTOP_UPDATE_SIGNING_KEY` is configured, rejects tags that already have a published release, and creates a GitHub Draft Release.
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

## Back-merge and sync `develop` after publishing

Complete these cleanup steps immediately after promoting to `main` and publishing the release so QA bugfixes do not regress in the next release and future release PRs stay free of false conflicts:

1. Fetch the latest refs before merging so `origin/main` points to the new squash release commit:

```sh
git fetch origin main develop release/v<X.Y.Z>
```

2. Merge `release/v<X.Y.Z>` back into `develop` (using a normal merge commit) so all QA bugfixes, `PUBLIC_PACKAGE_VERSION`, and `release-notes.json` updates land in `develop`.
3. Check whether `origin/main` has any direct commits absent from `origin/release/v<X.Y.Z>` (`git diff origin/release/v<X.Y.Z>..origin/main`). If the output is empty, align the merge base on `develop` with `git merge -s ours origin/main -m "chore: sync develop with main (#<PR>)"`; if `main` has extra hotfixes, perform a regular `git merge origin/main` instead.
4. Delete the published `release/v<X.Y.Z>` branch (the `desktop-v<X.Y.Z>` tag preserves the exact shipped commit).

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
| Missing or mismatched `AGH_DESKTOP_UPDATE_SIGNING_KEY` | Update the repository secret, run `mode: dry-run` on `main`, and confirm `publish-manifest` passes `--require-builtin-key`. |
| Missing, malformed, or non-private `AGH_QA_RELEASE_REPO` | `preflight` fails closed before building when `mode` is `qa`. Set `AGH_QA_RELEASE_REPO` to `<owner>/<repo>` for a **Private** GitHub repository, verify the repository visibility is Private, and rerun `mode: qa`. |
| Missing, invalid, or expired `AGH_QA_RELEASE_TOKEN` | Issue a fine-grained token or single-repository GitHub App token scoped only to the private QA repository with `Contents: Read and write` and `Metadata: Read-only`, update `AGH_QA_RELEASE_TOKEN`, and rerun `mode: qa`. |
| Invalid or expired `AGH_MACOS_RELEASE_SIGNING_BUNDLE` | `preflight` fails closed and never falls back to `fixed`. Repack a valid Developer ID `.p12`, manifest keypair, and notarization credentials with `mac-release-signing.mjs --pack`, update the secret, and rerun `mode: dry-run` to confirm `macos_signing_mode=release`. |
| Missing, malformed, or expired `AGH_MACOS_LOCAL_SIGNING_BUNDLE` | `preflight` fails before creating a release. Configure `AGH_MACOS_RELEASE_SIGNING_BUNDLE` or repack valid fallback keys with `mac-local-signing-keys.mjs --pack`, update the secret, and rerun `mode: dry-run`. |
| Apple Notarization fails or times out | Inspect the `notarytool` submission ID in the macOS job log, check `xcrun notarytool log <id>` for missing hardened runtime or timestamp issues, confirm App Store Connect API key or Apple ID credentials are still active, and rerun the workflow. |
| macOS signing certificate expires in fewer than 90 days | `preflight` prints a warning without blocking the release. Renew the Developer ID Application certificate (or local certificate) and repack the secret before the expiry date. |
| macOS `arm64` and `x64` signing Team ID or fingerprint mismatch | Confirm the macOS signing secret was not modified during the run, inspect both macOS verification logs, and rerun the workflow. |
| macOS updater falls back to manual install | Expected when running from `/Volumes/`, macOS AppTranslocation, or a read-only folder. Move `Agnes Harness.app` to a writable directory such as `/Applications` and retry. |
