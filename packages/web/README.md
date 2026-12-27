# AGH Web workbench

The browser workbench connects to AGH's shared daemon through the browser SDK. It provides tasks, conversation history, streaming output, approvals, model accounts and plugin settings.

## Run locally

From the repository root, follow the [source installation guide](../../docs/guide/install.md). A complete local build includes CLI, daemon, worker and Web assets:

```sh
pnpm --filter @agnes/cli build:local
node packages/cli/dist/local/agnes.mjs serve
```

Open the printed loopback URL. Configure a model account, create a task and confirm its working directory. `AGH_HOME` and `AGNES_PROFILE` select the same instance used by the CLI; closing the Web server does not stop the shared daemon.

## Frontend development

After building the local backend once, stop any regular `agnes serve` Web process and run `pnpm --filter @agnes/cli dev:web` from the repository root. Closing the Web process leaves the shared daemon running. The development launcher watches frontend source and shared UI files, rebuilds the browser assets, and reloads open pages after a successful build. A page reload resets temporary UI state. Backend source changes still require a new local build.

## Guides and contracts

- [Web operations](../../docs/guide/web.md) and [first task](../../docs/guide/quickstart.md).
- [Model and account configuration](../../docs/reference/configuration.md).
- [Sessions and recovery](../../docs/guide/sessions.md).
- [Security and trust](../../docs/guide/security.md): exact Origin/Host checks, credential ownership and plugin trust.
- [Frontend plugins](../../docs/develop/frontend.md) and [skin authoring](../../docs/develop/skins.md).

Shared UI components belong in `packages/web-ui`; settings and resource surfaces use the shared renderers. Package-local tests cover transport, rendering and public region contracts. Use a real browser to verify layout, keyboard interaction and downloads for the target release.

The workbench has no built-in Computer Use settings or driver controls. Retired settings links open the plugins list without issuing driver requests. The optional native plugin owns its presentation. The local macOS development build provides installation and permission setup through the Desktop menu.

The app's selected session belongs to `src/app/session-owner.ts`. Controllers capture a binding identity and ask the owner whether an asynchronous result still belongs to it; reopening the same SDK session also creates a new identity. The session controller alone receives the attachment and projection lifecycle port. Switching invalidates callbacks synchronously, disposes the permission handler and hands the previous projection/session back for bounded stop and detach. Rendering still uses the existing live projection and backend session facts.

`src/app/submission-owner.ts` owns each composer, queue and pause/resume submission. Consumers read its phase and derived pending state; they do not reset shared sending flags. A submission dispatches once, while the browser SDK journal retains command IDs and recovery responsibility. Feedback reconstructs unresolved submissions from that journal after reload and checks the original commands. A session switch hides old submissions; only creation of the composer's own session explicitly hands its submission to the new binding.
