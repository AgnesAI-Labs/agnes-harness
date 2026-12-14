import { describe, expect, it } from 'vitest'
import {
  createMcpCatalogHub,
  McpCatalogNameConflictError,
  mcpCatalogHubFor,
} from '../../../src/mcp/server/catalog-hub.js'
import { MemFts } from '../../../testkit/mem-fts.js'
import { MemNamespace } from '../../../testkit/seam-init.js'

function row(name: string) {
  return { name, description: name, schema: '{}' }
}

describe('createMcpCatalogHub', () => {
  it('upserts one server catalog into the shared index', () => {
    const index = new MemFts()
    const hub = createMcpCatalogHub(index)
    hub.upsert('alpha', [row('a'), row('b')])
    expect(index.get('a')).toBeDefined()
    expect(index.get('b')).toBeDefined()
  })

  it('rejects a second server claiming an already-owned tool name and writes nothing for it', () => {
    const index = new MemFts()
    const hub = createMcpCatalogHub(index)
    hub.upsert('alpha', [row('shared')])
    expect(() => hub.upsert('beta', [row('shared')])).toThrow(McpCatalogNameConflictError)
    // alpha's original row is untouched by the rejected attempt.
    expect(index.get('shared')).toEqual(row('shared'))
  })

  it('the same server re-claiming its own name is not a conflict', () => {
    const index = new MemFts()
    const hub = createMcpCatalogHub(index)
    hub.upsert('alpha', [row('a')])
    expect(() => hub.upsert('alpha', [row('a')])).not.toThrow()
  })

  it('remove releases exactly one server and its tool names become claimable again', () => {
    const index = new MemFts()
    const hub = createMcpCatalogHub(index)
    hub.upsert('alpha', [row('a')])
    hub.upsert('beta', [row('b')])
    hub.remove('alpha')
    expect(index.get('a')).toBeUndefined()
    expect(index.get('b')).toBeDefined()
    // 'a' is claimable again now that alpha released it.
    expect(() => hub.upsert('beta', [row('a')])).not.toThrow()
  })

  it('remove on a server with no rows is a no-op', () => {
    const index = new MemFts()
    const hub = createMcpCatalogHub(index)
    hub.upsert('alpha', [row('a')])
    expect(() => hub.remove('never-registered')).not.toThrow()
    expect(index.get('a')).toBeDefined()
  })

  it('a re-upsert that drops a previously-owned name releases that claim, not just adds the new ones', () => {
    const index = new MemFts()
    const hub = createMcpCatalogHub(index)
    hub.upsert('alpha', [row('a'), row('b')])
    // alpha no longer contributes 'b'.
    hub.upsert('alpha', [row('a')])
    expect(index.get('b')).toBeUndefined()
    expect(hub.retirements?.()).toEqual([{ name: 'b', server: 'alpha' }])
    // 'b' is claimable by another server now.
    expect(() => hub.upsert('beta', [row('b')])).not.toThrow()
    expect(hub.retiredBy?.('b')).toBeUndefined()
  })

  it('clear releases every claim and empties the index', () => {
    const index = new MemFts()
    const hub = createMcpCatalogHub(index)
    hub.upsert('alpha', [row('a')])
    hub.clear()
    expect(index.get('a')).toBeUndefined()
    // 'a' is claimable again after clear.
    expect(() => hub.upsert('beta', [row('a')])).not.toThrow()
  })

  it('lists servers that are not ready by name, and only the reporting row instance drops one', () => {
    const hub = createMcpCatalogHub(new MemFts())
    const first = {}
    const second = {}
    hub.readiness('wiki', first, { name: 'Wiki', state: 'connecting' })
    hub.readiness('db', first, { name: 'Database', state: 'failed' })
    hub.readiness('gh', first, { name: 'GitHub', state: 'ready' })
    expect(hub.unready()).toEqual([
      { name: 'Database', state: 'failed' },
      { name: 'Wiki', state: 'connecting' },
    ])
    // A replacement row reports under the same server id; the old row's late disposal leaves it.
    hub.readiness('wiki', second, { name: 'Wiki', state: 'connecting' })
    hub.readiness('wiki', first)
    expect(hub.unready().map((server) => server.name)).toEqual(['Database', 'Wiki'])
    hub.readiness('wiki', second)
    hub.clear()
    expect(hub.unready()).toEqual([])
  })

  it('keeps diagnostics for overlapping server namespaces bound to the owner of the visible name', () => {
    const hub = createMcpCatalogHub(new MemFts())
    const name = 'mcp__team__db__list'
    const claimant = {}
    hub.upsert('team__db', [row(name)], claimant)
    hub.adjusted('team', claimant, {
      name: 'Team',
      renamed: [],
      skipped: [{ name: 'db__list', code: 'invalid-schema' }],
    })
    expect(hub.adjustments(() => true)).toEqual([])
    hub.remove('team__db', claimant)
    expect(hub.adjustments(() => true)).toEqual([])
    expect(hub.adjustments()).toHaveLength(1)
  })

  it('lists servers whose catalog skipped or renamed tools; an empty adjustment or the claimant drops one', () => {
    const hub = createMcpCatalogHub(new MemFts())
    const first = {}
    const wiki = { name: 'Wiki', skipped: [{ code: 'invalid-schema' as const, name: 'bad' }], renamed: [] }
    hub.adjusted('wiki', first, wiki)
    hub.adjusted('db', first, {
      name: 'Database',
      skipped: [],
      renamed: [{ name: 'q', as: 'mcp__db__q_1a2b3c4d' }],
    })
    hub.adjusted('gh', first, { name: 'GitHub', skipped: [], renamed: [] })
    expect(hub.adjustments().map((server) => server.name)).toEqual(['Database', 'Wiki'])
    hub.adjusted('db', {})
    hub.adjusted('db', first, { name: 'Database', skipped: [], renamed: [] })
    expect(hub.adjustments()).toEqual([wiki])
    hub.clear()
    expect(hub.adjustments()).toEqual([])
  })

  it('get reads through to the wrapped index, with no ownership check', () => {
    const index = new MemFts()
    const hub = createMcpCatalogHub(index)
    hub.upsert('alpha', [row('a')])
    expect(hub.get('a')).toEqual(row('a'))
    expect(hub.get('missing')).toBeUndefined()
  })

  it('search reads through to the wrapped index', () => {
    const index = new MemFts()
    const hub = createMcpCatalogHub(index)
    hub.upsert('alpha', [row('alpha_ping'), row('beta_pong')])
    expect(hub.search('ping', 5).map((hit) => hit.name)).toEqual(['alpha_ping'])
  })
})

describe('createMcpCatalogHub claimants (MCP-ROWS step 3: an update replaces a row under the same server id)', () => {
  it("a late remove from the outgoing row instance does not wipe the incoming instance's claim", () => {
    const index = new MemFts()
    const hub = createMcpCatalogHub(index)
    const outgoing = {}
    const incoming = {}
    hub.upsert('gh', [row('mcp_gh_old')], outgoing)
    // The incoming instance syncs before the outgoing one's asynchronous disposal finishes.
    hub.upsert('gh', [row('mcp_gh_new')], incoming)
    hub.remove('gh', outgoing)
    expect(index.get('mcp_gh_new')).toEqual(row('mcp_gh_new'))
    // The claim's own holder can still release it.
    hub.remove('gh', incoming)
    expect(index.get('mcp_gh_new')).toBeUndefined()
  })

  it('a remove without a claimant still releases unconditionally', () => {
    const index = new MemFts()
    const hub = createMcpCatalogHub(index)
    hub.upsert('gh', [row('mcp_gh_a')], {})
    hub.remove('gh')
    expect(index.get('mcp_gh_a')).toBeUndefined()
  })
})

/** A context like the one Host builds: one signal per Host, storage scoped to one owner. */
function hostContext(ns = new MemNamespace()) {
  const controller = new AbortController()
  return {
    ns,
    ctx: {
      signal: controller.signal,
      adapters: {
        storage: {
          table: (): never => {
            throw new Error('the tool index must not open SQL')
          },
          namespace: () => ns,
        },
      },
    },
  }
}

describe('mcpCatalogHubFor', () => {
  it('returns the same hub for every context of one Host, including a freshly built one', () => {
    const { ctx } = hostContext()
    const first = mcpCatalogHubFor(ctx)
    // Host builds a new context object per extension load; only the signal is shared.
    const rebuilt = {
      signal: ctx.signal,
      adapters: { storage: { table: ctx.adapters.storage.table, namespace: ctx.adapters.storage.namespace } },
    }
    expect(mcpCatalogHubFor(rebuilt)).toBe(first)
  })

  it('gives each Host its own hub, so two hosts in one process never share a catalog', () => {
    const a = mcpCatalogHubFor(hostContext().ctx)
    const b = mcpCatalogHubFor(hostContext().ctx)
    expect(a).not.toBe(b)
    a.upsert('alpha', [row('mcp_alpha_ping')])
    expect(b.get('mcp_alpha_ping')).toBeUndefined()
  })

  it('clears stale rows once, on the first call in a Host, and never again', () => {
    const ns = new MemNamespace()
    // A row a previous, killed Host left in the durable namespace.
    ns.set('mcp_stale_tool', row('mcp_stale_tool'))
    const { ctx } = hostContext(ns)

    const hub = mcpCatalogHubFor(ctx)
    expect(hub.get('mcp_stale_tool')).toBeUndefined()

    hub.upsert('alpha', [row('mcp_alpha_ping')])
    // A later call in the same Host (another row, a reload) must not wipe live claims.
    expect(mcpCatalogHubFor(ctx).get('mcp_alpha_ping')).toEqual(row('mcp_alpha_ping'))
  })
})
