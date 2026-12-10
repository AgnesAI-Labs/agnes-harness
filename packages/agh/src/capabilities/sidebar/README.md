# Sidebar entry capability (tool:sidebar)

## What this is

`tool:sidebar` is the capability surface that the AGH Harness workbench offers to plugins. A plugin registers an entry in the workbench sidebar with a title, icon, ordering, group, badge and panel address. When the user clicks the entry, the host opens the plugin panel in the main area and marks that entry as active.

The surface connects two things that used to sit apart: what a plugin can do, and where the user finds it. A memory plugin, for example, exposes its read and write operations as model tools through `ctx.tools.register`, and mounts its nebula panel on the sidebar through this capability. The two registrations stay independent.

Entries are mutable at runtime. A plugin can update the title or badge, hide the entry under a condition, or unregister it. A hidden or removed entry takes effect immediately, and an open panel collapses with it.

## Installation

The capability ships inside the AGH Harness workbench. Upgrading the workbench brings it in, and every plugin picks it up on the next load.

Install a plugin that uses the capability:

```bash
agh package add nebula-memory
```

The plugin declares `export` and `apply(ctx)` in `agnes.plugins[]`, and the host injects `ctx.sidebar` when the plugin loads.

## Configuration

Fields accepted by `ctx.sidebar.register(entry)`:

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `id` | `string` | yes | Unique entry id; a duplicate registration throws |
| `title` | `string` | yes | Label shown in the sidebar |
| `titleLocales` | `Record<string, string>` | no | Localized titles keyed by language tag, for example `zh-CN` |
| `icon` | `string` | no | Icon name or a same-origin image address |
| `order` | `number` | no | Sort weight, smaller comes first, default `100` |
| `group` | `string` | no | Group name; entries of the same group render next to each other |
| `url` | `string` | no | Panel address, either a same-origin path or an `https://` address |
| `badge` | function | no | Returns badge text; an empty value hides the badge |
| `visible` | function | no | Returns a boolean; `false` hides the entry and collapses its panel |
| `metadata` | `Record<string, unknown>` | no | Plugin-owned metadata, passed through unchanged |

Provide at least one of `url` and `render`. The host renders the panel by `url` when both are present.

## Usage

Register an entry and drop it when the plugin unloads:

```js
export function apply(ctx) {
  const dispose = ctx.sidebar.register({
    id: 'nebula-memory',
    title: 'Memory Nebula',
    titleLocales: { 'zh-CN': '记忆星云', en: 'Memory Nebula' },
    icon: 'sparkles',
    order: 40,
    url: '/plugins/nebula-memory/panel',
    badge: () => ctx.memory?.pending?.() ?? undefined,
  })

  ctx.on('dispose', dispose)
}
```

Common calls:

| Call | Effect |
| --- | --- |
| `ctx.sidebar.register(entry)` | Registers an entry and returns a disposer |
| `ctx.sidebar.update(id, patch)` | Patches an entry, for example a new title or badge |
| `ctx.sidebar.remove(id)` | Unregisters an entry |
| `ctx.sidebar.list()` | Returns current entries sorted by `order` |
| `ctx.sidebar.open(id)` | Opens an entry panel from code |
| `ctx.sidebar.close()` | Collapses the current panel |
| `ctx.sidebar.getActive()` | Returns the `id` of the active entry |
| `ctx.sidebar.subscribe(listener)` | Subscribes to snapshot changes and returns an unsubscribe function |

## Permissions and safety

- The entry `url` accepts same-origin paths and `https://` addresses; other protocols are rejected at registration time.
- Panel content renders inside the host sandbox and inherits no plugin runtime privileges.
- `badge` and `visible` run inside the host render loop, so keep them cheap and free of side effects.
- Entry `id` values are prefixed with the plugin package name, so plugins never overwrite each other.
- The disposer is bound to `ctx.on('dispose')`, so unloading a plugin leaves no stale entries behind.
- A throwing subscriber is isolated and never breaks other subscribers or the sidebar render.

## Troubleshooting

| Symptom | Where to look |
| --- | --- |
| No sidebar entry after installing a plugin | Check that `apply(ctx)` actually calls `ctx.sidebar.register`, and that the registration does not sit in a branch that never runs |
| Registration throws on a duplicate id | The same `id` was registered twice in one session; combine the package name with a feature name |
| The entry exists but clicking does nothing | Check that `url` is same-origin and that the host can reach that path |
| The entry disappears on its own | Either `visible` returned `false` or the plugin called `remove` |
| The badge never refreshes | After the underlying state changes, call `ctx.sidebar.update(id, {})` or surface that state through `subscribe` |
