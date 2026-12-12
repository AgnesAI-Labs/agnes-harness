import type { McpConnection, McpServerOpener } from '@agnes/base'
import type { Host } from '@agnes/host'
import { buildRuntimeTarget } from '@agnes/plugin-runtime/host'
import { createWorkerMcpServerOpener } from '@agnes/resource-control-worker'
import { describe, expect, it, vi } from 'vitest'
import { createMcpRowRuntime } from '../src/mcp-row-runtime.js'
import type { McpServerSnapshotEntry } from '../src/mcp-server-rows.js'
import { ALPHA_PREFIX, cleanup, countingOpener, entry, hostDir, testHost, tool } from './mcp-row-test-host.js'

describe('createMcpRowRuntime first connection attempts', () => {
  it("resolves only after a started row's first attempt: its tools are there when apply returns", async () => {
    const host = await testHost()
    const slow = countingOpener()
    let remount = false
    let release!: () => void
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    const opener: McpServerOpener = {
      async connect(definition, signal) {
        if (remount) await pending
        await new Promise((resolve) => setTimeout(resolve, 150))
        return slow.opener.connect(definition, signal)
      },
    }
    const runtime = createMcpRowRuntime({ host, opener })
    await runtime.apply([entry('alpha')])
    // No waitFor: apply itself waited for the connection and the tool registration.
    expect(tool(host, `${ALPHA_PREFIX}ping`)).toBeDefined()
    const pinned = await host.createSession({ cwd: hostDir, key: 'mcp-remount-pinned' })
    remount = true
    const target = host.runtimeTargetSnapshot?.()
    if (!target) throw new Error('the MCP row did not publish a runtime target')
    await host.applyRuntimeTarget(
      buildRuntimeTarget({
        rows: target.tree.rows,
        resources: target.resource.resources,
        resourceRevision: 'f'.repeat(64),
        compositeRevision: 'f'.repeat(64),
      }),
    )
    expect(runtime.status('alpha')?.connectionState).toBe('ready')
    runtime.reconnect('alpha')
    const applying = runtime.apply([entry('alpha')])
    await vi.waitFor(() => expect(runtime.status('alpha')?.connectionState).toBe('connecting'))
    const ready = runtime.waitForStatus('alpha')
    release()
    await expect(ready).resolves.toMatchObject({ connectionState: 'ready', toolCount: 1 })
    await applying
    expect(runtime.tools('alpha', 'r1')?.items.map((item) => item.name)).toEqual(['ping'])
    await pinned.close()
  })

  it('a server that never answers holds apply only up to the cap', async () => {
    const host = await testHost()
    const hanging: McpServerOpener = {
      connect: (_definition, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), {
            once: true,
          })
        }),
    }
    const started = Date.now()
    const runtime = createMcpRowRuntime({ host, opener: hanging, firstAttemptTimeoutMs: 100 })
    const result = await runtime.apply([entry('alpha')])
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(result.rowIds).toHaveLength(1)
    expect(tool(host, `${ALPHA_PREFIX}ping`)).toBeUndefined()
    // The turn that applied it starts without its tools; the worker names it in a session notice.
    expect(runtime.connecting?.()).toEqual([{ serverId: 'alpha', displayName: 'alpha' }])
    const expired = Date.now()
    await runtime.prepareTurn?.()
    expect(Date.now() - expired).toBeLessThan(100)
    await expect(runtime.waitForStatus('alpha', 1)).resolves.toMatchObject({
      connectionState: 'unavailable',
      lastSafeError: { code: 'MCP_OBSERVATION_TIMEOUT' },
    })
    const ac = new AbortController()
    const waiting = runtime.waitForStatus('alpha', 5_000, ac.signal)
    ac.abort()
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('does not wait on a row it did not restart', async () => {
    const host = await testHost()
    let hang = false
    const base = countingOpener()
    const opener: McpServerOpener = {
      connect: (definition, signal) =>
        hang
          ? new Promise((_resolve, reject) => {
              signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), {
                once: true,
              })
            })
          : base.opener.connect(definition, signal),
    }
    const runtime = createMcpRowRuntime({ host, opener, firstAttemptTimeoutMs: 5_000 })
    await runtime.apply([entry('alpha')])
    hang = true
    const started = Date.now()
    await runtime.apply([entry('alpha')])
    expect(Date.now() - started).toBeLessThan(1_000)
  })
})

describe('createMcpRowRuntime row shape and failure handling', () => {
  function fakeHost(options: { rejectApply?: () => boolean } = {}) {
    let rows: { id: string }[] = [{ id: 'ext:agnes/tools-core' }]
    const prepared: Record<string, unknown>[] = []
    const applied: string[][] = []
    const host = {
      extensionRows: {
        current: () => rows,
        prepare: (input: Record<string, unknown> & { extensionId: string }) => {
          prepared.push(input)
          return { id: `ext:${input.extensionId}` }
        },
        apply: async (next: { id: string }[]) => {
          applied.push(next.map((row) => row.id))
          if (options.rejectApply?.()) throw new Error('rejected candidate')
          rows = next
          return {}
        },
      },
    }
    return { host: host as unknown as Pick<Host, 'extensionRows'>, prepared, applied }
  }

  it('prepares every row without a config, so an edit can only change the row identity', async () => {
    const { host, prepared } = fakeHost()
    const runtime = createMcpRowRuntime({ host, opener: countingOpener().opener })
    await runtime.apply([entry('alpha'), entry('beta')])
    expect(prepared).toHaveLength(2)
    for (const input of prepared) expect(Object.keys(input).sort()).toEqual(['dynamic', 'extensionId'])
  })

  it('a rejected apply keeps the previous row set as its own, so the retry replaces exactly those rows', async () => {
    let reject = false
    const { host, applied } = fakeHost({ rejectApply: () => reject })
    const runtime = createMcpRowRuntime({ host, opener: countingOpener().opener })
    const first = await runtime.apply([entry('alpha')])

    reject = true
    await expect(runtime.apply([entry('beta')])).rejects.toThrow('rejected candidate')
    reject = false
    const retried = await runtime.apply([entry('beta')])

    // The retry dropped alpha's row (still ours after the rejection) and kept the builtin row.
    expect(applied.at(-1)).toEqual(['ext:agnes/tools-core', ...retried.rowIds])
    expect(applied.at(-1)).not.toContain(first.rowIds[0])
  })

  it('reports each server’s live McpStatus, filled in with its own applied revision', async () => {
    const host = await testHost()
    const { opener } = countingOpener()
    const statuses: Array<{ serverId: string; status: unknown }> = []
    const runtime = createMcpRowRuntime({
      host,
      opener,
      onStatus: (serverId, status) => statuses.push({ serverId, status }),
    })

    await runtime.apply([entry('alpha', 'rev-a'), entry('beta', 'rev-b')])
    await vi.waitFor(() => {
      const alphaReady = statuses.find(
        (s) =>
          s.serverId === 'alpha' && (s.status as { connectionState: string }).connectionState === 'ready',
      )
      expect(alphaReady).toBeDefined()
    })

    const alphaEvents = statuses.filter((s) => s.serverId === 'alpha').map((s) => s.status)
    expect(alphaEvents[0]).toMatchObject({
      serverId: 'alpha',
      connectionState: 'connecting',
      observedRevision: null,
    })
    expect(alphaEvents.at(-1)).toMatchObject({
      serverId: 'alpha',
      connectionState: 'ready',
      observedRevision: 'rev-a',
      toolCount: 1,
    })
    await vi.waitFor(() => {
      const betaReady = statuses.find(
        (s) => s.serverId === 'beta' && (s.status as { connectionState: string }).connectionState === 'ready',
      )
      expect(betaReady).toBeDefined()
    })
    expect(
      statuses
        .filter((s) => s.serverId === 'beta')
        .map((s) => s.status)
        .at(-1),
    ).toMatchObject({ serverId: 'beta', connectionState: 'ready', observedRevision: 'rev-b' })
  })

  it('apply() itself returns every server’s settled status, and status() answers the same afterwards', async () => {
    const host = await testHost()
    const { opener } = countingOpener()
    const runtime = createMcpRowRuntime({ host, opener })

    const result = await runtime.apply([
      entry('alpha', 'rev-a'),
      { ...entry('off', 'rev-off'), desired: 'disabled' },
      { ...entry('untrusted', 'rev-u'), trust: 'untrusted' },
    ])

    expect(result.statuses.get('alpha')).toMatchObject({
      connectionState: 'ready',
      observedRevision: 'rev-a',
    })
    expect(result.statuses.get('off')).toMatchObject({ connectionState: 'disabled' })
    expect(result.statuses.get('untrusted')).toMatchObject({
      connectionState: 'unavailable',
      lastSafeError: { code: 'MCP_UNTRUSTED_REVISION' },
    })
    expect(runtime.status('alpha')).toEqual(result.statuses.get('alpha'))
    expect(runtime.status('off')).toEqual(result.statuses.get('off'))
    expect(runtime.status('untrusted')).toEqual(result.statuses.get('untrusted'))
    expect(runtime.status('never-seen')).toBeUndefined()
  })

  it.each([
    ['an empty credential store', true],
    ['no credential store at all', false],
  ])(
    'oauth server without a credential is unavailable with MCP_OAUTH_NEEDS_RECONNECT (%s)',
    async (_label, withStore) => {
      const host = await testHost()
      const reads: string[] = []
      const runtime = createMcpRowRuntime({
        host,
        opener: createWorkerMcpServerOpener({
          env: {},
          profile: { name: 'local-dev', dataDir: hostDir } as never,
          createSecrets: () => {
            throw new Error('an OAuth server without a static client must not resolve secrets')
          },
          ...(withStore
            ? {
                createMcpOAuthStore: () => ({
                  read: async (serverId: string) => {
                    reads.push(serverId)
                    return null
                  },
                  update: async () => {
                    throw new Error('nothing to write')
                  },
                }),
              }
            : {}),
        }),
      })
      cleanup.push(() => runtime.apply([]))
      const oauthEntry: McpServerSnapshotEntry = {
        ...entry('needs-oauth'),
        definition: {
          serverId: 'needs-oauth',
          displayName: 'needs-oauth',
          transport: { kind: 'http', url: 'https://mcp.example.test/api' },
          secretBinding: { kind: 'oauth' },
        } as McpServerSnapshotEntry['definition'],
      }

      const result = await runtime.apply([oauthEntry])

      expect(result.rowIds).toHaveLength(1)
      expect(result.statuses.get('needs-oauth')).toMatchObject({
        connectionState: 'unavailable',
        lastSafeError: { code: 'MCP_OAUTH_NEEDS_RECONNECT', message: 'MCP server needs sign-in' },
      })
      expect(reads.length).toBe(withStore ? 1 : 0)
    },
  )

  it('a server dropped from a later snapshot leaves no trace in status() or a stale apply() map', async () => {
    const host = await testHost()
    const { opener } = countingOpener()
    const runtime = createMcpRowRuntime({ host, opener })
    await runtime.apply([entry('alpha'), entry('beta')])
    await vi.waitFor(() => expect(runtime.status('alpha')?.connectionState).toBe('ready'))

    const result = await runtime.apply([entry('beta')])

    expect(result.statuses.has('alpha')).toBe(false)
    expect(runtime.status('alpha')).toBeUndefined()
    expect(runtime.tools('alpha', 'r1')).toBeUndefined()
  })

  describe('tools() pagination', () => {
    function manyToolsOpener(count: number): McpServerOpener {
      const names = Array.from({ length: count }, (_v, i) => `t${String(i).padStart(3, '0')}`)
      return {
        async connect(definition) {
          const connection: McpConnection = {
            id: definition.serverId,
            async listTools() {
              return names.map((name) => ({ name, description: name, inputSchema: { type: 'object' } }))
            },
            async callTool() {
              return { content: [] }
            },
            async close() {},
            onClose: () => () => undefined,
            onToolsChanged: () => () => undefined,
          }
          return connection
        },
      }
    }

    it('returns undefined before the row has ever synced, and once its revision moves on', async () => {
      const host = await testHost()
      const runtime = createMcpRowRuntime({ host, opener: manyToolsOpener(1) })
      expect(runtime.tools('alpha', 'r1')).toBeUndefined()
      await runtime.apply([entry('alpha', 'r1')])
      await vi.waitFor(() => expect(runtime.tools('alpha', 'r1')).toBeDefined())
      expect(runtime.tools('alpha', 'r2')).toBeUndefined()
    })

    // Mounting 250 tools takes about 1.4s alone (linear, about 5ms per tool) and exceeded the 5s
    // default on a loaded hosted runner.
    it('pages a large catalog by 100, sorted by name, with a cursor that reaches every tool exactly once', async () => {
      const host = await testHost()
      const runtime = createMcpRowRuntime({ host, opener: manyToolsOpener(250) })
      await runtime.apply([entry('alpha', 'r1')])
      await vi.waitFor(() => expect(runtime.tools('alpha', 'r1')).toBeDefined())

      const seen: string[] = []
      let cursor: string | undefined
      for (let guard = 0; guard < 10; guard++) {
        const page = runtime.tools('alpha', 'r1', cursor)
        if (!page) throw new Error('expected a page')
        expect(page.serverId).toBe('alpha')
        expect(page.items.length).toBeLessThanOrEqual(100)
        seen.push(...page.items.map((item) => item.name))
        if (!page.nextCursor) break
        cursor = page.nextCursor
      }
      expect(seen).toHaveLength(250)
      expect(new Set(seen).size).toBe(250)
      expect(seen).toEqual([...seen].sort())
    }, 30_000)

    it('rejects a cursor that is not a valid offset into this catalog', async () => {
      const host = await testHost()
      const runtime = createMcpRowRuntime({ host, opener: manyToolsOpener(1) })
      await runtime.apply([entry('alpha', 'r1')])
      await vi.waitFor(() => expect(runtime.tools('alpha', 'r1')).toBeDefined())
      expect(() => runtime.tools('alpha', 'r1', 'not-a-number')).toThrow('invalid MCP tool cursor')
      expect(() => runtime.tools('alpha', 'r1', '999')).toThrow('invalid MCP tool cursor')
    })
  })
})
