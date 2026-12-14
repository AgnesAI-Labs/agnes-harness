import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type McpServerOpener, mcpPublicToolName, mcpServerExtensionId } from '@agnes/base'
import { describe, expect, it, vi } from 'vitest'
import { createMcpInitialCatalogs } from '../src/mcp-initial-catalogs.js'
import { createMcpRowRuntime } from '../src/mcp-row-runtime.js'
import {
  archivedHost,
  coldHost,
  forkCode,
  gatedOpener,
  namedEntry,
  runTurn,
  textDone,
  toolCall,
} from './mcp-cold-test-host.js'
import { fixtureTool } from './mcp-review-fixture.js'
import { ALPHA_PREFIX, BETA_PREFIX, cleanup, countingOpener, entry, tool } from './mcp-row-test-host.js'

describe('cold historical MCP catalogs', () => {
  it('projects retired names and diagnostic properties into only their authorized session requests', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'mcp-visible-notes-'))
    cleanup.push(() => rm(dataDir, { recursive: true, force: true }))
    let invalid = false
    const changed = new Map<string, () => void>()
    const opener: McpServerOpener = {
      async connect({ serverId }) {
        return {
          id: serverId,
          listTools: async () =>
            ['one', 'two'].map((suffix) => ({
              name: serverId + suffix,
              description: 'fixture',
              inputSchema: invalid
                ? { type: 'string', properties: { [serverId + suffix + 'Field']: { type: 'string' } } }
                : { type: 'object' },
            })),
          callTool: async () => ({ content: [] }),
          close: async () => {},
          onClose: () => () => {},
          onToolsChanged: (listener) => {
            changed.set(serverId, listener)
            return () => changed.delete(serverId)
          },
        }
      },
    }
    const rendered: string[] = []
    const capture = (request: unknown) => {
      rendered.push(JSON.stringify(request))
      return textDone()
    }
    const catalogs = createMcpInitialCatalogs()
    const { host } = await coldHost({ dataDir, opener, catalogs, script: [capture, capture] })
    cleanup.push(() => host.close())
    const runtime = createMcpRowRuntime({ host, opener, initialCatalogs: catalogs })
    await runtime.apply(
      ['alpha', 'beta'].map((id) =>
        entry(
          id,
          'r1',
          ['one', 'two'].map((suffix) => fixtureTool(id + suffix, 'fixture')),
        ),
      ),
    )
    const sessions = []
    for (const [id, prefix] of [
      ['alpha', ALPHA_PREFIX],
      ['beta', BETA_PREFIX],
    ] as const) {
      const name = prefix + id + 'one'
      await vi.waitFor(() => expect(tool(host, name)).toBeDefined())
      const session = await host.createSession({ key: id, cwd: dataDir })
      await session.setToolFilter({ allow: ['tool_search', name] })
      sessions.push(session)
    }
    invalid = true
    for (const notify of changed.values()) notify()
    await vi.waitFor(() => {
      for (const id of ['alpha', 'beta']) expect(runtime.status(id)?.skippedToolCount).toBe(2)
    })
    for (const session of sessions) {
      await session.enqueue('next-turn', {
        actor: session.d.actor,
        content: [{ type: 'text', text: 'inspect' }],
      })
      await expect(runTurn(session, host, runtime, session.key)).resolves.toMatchObject({
        reason: 'completed',
      })
    }
    for (const [i, id] of ['alpha', 'beta'].entries()) {
      const request = rendered[i]
      expect(request).toContain(id + 'oneField')
      expect(request).toContain((i ? BETA_PREFIX : ALPHA_PREFIX) + id + 'one')
      expect(request).not.toContain(id + 'two')
      expect(request).not.toContain((i ? 'alpha' : 'beta') + 'one')
    }
  })

  it('finishes an ordinary message while an unrelated server loads, then uses the named server in that turn', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'mcp-cold-join-'))
    const archiveOpener = countingOpener()
    const archived = await archivedHost({
      dataDir,
      entries: [namedEntry('lookup', 'Lookup'), namedEntry('unrelated', 'Unrelated')],
      key: 'historical-mcp',
      opener: archiveOpener.opener,
    })
    await forkCode(archived.host)
    await archived.session.close()
    await archived.host.close()

    const gate = gatedOpener()
    const catalogs = createMcpInitialCatalogs()
    const ping = mcpPublicToolName('lookup', 'ping')
    let lookupAsked = false
    let discovery = ''
    const opened = await coldHost({
      dataDir,
      opener: gate.opener,
      catalogs,
      script: [
        () => [
          { type: 'text_delta' as const, delta: 'hello' },
          { type: 'done' as const, reason: 'stop' as const },
        ],
        () => {
          lookupAsked = true
          gate.release('lookup')
          return toolCall('tool_search', { query: 'Lookup', source: 'Lookup' })
        },
        (request) => {
          if (!request.tools.some((tool) => tool.name === ping)) throw new Error(`missing ${ping}`)
          discovery = JSON.stringify(request.messages.findLast((m) => m.role === 'tool_result'))
          return toolCall(ping, {})
        },
        () => textDone(),
      ],
    })
    cleanup.push(() => opened.host.close())
    const runtime = createMcpRowRuntime({
      host: opened.host,
      opener: gate.opener,
      initialCatalogs: catalogs,
    })
    const applying = runtime.apply([namedEntry('lookup', 'Lookup'), namedEntry('unrelated', 'Unrelated')])
    cleanup.push(() =>
      applying.then(
        () => undefined,
        () => undefined,
      ),
    )
    cleanup.push(async () => {
      gate.release('lookup')
      gate.release('unrelated')
    })
    await vi.waitFor(() => expect(gate.started).toEqual(expect.arrayContaining(['lookup', 'unrelated'])))
    const session = await opened.host.createSession({ key: 'historical-mcp', cwd: dataDir })
    expect(session.pluginGenerationId).toBe(archived.pin)

    const helloAt = performance.now()
    await session.enqueue('next-turn', {
      actor: session.d.actor,
      content: [{ type: 'text', text: 'hello' }],
      kind: 'prompt',
    })
    await expect(runTurn(session, opened.host, runtime, 'hello')).resolves.toMatchObject({
      reason: 'completed',
    })
    expect(performance.now() - helloAt).toBeLessThan(2_000)
    expect(gate.listed).toEqual([])
    expect(lookupAsked).toBe(false)

    await session.enqueue('next-turn', {
      actor: session.d.actor,
      content: [{ type: 'text', text: 'use Lookup' }],
      kind: 'prompt',
    })
    await expect(runTurn(session, opened.host, runtime, 'lookup')).resolves.toMatchObject({
      reason: 'completed',
    })
    const results = JSON.stringify(await session.scan({ type: 'tool/result', toSeq: session.lastSeq }))
    expect(discovery).toContain(ping)
    expect(discovery).toContain('next request')
    expect(discovery).not.toContain('new turn')
    expect(results).toContain('pong')
    expect(results).toContain(ping)
    const admitted = await session.scan({ type: 'x/core/mcp-catalog-admitted', toSeq: session.lastSeq })
    expect(admitted.map((row) => (row.data as { serverId?: string }).serverId)).toContain('lookup')
    expect(gate.listed).toContain('lookup')
    expect(gate.listed).not.toContain('unrelated')
    await session.close()
  }, 30_000)

  it('puts an allow-listed tool in the first request by joining only that server', async () => {
    const ping = mcpPublicToolName('lookup', 'ping')
    const allowed = {
      name: 'standard',
      extends: 'base',
      disclosure: 'standard',
      model: { route: { primary: 'default' } },
      tools: { allow: [ping] },
    }
    const dataDir = await mkdtemp(join(tmpdir(), 'mcp-cold-allow-'))
    const archiveOpener = countingOpener()
    const archived = await archivedHost({
      dataDir,
      entries: [namedEntry('lookup', 'Lookup'), namedEntry('unrelated', 'Unrelated')],
      key: 'allow-mcp',
      opener: archiveOpener.opener,
      presets: { standard: allowed },
    })
    await forkCode(archived.host)
    await archived.session.close()
    await archived.host.close()

    const gate = gatedOpener()
    const catalogs = createMcpInitialCatalogs()
    let calls = 0
    const opened = await coldHost({
      dataDir,
      opener: gate.opener,
      catalogs,
      presets: { standard: allowed },
      script: [
        (request) => {
          calls += 1
          if (!request.tools.some((tool) => tool.name === ping)) throw new Error(`missing ${ping}`)
          return toolCall(ping, {})
        },
        () => textDone(),
      ],
    })
    cleanup.push(() => opened.host.close())
    const runtime = createMcpRowRuntime({
      host: opened.host,
      opener: gate.opener,
      initialCatalogs: catalogs,
    })
    const applying = runtime.apply([namedEntry('lookup', 'Lookup'), namedEntry('unrelated', 'Unrelated')])
    cleanup.push(() =>
      applying.then(
        () => undefined,
        () => undefined,
      ),
    )
    cleanup.push(async () => {
      gate.release('lookup')
      gate.release('unrelated')
    })
    await vi.waitFor(() => expect(gate.started).toContain('lookup'))
    const session = await opened.host.createSession({ key: 'allow-mcp', cwd: dataDir })
    await session.enqueue('next-turn', {
      actor: session.d.actor,
      content: [{ type: 'text', text: 'ping' }],
      kind: 'prompt',
    })
    const pending = runTurn(session, opened.host, runtime, 'allow')
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(calls).toBe(0)
    const releasedAt = performance.now()
    gate.release('lookup')
    await expect(pending).resolves.toMatchObject({ reason: 'completed' })
    expect(performance.now() - releasedAt).toBeLessThan(3_000)
    const results = JSON.stringify(await session.scan({ type: 'tool/result', toSeq: session.lastSeq }))
    expect(results).toContain('pong')
    expect(gate.listed).toContain('lookup')
    expect(gate.listed).not.toContain('unrelated')
    await session.close()
  }, 30_000)

  it('calls the provider while a shorter overlapping server is still held', async () => {
    const ping = mcpPublicToolName('alpha__beta', 'ping')
    expect(mcpPublicToolName('alpha', 'beta__ping')).toBe(ping)
    const allowed = {
      name: 'standard',
      extends: 'base',
      disclosure: 'standard',
      model: { route: { primary: 'default' } },
      tools: { allow: [ping] },
    }
    const dataDir = await mkdtemp(join(tmpdir(), 'mcp-cold-overlap-'))
    const archiveOpener = countingOpener()
    const archived = await archivedHost({
      dataDir,
      entries: [namedEntry('alpha__beta', 'Longer'), namedEntry('alpha', 'Alpha')],
      key: 'overlap-mcp',
      opener: archiveOpener.opener,
      presets: { standard: allowed },
    })
    await forkCode(archived.host)
    await archived.session.close()
    await archived.host.close()

    const gate = gatedOpener()
    const catalogs = createMcpInitialCatalogs()
    let calls = 0
    const opened = await coldHost({
      dataDir,
      opener: gate.opener,
      catalogs,
      presets: { standard: allowed },
      script: [
        (request) => {
          calls += 1
          if (!request.tools.some((tool) => tool.name === ping)) throw new Error(`missing ${ping}`)
          return toolCall(ping, {})
        },
        () => textDone(),
      ],
    })
    cleanup.push(() => opened.host.close())
    const runtime = createMcpRowRuntime({
      host: opened.host,
      opener: gate.opener,
      initialCatalogs: catalogs,
    })
    const applying = runtime.apply([namedEntry('alpha__beta', 'Longer'), namedEntry('alpha', 'Alpha')])
    cleanup.push(() =>
      applying.then(
        () => undefined,
        () => undefined,
      ),
    )
    cleanup.push(async () => {
      gate.release('alpha__beta')
      gate.release('alpha')
    })
    await vi.waitFor(() => expect(gate.started).toEqual(expect.arrayContaining(['alpha', 'alpha__beta'])))
    const session = await opened.host.createSession({ key: 'overlap-mcp', cwd: dataDir })
    await session.enqueue('next-turn', {
      actor: session.d.actor,
      content: [{ type: 'text', text: 'ping' }],
      kind: 'prompt',
    })
    const pending = runTurn(session, opened.host, runtime, 'overlap')
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(calls).toBe(0)
    gate.release('alpha__beta')
    await vi.waitFor(() => expect(calls).toBeGreaterThan(0))
    expect(gate.listed).toContain('alpha__beta')
    expect(gate.listed).not.toContain('alpha')
    await expect(pending).resolves.toMatchObject({ reason: 'completed' })
    const results = JSON.stringify(await session.scan({ type: 'tool/result', toSeq: session.lastSeq }))
    expect(results).toContain('pong')
    expect(gate.listed).not.toContain('alpha')
    await session.close()
  }, 30_000)

  it('still waits for alpha when alpha owns a remote tool named beta__ping', async () => {
    const ping = mcpPublicToolName('alpha', 'beta__ping')
    const allowed = {
      name: 'standard',
      extends: 'base',
      disclosure: 'standard',
      model: { route: { primary: 'default' } },
      tools: { allow: [ping] },
    }
    const dataDir = await mkdtemp(join(tmpdir(), 'mcp-cold-remote-'))
    const archiveOpener = countingOpener()
    const archived = await archivedHost({
      dataDir,
      entries: [namedEntry('alpha', 'Alpha', 'beta__ping'), namedEntry('alpha__beta', 'Longer', 'other')],
      key: 'remote-mcp',
      opener: archiveOpener.opener,
      presets: { standard: allowed },
    })
    await forkCode(archived.host)
    await archived.session.close()
    await archived.host.close()

    const gate = gatedOpener((id) => (id === 'alpha' ? 'beta__ping' : 'other'))
    const catalogs = createMcpInitialCatalogs()
    let calls = 0
    const opened = await coldHost({
      dataDir,
      opener: gate.opener,
      catalogs,
      presets: { standard: allowed },
      script: [
        (request) => {
          calls += 1
          if (!request.tools.some((tool) => tool.name === ping)) throw new Error(`missing ${ping}`)
          return toolCall(ping, {})
        },
        () => textDone(),
      ],
    })
    cleanup.push(() => opened.host.close())
    const runtime = createMcpRowRuntime({
      host: opened.host,
      opener: gate.opener,
      initialCatalogs: catalogs,
    })
    const applying = runtime.apply([
      namedEntry('alpha', 'Alpha', 'beta__ping'),
      namedEntry('alpha__beta', 'Longer', 'other'),
    ])
    cleanup.push(() =>
      applying.then(
        () => undefined,
        () => undefined,
      ),
    )
    cleanup.push(async () => {
      gate.release('alpha')
      gate.release('alpha__beta')
    })
    await vi.waitFor(() => expect(gate.started).toEqual(expect.arrayContaining(['alpha', 'alpha__beta'])))
    const session = await opened.host.createSession({ key: 'remote-mcp', cwd: dataDir })
    await session.enqueue('next-turn', {
      actor: session.d.actor,
      content: [{ type: 'text', text: 'ping' }],
      kind: 'prompt',
    })
    const pending = runTurn(session, opened.host, runtime, 'remote')
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(calls).toBe(0)
    gate.release('alpha')
    await vi.waitFor(() => expect(calls).toBeGreaterThan(0))
    expect(gate.listed).toContain('alpha')
    expect(gate.listed).not.toContain('alpha__beta')
    await expect(pending).resolves.toMatchObject({ reason: 'completed' })
    const results = JSON.stringify(await session.scan({ type: 'tool/result', toSeq: session.lastSeq }))
    expect(results).toContain('pong')
    expect(gate.listed).not.toContain('alpha__beta')
    await session.close()
  }, 30_000)

  it.each([
    ['alpha__beta', 'alpha', false],
    ['alpha', 'alpha__beta', false],
    ['alpha__beta', 'alpha', true],
  ] as const)(
    'ends a named search while %s owns the tool and %s stays held (worker filter %s)',
    async (ownerId, selectedId, throughWorker) => {
      const shared = mcpPublicToolName('alpha__beta', 'ping')
      const allowed = {
        name: 'standard',
        extends: 'base',
        disclosure: 'standard',
        model: { route: { primary: 'default' } },
        tools: { allow: ['tool_search', shared] },
      }
      const dataDir = await mkdtemp(join(tmpdir(), 'mcp-cold-named-owner-'))
      const entries = [namedEntry('alpha', 'Alpha', 'beta__ping'), namedEntry('alpha__beta', 'Longer')]
      const archived = await archivedHost({
        dataDir,
        entries,
        key: 'named-mcp',
        opener: countingOpener().opener,
        ...(!throughWorker ? { presets: { standard: allowed } } : {}),
      })
      await forkCode(archived.host)
      await archived.session.close()
      await archived.host.close()

      const gate = gatedOpener((id) => (id === 'alpha' ? 'beta__ping' : 'ping'))
      const catalogs = createMcpInitialCatalogs()
      let providerCalls = 0
      const opened = await coldHost({
        dataDir,
        opener: gate.opener,
        catalogs,
        ...(!throughWorker ? { presets: { standard: allowed } } : {}),
        script: [
          () => {
            providerCalls += 1
            return toolCall('tool_search', { source: selectedId, query: 'ping' })
          },
          () => {
            providerCalls += 1
            return textDone()
          },
        ],
      })
      cleanup.push(() => opened.host.close())
      const runtime = createMcpRowRuntime({
        host: opened.host,
        opener: gate.opener,
        initialCatalogs: catalogs,
      })
      const applying = runtime.apply(entries)
      cleanup.push(() =>
        applying.then(
          () => undefined,
          () => undefined,
        ),
      )
      cleanup.push(async () => {
        gate.release('alpha')
        gate.release('alpha__beta')
      })
      await vi.waitFor(() => expect(gate.started).toEqual(expect.arrayContaining(['alpha', 'alpha__beta'])))
      const session = await opened.host.createSession({ key: 'named-mcp', cwd: dataDir })
      await session.enqueue('next-turn', {
        actor: session.d.actor,
        content: [{ type: 'text', text: 'search for ping' }],
        kind: 'prompt',
      })
      const pending = throughWorker
        ? runTurn(session, opened.host, runtime, 'filter-during-search')
        : session.run({ until: 'turn-end', signal: AbortSignal.timeout(3_500) })
      await vi.waitFor(() => expect(providerCalls).toBe(1))
      await new Promise((resolve) => setTimeout(resolve, 150))
      gate.release(ownerId)
      await vi.waitFor(() => {
        expect(session.currentTools().resolve(shared)?.source.source).toBe(mcpServerExtensionId(ownerId))
      })
      const marked = performance.now()
      if (throughWorker) await session.setToolFilter({ allow: ['tool_search', shared] })
      await vi.waitFor(() => expect(providerCalls).toBe(2), { timeout: 2_000 })
      expect(performance.now() - marked).toBeLessThan(2_000)
      expect(gate.listed).not.toContain(selectedId)
      expect(await session.scan({ type: 'x/core/mcp-catalog-admitted', toSeq: session.lastSeq })).toEqual([])
      await expect(pending).resolves.toMatchObject({ reason: 'completed' })
      await session.close()
    },
    30_000,
  )

  it('keeps a named search waiting while its owning server is still connecting', async () => {
    const shared = mcpPublicToolName('alpha', 'beta__ping')
    const allowed = {
      name: 'standard',
      extends: 'base',
      disclosure: 'standard',
      model: { route: { primary: 'default' } },
      tools: { allow: ['tool_search', shared] },
    }
    const dataDir = await mkdtemp(join(tmpdir(), 'mcp-cold-named-owner-'))
    const entries = [namedEntry('alpha', 'Alpha', 'beta__ping'), namedEntry('alpha__beta', 'Longer')]
    const archived = await archivedHost({
      dataDir,
      entries,
      key: 'named-owner-mcp',
      opener: countingOpener().opener,
      presets: { standard: allowed },
    })
    await forkCode(archived.host)
    await archived.session.close()
    await archived.host.close()

    const gate = gatedOpener((id) => (id === 'alpha' ? 'beta__ping' : 'ping'))
    const catalogs = createMcpInitialCatalogs()
    let providerCalls = 0
    const opened = await coldHost({
      dataDir,
      opener: gate.opener,
      catalogs,
      presets: { standard: allowed },
      script: [
        () => {
          providerCalls += 1
          return toolCall('tool_search', { source: 'alpha', query: 'ping' })
        },
        () => {
          providerCalls += 1
          return textDone()
        },
      ],
    })
    cleanup.push(() => opened.host.close())
    const runtime = createMcpRowRuntime({
      host: opened.host,
      opener: gate.opener,
      initialCatalogs: catalogs,
    })
    const applying = runtime.apply(entries)
    cleanup.push(() =>
      applying.then(
        () => undefined,
        () => undefined,
      ),
    )
    cleanup.push(async () => {
      gate.release('alpha')
      gate.release('alpha__beta')
    })
    await vi.waitFor(() => expect(gate.started).toEqual(expect.arrayContaining(['alpha', 'alpha__beta'])))
    const session = await opened.host.createSession({ key: 'named-owner-mcp', cwd: dataDir })
    await session.enqueue('next-turn', {
      actor: session.d.actor,
      content: [{ type: 'text', text: 'search for ping' }],
      kind: 'prompt',
    })
    const pending = session.run({ until: 'turn-end', signal: AbortSignal.timeout(3_500) })
    await vi.waitFor(() => expect(providerCalls).toBe(1))
    const early = await Promise.race([
      pending.then(() => 'done' as const),
      new Promise<'held'>((resolve) => setTimeout(() => resolve('held'), 300)),
    ])
    expect(early).toBe('held')
    expect(gate.listed).not.toContain('alpha')
    expect(gate.listed).not.toContain('alpha__beta')
    gate.release('alpha')
    await vi.waitFor(() => expect(providerCalls).toBe(2))
    expect(gate.listed).toContain('alpha')
    expect(gate.listed).not.toContain('alpha__beta')
    await expect(pending).resolves.toMatchObject({ reason: 'completed' })
    const admitted = await session.scan({ type: 'x/core/mcp-catalog-admitted', toSeq: session.lastSeq })
    expect(admitted.every((row) => (row.data as { serverId?: string }).serverId !== 'alpha__beta')).toBe(true)
    await session.close()
  }, 30_000)

  it.each(['alpha__beta', 'Alpha Beta'])(
    'joins alpha__beta from the first-turn query %s without a source argument',
    async (query) => {
      const dataDir = await mkdtemp(join(tmpdir(), 'mcp-cold-query-name-'))
      const entries = [namedEntry('alpha', 'Alpha'), namedEntry('alpha__beta', 'Alpha Beta')]
      const archived = await archivedHost({
        dataDir,
        entries,
        key: 'query-name-mcp',
        opener: countingOpener().opener,
      })
      await forkCode(archived.host)
      await archived.session.close()
      await archived.host.close()

      const gate = gatedOpener()
      const catalogs = createMcpInitialCatalogs()
      let providerCalls = 0
      const opened = await coldHost({
        dataDir,
        opener: gate.opener,
        catalogs,
        script: [
          () => {
            providerCalls += 1
            return toolCall('tool_search', { query })
          },
          () => {
            providerCalls += 1
            return textDone()
          },
        ],
      })
      cleanup.push(() => opened.host.close())
      const runtime = createMcpRowRuntime({
        host: opened.host,
        opener: gate.opener,
        initialCatalogs: catalogs,
      })
      const applying = runtime.apply(entries)
      cleanup.push(() =>
        applying.then(
          () => undefined,
          () => undefined,
        ),
      )
      cleanup.push(async () => {
        gate.release('alpha')
        gate.release('alpha__beta')
      })
      await vi.waitFor(() => expect(gate.started).toEqual(expect.arrayContaining(['alpha', 'alpha__beta'])))
      gate.release('alpha')
      await vi.waitFor(() => expect(gate.listed).toContain('alpha'))
      const session = await opened.host.createSession({ key: 'query-name-mcp', cwd: dataDir })
      await session.enqueue('next-turn', {
        actor: session.d.actor,
        content: [{ type: 'text', text: 'search' }],
        kind: 'prompt',
      })
      const pending = session.run({ until: 'turn-end', signal: AbortSignal.timeout(3_500) })
      await vi.waitFor(() => expect(providerCalls).toBe(1))
      const early = await Promise.race([
        pending.then(() => 'done' as const),
        new Promise<'held'>((resolve) => setTimeout(() => resolve('held'), 300)),
      ])
      expect(early).toBe('held')
      expect(gate.listed).not.toContain('alpha__beta')
      gate.release('alpha__beta')
      await vi.waitFor(() => expect(providerCalls).toBe(2))
      expect(gate.listed).toContain('alpha__beta')
      await expect(pending).resolves.toMatchObject({ reason: 'completed' })
      const admitted = await session.scan({ type: 'x/core/mcp-catalog-admitted', toSeq: session.lastSeq })
      expect(admitted.map((row) => (row.data as { serverId?: string }).serverId)).toContain('alpha__beta')
      await session.close()
    },
    30_000,
  )

  it.each(['alpha__beta', 'Desk Plus'] as const)(
    'finishes a query for failed %s without joining the shorter live server',
    async (query) => {
      const dataDir = await mkdtemp(join(tmpdir(), 'mcp-cold-failed-exact-'))
      const entries = [namedEntry('alpha', 'Desk'), namedEntry('alpha__beta', 'Desk Plus')]
      const archived = await archivedHost({
        dataDir,
        entries,
        key: 'failed-exact-mcp',
        opener: countingOpener().opener,
      })
      await forkCode(archived.host)
      await archived.session.close()
      await archived.host.close()

      const gate = gatedOpener()
      const opener: McpServerOpener = {
        async connect(definition, signal) {
          if (definition.serverId === 'alpha__beta') throw new Error('synthetic failed exact source')
          return gate.opener.connect(definition, signal)
        },
      }
      const catalogs = createMcpInitialCatalogs()
      let providerCalls = 0
      const opened = await coldHost({
        dataDir,
        opener,
        catalogs,
        script: [
          () => {
            providerCalls += 1
            return toolCall('tool_search', { query })
          },
          () => {
            providerCalls += 1
            return textDone()
          },
        ],
      })
      cleanup.push(() => opened.host.close())
      const runtime = createMcpRowRuntime({
        host: opened.host,
        opener,
        initialCatalogs: catalogs,
      })
      const applying = runtime.apply(entries)
      cleanup.push(() =>
        applying.then(
          () => undefined,
          () => undefined,
        ),
      )
      cleanup.push(async () => {
        gate.release('alpha')
      })
      await vi.waitFor(() => {
        expect(gate.started).toContain('alpha')
        expect(runtime.status('alpha__beta')?.connectionState).toBe('unavailable')
      })
      const session = await opened.host.createSession({ key: 'failed-exact-mcp', cwd: dataDir })
      await session.enqueue('next-turn', {
        actor: session.d.actor,
        content: [{ type: 'text', text: 'search' }],
        kind: 'prompt',
      })
      const pending = session.run({ until: 'turn-end', signal: AbortSignal.timeout(3_500) })
      const early = await Promise.race([
        pending.then(() => 'done' as const),
        new Promise<'held'>((resolve) => setTimeout(() => resolve('held'), 300)),
      ])
      expect(early).toBe('done')
      expect(providerCalls).toBe(2)
      expect(gate.listed).not.toContain('alpha')
      await expect(pending).resolves.toMatchObject({ reason: 'completed' })
      const admitted = await session.scan({ type: 'x/core/mcp-catalog-admitted', toSeq: session.lastSeq })
      expect(admitted).toEqual([])
      await session.close()
    },
    30_000,
  )
})
