# Native Computer Use development

On macOS, Desktop builds with the native helper enable the bundled
`@agnes/computer-use` plugin by default. An explicit disable survives restarts.
Open **Plugins → Installed → Computer Use** and manually grant Accessibility and
Screen Recording to AGH Computer Use.app.
Both checks must pass. Desktop authenticates its helper automatically. Review the
app card in chat. Choose app or step mode and revoke session or persistent
permissions in settings. Discovery needs no app decision. Pass a current discovery reference to `getApp` as `selector`. Opening an app still requires authorization.
An app grant covers ordinary opening, single-window reads and ordinary
`typeText` and textual `setValue` edits. Both modes require exact text from the
current direct input or a complete visible draft from this turn. Step mode
previews each edit for approval. Pasting, closing a window and creating
an independent instance each require one confirmation in either mode.
Dedicated checks for sensitive actions still apply. Only the separate terminal diagnostics use manual pairing.

Desktop saves persistent grants only for verified app identities. It uses
`desktop-access-v4.bin` (AES-256-GCM) and a separate random key in
`desktop-access-v4.key` under the Desktop harness directory. Both files are
owner-only on macOS and inherit the user profile's ACL on Windows. Protect
both files. A process with access to the key and write access to the grants
can forge approvals. Missing keys and damaged records fail closed.
Desktop leaves old `desktop-access-v3.bin` files untouched to avoid accessing
the system key store. Confirm each previously remembered app once after upgrading.
Existing OS permissions are independent of these grants.

The macOS debug helper also supports isolated AppKit tests. Enabling the plugin does not grant access to applications, enable system input or authorize screenshots. New local development
profiles start with no desktop access. The builtin driver, tool factory and management RPCs have been removed. Existing profiles keep their restrictions. Historical records remain readable under their original access and retention rules. Legacy approvals never authorize native actions.

For a local terminal session, see [macOS 安装、权限引导与操作](cua-macos/README.md).
The explicit `build:mac-cua` workspace build routes `agh computer-use` to the
verified Mac app before profile or daemon startup. Each write to the app chosen
by the user requires a local confirmation. Other builds reject these commands without contacting a daemon.
With the bundled plugin enabled, an attended local-dev session can also use the paired debug app. An explicit desktop policy blocks this
development path. The gated chat test uses a loopback protocol fixture, an isolated
daemon and two real AppKit windows. It checks one human approval request for a
single write to the empty sample field, and confirms that the body stays out of
the approval arguments. The Host derives a short-lived input reference from the
direct turn only and binds it to that observation, window and field. This signed
chat scenario belongs to 26M-C.

### Choosing a 26M check

Run the [acceptance runner](cua-macos/scripts/acceptance.mjs) from the repository
root. The [delivery plan](../../docs/develop/computer-use-design.md#tasks) separates
registration, simulated plugin behavior and actual effects. Keep the evidence for
each check separate.

**26M-B · portable plugin checks before task 27.** Use this mode for development.
The legacy flag `--26m` selects B, even with native test flags in the environment.
It uses an isolated home and an explicit test list without building payloads,
installing a helper, accessing a desktop or launching signed code.

```sh
mise exec -- node tools/toolchain/run.mjs exec node packages/computer-use/cua-macos/scripts/acceptance.mjs --26m-b
```

The [test layers](../../docs/develop/computer-use-design.md#test-layers) cover
L1 schema and vector checks, L2 real runtime with a fake provider and L3 the real
[Wire v2 client](cua/src/native-client.ts) with an authenticated fake helper.
Check approval, denial, revocation, stale targets, busy users, lost control,
missing receipts, crashes, cleanup and late replies. Simulation cannot establish
native delivery. Task 48A audits migration parity separately.

**26M-A · existing registration and status only.** Use an authorized Mac with a
managed debug installation, the matching staged helper and the paired CLI in
`packages/cli/dist/local`. Follow the [fixed signing instructions](#use-a-fixed-signing-identity-for-macos-development).
Set `AGH_HOME` to the absolute path of an already registered isolated home and
`AGNES_PROFILE` to its owner profile (default `local-dev`). This check invokes
signed status and requires a verified, unlocked, ready device with Accessibility
and Screen Recording. It compares the registry before and after. Do not create a
new registration, run a sample, capture a window or issue any application action.

```sh
mise exec -- node tools/toolchain/run.mjs exec node packages/computer-use/cua-macos/scripts/acceptance.mjs --26m-a
```

**26M-C · signed Mac integration after 48B.** Require A and B evidence for the
candidate, completed macOS native work and explicit authorization. Use an idle,
unlocked, isolated Mac. Scope the action opt-in to this command.

```sh
AGH_CUA_MACOS_ACTIONS=1 mise exec -- node tools/toolchain/run.mjs exec node packages/computer-use/cua-macos/scripts/acceptance.mjs --26m-c
```

The runner checks the CLI runtime digest, signed installation and staged archive.
Chat, Desktop and summary run serially with retries disabled. Verify one approved
write and independent readback on the original target, zero denied dispatches,
revocation, replay rejection, session isolation and disable. Only the temporary
chat registration may be removed. Retain all failures, including user activity and
stale targets. Start a fresh fixture for a new run. Never retry an uncertain write.
Windows requires its own native checks through 58 before joint testing.
The [05A experiment](cua-testkit/MODEL-A.md) has a separate freeze and evidence journal.
For a failed chat step, the harness reports only the matching settled action, public
error code and outcome from the session timeline. Missing or inconsistent evidence
is inconclusive. Never infer a dispatch from a model-visible message.

## Desktop packaging

Use the [standard Desktop build](../../docs/guide/install.md#desktop-app-on-windows-macos-and-linux).
The package step builds a private copy of the CLI and worker with the verified
plugin digest and native pins. It leaves the development runtime in place.
On macOS arm64/x64 and Windows x64, the bundle includes the plugin, native
Helper archive, signed manifest and Animator. Linux packaging is unchanged.
Set `AGH_CU_BUILD=off` explicitly to package without the Helper.

Windows Desktop installs the Helper at
`%LOCALAPPDATA%\Agnes Harness\Computer Use\<manifest-sha256>\AGH Computer Use.exe` on first launch.
Upgrades publish a new directory and replace the registry only after verification and a health check.
The old files remain intact. A retry checks the pending directory identity and contents before registering it.
The installation lock and registry live in the sibling `.agh-computer-use` directory.
Profiles share this per-user installation. Older copies under `AGH_HOME` are left untouched.

- macOS builders need Xcode and OpenSSL 3. Desktop and the Helper use the same
  code-signing identity. Keep `AGH_CU_LOCAL_KEYS` in a private directory (0700)
  outside the checkout. The default is `~/.local/share/agnes-local-cu` or a
  temporary directory on a hosted runner. The first build creates the keys.
  Reuse the directory across releases. This channel has no Apple notarization.
  Preserve the app signature when distributing the bundle. Replacing it with
  an ad hoc signature breaks the Helper's Desktop peer check.
- Windows builders need PowerShell 7, .NET SDK 8.0.4xx and Windows SDK SignTool.
  The Helper and Animator include their .NET runtimes. By default a temporary
  code-signing identity and Ed25519 manifest key are created for the build.
  To use an existing identity, set `AGH_CU_WINDOWS_IDENTITY` to the certificate
  thumbprint and point `AGH_CU_MANIFEST_KEY` and `AGH_CU_PUBLIC_KEY` at the
  corresponding Ed25519 private and public PEM files.
- For reproducible upgrade ordering, set `AGH_CU_RELEASE_SEQUENCE` to a strictly
  increasing positive integer of at most nine digits. Local builds default to
  elapsed seconds since 2020-01-01 UTC.

On first launch Desktop activates the trusted bundle and installs the matching
Helper. Keep the interactive desktop unlocked. On macOS grant Accessibility and
Screen Recording to **AGH Computer Use** in Plugins. Development builds use
**AGH Computer Use Dev**. On Windows check the interactive desktop and integrity
level. On both platforms approve the target application in the conversation.

## What runs here

- [The public protocol](cua/src/tool/protocol.ts) defines 32 methods and their result models.
  The tool accepts `{ method, params }`. The text view removes `screenshot` and pixel waits.
  The profile registers one vision definition. The host projects the model view on each request.
- `cua-contract` defines the native wire and lease lifecycle. The shared runtime handles
  `getCapabilities`, `listApps`, `findApps` and `handoff` locally. The other 28 methods use
  the target provider. Availability depends on its declaration, a verified probe, the current
  session and the approved scope.
- The [plugin](computer-use/src/index.ts) registers the tool and its profile resource.
  The [packaged entry](computer-use/src/packaged.ts) uses the
  [platform selector](computer-use/src/platforms/index.ts) to bind one platform per instance.
  On Mac the [installer](cua-macos/src/install.ts), [pairing checks](cua-macos/src/pair.ts)
  and [registry](cua-macos/src/registry.ts) verify the signer, archive, ownership and
  rollback state. [Archive validation](cua/src/distribution) is shared.
- Packaged Mac rows and directly supplied providers share [one assembly](computer-use/src/runtime/execution.ts).
  [Session ownership](computer-use/src/runtime/session.ts) and
  [connection assembly](computer-use/src/runtime/connection.ts) are shared across platforms.
  The [Mac adapter](computer-use/src/platforms/macos/device.ts) supplies the verified
  [device](cua-macos/src/device.ts), [channel](cua-macos/src/channel.ts),
  [catalog](cua-macos/src/catalog.ts), native approval UI and provider factory.
  After application approval, [service binding](computer-use/src/runtime/service-binding.ts) gives the scoped
  `createComputerUseService` and `createRuntimeFor` the same paired lease.
  [Shared admission](computer-use/src/runtime/admission.ts) binds Core's
  single-use permit to the reviewed operation. The runtime checks live capabilities
  and grant revisions again, dispatches once and validates the receipt. The shared
  session retires references and closes the lease on handoff or shutdown.
  Catalog-only bindings cannot open a device. [Attended diagnostics](computer-use/src/diagnostics)
  use a separate confirmation UI with no model destination. Keep platform commands in
  [platforms/macos](computer-use/src/platforms/macos/commands.ts) and shared history,
  feedback and handoff in [runtime](computer-use/src/runtime). Dependency guards must reject
  platform-specific files there and keep test doubles out of production.
- `createCuaApi` binds existing instances, windows, observations and elements.
  Methods produce immutable requests for Host review. The objects hold no native
  connection. The selected platform supplies its provider to `createRuntimeFor`.
  Windows x64 uses the windows-uia-v1 provider. Linux is outside the active rollout.
- `cua` prepares and rechecks a request, consumes a single invocation and verifies
  the result. The [protocol bindings](cua/src/tool/actions.ts) associate each
  request method with its result schema, operation kind and route.
  [Review](cua/src/review.ts) rejects unsafe targets, invalid evidence and
  prohibited effects. For each eligible write, [approvalFor](cua/src/policy.ts)
  applies mandatory decisions before consulting the app or step strategy.
  Both modes use the same [execution template](cua/src/index.ts). Core may
  suspend for a decision between preparation and dispatch. Revalidation can
  reject stale authority, and a decision can never override a safety refusal.
  A dispatch receipt cannot establish that a task succeeded. The model can
  request a fresh observation with `getState`, `screenshot` or `wait`.
  An outward action requires separate acceptance evidence. A local echo
  or missing receipt cannot confirm business success. Recovery never repeats input.
- The Host passes a private invocation only to the admitted plugin instance.
  The plugin owns its provider and review bindings in [its runtime](computer-use/src/runtime).
  Its grant and handoff adapters require separate Host-private metadata namespaces.
  The authority supplies a persistent, monotonic policy epoch, a current-session
  check, verified decisions, and cancellation on revocation. The handoff callback
  must revalidate the current account, target, epoch and turn before resuming.
- `cua-ui` renders status and conversation records. A trusted viewer must provide
  authorized evidence and handoff controls. `@agnes/cua-ui/animations` handles geometry and
  overlay events. Neither component has input authority.
- `cua-testkit` supplies synthetic subjects, grants, receipts and a virtual clock.
  Its provider must stay outside the runtime bundle.

## Tool requests and results

The same Node 24 ESM entry is used with and without a native package.
For example, `{"method":"listWindows","params":{"appHandle":"app1"}}` returns a window
array. Each entry contains `windowId`, `appName`, `title`, `bounds`, `isOnScreen` and
`onCurrentSpace`. Unknown Space membership is `null`. Treat all handles as opaque.
Legacy request wrappers and result envelopes fail validation.

The macOS archive is stored once under `native/agh-cu/<triple>/helper.zip`.
The plugin checks the bundled manifest pin against the archive before installation or
activation. Signature, installation, publisher and rollback checks still apply.
Read the [architecture and migration plan](../../docs/develop/computer-use-design.md)
for the distinction between the implemented path and the remaining release gates.

### General input on a paired Mac

- Use AX capture and a fresh input reference for empty-field fills or insertion at
  a verified caret. Multiline text requires a text area and is limited to 4096 UTF-8
  bytes. A quoted paste instruction requires separate approval for every operation.
  A lost acknowledgement requires inspection. Never retry a write automatically.
- Check the advertised chord, focused editor and window before keyboard input.
  Window-local points use integer logical units from the top left. Pixel points
  require the delivered frame. The helper refuses obscured or stale targets.
- Prefer atomic key and drag operations. The shared helper owns each independent
  key or mouse press for at most five seconds and releases it on cancellation or
  loss of focus. An explicit up uses the same owner, target and input. It never
  resolves a new recipient or requests another step approval. Unconfirmed release
  prevents further input. Update Desktop, Host, plugin and Helper together.
- The action matrix exercises text and vision contracts. The Desktop journey uses
  a synthetic peer and the local approval socket. It does not verify OS delivery.
  Run native tests with an isolated scratch path before live document checks.

### Desktop input and window ownership

Opening in the background does not need an idle mouse or keyboard. The helper
still verifies the installed app, lease, permissions, cancellation and foreground
application. If another process has already opened the app, the response binds
the existing instance to the selected app and reports no new launch.

On macOS, Desktop can request one-time consent for a stopped app to bring
itself forward when policy permits activation. The helper still requests a
background launch. A separate signature binds consent to the selection and
operation. Only the verified new process may take focus. Cancellation consumes
the attempt. Background-only and separate-instance signatures grant no such
permission.

| Execution path | Quiet interval | Maximum wait |
| --- | --- | --- |
| Background open, discovery, reads and AX editing | None | None |
| Show, reopen, unhide and restore | Keyboard 500 ms | 2 s |
| Activate and raise | Keyboard 1 s | 4 s |
| Directed keyboard or pointer | Per-target checks | No desktop-wide wait |
| Release and interrupted input cleanup | None | None |

The shared helper releases its execution slot during an input wait. Reentry
retains the original deadline. A held physical input blocks a focus switch.
Ordinary hover leaves AX editing available. Directed pointer actions retain
the hit test and 500 ms quiet period after leaving the window. User input or
a dispatched write from a different connection invalidates older observations
of the affected window. Reobserve before planning any further write.

A busy response with zero dispatch preserves the grant. Only a trusted resume
challenge can request resumption. Verify uncertain delivery before continuing.
The local input diagnostic logs only allowlisted action and state fields and
elapsed wait time. It contains no event payloads or window identifiers.

## Reproducible checks

For focused offline checks, use 26M-B above. The broader setup and packaging
commands below belong to separate build and release work. Run them from the
repository root with the pinned Node and pnpm versions. Prefix commands with
`mise exec --` in a mise-managed checkout.

```sh
node tools/toolchain/run.mjs install --frozen-lockfile
node tools/toolchain/run.mjs --filter @agnes/package-manager build:computer-use-payload
node tools/toolchain/run.mjs typecheck
node tools/toolchain/run.mjs exec vitest run packages/cli/test/bundled-plugin-packaging.test.ts --maxWorkers=1
node tools/toolchain/run.mjs exec vitest run packages/computer-use/ packages/computer-use/computer-use/test/desktop.test.ts packages/core/test/action-review.test.ts packages/host-extensions/test/native-action-grant.test.ts --maxWorkers=1
```

The [Windows protocol checks](cua-windows/native/Protocol/README.md) run on .NET 8
without a Windows desktop. Repository `gen:check` verifies the generated C# rules.
The shared [action matrix](cua/test/action-matrix.test.ts) checks both simulated
backends with system input disabled and with explicit variants. System input and
clipboard access each require a literal boolean grant. Windows Desktop uses the release Helper through a named pipe.

## macOS development and acceptance

### Use a fixed signing identity for macOS development

**Use the same code signing certificate for every local Computer Use Helper
build and upgrade.** Reuse the verified build for routine testing. With no
identity configured the build scripts default to ad hoc signing. Rebuilding
that way can invalidate Accessibility and Screen Recording grants.

For local development, keep one self-signed code signing certificate and
its private key in the macOS login keychain. Use the full fingerprint to select
that certificate. Check the identity with
`security find-identity -p codesigning "$HOME/Library/Keychains/login.keychain-db"`.
A self-signed certificate does not require a system trust change for this build.
Approve the macOS prompt for `codesign` only when you initiated the build.
Ordinary Desktop restarts reuse the signed pair without accessing the private key.

Once per development account, save these two exports in
`~/.agh-cu-dev-signing/login.env` (mode `0600`, outside the checkout).
Replace the placeholder with the verified 40-hex SHA-1 fingerprint.
Keep passwords and private keys out of the file.

```sh
export AGH_CU_DEBUG_IDENTITY="<verified certificate fingerprint>"
export AGH_CU_DEBUG_KEYCHAIN="$HOME/Library/Keychains/login.keychain-db"
```

Before rebuilding, load this file in the build shell. Set
`AGH_CU_DEBUG_SEQUENCE` to a positive integer of up to nine digits greater
than every prior sequence for this installation, including for a rollback
build. Keep the same inputs for staging, verification and CLI assembly.
Use a separate output directory for a candidate so a failed build leaves
the active Desktop runtime intact.

```sh
(
  set -eu
  . "$HOME/.agh-cu-dev-signing/login.env"
  : "${AGH_CU_DEBUG_IDENTITY:?Missing fixed development identity}"
  : "${AGH_CU_DEBUG_KEYCHAIN:?Missing login keychain path}"
  : "${AGH_CU_DEBUG_SEQUENCE:?Export the next build sequence first}"
  candidate="$(mktemp -d)/runtime"
  node tools/toolchain/run.mjs --filter @agnes/cli build:mac-cua --output-dir "$candidate"
  node tools/toolchain/run.mjs --filter @agnes/cua-macos verify --configuration debug
  printf 'Verified candidate at %s\n' "$candidate"
)
```

Building a candidate does not install it. Keep the paired CLI and Helper
together. A shared installation requires coordination with all registered
profiles before switching. If the pinned key is unavailable, stop and
recover the original identity or use a separate install scope. Uninstalling
retains the signer and sequence. Verify Accessibility and Screen Recording
manually after switching. See [local debug builds](cua-macos/scripts/RELEASE.md#local-debug-builds).

### Native acceptance

Reserve native suites for L4 or later on a dedicated, authorized Mac with Xcode.
The full command below rebuilds Swift, runs XCTest, packages and verifies the debug
app, then exercises the native client, provider and distribution adapter in a
temporary `AGH_HOME`. The full suite, `test:document` and `test:actions` all require
the explicit action flag. Keep these separate from registration and simulated checks.

```sh
AGH_CUA_MACOS_ACTIONS=1 mise exec -- node tools/toolchain/run.mjs --filter @agnes/cua-macos test:native
```

The AppKit scenarios open two temporary windows in a separate process. Only
that child process is eligible for automation and single-window capture. The
tests need existing Accessibility and Screen Recording access. Input Monitoring is unnecessary.
They never request permissions or edit system settings. Leave the desktop idle
during the run. User input, secure input, sleep, a Space change or a locked
screen can invalidate an operation. Close any other debug control session first.

Shared macOS Desktop connections reuse valid application consent on ordinary
reconnect. Obtain fresh handles with `findApps` and `getApp`.
Check current state before asking to launch a separate instance. An explicit stop still requires
confirmation. Unconfirmed key or mouse release blocks pairing.

The Helper watches input recipients within each connection's window list.
Input in an unrelated application or a known sibling window does not invalidate
the selected window. When the recipient application is known but its window is
ambiguous, treat possible recipients in that application as changed. The monitor
keeps no key values, text or pointer history. Relist and observe changed windows
before preparing a new action. A Space transition retires window references,
preserving the idle app connection. In-flight input stops. Focus changes still
yield to an active user. Sleep and login-session changes invalidate the connection.
Never replay a write after an interruption.

The runner sets `AGH_CUA_MACOS_LIVE=1` for its children and runs one Vitest worker
because a login session has one input lock across all homes. Use the runner to set
child flags. The following transport check still builds and launches native code.
Reserve it for the same authorized lab. Use 26M-B for simulated transport.

```sh
node tools/toolchain/run.mjs --filter @agnes/cua-macos build:native --configuration debug
node tools/toolchain/run.mjs --filter @agnes/cua-macos stage --configuration debug
node tools/toolchain/run.mjs --filter @agnes/cua-macos verify --configuration debug
node tools/toolchain/run.mjs exec vitest run packages/computer-use/cua-macos/test/session.e2e.test.ts --maxWorkers=1
```

To test the TextEdit picker action separately, run
`AGH_CUA_TEXTEDIT=1 node tools/toolchain/run.mjs --filter @agnes/cua-macos build:native --configuration debug`.
This requires Accessibility permission for XCTest. Add `AGH_CUA_TEXTEDIT_WRITE=1`
to fill that new temporary document with “你好” and verify the value. An edited
document may stay open. This test exercises the AX driver directly and does
not click either consent dialog.

### Scope of the debug helper

- `--diagnostic-ipc` opens a diagnostic lease with no desktop capabilities.
- `macDevelopmentDial(install)` selects `--sample-session`. The helper starts the
  AppKit fixture itself. The Host verifies the executable digest and code signature
  and uses private inherited pipes for pairing, work and independent cancellation.
  Use a [fixed debug signing identity](cua-macos/scripts/RELEASE.md) and increasing
  sequence numbers for upgrade tests. Ad hoc rebuilds may invalidate both grants.
- `macDevelopmentDial(install, { kind: 'local-user', showPairingCode })` selects
  `--pair-session`. Use a disposable test app. Verify the client and code on the
  Mac, then choose a running app. The client can see its window titles and control
  labels. Each write requires a second local decision. Stop from the menu bar or
  press Escape. This path disables pixels and requires a human for acceptance.
- `--model-session` shows a separate picker for attended conversations. Selecting
  the new TextEdit option creates an empty temporary file and checks the document
  URL and new process identity. The user must allow the tool call in AGH and
  confirm the exact change on the Mac. No screenshot mode is enabled.
- All control paths require a trusted caller to bind the installation, current grant,
  allowed actions and single-use permit. The distribution test exercises the
  plugin review flow with synthetic authority and a staged helper. It does not
  establish production trust or authorize other apps.

### AppKit coverage

| Mechanism | Checked behavior |
| --- | --- |
| NSWorkspace and Accessibility | Probe capabilities, list and find the selected process, resolve a running instance and distinguish two windows. |
| AX tree and actions | Capture element references, discover AXPress, check its schema, invoke and verify a checkbox state change. The single left click case uses AXPress on that checkbox. |
| Text | Fill an empty editor, select Unicode text, move to the end, insert at the verified caret and read back the result. Refuse draft replacement, a nonempty selection and control input. |
| ScreenCaptureKit | Capture PNG data for the sample window in vision and combined tree/image modes. The ordinary tool view remains text-only. |
| Cancellation and recovery | Reject stale observations, mismatched schemas and reused plans. Revoke during a tree wait and between review and execution. No automatic retry of a write with unknown outcome. |

The sample does not verify app launch, restoration, foreground activation,
general pointer or keyboard injection, clipboard operations, other Spaces or
message delivery. These routes stay disabled. No personal account is needed.

## Host integration

### Legacy cutover

`assembleDesktop` requires a fresh `cutover()` snapshot tied to the current
instance. Fence legacy intake, inventory old Hosts and executors, drain writes
and reconcile uncertain outcomes before reporting a completed drain. A user
must explicitly opt in locally. The effective scope is the intersection of
legacy restrictions, organization policy and Native policy. An old grant
never counts as authorization. Report unknown if a legacy identifier cannot
be mapped to a verified Native identity. The assembly checks the snapshot
again during admission and before permits can be used. The caller owns the
inventory and must keep the fence in place through dispatch.

### Temporary Desktop screenshots

A supported visual route may consume a masked frame once on the next inference
request for this turn. Existing model and request limits apply. An expired,
revoked or unused frame is discarded. The action row only retains metadata.
No screenshot attachment, thumbnail or history grant is created.

### Reading legacy screenshot history

Historical records remain subject to the existing retention policy. A legacy reader may use `createDesktopEvidence` from
the [plugin runtime](computer-use/src/runtime) with a dedicated private SQLite handle, a
separately stored 32-byte key, a session visibility check and a synchronous
policy resolver. The key must survive restart. Never pass these handles to
the extension. The resolver must check current application, target, grant
revision, session and history policy. Require independent pixel access and
history consent. A remembered app grant alone cannot enable capture.

- Keep the consent revision monotonic per actor, profile and session. Invalidate
  the old revision on withdrawal, session deletion or uninstall. This retires
  the images across lanes, including pending captures. Regrant using a higher
  revision. Call `purge()` periodically to remove expired ciphertext on idle
  installations. Reads enforce expiry independently.
- The macOS Desktop route uses `openMacHistory(home, visible)` from
  the [plugin runtime](computer-use/src/runtime). Supply the trusted AGH home and a live
  session visibility check, even for offline reads. Resolve the principal and
  tool use from the authenticated ledger. Call `invalidate(owner, revision)`
  on session deletion and `close()` when disposing the reader. Opening purges
  expired pixels. Revocation and owner uninstall invalidate credentials even
  with another reader open. The viewer transport must enforce the same scope.
- The helper masks the window except for verified control interiors. Detail
  and thumbnail share one unnumbered image capped at 320 pixels on the long
  edge. The session budget is 64 MiB and retention is at most 24 hours.
  Model sharing needs separate approval for a chat attachment. History data
  never enters that channel. Unsupported capture or a failed optional frame
  never authorizes repeating a write.
- `projectDesktopRecord` resolves a trusted ledger record and produces a public
  fill and snapshot. The projection must come from the authenticated session.
  Extension-authored fills containing `desktopRecord` are rejected. Deliver the
  private read through a trusted viewer. The store issues single-use credentials
  valid for at most five seconds and supplies no-store headers. Never serialize
  image bytes into the conversation, model output or a public artifact URL.
- `@agnes/cua-ui/viewer` provides a browser image component factory. Bind each
  instance to one record and revoke the source signal on loss of scope. The
  component cancels requests, erases transferred bytes and releases object URLs
  on selection changes, expiry or unmount. This entry stays out of the ordinary
  plugin bundle.

For the local macOS Desktop launcher, the main frame can select a completed
call by sequence at `POST /api/desktop-evidence`. Electron binds the selection
to the visible session with a one-use proof. The launcher checks the owner
socket, local session ownership and original main-lane call against a private
encrypted index of native results. Existing records without this binding cannot
be projected. The browser cannot supply a principal, path or database handle.
The viewer clears on stream loss and draws verified SOM labels on a temporary
detail copy only. The running launcher sweeps expired and withdrawn images
and removes deleted chats every ten seconds. This does not remove separately
approved conversation attachments.

The acceptance command exercises real window capture and optional before/after
retention with synthetic consent. Separate tests cover reopening a private
database, one-time delivery, revoked reads, stale records and viewer cleanup.
These tests do not grant access to personal applications or install a live
daemon endpoint.

## Release requirements still open

| Area | Remaining work |
| --- | --- |
| Host and daemon | Bind the verified installer, live identity and subject resolvers, policy and grant authority, management RPC, wake handling and a trusted platform launcher to production storage. |
| macOS | Verify Developer ID signing, notarization, clean-install permission attribution, upgrades, the interactive permission guide and takeover. Expand hardware, OS, display and app coverage. |
| Windows | Verify the packaged execution helper, UI Automation, desktop integrity and input cleanup on Windows. |
| Evidence and user control | Verify the local ledger and viewer in a signed installation, masking outside the sample, retention cleanup and manual takeover. |
| Distribution and migration | Pair release-signed packages and helpers, validate upgrades and removal, validate cleanup of existing installations and confirm no legacy grant transfers. |
| Acceptance | Use isolated homes with real release artifacts. Record platform, app version, mechanism and evidence for each action, including unregistered apps, multiple desktops and the WeChat scenarios. Keep every unverified action disabled. |
