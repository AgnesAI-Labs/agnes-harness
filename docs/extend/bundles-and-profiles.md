# Bundles and profiles

English | [简体中文](bundles-and-profiles.zh-CN.md)

[Documentation](../README.md) · [Plugin kinds](README.md) · [Package management](../guide/packages.md)

A deployment execution profile assembles runtime capabilities from plugins. A Bundle packages reusable profile patches and execution recipes (Presets) as static data. Application presentation is adopted separately; this release does not adopt execution profile templates. Installing a bundle does not execute an entry module or grant permissions. Installation, integrity verification, trust and enablement remain separate steps.

## Session tool visibility

Enabling a package that publishes bundles makes its providers available for selection. By default, its tools are disclosed and executable only in sessions selecting a bundle from that package (including inherited bundles), or the exact loop declared by that bundle. Default sessions retain official tools and explicitly enabled general plugins.

A bundle-bearing plugin package may also declare package-level `agnes.sharedTools` (a non-empty list of up to 128 unique tool names matching `^[A-Za-z_][A-Za-z0-9_]{0,63}$`, subject to any declared `capabilities.tools` prefix or name bounds). Tools listed in `agnes.sharedTools` are visible and callable in ordinary sessions whenever the package is trusted and enabled, while undeclared tools from the same package remain isolated to sessions selecting that package's bundle or declared loop. Declaring `agnes.sharedTools` relaxes only `bundle-ownership` for tools owned by the declaring package itself: `readOnly`, `toolPolicy.allow`/`deny`, session tool filters, `package-enabled`, MCP filters, role delegation ceilings, and model-input checks still apply, and listing another package's or built-in tool name never bypasses another package's isolation or widens access.

The compiled ownership scope (`toolScope`, including optional `sharedTools` when non-empty) is sealed with the package's lock/snapshot metadata and pinned with the composition and code generation. Packages installed, updated, disabled, or uninstalled after startup update `sharedTools` on new sessions without restarting the daemon, while existing pinned sessions keep their prior scope. Live resources retain their existing filters. Older saved bindings without `toolScope` or without `toolScope.sharedTools` restore cleanly with their prior scope; create a new session to apply updated isolation. The resolved profile adds the optional Host-generated `compositionToolScope` field; this is not a user manifest setting.

In Web Settings, go to **Advanced & diagnostics → Default bundles for new sessions → Technical details**. The session information lists active tool groups and why they are active. Demo fixture readers identify their packaged sources. For workspace questions, use the workspace file reader.

Shared tools appear under `enabled-plugin` in ordinary sessions. With a bundle or its loop selected, their source is `bundle` or `selected-loop`.

## Publish a bundle

Declare `agnes.provides: ["bundle"]` and an `agnes.bundles` map in `package.json`. Bundle identifiers are `<package-id>#<bundle-name>`; names use lowercase letters, digits and hyphens and start with a letter. A package can publish several bundles. Each document accepts `extends`, `profile`, `presets`, `launch`, `mainSkills` and `lockPreset`:

```json
{
  "name": "acme/research",
  "version": "1.0.0",
  "agnes": {
    "provides": ["bundle"],
    "bundles": {
      "base": { "profile": { "toolPolicy": { "readOnly": true } } },
      "research": {
        "extends": ["acme/research#base"],
        "profile": {
          "providers": {
            "loop": { "provider": "example.dag", "version": "1.0.0" },
            "compaction": { "provider": "sliding-window" }
          }
        },
        "presets": { "research": { "name": "research", "extends": "standard" } }
      }
    }
  }
}
```

The [research example](../../examples/bundles/research/README.md) declares its companion packages too. Install, trust and enable those packages independently. References do not install dependencies. Host reads bundle metadata only from enabled, trusted, integrity-verified installed packages. Workspace bundle discovery is not supported in this version. Adding `"lockPreset": true` to a bundle whose `launch.preset` is defined in its own `presets` prevents live sessions from switching into or out of that preset; bundles without `lockPreset: true` keep ordinary preset switching.

### Main-session Skills

For instructions that belong only to the main session, add `"mainSkills": ["team-routing"]` to the bundle and ship `skills/team-routing/SKILL.md` in the same package. Use a unique kebab-case name. The YAML front matter must contain only the matching `name` and a nonempty `description`, followed by the Markdown instructions. Do not list the document as a global contribution.

Selecting the bundle adds the description to the main session's native Skill catalog. The model can call `skill_read` with the name when it needs the instructions. This does not replace other Skills or grant file access. Child sessions and sessions without the bundle cannot read this contribution. Switching the main session's model does not change its Skills.

## Select and patch

In the user profile, select bundles and optionally patch their choices:

```yaml
bundles: ["acme/research#research"]
composition:
  toolPolicy:
    deny: ["network_search"]
```

The compiler applies bundle parents before children, once per resolution; cycles and unknown identifiers are errors. Later selected bundles win. Direct profile composition overrides profile bundles. The profile's `providers.persistence` and `providers.sandbox` override the corresponding bundle composition fields. Every layer selects providers in a `providers.<kind>` table: a profile in its manifest, a bundle in its patch's `providers`, a preset in its own `providers`, the admin and session layers in their patch's `providers`. A profile's own `composition` cannot carry one. Preset composition follows profile composition, saved admin bundles follow presets, and an explicit session patch is last. Admin selection is stored separately with optimistic revision checks and takes effect on restart.

| Patch field | Meaning |
| --- | --- |
| `providers.loop` | Exact `{provider, version}` selection |
| `providers.model-adapter` | `{provider: id}` or `{provider: [ids]}` selects registration ids; activate registrations with package or plugin rows; an empty list keeps defaults |
| `providers.compaction` | `{provider}` selection; `null` disables compaction |
| `providers.persistence`, `providers.sandbox` | `{provider}` selection; uses the Host provider catalog; defaults are `sqlite` and `local` |
| `packages` | Package references merged by id; lock/trust and capability ceilings still apply |
| `plugins` | Ordinary row ids mapped to `{enabled, config}`; row config replaces as a whole |
| `toolPolicy` | `readOnly`, exact-name `allow` and `deny` lists; deny wins. `eager: true` includes all visible schemas from the first request, avoiding later discovery changes at the cost of a larger initial prompt. It does not change permissions. |
| `tools` | Model-visible and callable tool set; omitted or empty keeps the existing set |
| `mcp` | MCP server ids (also accepts `mcp/<server-id>`) or attested tool package ids; omitted or empty keeps defaults |
| `skills` | Skill resource ids, names or installed package ids; omitted or empty keeps defaults |
| `uiModules` | Client row ids, module names or package ids visible to the session |
| `surfaces` | Deployment API surfaces: `web`, `acp`, `http`; omission keeps defaults, `[]` is headless |
| `shell` | `{modules, slots}` limits optional client modules and their declared web slots; explicit empty lists load none |

Arrays replace rather than append, except package references which merge by id. `toolPolicy` and each plugin row merge by field. Reserved object keys and non-JSON data are refused. Composition cannot turn a disabled or untrusted package into an authorized registration. Existing deployment/user/workspace ordinary row layers retain their precedence; composition sits after deployment defaults and before explicit user/workspace row overrides.

A bundle can provide presets with the usual preset inheritance, plus `bundles`, `composition` and `providers` fields. A preset's `providers` table also selects `tool-runtime` and `tool-policy`; its `composition` carries no provider block. Bundle-provided presets join the profile’s allowed presets. Choose a preset when creating a session to obtain its loop and invocation policy.

## Select for one session

`session/new` accepts an ordered bundle selection in its `ai.agnes.harness` metadata (`client.session.new({ cwd, bundles })` in the SDK). The selection applies to that session only: the deployment profile and the saved admin selection stay unchanged, and no restart is needed. Packages installed, trusted and enabled after startup are included.

```json
{ "cwd": "/work/site", "mcpServers": [], "_meta": { "ai.agnes.harness": { "bundles": ["acme/research#research"] } } }
```

The session receives the bundle's `profile` patch and its `presets`. Those presets are allowed for this session alone. When the selected bundles offer exactly one preset and the request names none, the session uses it, which is how a bundle's `tool-policy` selection reaches a session opened this way. When they offer several, the deployment default stays in effect unless the request names one in `preset`. The composition, preset and policy are pinned with the session and restored on reopen.

A bundle may name a model route the deployment does not serve, such as an example's keyless demo route. A preset brought in this way then keeps its policy and follows the model routing it inherits, like any new session, instead of being refused. Bundles selected in the profile or in admin stay strict: their routes must exist.

A bundle that is not installed, enabled and trusted is refused with `SEMANTIC_REJECTED` and `data.code: "BUNDLE_UNAVAILABLE"`. A preset that neither the deployment nor the selected bundles allow is refused with `PRESET_SWITCH_REJECTED`.

Launching an agent from the Web **Agents** page (the launcher's agent launch) checks the MCP connections the agent's own bundle requires: the `profile.mcp` list written last, in the Host's order. That order is the agent's launch preset (its `bundles`, then its `composition.mcp`, at the preset layer), then the deployment's admin-layer bundles, then the agent bundle, each with its `extends` within the package applied first. An admin-layer list therefore replaces the one the launch preset writes, but not a list the agent bundle writes itself; a connection the admin layer adds is the operator's choice and is not counted as the plugin's requirement. The launch preset is read as the Host resolves it: same-name presets along the agent's bundles merge, and its `extends` chain applies root first. Bundles an operator selects for the whole deployment (the admin layer, between the preset and the agent bundle) are not read, nor is a same-name preset or an `extends` parent defined outside the package; if one of those replaces the list, the check can still name connections the session would not use. An entry counts only in the connection id form `^[a-z][a-z0-9._-]{0,127}$`, and not when it names an installed package (it keeps that package's MCP tools). A package that supplies MCP resources itself (`agnes.provides` or `capabilities.resources` with `mcp`), or that declares a `dependencies` entry on a trusted, enabled package that does, requires nothing: those ids cannot be read ahead. A list another package's bundle may write is not counted. If a required connection is not configured, enabled and trusted under **Plugins → Connections (MCP)**, the launch is refused before any session is created, with `MCP_UNAVAILABLE` and the missing ids in `subjects`; if the connection list cannot be read, the launch goes ahead. Nothing else is checked: plain chats, schedules, webhooks, managed sessions, `agh --agent`, an example package's install-and-launch, and a session started directly with bundles or a preset through the CLI or SDK start as before, and the tools of a connection that is not set up are simply unavailable.

The plugin page shows the same requirements, read by the same rule. `PackagePresentation.requiredMcp` lists each id an agent requires with the agent bundles (`<package>#<name>`) that need it, and the install review and `packages.list` add `mcpRequirements` (`{ id, bundles, configured }`) when the Host can read its MCP connections. A trusted and enabled package that is running, or idle until a session needs it, with a missing connection reads `reasonCode: "mcp-required"` and `nextAction: "configure-mcp"`, shown as **Needs setup**; its state stays what it would otherwise be (`ready` when running). Its agents stay listed, and those whose bundle needs the connection say so. Install and enable are not blocked.

## Inspect and select in admin

```sh
agh config dump --profile local-dev --preset research
```

This local command resolves the same profile, lock and saved configuration inputs as boot without importing plugin entry modules or calling a model. Output identifies the desired tree, the preset, selected bundles, package choices and a stable hash. `sources` records each choice as `default`, `profile`, `preset`, `admin` or `session`. `sessions` also reports active session keys, generation ids, composition hashes, presets, bundles and provider choices from running workers. Arbitrary package/plugin config and credentials are omitted.

In the plugin admin page, the bundle selector lists installed trusted bundle ids. Select bundles in override order, save and restart the Host. The explanation button shows the default preset’s desired composition. The local admin endpoints are:

- `GET /admin/api/bundles`: catalog, selection, revision and `restart-required` effect.
- `PUT /admin/api/bundles`: `{revision, bundles}`; requires `packages.activate` and a writable admin context.
- `GET /admin/api/composition`: default preset dump.
- `POST /admin/api/composition`: `{preset}` dump; requires `packages.read`.

These endpoints use the existing exact-origin/Host checks. A stale revision refuses the write. Dumps say `status: "live"` when active sessions are present, otherwise `"desired"`. `validation: "static"` still qualifies the desired tree: offline inspection does not prove executable registrations or enumerate registrations created by entry modules. Live records are accepted only while their worker's process identity matches. If process identity cannot be established, the worker omits live inspection without preventing sessions from running. Host validates real loop, adapter, compaction, persistence and sandbox catalogs before accepting composed startup; missing ids and a loop requiring disabled compaction are errors.

## Host lifecycle boundary

`resolveComposition(profile, {preset, admin, session, rows, catalog})` is the pure compiler. Embedders should supply catalogs for tools, UI modules and providers to validate those identifiers. `profileForComposition(profile, tree)` compiles a tree into a separate immutable Host profile for generation-based admission.

`createHost` automatically compiles a selected preset into its composition container. `Host.createSession` and hosted-session admission bind the session to that container's plugin generation. Different bundles can run side by side in the same daemon. Close and hibernation retain both bindings; reopening uses the original composition and generation. Session deletion releases both. Children inherit their parent's composition. Changing generation-owned choices through a live preset switch is refused; create a new session for the other composition.

Tools are filtered before model requests and discovery as well as at invocation. Skills are filtered for discovery, prompt preload, document reads and file reads. MCP tool visibility follows server prefixes or attested package identity. Package and plugin row choices constrain each container's registrations. Client module rosters and service admission use the session's retained generation plus its module/slot selection. A module loads only when all its declared slots are selected. Built-in conversation controls remain part of the Web host; `shell` selects optional plugin panels and slots.

Surface listeners are deployment choices resolved from the default preset at startup. `surfaces: []` makes `agh start` run the daemon without a Web listener or static Web server; local headless SDK access remains available. `web` enables the local Web surface, `http` enables remote API transport and package HTTP surfaces, and `acp` allows the local stdio ACP mode. Changing these choices requires restart. A headless session does not load optional Web modules, and does not stop listeners serving other sessions.

Complete runtime target deliveries remain owned by the generation runtime. Composition projects that catalog into each container, preserving resource-owned rows. Delivery is acknowledged only after all containers converge; retained sessions continue using their pinned generations. Live provider metadata is available through `Host.compositionSessions()` and the local inspection endpoints.

The read-only policy checks tool metadata and exact names at invocation, including loop-scheduled calls. It adds a refusal and does not widen existing approvals, sandbox limits, resource trust or network permissions. Unknown metadata does not satisfy read-only policy. Changing composition does not rewrite an existing session’s pinned loop or reopen its persistence store.

## Reviewed agent launch receipts

Ordinary agent launches and the restricted example-management facade use review tickets valid for 300 seconds. Keep the same `operationId` and payload when retrying an uncertain response: during the receipt retention window, a completed operation returns its original receipt; a different payload is refused, and failed or unknown operations are never dispatched again.

Receipts are retained for seven days after reaching a terminal state, and at least until the review ticket expires. An interrupted running operation becomes unknown once its ticket expires and is then retained for seven days. Existing terminal records without a completion timestamp receive a seven-day window from their first observation. Prepare/start writes and opportunistic receipt reads prune eligible records under the existing state lock, scanning at most 10,000 operations per call. Agent and example receipt reads remain available while a start or activation holds that lock. When retention timestamps would overflow the 16 MiB journal, they are persisted in a bounded 2 MiB `.dates` companion, bound to each exact record; keep the companion with the journal when copying the store. Interrupted writes can conservatively extend retention, never apply an unmatched timestamp. The 10,000-operation admission limit still refuses new work with `OVERLOADED` if retained records fill the store. Once a receipt is pruned, retrying its expired ticket is refused; prepare a new review for a new operation.

Developer examples are the [five mechanism teaching packages](../../examples/fde/README.md). This repository ships no product applications; the [demo scripts](../guide/demos.md) show the platform mechanisms.
