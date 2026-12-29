# Release checks

English | [简体中文](release.zh-CN.md)

<a id="发布检查"></a>

[Documentation](../README.md) · [Versioning](versioning.md) · [Verification](verification.md)

Release from an explicit source revision and a reviewed distribution tree. Public source, npm packages, and prebuilt installers have separate acceptance requirements.

## Release freeze and QA workflow

Every release goes through a dedicated freeze branch before promotion to `main`. Keeping `develop` open avoids blocking work for the next release while QA tests the candidate build.

1. **Freeze on a version branch.** On freeze day (for example, Wednesday for a Thursday release), cut `release/v<X.Y.Z>` from a green `develop` commit. Open a preparation PR into `release/v<X.Y.Z>` to update `PUBLIC_PACKAGE_VERSION` in [release-version.mjs](../../packages/cli/tools/release-version.mjs) and bilingual entries in [release-notes.json](../../packages/desktop/release-notes.json).
2. **Build QA candidates and run full checks.** On `release/v<X.Y.Z>`, run [Release Desktop](../../.github/workflows/release-desktop.yml) with `mode: qa` to publish signed installers and manifests to the private QA repository prerelease `qa-v<X.Y.Z>-<short_sha>` (without uploading public Actions artifacts or modifying public GitHub Releases). In parallel, run [ci](../../.github/workflows/ci.yml) with `browsers: true` for full Web E2E coverage.
3. **Fix release bugs on the freeze branch.** Do not merge new features into `release/v<X.Y.Z>`. Submit bugfix PRs directly to `release/v<X.Y.Z>`, wait for CI to pass, and re-run `Release Desktop` (`mode: qa`) when QA needs a fresh regression build.
4. **Promote to `main` after QA sign-off.** Once QA signs off, open a PR from `release/v<X.Y.Z>` to `main` linking the QA sign-off and CI results, and merge it with **Squash and merge** so `main` keeps one release commit per version. After `ci` passes on `main`, push tag `desktop-v<X.Y.Z>` to build the Draft Release and publish it after final smoke verification.
5. **Back-merge and align `develop`.** Immediately after promoting to `main`, merge `release/v<X.Y.Z>` back into `develop` so every QA bugfix and version update lands in `develop`. Then create a `chore: sync develop with main (#<PR>)` merge commit so `develop` shares a common ancestor with the squash commit on `main`, and delete the published `release/v<X.Y.Z>` branch.

Protect `refs/heads/release/*` with a GitHub Ruleset requiring pull requests, reviewer approval, and no force-pushes so release-branch fixes always pass CI and review.

<a id="源码版本"></a>

## Source revision

- Install locked dependencies in a fresh directory, build CLI/Web/daemon/worker, and run relevant tests and local process acceptance.
- Run bilingual documentation checks, types, lint, generation checks, and repository guards. Record actual failures and untested platforms.
- Check both README editions, supported scope, and examples against the implementation. Release notes should state capabilities, installation method, and compatibility changes.
- Review files and Git references being published. History, attachments, and configuration must contain no private material, credentials, or personal data.
- Preserve LICENSE, NOTICE, dependency provenance, and component notices. Review the dependencies, assets, and binaries actually packaged.

<a id="仓库入口"></a>

## Repository entry points

- The default branch contains the full source, and clone URLs and README instructions work.
- Issues accepts ordinary feedback through bug/request forms. PR creation follows the current Collaborators only policy.
- Invited-developer permissions, main-branch review requirements, and required checks are configured correctly.
- Enable and verify Security → Advisories → Report a vulnerability on the public repository. Keep [SECURITY.md](../../SECURITY.md) accurate about the reporting channel.
- About, topics, documentation links, and version notes point to usable content. Demonstration material comes from real runs.

## Desktop installer assets

Use these fixed asset names on every desktop release so the README's `/releases/latest/download/` links and the desktop auto-updater feed remain valid:

- `Agnes-Harness-macos-arm64.dmg`
- `Agnes-Harness-macos-x64.dmg`
- `Agnes-Harness-windows-x64-setup.exe`
- `SHA256SUMS.txt` containing the SHA-256 checksums for the three installers.
- `desktop-update.json` containing the single-file Ed25519-signed update manifest envelope.

Desktop releases use strict 3-part SemVer tags (`desktop-v<X.Y.Z>`) that must match `PUBLIC_PACKAGE_VERSION` in [release-version.mjs](../../packages/cli/tools/release-version.mjs). Add bilingual user-facing entries to [release-notes.json](../../packages/desktop/release-notes.json) before tagging.

The [Release Desktop](../../.github/workflows/release-desktop.yml) workflow builds all three installers (`macos-15`, `macos-15-intel`, and `windows-latest`), uploads them directly to a Draft Release, generates and self-verifies `desktop-update.json` and `SHA256SUMS.txt` with [release-manifest.mjs](../../packages/desktop/scripts/release-manifest.mjs), and leaves the release in Draft. Download and smoke-test the Draft Release assets before clicking Publish and marking Latest. For the full developer step-by-step runbook, see [Release the desktop app](desktop-release.md).

Signing key management:

- Update manifest signing (`AGH_DESKTOP_UPDATE_SIGNING_KEY`): generate an Ed25519 keypair offline with `node packages/desktop/scripts/release-manifest.mjs --generate-keypair`, commit only the SPKI public key under its `keyId` in [keys.mjs](../../packages/desktop/src/updater/keys.mjs), and store the PKCS#8 private key only in the GitHub repository secret `AGH_DESKTOP_UPDATE_SIGNING_KEY` and an offline maintainer backup.
- Fixed macOS local code signing (`AGH_MACOS_LOCAL_SIGNING_BUNDLE`): generate and pack the four local signing files offline with [mac-local-signing-keys.mjs](../../packages/desktop/scripts/mac-local-signing-keys.mjs), store the single-line base64 JSON bundle in the GitHub repository secret `AGH_MACOS_LOCAL_SIGNING_BUNDLE`, and keep an encrypted offline backup. Reusing one certificate fingerprint across releases preserves macOS Accessibility and Screen Recording permissions across upgrades. It does not remove the first-install Gatekeeper prompt, and migrating later to Apple Developer ID requires one permission re-grant. See [Release the desktop app](desktop-release.md#configure-fixed-macos-local-signing-keys).
- Never commit private keys or signing bundles to the repository.

## Desktop Computer Use checks

Use the [standard packaging commands](../guide/install.md). Preserve the complete runtime on macOS arm64, macOS x64 and Windows x64. Reuse the [macOS signing keys](../../packages/computer-use/README.md#desktop-packaging) and increment the build sequence for each release. Preserve the Desktop signature when creating the disk image. Omit the previous `codesign --force --deep --sign -` step because replacing that identity breaks the Helper's Desktop peer check.

Verify a fresh installation and an upgrade in a clean account. Check plugin activation and the Helper connection in Plugins. Grant Accessibility and Screen Recording to AGH Computer Use on macOS. Use an unlocked interactive desktop on Windows. Approve a test application and verify a read-only operation.

<a id="npm-分发门"></a>

## npm distribution gate

The [release-readiness guard](../../tools/guards/src/release-readiness.test.ts) keeps the following item aligned with the [machine inventory](../../tools/guards/release-readiness-todos.json). This gates npm distribution; the root LICENSE governs source licensing.

- [ ] `packages.private` — Select public packages, assign non-placeholder versions, and remove `private` only from those packages. Tooling packages remain private to package registries.

Follow [How to cut the first npm release](first-npm-release.md), which is still pending. Run `mise exec -- node tools/toolchain/run.mjs release:pack` to generate and audit the host-platform tarball set. Run `mise exec -- node tools/toolchain/run.mjs release:npx-smoke` to publish only to a temporary local registry, install through npx outside the checkout, and check version, doctor, Web health/assets and clean shutdown, recording install size and cold-start time. Run `mise exec -- node tools/toolchain/run.mjs release:external-examples --keep` to verify external author examples against packed public APIs. These TypeScript entrypoints use the pinned tsx runner.

The npm packer fixes the compiled telemetry distribution to `npm`. The tarball audit requires all three runtime bundles and verifies the daemon's compiled channel.

Passing checks establishes only their executed scope. Validate real models, external MCP, platforms, devices, and installers in their own environments.

Bundled plugins and examples must change their package version when shipped content changes. The bundled-version guard compares a pull request base (or the last commit plus local edits); set `AGH_BUNDLED_VERSION_BASE` to a pinned release commit for a wider release audit. Tests and acceptance scripts alone do not change the shipped package.
