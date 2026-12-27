# Source map

English | [简体中文](source-map.zh-CN.md)

<a id="源码导航"></a>

[Documentation](../README.md) · [Architecture](architecture.md) · [Computer Use unified design and parallel delivery plan](computer-use-design.md)

Start with the behavior you want to change, then inspect the tests in the same row for its contract. To follow your first request, read CLI/Web → SDK → daemon/worker → Host/Core. Plugin authors can begin with Cordis, package governance, and frontend slots.

Links point to source at the same revision as this document. See [verification](../maintainers/verification.md) for reproduction steps and coverage. Whether a path is enabled also depends on configuration, caller, and relevant tests.

| Behavior | Main source | Verification starting point |
| --- | --- | --- |
| Arguments / startup / runtime directory | [cli](../../packages/cli/src), [launch resources](../../packages/cli/launch/resources.ts) | [CLI arguments](../../packages/cli/test/args.test.ts), [shared local acceptance](../../tools/acceptance/shared-local-delivery.e2e.test.ts) |
| TUI | [cli-tui](../../packages/cli-tui/src) | [Tests](../../packages/cli-tui/test) |
| Desktop window, local Web process and packaging | [desktop](../../packages/desktop/src), [packaging](../../packages/desktop/scripts/package.mjs) | [Web launch tests](../../packages/cli/launch/web-command.test.ts), [desktop startup](../guide/install.md#desktop) |
| Web presentation and connections | [web](../../packages/web/src), [web-server](../../packages/web-server/src) | [Web tests](../../packages/web/test) |
| Web appearance and locale foundation | [web-foundation](../../packages/web-foundation/src) | [Foundation tests](../../packages/web-foundation/test) |
| Web conversation presentation | [web-conversation](../../packages/web-conversation/src) | [Module tests](../../packages/web-conversation/test) |
| Web administration and settings | [web-admin](../../packages/web-admin/src) | [Module tests](../../packages/web-admin/test) |
| Frontend plugins and slots | [web-client](../../packages/web-client/src), [web-slots](../../packages/web-slots/src), [web-units](../../packages/web-units/src) | [Roster reconciliation](../../packages/web/test/client-modules.reconcile.test.ts) |
| Protocol / validation | [protocol schema](../../packages/protocol/schema), [method table](../../packages/protocol/src/methods.ts), [protocol-validation](../../packages/protocol-validation/src) | [Protocol tests](../../packages/protocol/test) |
| Plugin stream transport | [shared gateway and broker](../../packages/plugin-streams/src) · [current profile resources](../../packages/host-extensions/src/profile) | [Gateway tests](../../packages/daemon-rpc/test/streams/gateway.test.ts) |
| SDK sessions / transports | [sdk](../../packages/sdk/src), [Node resources](../../packages/sdk/src/resource-control.node.ts), [Node package client](../../packages/sdk/src/package-admin.node.ts) | [SDK tests](../../packages/sdk/test) |
| daemon / worker | [daemon-foundation](../../packages/daemon-foundation/src), [daemon-surfaces](../../packages/daemon-surfaces/src), [daemon-admin](../../packages/daemon-admin/src), [daemon-rpc](../../packages/daemon-rpc/src), [Daemon supervisor](../../packages/daemon/src/supervisor), [daemon](../../packages/daemon/src), [worker-runtime](../../packages/worker-runtime/src) | [Daemon tests](../../packages/daemon/test) |
| Observability / safe diagnostics | [observability](../../packages/observability/src), [provider kind](../../packages/observability/src/contract.ts), [diagnostics RPC](../../packages/daemon-rpc/src/local/methods/diagnostics.ts) | [Tests](../../packages/observability/test/provider.test.ts) |
| Intelligent UI kind token | [intelligent-ui-contract](../../packages/intelligent-ui-contract/src) | [Service bindings](../../packages/host/test/service-bindings.test.ts) |
| UI data source resolution | [contract](../../packages/intelligent-ui-contract/src), [resolver](../../packages/host/src/runtime/sessions/ui-data-source.ts) | [Resolution tests](../../packages/host/test/ui-data-source.test.ts) |
| Git worktree kind token | [git-worktree-contract](../../packages/git-worktree-contract/src) | [Service bindings](../../packages/host/test/service-bindings.test.ts) |
| Execution loop / recovery | [core-common](../../packages/core-common/src), [core-child-control](../../packages/core-child-control/src), [core-ledger](../../packages/core-ledger/src), [core-effects](../../packages/core-effects/src), [Core artifacts](../../packages/core/src/artifacts), [core](../../packages/core/src) | [Core tests](../../packages/core/test) |
| Agent Loops (default and Jev) | [loop-default](../../packages/loop-default/src), [loop-jev](../../packages/loop-jev/src) | [Loop plugin tests](../../packages/core/test/loop-plugin.test.ts), [Jev loop tests](../../packages/loop-jev/test) |
| State authority, copies and recovery | [State ownership](state-ownership.md) | [Register verification](../../packages/core-ledger/test/tracker.test.ts) |
| Provider kinds / shared lifecycle / combined catalog | [kind contract](../../packages/extension-api/src/provider-kind.ts), [service contract](../../packages/extension-api/src/service-provider.ts), [registry](../../packages/host-common/src/assemble/provider-registry.ts), [binding](../../packages/host-common/src/assemble/service-binding.ts), [selection](../../packages/host-providers/src/assemble/provider-selection.ts), [provider architecture](architecture-plugins.md) | [Registry and selection tests](../../packages/host/test/owners/host-common/test/assemble/provider-registry.test.ts), [service bindings](../../packages/host/test/service-bindings.test.ts), [Host assembly](../../packages/host/test/assemble/tool-providers.test.ts) |
| Configuration / assembly / credentials / platforms | [host-common](../../packages/host-common/src), [host-infrastructure](../../packages/host-infrastructure/src), [Native Computer Use](../../packages/computer-use), [host-artifacts](../../packages/host-artifacts/src), [host-extensions](../../packages/host-extensions/src), [host-providers](../../packages/host-providers/src), [Host runtime](../../packages/host/src/runtime), [host](../../packages/host/src), [system-node](../../packages/system-node/src) | [Host tests](../../packages/host/test) |
| Error and secret sanitization | [error-sanitization](../../packages/error-sanitization/src) | [Sanitization tests](../../packages/error-sanitization/test) |
| Models / stream parsing / optional adapters | [ai](../../packages/ai/src), [model-adapters](../../packages/model-adapters/src) | [AI tests](../../packages/ai/test), [Adapter tests](../../packages/model-adapters/test) |
| Standard tools / seams | [base extensions](../../packages/base/extensions), [base](../../packages/base/src) | [Base tests](../../packages/base/test) |
| Code workflows / Python runtime stub | [code](../../packages/code/src), [runtime-python](../../packages/runtime-python/src) | [Code tests](../../packages/code/test), [Python stub tests](../../packages/runtime-python/test) |
| Remote sandbox provider | [sandbox-remote](../../packages/sandbox-remote/src) | [Remote sandbox tests](../../packages/sandbox-remote/test) |
| Shared UI components and design tokens | [web-ui](../../packages/web-ui/src) | [Tests](../../packages/web-ui/test) |
| File-backed memory provider | [memory-file](../../packages/memory-file/src) | [Tests](../../packages/memory-file/test) |
| Shared bilingual lexical search | [lexical-search](../../packages/lexical-search/src) | [Tests](../../packages/lexical-search/test) |
| Session history index and search | [history-index](../../packages/history-index/src) | [History index tests](../../packages/history-index/test) |
| Knowledge base plugin and store | [knowledge](../../packages/knowledge/src), [knowledge-store](../../packages/knowledge-store/src) | [Knowledge tests](../../packages/knowledge/test), [Store tests](../../packages/knowledge-store/test) |
| Judgment plugin and settings UI | [judgment](../../packages/judgment/src), [judgment-ui](../../packages/judgment-ui/src) | [Judgment tests](../../packages/judgment/test), [Judgment UI tests](../../packages/judgment-ui/test) |
| Fusion-X model selection plugin | [fusion-x](../../packages/fusion-x/src) | [Fusion-X tests](../../packages/fusion-x/test) |
| Superagent repository plugin and panel | [superagent](../../packages/superagent/src), [superagent-ui](../../packages/superagent-ui/src) | [Superagent tests](../../packages/superagent/test), [Superagent UI tests](../../packages/superagent-ui/test) |
| File batches | [batch](../../packages/batch/src) | [Batch tests](../../packages/batch/test) |
| Cordis lifecycle | [cordis](../../packages/cordis/src), [cosmokit](../../packages/cosmokit/src), [cordis-loader](../../packages/cordis-loader/src), [plugin-runtime](../../packages/plugin-runtime/src) | [Incremental reconciliation](../../packages/host/test/assemble/incremental-apply.slow.test.ts) |
| Release composition and bundled plugins | [distribution](../../packages/distribution/src), [release policy and bundled payloads](../../packages/package-manager/src/release-policy.ts), [bundled plugins](../../packages/package-manager/bundled-plugins), [profile templates](../../packages/package-manager/templates) | [Host assembly tests](../../packages/host/test/assemble) |
| Package governance | [package-manager](../../packages/package-manager/src), [package-isolation](../../packages/package-isolation/src) | [Package-manager tests](../../packages/package-manager/test) |
| Resource governance | [resource-control-contracts](../../packages/resource-control-contracts/src), [resource-control-daemon](../../packages/resource-control-daemon/src), [resource-control-store](../../packages/resource-control-store/src), [resource-control-runtime](../../packages/resource-control-runtime/src), [resource-control-worker](../../packages/resource-control-worker/src) | [Contracts tests](../../packages/resource-control-contracts/test), [Daemon bridge tests](../../packages/resource-control-daemon/test), [Skills Cordis](../../packages/resource-control-runtime/test/skills-cordis.test.ts) |
| Resource CLI/Web | [resource-control-cli](../../packages/resource-control-cli/src), [resource-control-web](../../packages/resource-control-web/src) | [Resource CLI tests](../../packages/resource-control-cli/test) |
| External channels / format conversion | [generic channels](../../packages/channels/README.md), [bridges](../../packages/bridges/src); vendor IM adapters are independently installed plugins | [Channels tests](../../packages/channels/test), [bridges tests](../../packages/bridges/test) |
| Examples, templates and Docker browser validation | [examples](../../examples), [templates](../../templates), [llmsg integration](../../integrations/llmsg) | [Scaffold tests](../../templates/scaffold.e2e.test.ts), [Doc examples tests](../../tools/public-docs/examples.test.ts) |
| Repository tooling and engineering constraints | [authoring](../../tools/authoring), [ci](../../tools/ci), [e2e-web](../../tools/e2e-web), [guards](../../tools/guards), [native](../../tools/native), [package-load](../../tools/package-load), [public-docs](../../tools/public-docs), [release](../../tools/release), [toolchain](../../tools/toolchain), [upgrade](../../tools/upgrade) | [Scope LOC report (report-only)](../../tools/guards/scope-line-count.json), [Doc verification](../../tools/public-docs/verify.mjs) |

## Packages and public exports

The 15 bundled plugins shipped in [bundled-plugins](../../packages/package-manager/bundled-plugins) are `browser`, `conversation-ui`, `deliverables-ui`, `document-reader`, `fusion-x`, `goal-ui`, `interaction-ui`, `jev-loop`, `judgment`, `knowledge`, `mcp-helper`, `navigation-ui`, `plugin-helper`, `skill-helper`, and `superagent`.

A package's `package.json` `exports` defines its public entry points. These source links help explain the implementation; applications and plugins should not deep-import another package's private src. [runtime-python](../../packages/runtime-python/README.md) and the Python thin client are not currently usable public integration paths.

Production, tests and shared testkits use separate TypeScript projects in the runtime packages; root `typecheck` includes all three and their tool scripts.

Private paths under daemon, Host and Web use their owning packages directly; obsolete one-line forwarding paths have been removed. Plugin authors use `@agnes/host/author-testkit`, which supplies the production registration bridge automatically; see the [import map](../extend/imports.md).

## Administration and session data

Local RPC authenticates and dispatches settings operations through `@agnes/daemon-admin/app-server`; daemon-admin owns composition, context, plan-mode and history implementations. Runtime doctor composition lives in `@agnes/daemon-admin/runtime-doctor`; local RPC retains authentication and dispatch. The RPC factory export remains compatible. The only Base import allowed in local RPC is the named `ScheduleRejected` public refusal marker. MCP names use the portable `sha256Hex` export from protocol: UTF-8 encoding (including replacement of unpaired surrogates) and existing suffixes remain unchanged.

Scoped history reads bind the current session, lane and invocation in Host. The bundled session-query tools receive the authorized history view or paged Ref reader through the extension host. An authenticated bundled local client with one attached session can obtain a live owner-scoped audit view. Other administrative history reads use the single-owner directory gate.

Learned preferences: `packages/memory-file` owns the official file provider; `packages/lexical-search` owns the shared bilingual lexical search core; `packages/extension-api/src/memory.ts` owns its public SPI, `packages/web-admin/src/settings/memory.tsx` its editor, and `packages/base/src/memory` the remembering Skill.

MCP transport health: [implementation](../../packages/base/src/mcp/transport-health.ts) · [tests](../../packages/base/test/mcp/transport-health.test.ts)

Host assembly contract tests: [owner suites](../../packages/host/test/owners)

## Web entry points

Large frontend entries retain their original exports while delegating to domain modules:

| Entry | Owning modules |
| --- | --- |
| Trace view | [pure trace model](../../packages/web-units/src/trace-model.ts), [React view](../../packages/web-units/src/trace.tsx) |
| Plugin administration | [page lifecycle and operations](../../packages/web-admin/src/admin/plugins/admin/page.tsx), [views](../../packages/web-admin/src/admin/plugins/admin/views.tsx), [control panels](../../packages/web-admin/src/admin/plugins/control-panel.tsx) |
| Settings and model picker | [dialog helpers](../../packages/web-admin/src/settings/dialog.ts), [model picker helpers](../../packages/web/src/model-picker), [settings catalogs](../../packages/web-admin/src/settings/locales), [plugin catalogs](../../packages/web-admin/src/admin/plugins/locales/admin) |
| Resource administration | [MCP form](../../packages/resource-control-web/src/mcp-form.ts), [page](../../packages/resource-control-web/src/admin.tsx) |
| Client services and slots | [service contracts](../../packages/web-client/src/service-contracts.ts), [service entry](../../packages/web-client/src/services.ts), [slot core](../../packages/web-slots/src/core.ts), [slot contracts](../../packages/web-slots/src/types.ts) |
| Static Web server | [options](../../packages/web-server/src/server-types.ts), [assets](../../packages/web-server/src/server-assets.ts), [security](../../packages/web-server/src/server-security.ts), [HTTP helpers](../../packages/web-server/src/server-http.ts) |
| Web styles | [ordered manifest](../../packages/web/public/style.css), [domain fragments](../../packages/web/public/styles), [source composer](../../tools/web-style-source.mjs) |

CSS fragments remain in their original cascade order, including later overrides for the same domain. Both build paths compose them into the existing `/style.css` asset before appending conversation styles. Source-style tests and theme-token generation read the same composed source; development watches every fragment.

Session presentation is organized under [Web controllers](../../packages/web/src/app), [region mounts](../../packages/web/src/regions), [the transcript node host](../../packages/web/src/timeline-node-host.tsx), [composer](../../packages/web-units/src/composer), [conversation messages](../../packages/web-ui/src/conversation/messages) and [client reconciliation](../../packages/web/src/client-modules/reconcile). Existing entry modules retain their exports.

Dismissible dialog DOM bindings: [web-ui](../../packages/web-ui/src/dom/dialog-binding.ts) · [tests](../../packages/web-ui/test/dialog-binding.test.ts)

## Plugin loading and channels

`RemoteTransport` is a pure author contract in [extension-api](../../packages/extension-api/src/remote-transport.ts); Core re-exports the same type. Ledger test helpers live in [core-ledger/testkit](../../packages/core-ledger/testkit).

Cold plugin publication uses the existing cooperative file verifier. [Generation archives](../../packages/package-manager/src/runtime-snapshots-generations.ts) keep synchronous creation for existing callers and offer cooperative creation for Host publication, driven by the same validation steps. Every independent cloned/copied tree is freshly verified and flushed before its record is published; creation read-back validates the record and resources, while independent reads fully verify package bytes. An unfinished archive remains protected by its live creator; failures remove it. Local source acquisition still verifies the source before and after copying and verifies the destination, and rechecks destination occupancy after yielding.

The [client module registry](../../packages/daemon-admin/src/packages/client-modules.ts) owns the roster and published assets. [Published asset reads](../../packages/daemon-admin/src/packages/client-asset-reads.ts) reuse exact path and file records, not approval. They still verify source trees and snapshots, then check current inventory and approval before returning bytes.

The asynchronous directory verifier scans sibling directories through the existing bounded metadata pool: up to four directories, each with up to four entry checks. File reading remains limited to four handles and 1 MiB of scratch memory per traversal. Every file retains its integrity, containment, link and mutation checks; failure and cancellation wait for all started reads to settle before returning.

Channel plugin bridge: [channel-plugins](channel-plugins.md); public adapter contracts live in extension-api; daemon composes discovery and owns the generic channels runner.

## CLI, terminal and filesystem

CLI/TUI package sources normalize native separators at the input boundary; backend source validation stays unchanged. Ctrl-G preserves POSIX quoting and uses literal Windows argument rules for native executables. Workbench Git metadata uses Git's portable `/dev/null` spelling, including on Windows, while keeping hooks, filters and network operations disabled. Terminal workspace labels use portable separators for display only, so Git and native Windows paths abbreviate consistently. Engineering npm commands share the selected-Node launcher in [toolchain checks](../../tools/toolchain/check.mjs). Historical Web parity builds install each revision's frozen dependencies in an isolated checkout and remove scratch state on success or failure. The [documentation smoke](../../tools/public-docs/smoke.mjs) uses the OS temporary directory and verifies the daemon process identity when connecting to a Windows pipe.

Windows final-name filesystem reads reuse a completed path resolution only within the same read/list/stat authorization. Later operations still resolve paths and reread policy and Skill roots; POSIX and remote reads retain their existing refusal recheck. See the [filesystem fence](../../packages/host-infrastructure/src/adapters/fs.ts) and [Skill read tests](../../packages/host-infrastructure/test/adapters/fs-skill-read.test.ts).

The terminal input layer buffers bounded, fragmented cursor replies only during a query and releases unfinished input on timeout. [Native bundle exports](../../packages/cli/src/commands/native-bundle.ts) create staging and sidecar directories with the existing private-directory primitive on every platform. [Legacy credential migration](../../packages/host-infrastructure/src/adapters/file-secrets-dir.ts) uses the same primitive for a new destination; reads never repair permissions. [Security status](../../packages/host/src/runtime/lifecycle/admin-security-status.ts) omits permission overlays explicitly refused by the recipe resolver; session admission and other errors retain their existing checks. Plugin guide previews stay within the text output budget while the structured result retains the full canonical template.
