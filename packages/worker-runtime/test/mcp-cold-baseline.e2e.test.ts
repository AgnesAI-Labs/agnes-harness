import { mkdtemp } from 'node:fs/promises'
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
import { cleanup, countingOpener, tool } from './mcp-row-test-host.js'

describe('cold historical MCP catalogs', () => {
  it.each(['filtered-search', 'catalog-search'] as const)(
    'keeps a server that connects during the turn out of the reopened request when search is %s',
    async (mode) => {
      const name = mcpPublicToolName('alpha', 'ping')
      const dataDir = await mkdtemp(join(tmpdir(), 'mcp-cold-filtered-baseline-'))
      const entries = [namedEntry('alpha', 'Alpha')]
      const archived = await archivedHost({
        dataDir,
        entries,
        key: 'filtered-baseline',
        opener: countingOpener().opener,
      })
      await forkCode(archived.host)
      await archived.session.close()
      await archived.host.close()

      const gate = gatedOpener()
      const catalogs = createMcpInitialCatalogs()
      const requests: string[][] = []
      const opened = await coldHost({
        dataDir,
        opener: gate.opener,
        catalogs,
        script: [
          (request) => {
            requests.push(request.tools.map((tool) => tool.name))
            return toolCall('read', { path: 'missing.txt' })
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
      })
      await vi.waitFor(() => expect(gate.started).toContain('alpha'))
      const session = await opened.host.createSession({ key: 'filtered-baseline', cwd: dataDir })
      if (mode === 'filtered-search') await session.setToolFilter({ deny: ['tool_search'] })
      await session.enqueue('next-turn', {
        actor: session.d.actor,
        content: [{ type: 'text', text: 'start' }],
        kind: 'prompt',
      })
      expect(await session.acceptInput()).toBe(true)
      await session.runInference()
      expect(session.op()?.phase.kind).toBe('tools')
      expect(requests[0]?.includes(name)).toBe(false)
      expect(requests[0]?.includes('tool_search')).toBe(mode === 'catalog-search')
      const baselines = await session.scan({ type: 'x/core/mcp-catalog-baseline', toSeq: session.lastSeq })
      expect(baselines).toHaveLength(1)
      expect(baselines[0]?.data).toMatchObject({ tools: [] })
      gate.release('alpha')
      await vi.waitFor(() => expect(session.currentTools().resolve(name)).toBeDefined())
      expect(session.turn?.snapshot.byName.has(name)).toBe(false)
      await session.close()
      await opened.host.close()

      const finalOpener = countingOpener().opener
      const finalCatalogs = createMcpInitialCatalogs()
      const restored = await coldHost({
        dataDir,
        opener: finalOpener,
        catalogs: finalCatalogs,
        script: [
          (request) => {
            requests.push(request.tools.map((tool) => tool.name))
            return textDone()
          },
        ],
      })
      cleanup.push(() => restored.host.close())
      const finalRuntime = createMcpRowRuntime({
        host: restored.host,
        opener: finalOpener,
        initialCatalogs: finalCatalogs,
      })
      await finalRuntime.apply(entries)
      const reopened = await restored.host.createSession({ key: 'filtered-baseline', cwd: dataDir })
      expect(reopened.currentTools().resolve(name)).toBeDefined()
      expect(reopened.turn?.snapshot.byName.has(name)).toBe(false)
      await expect(
        reopened.run({ until: 'turn-end', signal: AbortSignal.timeout(3_500) }),
      ).resolves.toMatchObject({
        reason: 'completed',
      })
      expect(requests[1]?.includes(name)).toBe(false)
      expect(requests[1]?.includes('tool_search')).toBe(mode === 'catalog-search')
      await reopened.close()
    },
    30_000,
  )

  it.each(['reopen', 'uninterrupted'] as const)(
    'holds the first filtered catalog when it becomes ready before the request (%s)',
    async (continuity) => {
      const name = mcpPublicToolName('alpha', 'ping')
      const dataDir = await mkdtemp(join(tmpdir(), 'mcp-cold-filtered-settle-'))
      const entries = [namedEntry('alpha', 'Alpha')]
      const archived = await archivedHost({
        dataDir,
        entries,
        key: 'filtered-settle',
        opener: countingOpener().opener,
      })
      await forkCode(archived.host)
      await archived.session.close()
      await archived.host.close()

      const gate = gatedOpener()
      const catalogs = createMcpInitialCatalogs()
      const requests: string[][] = []
      const rendered: string[] = []
      const capture = (request: { system: string; tools: { name: string }[] }) => {
        requests.push(request.tools.map((tool) => tool.name))
        rendered.push(`${request.system}\n${JSON.stringify(request)}`)
      }
      const opened = await coldHost({
        dataDir,
        opener: gate.opener,
        catalogs,
        script: [
          (request) => {
            capture(request)
            return toolCall('read', { path: 'missing.txt' })
          },
          (request) => {
            capture(request)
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
      })
      await vi.waitFor(() => expect(gate.started).toContain('alpha'))
      const session = await opened.host.createSession({ key: 'filtered-settle', cwd: dataDir })
      await session.setToolFilter({ deny: ['tool_search'] })
      await session.enqueue('next-turn', {
        actor: session.d.actor,
        content: [{ type: 'text', text: 'start' }],
        kind: 'prompt',
      })
      const settle = async () => {
        expect(session.turn?.snapshot.byName.has(name)).toBe(false)
        gate.release('alpha')
        await vi.waitFor(() => expect(session.currentTools().resolve(name)).toBeDefined())
        await vi.waitFor(() => expect(runtime.status('alpha')?.connectionState).toBe('ready'))
        expect(session.turn?.snapshot.byName.has(name)).toBe(false)
      }
      if (continuity === 'uninterrupted') {
        const accept = session.acceptInput.bind(session)
        const spy = vi.spyOn(session, 'acceptInput').mockImplementation(async () => {
          const got = await accept()
          if (got) await settle()
          return got
        })
        try {
          await expect(runTurn(session, opened.host, runtime, 'filtered-settle')).resolves.toMatchObject({
            reason: 'completed',
          })
        } finally {
          spy.mockRestore()
        }
        const baselines = await session.scan({
          type: 'x/core/mcp-catalog-baseline',
          toSeq: session.lastSeq,
        })
        expect(baselines).toHaveLength(1)
        expect(baselines[0]?.data).toMatchObject({ tools: [] })
        expect(requests[0]?.includes(name)).toBe(false)
        expect(requests[1]?.includes(name)).toBe(false)
        expect(requests[0]?.includes('tool_search')).toBe(false)
        expect(requests[1]?.includes('tool_search')).toBe(false)
        expect(rendered[0]).not.toContain('MCP servers still connecting')
        const admitted = await session.scan({ type: 'x/core/mcp-catalog-admitted', toSeq: session.lastSeq })
        expect(admitted).toEqual([])
        await session.close()
        return
      }

      expect(await session.acceptInput()).toBe(true)
      await settle()
      await session.runInference()
      expect(session.op()?.phase.kind).toBe('tools')
      expect(requests[0]?.includes(name)).toBe(false)
      expect(requests[0]?.includes('tool_search')).toBe(false)
      expect(rendered[0]).not.toContain('MCP servers still connecting')
      const baselines = await session.scan({ type: 'x/core/mcp-catalog-baseline', toSeq: session.lastSeq })
      expect(baselines).toHaveLength(1)
      expect(baselines[0]?.data).toMatchObject({ tools: [] })
      expect(session.turn?.snapshot.byName.has(name)).toBe(false)
      await session.close()
      await opened.host.close()

      const finalOpener = countingOpener().opener
      const finalCatalogs = createMcpInitialCatalogs()
      const restored = await coldHost({
        dataDir,
        opener: finalOpener,
        catalogs: finalCatalogs,
        script: [
          (request) => {
            capture(request)
            return textDone()
          },
        ],
      })
      cleanup.push(() => restored.host.close())
      const finalRuntime = createMcpRowRuntime({
        host: restored.host,
        opener: finalOpener,
        initialCatalogs: finalCatalogs,
      })
      await finalRuntime.apply(entries)
      const reopened = await restored.host.createSession({ key: 'filtered-settle', cwd: dataDir })
      expect(reopened.currentTools().resolve(name)).toBeDefined()
      expect(reopened.turn?.snapshot.byName.has(name)).toBe(false)
      await expect(
        reopened.run({ until: 'turn-end', signal: AbortSignal.timeout(3_500) }),
      ).resolves.toMatchObject({ reason: 'completed' })
      expect(requests[1]?.includes(name)).toBe(false)
      expect(requests[1]?.includes('tool_search')).toBe(false)
      const admitted = await reopened.scan({ type: 'x/core/mcp-catalog-admitted', toSeq: reopened.lastSeq })
      expect(admitted).toEqual([])
      await reopened.close()
    },
    30_000,
  )

  it('keeps an empty baseline when a code generation replaces the kernel before the catalog connects', async () => {
    const name = mcpPublicToolName('alpha', 'ping')
    const dataDir = await mkdtemp(join(tmpdir(), 'mcp-cold-generation-'))
    const entries = [namedEntry('alpha', 'Alpha')]
    const archived = await archivedHost({
      dataDir,
      entries,
      key: 'generation-catalog',
      opener: countingOpener().opener,
    })
    await forkCode(archived.host)
    await archived.session.close()
    await archived.host.close()

    const gate = gatedOpener()
    const catalogs = createMcpInitialCatalogs()
    const requests: string[][] = []
    const rendered: string[] = []
    const capture = (request: { system: string; tools: { name: string }[] }) => {
      requests.push(request.tools.map((tool) => tool.name))
      rendered.push(request.system)
    }
    const opened = await coldHost({
      dataDir,
      opener: gate.opener,
      catalogs,
      script: [
        (request) => {
          capture(request)
          return toolCall('read', { path: 'missing.txt' })
        },
        (request) => {
          capture(request)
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
    })
    await vi.waitFor(() => expect(gate.started).toContain('alpha'))
    const previous = await opened.host.createSession({ key: 'generation-catalog', cwd: dataDir })
    const previousKernel = opened.host.kernel.o
    await forkCode(opened.host)
    expect(opened.host.kernel.o).not.toBe(previousKernel)
    expect(
      opened.host.extensionRows.current().some((row) => row.id.includes(mcpServerExtensionId('alpha'))),
    ).toBe(true)
    const session = await opened.host.createSession({ key: 'after-fork', cwd: dataDir })
    await session.setToolFilter({ deny: ['tool_search'] })
    await session.enqueue('next-turn', {
      actor: session.d.actor,
      content: [{ type: 'text', text: 'start' }],
      kind: 'prompt',
    })
    expect(await session.acceptInput()).toBe(true)
    expect(session.turn?.snapshot.byName.has(name)).toBe(false)
    gate.release('alpha')
    await vi.waitFor(() => expect(session.currentTools().resolve(name)).toBeDefined())
    await vi.waitFor(() => expect(runtime.status('alpha')?.connectionState).toBe('ready'))
    expect(session.turn?.snapshot.byName.has(name)).toBe(false)
    await session.runInference()
    expect(requests[0]?.includes(name)).toBe(false)
    expect(requests[0]?.includes('tool_search')).toBe(false)
    expect(rendered[0]).not.toContain('MCP servers still connecting')
    const baselines = await session.scan({ type: 'x/core/mcp-catalog-baseline', toSeq: session.lastSeq })
    expect(baselines).toHaveLength(1)
    expect(baselines[0]?.data).toMatchObject({ tools: [] })
    await previous.close()
    await session.close()
    await opened.host.close()

    const finalOpener = countingOpener().opener
    const finalCatalogs = createMcpInitialCatalogs()
    const restored = await coldHost({
      dataDir,
      opener: finalOpener,
      catalogs: finalCatalogs,
      script: [
        (request) => {
          capture(request)
          return textDone()
        },
      ],
    })
    cleanup.push(() => restored.host.close())
    const finalRuntime = createMcpRowRuntime({
      host: restored.host,
      opener: finalOpener,
      initialCatalogs: finalCatalogs,
    })
    await finalRuntime.apply(entries)
    const reopened = await restored.host.createSession({ key: 'after-fork', cwd: dataDir })
    expect(reopened.currentTools().resolve(name)).toBeDefined()
    expect(reopened.turn?.snapshot.byName.has(name)).toBe(false)
    await expect(
      reopened.run({ until: 'turn-end', signal: AbortSignal.timeout(3_500) }),
    ).resolves.toMatchObject({
      reason: 'completed',
    })
    expect(requests[1]?.includes(name)).toBe(false)
    expect(requests[1]?.includes('tool_search')).toBe(false)
    const admitted = await reopened.scan({ type: 'x/core/mcp-catalog-admitted', toSeq: reopened.lastSeq })
    expect(admitted).toEqual([])
    await reopened.close()
  }, 30_000)

  it('persists an empty baseline for a local child that uses the fallback registry', async () => {
    const name = mcpPublicToolName('alpha', 'ping')
    const dataDir = await mkdtemp(join(tmpdir(), 'mcp-cold-child-'))
    const entries = [namedEntry('alpha', 'Alpha')]
    const archived = await archivedHost({
      dataDir,
      entries,
      key: 'child-catalog',
      opener: countingOpener().opener,
    })
    await forkCode(archived.host)
    await archived.session.close()
    await archived.host.close()

    const gate = gatedOpener()
    const catalogs = createMcpInitialCatalogs()
    const requests: string[][] = []
    const opened = await coldHost({
      dataDir,
      opener: gate.opener,
      catalogs,
      script: [
        (request) => {
          requests.push(request.tools.map((tool) => tool.name))
          return toolCall('read', { path: 'missing.txt' })
        },
        (request) => {
          requests.push(request.tools.map((tool) => tool.name))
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
    })
    await vi.waitFor(() => expect(gate.started).toContain('alpha'))
    const parent = await opened.host.createSession({ key: 'child-catalog', cwd: dataDir })
    await parent.setToolFilter({ deny: ['tool_search'] })
    const handle = await parent.d.children.create({
      parent: parent.key,
      cwd: dataDir,
      input: 'probe child',
    })
    const child = opened.host.kernel.get(handle.key)
    if (!child) throw new Error('child session missing')
    expect(child.d.currentRuntime?.current(child.key)).toBeUndefined()
    expect(child.d.currentRuntime?.mcpCatalogCanPublish?.(child.key)).toBe(true)
    expect(await child.acceptInput()).toBe(true)
    expect(child.turn?.snapshot.byName.has(name)).toBe(false)
    gate.release('alpha')
    await vi.waitFor(() => expect(runtime.status('alpha')?.connectionState).toBe('ready'))
    expect(parent.currentTools().resolve(name)).toBeDefined()
    expect(child.currentTools().resolve(name)).toBeDefined()
    expect(child.turn?.snapshot.byName.has(name)).toBe(false)
    await child.runInference()
    expect(requests[0]?.includes(name)).toBe(false)
    expect(requests[0]?.includes('tool_search')).toBe(false)
    const baselines = await child.scan({ type: 'x/core/mcp-catalog-baseline', toSeq: child.lastSeq })
    expect(baselines).toHaveLength(1)
    expect(baselines[0]?.data).toMatchObject({ tools: [] })
    await child.resume()
    expect(child.turn?.snapshot.byName.has(name)).toBe(false)
    await expect(child.run({ until: 'turn-end', signal: AbortSignal.timeout(3_500) })).resolves.toMatchObject(
      {
        reason: 'completed',
      },
    )
    expect(requests[1]?.includes(name)).toBe(false)
    expect(requests[1]?.includes('tool_search')).toBe(false)
    const admitted = await child.scan({ type: 'x/core/mcp-catalog-admitted', toSeq: child.lastSeq })
    expect(admitted).toEqual([])
    await child.close()
    await parent.close()
  }, 30_000)

  it('waits for the restored catalog before replaying an unfinished tool call', async () => {
    const ping = mcpPublicToolName('alpha', 'ping')
    const dataDir = await mkdtemp(join(tmpdir(), 'mcp-cold-recover-'))
    const archiveOpener = countingOpener()
    const archived = await archivedHost({
      dataDir,
      entries: [namedEntry('alpha')],
      key: 'recover-mcp',
      opener: archiveOpener.opener,
      script: [() => toolCall(ping, {})],
    })
    await vi.waitFor(() => expect(tool(archived.host, ping)).toBeDefined())
    await archived.session.enqueue('next-turn', {
      actor: archived.session.d.actor,
      content: [{ type: 'text', text: 'ping' }],
      kind: 'prompt',
    })
    expect(await archived.session.acceptInput()).toBe(true)
    await archived.session.runInference()
    expect(archived.session.op()?.phase.kind).toBe('tools')
    await forkCode(archived.host)
    await archived.session.d.log.close()
    await archived.host.close()

    const gate = gatedOpener()
    const catalogs = createMcpInitialCatalogs()
    const opened = await coldHost({
      dataDir,
      opener: gate.opener,
      catalogs,
      script: [() => textDone()],
    })
    cleanup.push(() => opened.host.close())
    const runtime = createMcpRowRuntime({
      host: opened.host,
      opener: gate.opener,
      initialCatalogs: catalogs,
    })
    const applying = runtime.apply([namedEntry('alpha')])
    cleanup.push(() =>
      applying.then(
        () => undefined,
        () => undefined,
      ),
    )
    cleanup.push(async () => {
      gate.release('alpha')
    })
    await vi.waitFor(() => expect(gate.started).toContain('alpha'))
    const opening = opened.host.createSession({ key: 'recover-mcp', cwd: dataDir })
    const early = await Promise.race([
      opening.then(() => 'opened' as const),
      new Promise<'held'>((resolve) => setTimeout(() => resolve('held'), 1_000)),
    ])
    expect(early).toBe('held')
    expect(gate.started).toContain('alpha')
    gate.release('alpha')
    const session = await opening
    await session.run({ until: 'turn-end', signal: AbortSignal.timeout(15_000) })
    const results = JSON.stringify(await session.scan({ type: 'tool/result', toSeq: session.lastSeq }))
    expect(results).toContain('pong')
    await session.close()
  }, 30_000)

  it('does not hang an ordinary message when a restored server fails to connect', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'mcp-cold-fail-'))
    const failing: McpServerOpener = {
      async connect() {
        throw new Error('private-connect-failure')
      },
    }
    const archived = await archivedHost({
      dataDir,
      entries: [namedEntry('broken', 'Broken')],
      key: 'broken-mcp',
      opener: failing,
    })
    await forkCode(archived.host)
    await archived.session.close()
    await archived.host.close()

    const catalogs = createMcpInitialCatalogs()
    const opened = await coldHost({
      dataDir,
      opener: failing,
      catalogs,
      script: [
        () => [
          { type: 'text_delta' as const, delta: 'hello' },
          { type: 'done' as const, reason: 'stop' as const },
        ],
      ],
    })
    cleanup.push(() => opened.host.close())
    const runtime = createMcpRowRuntime({
      host: opened.host,
      opener: failing,
      initialCatalogs: catalogs,
      firstAttemptTimeoutMs: 200,
    })
    await runtime.apply([namedEntry('broken', 'Broken')])
    const session = await opened.host.createSession({ key: 'broken-mcp', cwd: dataDir })
    const helloAt = performance.now()
    await session.enqueue('next-turn', {
      actor: session.d.actor,
      content: [{ type: 'text', text: 'hello' }],
      kind: 'prompt',
    })
    await expect(runTurn(session, opened.host, runtime, 'broken-hello')).resolves.toMatchObject({
      reason: 'completed',
    })
    expect(performance.now() - helloAt).toBeLessThan(2_000)
    await session.close()
  }, 30_000)
})
