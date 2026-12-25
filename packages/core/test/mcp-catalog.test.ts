import { presetDefaults } from '@agnes/core-common/step/preset'
import { MemoryStorage } from '@agnes/core-ledger/log/memory-storage'
import { scanAll } from '@agnes/core-ledger/log/scan-pages'
import type { ToolDef } from '@agnes/extension-api'
import { mcpPublicToolName, mcpServerExtensionId, mcpStablePrefix } from '@agnes/extension-api/mcp-naming'
import { Type } from '@sinclair/typebox'
import { describe, expect, it } from 'vitest'
import {
  admitTurnMcpCatalog,
  mcpCatalogAuthorized,
  restoreTurnMcpCatalog,
  searchCatalogAdmission,
  turnMcpBaselineEvent,
} from '../src/execution/turn/mcp-catalog.js'
import { createLoopContext } from '../src/loop/ports.js'
import { ResourceRegistry } from '../src/registry/resources.js'
import { ToolRegistry } from '../src/registry/tools.js'
import type { CurrentSessionRuntime } from '../src/runtime/current.js'
import { noopHooks } from '../src/step/session.js'
import { filteredTools, restoreToolFilter, toolFilterRule } from '../src/step/tool-filter.js'
import { fakeProvider, textTurn, toolTurn } from './helpers/fake-provider.js'
import { fakeSeams } from './helpers/fake-seams.js'
import { actor, openSession, readTool } from './helpers/open-session.js'

const ownerOf = (serverId: string) => ({
  source: mcpServerExtensionId(serverId),
  trust: 'builtin' as const,
  packageIdentity: '@agnes/base',
})

function pingTool(name: string, description: string, readOnly = true): ToolDef {
  const base = readTool(async () => ({ content: [{ type: 'text', text: 'pong' }] })) as ToolDef
  return { ...base, name, description, meta: { ...base.meta, isReadOnly: readOnly } }
}

function waitingSearch(
  serverId: string,
  entered: () => void,
  onDispose: () => void,
  capture?: (watch: (serverId: string, onWithdrawn: () => void) => () => void) => void,
): ToolDef {
  return searchStub(async (_args, ctx) => {
    const watch = ctx.tools.watchMcpCatalog
    if (!watch) throw new Error('missing catalog watch')
    capture?.(watch)
    let withdrawn = false
    let wake: (() => void) | undefined
    const stop = watch(serverId, () => {
      withdrawn = true
      wake?.()
    })
    try {
      entered()
      if (!withdrawn) {
        await new Promise<void>((resolve) => {
          wake = resolve
          if (withdrawn) resolve()
        })
      }
      return { content: [{ type: 'text', text: 'released' }] }
    } finally {
      stop()
      onDispose()
    }
  })
}

const CATALOG_SEARCH = {
  source: 'agnes/mcp-search',
  trust: 'builtin' as const,
  packageIdentity: '@agnes/base',
}

function addCatalogSearch(registry: ToolRegistry): void {
  registry.add(
    searchStub(async () => ({ content: [{ type: 'text', text: 'none' }] })),
    CATALOG_SEARCH,
  )
}

function searchStub(execute: ToolDef['execute']): ToolDef {
  const base = readTool() as ToolDef
  return {
    ...base,
    name: 'tool_search',
    description: 'Search tools',
    parameters: Type.Object(
      {
        query: Type.String({ minLength: 1, maxLength: 256 }),
        source: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
      },
      { additionalProperties: false },
    ),
    execute,
  }
}

describe('turn MCP catalog admission', () => {
  it('admits a late owned tool into the open turn and drops it when the recorded fingerprint no longer matches', async () => {
    const registry = new ToolRegistry()
    const name = mcpPublicToolName('lookup', 'ping')
    const source = ownerOf('lookup')
    let session!: Awaited<ReturnType<typeof openSession>>['session']
    registry.add(
      readTool(async (_args, ctx) => {
        const remove = registry.add(pingTool(name, 'Ping one'), source)
        await admitTurnMcpCatalog(session, 'lookup', ctx.signal)
        expect(session.turn?.snapshot.byName.has(name)).toBe(true)
        remove()
        registry.add(pingTool(name, 'Ping two'), source)
        const turn = session.turn
        const op = session.op()
        if (!turn || !op) throw new Error('expected an open turn')
        turn.snapshot = session.currentTools().snapshot(session.lastSeq)
        await restoreTurnMcpCatalog(session, op, turn)
        expect(turn.snapshot.byName.has(name)).toBe(false)
        return { content: [{ type: 'text', text: 'revoked' }] }
      }),
      { source: 'test', trust: 'builtin' },
    )
    const provider = fakeProvider([toolTurn('read', {}), textTurn('done')])
    const opened = await openSession({ provider, registry })
    session = opened.session
    await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'find ping' }] })
    expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
      'completed',
    )
    const admitted = await session.scan({ type: 'x/core/mcp-catalog-admitted', toSeq: session.lastSeq })
    expect(admitted).toHaveLength(1)
    expect(admitted[0]?.data).toMatchObject({ serverId: 'lookup', tools: [{ name }] })
    await session.close()
  })

  it('drops a retired MCP tool on the next request and refuses the stale call', async () => {
    const registry = new ToolRegistry()
    const name = mcpPublicToolName('lookup', 'ping')
    const remove = registry.add(pingTool(name, 'Ping'), ownerOf('lookup'))
    registry.add(
      readTool(async () => {
        remove()
        return { content: [{ type: 'text', text: 'removed' }] }
      }),
      { source: 'test', trust: 'builtin' },
    )
    const provider = fakeProvider([toolTurn('read', {}), toolTurn(name, {}), textTurn('done')])
    const { session } = await openSession({ provider, registry })
    try {
      await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'refresh tools' }] })
      await session.run({ until: 'turn-end', signal: new AbortController().signal })
      expect(provider.requests[0]?.tools.map((tool) => tool.name)).toContain(name)
      expect(provider.requests[1]?.tools.map((tool) => tool.name)).not.toContain(name)
      const results = await session.scan({ type: 'tool/result', toSeq: session.lastSeq })
      expect(results[1]?.data).toMatchObject({
        isError: true,
        content: [{ text: expect.stringContaining('retired') }],
      })
    } finally {
      await session.close()
    }
  })

  it('does not admit an owned tool hidden by the session allow list', async () => {
    const registry = new ToolRegistry()
    const name = mcpPublicToolName('lookup', 'ping')
    let session!: Awaited<ReturnType<typeof openSession>>['session']
    registry.add(
      readTool(async (_args, ctx) => {
        registry.add(pingTool(name, 'Ping'), ownerOf('lookup'))
        await admitTurnMcpCatalog(session, 'lookup', ctx.signal)
        return { content: [{ type: 'text', text: 'hidden' }] }
      }),
      { source: 'test', trust: 'builtin' },
    )
    const preset = presetDefaults()
    const provider = fakeProvider([toolTurn('read', {}), textTurn('done')])
    const opened = await openSession({
      provider,
      registry,
      preset: { ...preset, tools: { ...preset.tools, allow: ['read'] } },
    })
    session = opened.session
    await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'find ping' }] })
    expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
      'completed',
    )
    expect(await session.scan({ type: 'x/core/mcp-catalog-admitted', toSeq: session.lastSeq })).toEqual([])
    expect(mcpCatalogAuthorized(session, 'lookup')).toBe(false)
    expect(session.turn).toBeNull()
    await session.close()
  })

  it('keeps a pre-marker MCP tool and drops one registered after the turn baseline', async () => {
    const registry = new ToolRegistry()
    const early = mcpPublicToolName('early', 'ping')
    const late = mcpPublicToolName('late', 'ping')
    const provider = fakeProvider([textTurn('done')])
    const opened = await openSession({ provider, registry })
    const { session } = opened
    await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'start' }] })
    expect(await session.acceptInput()).toBe(true)
    expect(mcpCatalogAuthorized(session, 'early')).toBe(true)
    registry.add(pingTool(early, 'Early'), ownerOf('early'))
    const op = session.op()
    const turn = session.turn
    if (!op || !turn) throw new Error('expected an open turn')
    turn.snapshot = session.currentTools().snapshot(session.lastSeq)
    await restoreTurnMcpCatalog(session, op, turn)
    expect(turn.snapshot.byName.has(early)).toBe(true)
    expect(await session.scan({ type: 'x/core/mcp-catalog-baseline', toSeq: session.lastSeq })).toEqual([])
    const event = await turnMcpBaselineEvent(session)
    if (!event) throw new Error('expected a baseline')
    await session.append([event])
    registry.add(pingTool(late, 'Late'), ownerOf('late'))
    turn.snapshot = session.currentTools().snapshot(session.lastSeq)
    await restoreTurnMcpCatalog(session, op, turn)
    expect(turn.snapshot.byName.has(early)).toBe(true)
    expect(turn.snapshot.byName.has(late)).toBe(false)
    expect(await session.scan({ type: 'x/core/mcp-catalog-admitted', toSeq: session.lastSeq })).toEqual([])
    const baseline = await session.scan({ type: 'x/core/mcp-catalog-baseline', toSeq: session.lastSeq })
    expect(baseline).toHaveLength(1)
    expect(baseline[0]?.data).toMatchObject({ tools: [{ name: early }] })
    await session.close()
  })

  it('loads an allow-list name eagerly when tool_describe is filtered out', () => {
    const registry = new ToolRegistry()
    const base = readTool() as ToolDef
    registry.add(
      { ...base, name: 'later', meta: { ...base.meta, deferLoading: true } },
      { source: 's', trust: 'builtin' },
    )
    const filter = { deny: ['tool_describe'], allow: ['later'] }
    const view = filteredTools(
      registry,
      () => filter,
      () => (toolFilterRule(filter, 'tool_describe') ? (filter.allow ?? []) : []),
    )
    const implicit = filteredTools(registry, () => filter)
    expect(view.snapshot(1).defs.find((tool) => tool.name === 'later')?.meta.deferLoading).toBe(false)
    expect(implicit.snapshot(1).defs.find((tool) => tool.name === 'later')?.meta.deferLoading).toBe(false)
  })

  it('authorizes only the effective intersection of one owned server', async () => {
    const presetName = mcpPublicToolName('lookup', 'alpha')
    const sessionName = mcpPublicToolName('lookup', 'beta')
    const other = mcpPublicToolName('other', 'ping')
    const application = mcpPublicToolName('application', 'ping')
    const app = mcpPublicToolName('app', 'ping')
    const preset = presetDefaults()
    const opened = await openSession({
      provider: fakeProvider([]),
      preset: { ...preset, tools: { ...preset.tools, allow: [presetName, other, application] } },
    })
    const { session } = opened
    expect(application.startsWith(mcpStablePrefix('app'))).toBe(false)
    expect(app.startsWith(mcpStablePrefix('app'))).toBe(true)
    expect(mcpCatalogAuthorized(session, 'lookup')).toBe(true)
    expect(mcpCatalogAuthorized(session, 'app')).toBe(false)
    expect(mcpCatalogAuthorized(session, 'application')).toBe(true)
    session.toolFilter = { allow: [sessionName] }
    expect(mcpCatalogAuthorized(session, 'lookup')).toBe(false)
    expect(mcpCatalogAuthorized(session, 'other')).toBe(false)
    session.toolFilter = { allow: [presetName], deny: [presetName] }
    expect(mcpCatalogAuthorized(session, 'lookup')).toBe(false)
    await session.close()
    const open = await openSession({ provider: fakeProvider([]) })
    open.session.toolFilter = { deny: [presetName] }
    expect(mcpCatalogAuthorized(open.session, 'lookup')).toBe(true)
    await open.session.close()

    const roleTool = mcpPublicToolName('rolebox', 'ping')
    const delegated = await openSession({
      provider: fakeProvider([]),
      preset: { ...preset, tools: { ...preset.tools, allow: [presetName] } },
      roleDelegation: {
        role: { ref: '@fixture/roles#reader', title: { en: 'Reader' } },
        parentKey: 'parent',
        actor,
        tools: [roleTool],
        generationLimit: 3,
        maxFanOut: 2,
        permission: 'read-only',
        approvalPolicy: 'never',
        parentPolicy: 'default',
        parentTainted: false,
        sandboxRequired: true,
        filesystem: fakeSeams().sandbox.fsPolicy(),
      },
    })
    expect(mcpCatalogAuthorized(delegated.session, 'rolebox')).toBe(true)
    expect(mcpCatalogAuthorized(delegated.session, 'lookup')).toBe(false)
    await delegated.session.close()
    const emptyRole = await openSession({
      provider: fakeProvider([]),
      preset: { ...preset, tools: { ...preset.tools, allow: [presetName] } },
      roleDelegation: {
        role: { ref: '@fixture/roles#reader', title: { en: 'Reader' } },
        parentKey: 'parent',
        actor,
        tools: [],
        generationLimit: 3,
        maxFanOut: 2,
        permission: 'read-only',
        approvalPolicy: 'never',
        parentPolicy: 'default',
        parentTainted: false,
        sandboxRequired: true,
        filesystem: fakeSeams().sandbox.fsPolicy(),
      },
    })
    expect(mcpCatalogAuthorized(emptyRole.session, 'lookup')).toBe(false)
    await emptyRole.session.close()
  })

  it('attributes an overlapping public name to the attested owner', async () => {
    const shared = mcpPublicToolName('alpha__beta', 'ping')
    expect(mcpPublicToolName('alpha', 'beta__ping')).toBe(shared)
    const preset = presetDefaults()
    const allow = { ...preset, tools: { ...preset.tools, allow: [shared] } }
    const unresolved = await openSession({ provider: fakeProvider([]), preset: allow })
    expect(mcpCatalogAuthorized(unresolved.session, 'alpha')).toBe(true)
    expect(mcpCatalogAuthorized(unresolved.session, 'alpha__beta')).toBe(true)
    await unresolved.session.close()

    const foreign = new ToolRegistry()
    foreign.add(pingTool(shared, 'Ping'), { source: 'test', trust: 'builtin' })
    const unowned = await openSession({ provider: fakeProvider([]), registry: foreign, preset: allow })
    expect(mcpCatalogAuthorized(unowned.session, 'alpha')).toBe(true)
    expect(mcpCatalogAuthorized(unowned.session, 'alpha__beta')).toBe(true)
    await unowned.session.close()

    const longer = new ToolRegistry()
    longer.add(pingTool(shared, 'Ping'), ownerOf('alpha__beta'))
    const owned = await openSession({ provider: fakeProvider([]), registry: longer, preset: allow })
    expect(mcpCatalogAuthorized(owned.session, 'alpha')).toBe(false)
    expect(mcpCatalogAuthorized(owned.session, 'alpha__beta')).toBe(true)
    expect(owned.session.currentTools().resolve(shared)?.source.source).toBe(
      mcpServerExtensionId('alpha__beta'),
    )
    await owned.session.close()

    const shorter = new ToolRegistry()
    shorter.add(pingTool(shared, 'Ping'), ownerOf('alpha'))
    const remote = await openSession({ provider: fakeProvider([]), registry: shorter, preset: allow })
    expect(mcpCatalogAuthorized(remote.session, 'alpha')).toBe(true)
    expect(mcpCatalogAuthorized(remote.session, 'alpha__beta')).toBe(false)
    await remote.session.close()
  })

  it('settles a named search without waiting on a server that does not own the allowed tool', async () => {
    const shared = mcpPublicToolName('alpha__beta', 'ping')
    const registry = new ToolRegistry()
    registry.add(pingTool(shared, 'Ping'), ownerOf('alpha__beta'))
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let sawAuthorize = false
    let notices = 0
    registry.add(
      searchStub(async (_args, ctx) => {
        const authorize = ctx.tools.authorizeMcpCatalog
        const watch = ctx.tools.watchMcpCatalog
        if (!authorize || !watch) throw new Error('missing catalog authorization')
        sawAuthorize = true
        expect(authorize('alpha')).toBe(false)
        expect(authorize('alpha__beta')).toBe(true)
        const stop = watch('alpha', () => {
          notices += 1
        })
        try {
          expect(notices).toBeGreaterThan(0)
          if (authorize('alpha')) await gate
          return { content: [{ type: 'text', text: 'found' }] }
        } finally {
          stop()
        }
      }),
      { source: 'agnes/mcp-search', trust: 'builtin', packageIdentity: '@agnes/base' },
    )
    const preset = presetDefaults()
    const opened = await openSession({
      provider: fakeProvider([toolTurn('tool_search', { query: 'ping', source: 'alpha' }), textTurn('done')]),
      registry,
      preset: { ...preset, tools: { ...preset.tools, allow: ['tool_search', shared] } },
    })
    const { session } = opened
    try {
      await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'find ping' }] })
      expect((await session.run({ until: 'turn-end', signal: AbortSignal.timeout(3_500) })).reason).toBe(
        'completed',
      )
      expect(sawAuthorize).toBe(true)
      expect(notices).toBeGreaterThan(0)
      const seen = notices
      registry.add(pingTool(mcpPublicToolName('gamma', 'ping'), 'Other'), ownerOf('gamma'))
      expect(notices).toBe(seen)
      expect(await session.scan({ type: 'x/core/mcp-catalog-admitted', toSeq: session.lastSeq })).toEqual([])
    } finally {
      release()
      await session.close()
    }
  })

  it('still waits on the named server when that server owns the remote tool', async () => {
    const shared = mcpPublicToolName('alpha', 'beta__ping')
    const registry = new ToolRegistry()
    registry.add(pingTool(shared, 'Ping'), ownerOf('alpha'))
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let entered!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    let withdrawn = false
    let disposed = false
    registry.add(
      searchStub(async (_args, ctx) => {
        const authorize = ctx.tools.authorizeMcpCatalog
        const watch = ctx.tools.watchMcpCatalog
        if (!authorize || !watch) throw new Error('missing catalog watch')
        expect(authorize('alpha')).toBe(true)
        expect(authorize('alpha__beta')).toBe(false)
        const stop = watch('alpha', () => {
          withdrawn = true
        })
        try {
          entered()
          expect(withdrawn).toBe(false)
          await gate
          expect(withdrawn).toBe(false)
          return { content: [{ type: 'text', text: 'found' }] }
        } finally {
          stop()
          disposed = true
        }
      }),
      { source: 'agnes/mcp-search', trust: 'builtin', packageIdentity: '@agnes/base' },
    )
    const preset = presetDefaults()
    const opened = await openSession({
      provider: fakeProvider([toolTurn('tool_search', { query: 'ping', source: 'alpha' }), textTurn('done')]),
      registry,
      preset: { ...preset, tools: { ...preset.tools, allow: ['tool_search', shared] } },
    })
    const { session } = opened
    try {
      await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'find ping' }] })
      const pending = session.run({ until: 'turn-end', signal: AbortSignal.timeout(3_500) })
      await started
      expect(withdrawn).toBe(false)
      const early = await Promise.race([
        pending.then(() => 'done' as const),
        new Promise<'held'>((resolve) => setTimeout(() => resolve('held'), 250)),
      ])
      expect(early).toBe('held')
      expect(withdrawn).toBe(false)
      expect(disposed).toBe(false)
      release()
      expect((await pending).reason).toBe('completed')
      expect(disposed).toBe(true)
    } finally {
      release()
      await session.close()
    }
  })

  it('finishes a pending named search when another server becomes the attested owner', async () => {
    const shared = mcpPublicToolName('alpha__beta', 'ping')
    const registry = new ToolRegistry()
    let entered!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    let disposed = false
    let watch: ((serverId: string, onWithdrawn: () => void) => () => void) | undefined
    registry.add(
      waitingSearch(
        'alpha',
        entered,
        () => {
          disposed = true
        },
        (subscription) => {
          watch = subscription
        },
      ),
      { source: 'agnes/mcp-search', trust: 'builtin', packageIdentity: '@agnes/base' },
    )
    const preset = presetDefaults()
    const opened = await openSession({
      provider: fakeProvider([toolTurn('tool_search', { query: 'ping', source: 'alpha' }), textTurn('done')]),
      registry,
      preset: { ...preset, tools: { ...preset.tools, allow: ['tool_search', shared] } },
    })
    const { session } = opened
    try {
      await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'find ping' }] })
      const pending = session.run({ until: 'turn-end', signal: AbortSignal.timeout(3_500) })
      await started
      expect(disposed).toBe(false)
      registry.add(pingTool(shared, 'Ping'), ownerOf('alpha__beta'))
      expect((await pending).reason).toBe('completed')
      expect(disposed).toBe(true)
      expect(await session.scan({ type: 'x/core/mcp-catalog-admitted', toSeq: session.lastSeq })).toEqual([])
      let notices = 0
      const stop = watch?.('alpha', () => {
        notices += 1
      })
      expect(notices).toBeGreaterThan(0)
      stop?.()
      const seen = notices
      registry.add(pingTool(mcpPublicToolName('gamma', 'ping'), 'Other'), ownerOf('gamma'))
      expect(notices).toBe(seen)
    } finally {
      await session.close()
    }
  })

  it('finishes a pending named search when the session filter withdraws the server', async () => {
    const shared = mcpPublicToolName('alpha__beta', 'ping')
    const registry = new ToolRegistry()
    let entered!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    let disposed = false
    registry.add(
      waitingSearch('alpha', entered, () => {
        disposed = true
      }),
      { source: 'agnes/mcp-search', trust: 'builtin', packageIdentity: '@agnes/base' },
    )
    const opened = await openSession({
      provider: fakeProvider([toolTurn('tool_search', { query: 'ping', source: 'alpha' }), textTurn('done')]),
      registry,
    })
    const { session } = opened
    try {
      await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'find ping' }] })
      const pending = session.run({ until: 'turn-end', signal: AbortSignal.timeout(3_500) })
      await started
      registry.add(pingTool(shared, 'Ping'), ownerOf('alpha__beta'))
      const early = await Promise.race([
        pending.then(() => 'done' as const),
        new Promise<'held'>((resolve) => setTimeout(() => resolve('held'), 200)),
      ])
      expect(early).toBe('held')
      expect(disposed).toBe(false)
      await session.setToolFilter({ allow: ['tool_search', shared] })
      expect((await pending).reason).toBe('completed')
      expect(disposed).toBe(true)
      expect(await session.scan({ type: 'x/core/mcp-catalog-admitted', toSeq: session.lastSeq })).toEqual([])
    } finally {
      await session.close()
    }
  })

  it('reports an exact describe withdrawal through the tool context even if a sibling remains authorized', async () => {
    const server = 'alpha'
    const name = mcpPublicToolName(server, 'beta__ping')
    const sibling = mcpPublicToolName(server, 'other')
    const registry = new ToolRegistry()
    registry.add(pingTool(sibling, 'Sibling'), ownerOf(server))
    const notices: string[] = []
    const describe = searchStub(async (_args, ctx) => {
      const { authorizeMcpCatalog: authorize, watchMcpCatalog: watch } = ctx.tools
      if (!watch || !authorize) throw new Error('missing catalog authority')
      expect(authorize(server, name)).toBe(true)
      const stop = watch(server, () => notices.push('target'), name)
      const stopSibling = watch(server, () => notices.push('sibling'), sibling)
      const stopServer = watch(server, () => notices.push('server'))
      try {
        const remove = registry.add(pingTool(name, 'Foreign owner'), ownerOf('alpha__beta'))
        expect(authorize(server, name)).toBe(false)
        expect(authorize(server, sibling)).toBe(true)
        expect(authorize(server)).toBe(true)
        watch(server, () => notices.push('already withdrawn'), name)()
        remove()
        expect(authorize(server, name)).toBe(true)
        return { content: [{ type: 'text', text: 'recovered' }] }
      } finally {
        stop()
        stopSibling()
        stopServer()
      }
    })
    registry.add({ ...describe, name: 'tool_describe' }, CATALOG_SEARCH)
    const preset = presetDefaults()
    const { session } = await openSession({
      provider: fakeProvider([toolTurn('tool_describe', { query: name }), textTurn('done')]),
      registry,
      preset: { ...preset, tools: { ...preset.tools, allow: ['tool_describe', name, sibling] } },
    })
    try {
      await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'describe ping' }] })
      expect((await session.run({ until: 'turn-end', signal: AbortSignal.timeout(3_500) })).reason).toBe(
        'completed',
      )
      const [result] = await session.scan({ type: 'tool/result', toSeq: session.lastSeq })
      expect(result?.data).toMatchObject({ content: [{ type: 'text', text: 'recovered' }] })
      expect(notices.splice(0)).toEqual(['target', 'already withdrawn'])
      registry.add(pingTool(name, 'Foreign owner again'), ownerOf('alpha__beta'))
      expect(notices).toEqual([])
    } finally {
      await session.close()
    }
  })

  it('rechecks exact authority on session settings changes and releases throwing subscriptions', async () => {
    const server = 'lookup'
    const name = mcpPublicToolName(server, 'ping')
    const sibling = mcpPublicToolName(server, 'other')
    const registry = new ToolRegistry()
    registry.add(pingTool(name, 'Ping'), ownerOf(server))
    registry.add(pingTool(sibling, 'Sibling'), ownerOf(server))
    addCatalogSearch(registry)
    const { session } = await openSession({ provider: fakeProvider([]), registry })
    const notices: string[] = []
    try {
      const definition = registry.resolve('tool_search')
      if (!definition) throw new Error('missing discovery registration')
      const { authorizeMcpCatalog: authorize, watchMcpCatalog: watch } = searchCatalogAdmission(
        session,
        'tool_search',
        definition,
      )
      if (!watch || !authorize) throw new Error('missing catalog authority')
      const stop = watch(server, () => notices.push('target'), name)
      try {
        await session.setToolFilter({ deny: [name] })
        expect(authorize(server, name)).toBe(false)
        expect(authorize(server, sibling)).toBe(true)
        expect(authorize(server)).toBe(true)
        expect(notices).toEqual(['target'])
        expect(() =>
          watch(
            server,
            () => {
              notices.push('throwing')
              throw new Error('subscriber failed')
            },
            name,
          ),
        ).toThrow('subscriber failed')
      } finally {
        stop()
      }
      await session.setToolFilter({ deny: [sibling] })
      registry.add(pingTool(mcpPublicToolName(server, 'late'), 'Late'), ownerOf(server))
      expect(notices).toEqual(['target', 'throwing'])
    } finally {
      await session.close()
    }
  })

  it.each([
    ['tool_describe', { ...CATALOG_SEARCH, trust: 'trusted' as const }],
    ['tool_describe', { ...CATALOG_SEARCH, packageIdentity: '@fixture/plugin' }],
    ['tool_describe', { ...CATALOG_SEARCH, source: 'fixture/plugin' }],
    ['unrelated_tool', CATALOG_SEARCH],
  ] as const)('withholds discovery ports from out-of-scope registrations for %s', async (name, source) => {
    const registry = new ToolRegistry()
    registry.add(pingTool(name, 'Discovery lookalike'), source)
    const { session } = await openSession({ provider: fakeProvider([]), registry })
    try {
      const definition = registry.resolve(name)
      if (!definition) throw new Error('missing fixture registration')
      expect(searchCatalogAdmission(session, name, definition)).toEqual({})
    } finally {
      await session.close()
    }
  })
})

async function copyOf(opened: Awaited<ReturnType<typeof openSession>>) {
  const rows = await scanAll((query) => opened.log.scan(query), { fromSeq: 1, toSeq: opened.log.lastSeq })
  const opCells = structuredClone(opened.log.allRegisters().filter((row) => row.register === 'op.state'))
  return MemoryStorage.fromEvents('k', rows, { opCells })
}

async function holdLog(session: Awaited<ReturnType<typeof openSession>>['session']) {
  let release!: () => void
  let entered!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const started = new Promise<void>((resolve) => {
    entered = resolve
  })
  const pending = session.d.log.append(
    [session.ev('x/core/mcp-catalog-baseline', { turn: 0, tools: [] }, { ignorable: true })],
    {
      beforeCommit: async () => {
        entered()
        await gate
      },
    },
  )
  await started
  return { release: () => release(), pending }
}

describe('MCP catalog durability', () => {
  it('records an empty baseline when a pending catalog is known and the snapshot has no MCP tool', async () => {
    const registry = new ToolRegistry()
    const late = mcpPublicToolName('late', 'ping')
    const opened = await openSession({ provider: fakeProvider([textTurn('done')]), registry })
    const { session } = opened
    try {
      await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'start' }] })
      expect(await session.acceptInput()).toBe(true)
      expect(await turnMcpBaselineEvent(session)).toBeUndefined()
      const event = await turnMcpBaselineEvent(session, true)
      expect(event?.data).toMatchObject({ tools: [] })
      if (!event) throw new Error('expected a baseline')
      await session.append([event])
      registry.add(pingTool(late, 'Late'), ownerOf('late'))
      const turn = session.turn
      const op = session.op()
      if (!turn || !op) throw new Error('expected an open turn')
      turn.snapshot = session.currentTools().snapshot(session.lastSeq)
      await restoreTurnMcpCatalog(session, op, turn)
      expect(turn.snapshot.byName.has(late)).toBe(false)
    } finally {
      await session.close()
    }
  })

  it('freezes a mounted catalog at input acceptance and ignores one mounted only after that', async () => {
    const registry = new ToolRegistry()
    const resources = new ResourceRegistry()
    const late = mcpPublicToolName('late', 'ping')
    let mounted = true
    const currentRuntime = {
      current: (): CurrentSessionRuntime => ({
        tools: registry,
        hooks: noopHooks,
        resources,
        ...(mounted ? { mcpCatalogCanPublish: true } : {}),
      }),
    }
    const opened = await openSession({
      provider: fakeProvider([textTurn('done')]),
      registry,
      currentRuntime,
    })
    const { session } = opened
    try {
      await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'start' }] })
      expect(await session.acceptInput()).toBe(true)
      mounted = false
      const event = await turnMcpBaselineEvent(session)
      expect(event?.data).toMatchObject({ tools: [] })
      if (!event) throw new Error('expected a baseline')
      await session.append([event])
      registry.add(pingTool(late, 'Late'), ownerOf('late'))
      const turn = session.turn
      const op = session.op()
      if (!turn || !op) throw new Error('expected an open turn')
      turn.snapshot = session.currentTools().snapshot(session.lastSeq)
      await restoreTurnMcpCatalog(session, op, turn)
      expect(turn.snapshot.byName.has(late)).toBe(false)

      const laterRegistry = new ToolRegistry()
      const later = await openSession({
        provider: fakeProvider([textTurn('done')]),
        registry: laterRegistry,
        currentRuntime: {
          current: (): CurrentSessionRuntime => ({
            tools: laterRegistry,
            hooks: noopHooks,
            resources,
            ...(mounted ? { mcpCatalogCanPublish: true } : {}),
          }),
        },
      })
      try {
        mounted = false
        await later.session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'start' }] })
        expect(await later.session.acceptInput()).toBe(true)
        mounted = true
        expect(await turnMcpBaselineEvent(later.session)).toBeUndefined()
      } finally {
        await later.session.close()
      }
    } finally {
      await session.close()
    }
  })

  it('freezes a mounted catalog when the session has no published runtime view', async () => {
    const registry = new ToolRegistry()
    const resources = new ResourceRegistry()
    const late = mcpPublicToolName('late', 'ping')
    let mounted = true
    const currentRuntime = {
      current: (): CurrentSessionRuntime | undefined => undefined,
      mcpCatalogCanPublish: () => mounted,
    }
    const opened = await openSession({
      provider: fakeProvider([textTurn('done')]),
      registry,
      resources,
      currentRuntime,
    })
    const { session } = opened
    try {
      expect(session.d.currentRuntime?.current(session.key)).toBeUndefined()
      await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'start' }] })
      expect(await session.acceptInput()).toBe(true)
      mounted = false
      const event = await turnMcpBaselineEvent(session)
      expect(event?.data).toMatchObject({ tools: [] })
      if (!event) throw new Error('expected a baseline')
      await session.append([event])
      registry.add(pingTool(late, 'Late'), ownerOf('late'))
      const turn = session.turn
      const op = session.op()
      if (!turn || !op) throw new Error('expected an open turn')
      turn.snapshot = session.currentTools().snapshot(session.lastSeq)
      await restoreTurnMcpCatalog(session, op, turn)
      expect(turn.snapshot.byName.has(late)).toBe(false)

      mounted = false
      const later = await openSession({
        provider: fakeProvider([textTurn('done')]),
        registry: new ToolRegistry(),
        resources,
        currentRuntime,
      })
      try {
        await later.session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'start' }] })
        expect(await later.session.acceptInput()).toBe(true)
        mounted = true
        expect(await turnMcpBaselineEvent(later.session)).toBeUndefined()
      } finally {
        await later.session.close()
      }
    } finally {
      await session.close()
    }
  })

  it('keeps a markerless turn on the legacy fallback and drops a tool registered after an empty baseline', async () => {
    const registry = new ToolRegistry()
    const early = mcpPublicToolName('early', 'ping')
    const late = mcpPublicToolName('late', 'ping')
    registry.add(pingTool(early, 'Early'), ownerOf('early'))
    const opened = await openSession({ provider: fakeProvider([textTurn('later')]), registry })
    const { session } = opened
    await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'start' }] })
    expect(await session.acceptInput()).toBe(true)
    const historic = await copyOf(opened)
    const reopened = await openSession({
      provider: fakeProvider([textTurn('later')]),
      registry: (() => {
        const next = new ToolRegistry()
        next.add(pingTool(early, 'Early'), ownerOf('early'))
        return next
      })(),
      storage: historic,
      key: 'k',
      writerRunId: 'reopened',
    })
    await reopened.session.resume()
    expect(reopened.session.turn?.snapshot.byName.has(early)).toBe(true)
    await reopened.session.close()

    const event = await turnMcpBaselineEvent(session)
    expect(event?.data).toMatchObject({ tools: [{ name: early }] })
    if (!event) throw new Error('expected a baseline')
    await session.append([event])
    registry.add(pingTool(late, 'Late'), ownerOf('late'))
    const turn = session.turn
    const op = session.op()
    if (!turn || !op) throw new Error('expected an open turn')
    turn.snapshot = session.currentTools().snapshot(session.lastSeq)
    await restoreTurnMcpCatalog(session, op, turn)
    expect(turn.snapshot.byName.has(early)).toBe(true)
    expect(turn.snapshot.byName.has(late)).toBe(false)
    await session.close()
  })

  it('shows a streamed model call the same tools after restart, including a later admission and a deny', async () => {
    const registry = new ToolRegistry()
    const early = mcpPublicToolName('early', 'ping')
    const late = mcpPublicToolName('late', 'ping')
    const admitted = mcpPublicToolName('admitted', 'ping')
    registry.add(pingTool(early, 'Early'), ownerOf('early'))
    const opened = await openSession({ provider: fakeProvider([textTurn('done')]), registry })
    const { session } = opened
    await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'start' }] })
    expect(await session.acceptInput()).toBe(true)
    const ctx = await createLoopContext(session)
    const request = await ctx.prepareRequest({})
    const events = []
    for await (const event of ctx.model.stream(request, new AbortController().signal)) events.push(event)
    expect(events.some((event) => event.type === 'done')).toBe(true)
    registry.add(pingTool(late, 'Late'), ownerOf('late'))
    registry.add(pingTool(admitted, 'Admitted'), ownerOf('admitted'))
    await admitTurnMcpCatalog(session, 'admitted', new AbortController().signal)
    const baseline = await session.scan({ type: 'x/core/mcp-catalog-baseline', toSeq: session.lastSeq })
    expect(baseline).toHaveLength(1)
    expect(baseline[0]?.data).toMatchObject({ tools: [{ name: early }] })
    const stored = await copyOf(opened)
    const restarted = await openSession({
      provider: fakeProvider([textTurn('after')]),
      registry: (() => {
        const next = new ToolRegistry()
        next.add(pingTool(early, 'Early'), ownerOf('early'))
        next.add(pingTool(late, 'Late'), ownerOf('late'))
        next.add(pingTool(admitted, 'Admitted'), ownerOf('admitted'))
        return next
      })(),
      storage: stored,
      key: 'k',
      writerRunId: 'reopened',
    })
    await restarted.session.resume()
    expect(restarted.session.turn?.snapshot.byName.has(early)).toBe(true)
    expect(restarted.session.turn?.snapshot.byName.has(admitted)).toBe(true)
    expect(restarted.session.turn?.snapshot.byName.has(late)).toBe(false)
    await restarted.session.close()
    await session.setToolFilter({ deny: [early] })
    const deniedStore = await copyOf(opened)
    const denied = await openSession({
      provider: fakeProvider([textTurn('after')]),
      registry: (() => {
        const next = new ToolRegistry()
        next.add(pingTool(early, 'Early'), ownerOf('early'))
        next.add(pingTool(admitted, 'Admitted'), ownerOf('admitted'))
        return next
      })(),
      storage: deniedStore,
      key: 'k',
      writerRunId: 'denied',
    })
    await restoreToolFilter(denied.session)
    await denied.session.resume()
    expect(denied.session.turn?.snapshot.byName.has(early)).toBe(false)
    expect(denied.session.turn?.snapshot.byName.has(admitted)).toBe(true)
    await denied.session.close()
    await session.close()
  })

  it('does not restore an admission refused before it commits, and keeps one that did', async () => {
    const registry = new ToolRegistry()
    addCatalogSearch(registry)
    const name = mcpPublicToolName('lookup', 'ping')
    const opened = await openSession({ provider: fakeProvider([textTurn('later')]), registry })
    const { session } = opened
    await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'start' }] })
    expect(await session.acceptInput()).toBe(true)
    const baseline = await turnMcpBaselineEvent(session)
    if (!baseline) throw new Error('expected an empty baseline')
    expect(baseline.data).toMatchObject({ tools: [] })
    await session.append([baseline])
    registry.add(pingTool(name, 'Ping'), ownerOf('lookup'))
    const held = await holdLog(session)
    const controller = new AbortController()
    const admission = admitTurnMcpCatalog(session, 'lookup', controller.signal)
    await new Promise((resolve) => setTimeout(resolve, 0))
    controller.abort()
    held.release()
    await expect(admission).rejects.toMatchObject({ name: 'AbortError' })
    await held.pending
    expect(await session.scan({ type: 'x/core/mcp-catalog-admitted', toSeq: session.lastSeq })).toEqual([])
    expect(session.turn?.snapshot.byName.has(name)).toBe(false)
    const refused = await copyOf(opened)
    const reopened = await openSession({
      provider: fakeProvider([textTurn('later')]),
      registry: (() => {
        const next = new ToolRegistry()
        next.add(pingTool(name, 'Ping'), ownerOf('lookup'))
        return next
      })(),
      storage: refused,
      key: 'k',
      writerRunId: 'reopened',
    })
    await reopened.session.resume()
    expect(reopened.session.turn?.snapshot.byName.has(name)).toBe(false)
    await reopened.session.close()
    await session.close()

    const positive = new AbortController()
    const storage = new MemoryStorage()
    const proxy = new Proxy(storage, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver) as unknown
        if (property !== 'commit') return typeof value === 'function' ? value.bind(target) : value
        return async (key: string, tx: { events?: Array<{ type?: string }> }) => {
          const committed = await (value as MemoryStorage['commit']).call(target, key, tx as never)
          if (tx.events?.some((event) => event.type === 'x/core/mcp-catalog-admitted')) positive.abort()
          return committed
        }
      },
    }) as MemoryStorage
    const live = new ToolRegistry()
    addCatalogSearch(live)
    const committed = await openSession({
      provider: fakeProvider([textTurn('later')]),
      registry: live,
      storage: proxy,
    })
    await committed.session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'start' }] })
    expect(await committed.session.acceptInput()).toBe(true)
    const empty = await turnMcpBaselineEvent(committed.session)
    if (!empty) throw new Error('expected an empty baseline')
    await committed.session.append([empty])
    live.add(pingTool(name, 'Ping'), ownerOf('lookup'))
    await expect(admitTurnMcpCatalog(committed.session, 'lookup', positive.signal)).rejects.toMatchObject({
      name: 'AbortError',
    })
    expect(committed.session.turn?.snapshot.byName.has(name)).toBe(true)
    expect(
      await committed.session.scan({ type: 'x/core/mcp-catalog-admitted', toSeq: committed.session.lastSeq }),
    ).toHaveLength(1)
    const kept = await copyOf(committed)
    const restored = await openSession({
      provider: fakeProvider([textTurn('later')]),
      registry: (() => {
        const next = new ToolRegistry()
        next.add(pingTool(name, 'Ping'), ownerOf('lookup'))
        return next
      })(),
      storage: kept,
      key: 'k',
      writerRunId: 'reopened',
    })
    await restored.session.resume()
    expect(restored.session.turn?.snapshot.byName.has(name)).toBe(true)
    await restored.session.close()
    await committed.session.close()
  })

  it('drops an admission whose turn or eligibility changed before commit and leaves the log usable', async () => {
    const registry = new ToolRegistry()
    addCatalogSearch(registry)
    const name = mcpPublicToolName('lookup', 'ping')
    const preset = presetDefaults()
    const opened = await openSession({
      provider: fakeProvider([textTurn('later')]),
      registry,
      preset: { ...preset, tools: { ...preset.tools, allow: [name, 'read', 'tool_search'] } },
    })
    const { session } = opened
    await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'start' }] })
    expect(await session.acceptInput()).toBe(true)
    const baseline = await turnMcpBaselineEvent(session)
    if (!baseline) throw new Error('expected a baseline')
    await session.append([baseline])
    const remove = registry.add(pingTool(name, 'Ping one', true), ownerOf('lookup'))
    const held = await holdLog(session)
    const changed = admitTurnMcpCatalog(session, 'lookup', new AbortController().signal)
    await new Promise((resolve) => setTimeout(resolve, 0))
    remove()
    registry.add(pingTool(name, 'Ping two', false), ownerOf('lookup'))
    held.release()
    await changed
    await held.pending
    expect(await session.scan({ type: 'x/core/mcp-catalog-admitted', toSeq: session.lastSeq })).toEqual([])
    expect(session.turn?.snapshot.byName.has(name)).toBe(false)

    const saved = session.turn
    const again = await holdLog(session)
    const replaced = admitTurnMcpCatalog(session, 'lookup', new AbortController().signal)
    await new Promise((resolve) => setTimeout(resolve, 0))
    session.turn = null
    again.release()
    await replaced
    await again.pending
    session.turn = saved
    expect(await session.scan({ type: 'x/core/mcp-catalog-admitted', toSeq: session.lastSeq })).toEqual([])

    const narrowed = await holdLog(session)
    const hidden = admitTurnMcpCatalog(session, 'lookup', new AbortController().signal)
    await new Promise((resolve) => setTimeout(resolve, 0))
    session.toolFilter = { deny: [name] }
    narrowed.release()
    await hidden
    await narrowed.pending
    expect(await session.scan({ type: 'x/core/mcp-catalog-admitted', toSeq: session.lastSeq })).toEqual([])
    await session.append([
      session.ev('x/core/mcp-catalog-baseline', { turn: 0, tools: [] }, { ignorable: true }),
    ])
    await session.close()
  })
})
