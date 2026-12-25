import { type McpConnection, type McpServerOpener, mcpPublicToolName } from '@agnes/base'
import type { Host, HostPublicationReport } from '@agnes/host'
import { buildRuntimeTarget } from '@agnes/plugin-runtime/host'
import type { McpServerDefinitionInput, McpStatus } from '@agnes/protocol'
import { createWorkerMcpServerOpener } from '@agnes/resource-control-worker'
import { describe, expect, it, vi } from 'vitest'
import { createMcpInitialCatalogs } from '../src/mcp-initial-catalogs.js'
import { createMcpRowRuntime } from '../src/mcp-row-runtime.js'
import type { McpServerSnapshotEntry } from '../src/mcp-server-rows.js'
import { generationExtensionRestorer } from '../src/runtime-generation-restore.js'
import { fixtureTool } from './mcp-review-fixture.js'
import { ALPHA_PREFIX, cleanup, countingOpener, entry, hostDir, testHost, tool } from './mcp-row-test-host.js'

function remoteEntry(serverId: string): McpServerSnapshotEntry {
  return {
    ...entry(serverId, 'a'.repeat(64), null),
    definition: {
      serverId,
      displayName: serverId,
      transport: { kind: 'http', url: 'https://fixture.invalid/mcp' },
      secretBinding: { kind: 'none' },
    },
  }
}

describe('MCP boot registration', () => {
  const options = { bootObservation: 'b'.repeat(32), settleCatalogs: false }

  it('reports the original remaining budget for a named first turn and omits expired attempts', async () => {
    const host = await testHost()
    let release = () => {}
    const opener: McpServerOpener = {
      connect: (_definition, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
          release = () => reject(new Error('first transport attempt failed after the deadline'))
        }),
    }
    let now = 1_000
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
    const report = vi.fn()
    const runtime = createMcpRowRuntime({ host, opener, onStatus: report })
    try {
      const result = await runtime.apply([remoteEntry('alpha')], options)
      expect(runtime.status('alpha')?.connectionState).toBe('connecting')
      now += 6_000
      const issued = result.bootRegistration?.() ?? []
      expect(issued).toMatchObject([{ serverId: 'alpha', remainingMs: 4_000 }])
      now += 500
      expect(result.confirmBoot?.(issued)?.rows).toMatchObject([{ serverId: 'alpha', remainingMs: 3_500 }])
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      await runtime.prepareTurn?.(undefined, () => ['unrelated_tool'])
      let settled = false
      const named = runtime
        .prepareTurn?.(undefined, () => [mcpPublicToolName('alpha', 'ping')])
        .then(() => {
          settled = true
        })
      await vi.advanceTimersByTimeAsync(3_499)
      expect(settled).toBe(false)
      now += 3_500
      await vi.advanceTimersByTimeAsync(1)
      expect(settled).toBe(true)
      await named
      expect(result.bootRegistration?.()).toBeUndefined()
      report.mockClear()
      const disputed = issued.map((row) => ({ ...row, installation: row.installation + 1 }))
      expect(result.confirmBoot?.(disputed)).toBeUndefined()
      const expired = () => result.confirmBoot?.(issued)
      expect(expired).toThrow(expect.objectContaining({ code: 'E_MCP_BOOT_CONFIRM_EXPIRED' }))
      expect(report).not.toHaveBeenCalled()
      release()
      await vi.advanceTimersByTimeAsync(0)
      expect(runtime.status('alpha')?.connectionState).toBe('unavailable')
      report.mockClear()
      expect(expired).toThrow(expect.objectContaining({ code: 'E_MCP_BOOT_CONFIRM_EXPIRED' }))
      expect(report).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
      clock.mockRestore()
    }
  })

  it.each(['unmounted', 'skipped by derivation', 'partial publication'] as const)(
    'omits the complete proof when a target is %s',
    async (fault) => {
      const host = await testHost()
      const { opener } = countingOpener()
      let fix = false
      const runtime = createMcpRowRuntime({
        opener,
        host: {
          extensionRows: {
            ...host.extensionRows,
            async apply(rows) {
              if (fix || fault === 'skipped by derivation') return host.extensionRows.apply(rows)
              const report = await host.extensionRows.apply(rows.slice(0, -1))
              const publication: HostPublicationReport = {
                operation: 'extension-rows',
                ok: false,
                recovery: 'retry-same-input',
                containers: [
                  { compositionHash: 'primary', status: 'applied' },
                  { compositionHash: 'retained', status: 'failed', error: 'synthetic refusal' },
                ],
              }
              return fault === 'unmounted' ? report : { ...report, publication }
            },
          },
        },
      })
      const targets = [remoteEntry('alpha'), remoteEntry('beta')]
      const beta = remoteEntry('beta')
      const attempted =
        fault === 'skipped by derivation'
          ? [remoteEntry('alpha'), { ...beta, definition: { ...beta.definition, displayName: '' } }]
          : targets
      const applying = runtime.apply(attempted, options)
      if (fault === 'partial publication') await expect(applying).rejects.toThrow('E_COMPOSITION_PUBLICATION')
      else expect((await applying).bootRegistration?.()).toBeUndefined()
      expect(runtime.status('beta')?.connectionState).toBe(
        fault === 'skipped by derivation' ? 'unavailable' : undefined,
      )
      fix = true
      // Recovery publishes both rows but cannot turn an old or partially successful hello into proof.
      const recovered = await runtime.apply(targets)
      expect(recovered.bootRegistration).toBeUndefined()
      expect([...recovered.statuses.keys()]).toEqual(['alpha', 'beta'])
    },
  )

  it.each(['disable', 'reconnect', 'sign-out', 'same-revision remount', 'shutdown'] as const)(
    'invalidates the complete registration on %s',
    async (change) => {
      const host = await testHost()
      const ordinary = host.extensionRows.current()
      const { opener } = countingOpener()
      const report = vi.fn()
      const runtime = createMcpRowRuntime({ host, opener, onStatus: report })
      const alpha = remoteEntry('alpha')
      const targets = [
        alpha,
        remoteEntry('beta'),
        entry('local'),
        { ...remoteEntry('off'), desired: 'disabled' as const },
      ]
      const result = await runtime.apply(targets, options)
      await runtime.prepareTurn?.()
      const issued = result.bootRegistration?.() ?? []
      expect(issued).toMatchObject([
        { serverId: 'alpha', installation: expect.any(Number), remainingMs: null },
        { serverId: 'beta', installation: expect.any(Number), remainingMs: null },
      ])
      expect(result.confirmBoot?.(issued)?.rows).toMatchObject(issued)
      if (change === 'disable') await runtime.apply([{ ...alpha, desired: 'disabled' }, ...targets.slice(1)])
      if (change === 'reconnect') runtime.reconnect('alpha')
      if (change === 'sign-out') runtime.signOut('alpha')
      if (change === 'same-revision remount') {
        const published = host.extensionRows.current()
        await host.extensionRows.apply(ordinary)
        await host.extensionRows.apply(published)
      }
      if (change === 'shutdown') await host.close()
      expect(result.bootRegistration?.()).toBeUndefined()
      report.mockClear()
      expect(result.confirmBoot?.(issued)).toBeUndefined()
      expect(report).not.toHaveBeenCalled()
    },
  )
})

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

function gatedCatalogs() {
  const mounts: Array<{
    refresh(): Promise<void>
    block(): () => void
    unauthorized(): void
  }> = []
  let gate: Promise<void> | undefined
  const opener: McpServerOpener = {
    async prepare(definition) {
      const name = `mount-${mounts.length + 1}`
      const firstRead = gate
      gate = undefined
      return {
        key: name,
        async connect() {
          let readGate = firstRead
          let unauthorized = false
          const listeners = new Set<() => void>()
          let read = () => {}
          mounts.push({
            refresh: () =>
              new Promise<void>((resolve) => {
                read = () => {
                  setImmediate(resolve)
                }
                for (const listener of listeners) listener()
              }),
            block: () =>
              installGate((pending) => {
                readGate = pending
              }),
            unauthorized: () => {
              unauthorized = true
            },
          })
          return {
            id: definition.serverId,
            async listTools() {
              await readGate
              read()
              if (unauthorized) throw Object.assign(new Error('synthetic denial'), { code: 401 })
              return [fixtureTool(name)]
            },
            async callTool() {
              return { content: [] }
            },
            async close() {},
            onToolsChanged(listener) {
              listeners.add(listener)
              return () => listeners.delete(listener)
            },
          }
        },
      }
    },
    async connect() {
      throw new Error('expected the prepared opener')
    },
  }
  function installGate(install: (pending: Promise<void>) => void) {
    let release!: () => void
    install(
      new Promise<void>((resolve) => {
        release = resolve
      }),
    )
    cleanup.push(async () => release())
    return release
  }
  return {
    opener,
    mounts,
    blockNext: () =>
      installGate((pending) => {
        gate = pending
      }),
  }
}

describe('MCP observations follow Host installations', () => {
  it.each(['same definition', 'new definition'] as const)(
    'ignores callbacks from an older composition after partial publication of a %s',
    async (update) => {
      const primary = await testHost()
      const retained = await testHost()
      const { opener, mounts, blockNext } = gatedCatalogs()
      let partial = false
      const reports: McpStatus[] = []
      const host: Pick<Host, 'extensionRows'> = {
        extensionRows: {
          current: primary.extensionRows.current,
          prepare(input) {
            retained.extensionRows.prepare(input)
            return primary.extensionRows.prepare(input)
          },
          async apply(rows) {
            const report = await primary.extensionRows.apply(rows)
            if (!partial) {
              await retained.extensionRows.apply(rows)
              return report
            }
            const publication: HostPublicationReport = {
              operation: 'extension-rows',
              ok: false,
              recovery: 'retry-same-input',
              containers: [
                { compositionHash: 'primary', status: 'applied' },
                { compositionHash: 'retained', status: 'failed', error: 'synthetic refusal' },
              ],
            }
            return { ...report, publication }
          },
        },
      }
      const runtime = createMcpRowRuntime({ host, opener, onStatus: (_id, status) => reports.push(status) })
      await runtime.apply([entry('alpha')])
      const old = mounts[1]
      if (!old) throw new Error('missing retained installation')
      const revision = update === 'same definition' ? 'r1' : 'r2'
      const ticket = { id: '2'.repeat(32), revision }
      const release = blockNext()
      partial = true
      await expect(
        runtime.apply([entry('alpha', revision)], {
          changes: new Map([['alpha', { ticket, reconnect: update === 'same definition' }]]),
        }),
      ).rejects.toThrow('E_COMPOSITION_PUBLICATION')
      const partialStatus = runtime.status('alpha')
      expect(partialStatus?.connectionState).toBe('connecting')
      if (!partialStatus) throw new Error('missing partial publication status')
      expect(runtime.evidence?.(partialStatus)).toBeUndefined()
      let settled = false
      const waiter = runtime.waitForStatus('alpha').then((status) => {
        settled = true
        return status
      })
      const releaseOld = old.block()
      const reportsBefore = reports.length
      const refreshingOld = old.refresh()
      releaseOld()
      await refreshingOld
      old.unauthorized()
      await old.refresh()
      expect(settled).toBe(false)
      expect(reports).toHaveLength(reportsBefore)
      expect(runtime.tools('alpha', revision)).toBeUndefined()

      release()
      await expect(waiter).resolves.toMatchObject({ connectionState: 'ready', observedRevision: revision })
      expect(runtime.tools('alpha', revision)?.items.map((item) => item.name)).toEqual(['mount-3'])
      partial = false
      await runtime.apply([entry('alpha', revision)])
      expect(runtime.tools('alpha', revision)?.items.map((item) => item.name)).toEqual(['mount-4'])
      const published = runtime.status('alpha')
      if (!published) throw new Error('missing successful publication status')
      expect(runtime.evidence?.(published)?.observation).toMatchObject(ticket)
    },
  )

  it('keeps the old installation and its own binding when Host refuses the new publication', async () => {
    const primary = await testHost()
    const { opener, mounts } = gatedCatalogs()
    let refuse = false
    const reports: McpStatus[] = []
    const runtime = createMcpRowRuntime({
      host: {
        extensionRows: {
          ...primary.extensionRows,
          async apply(rows) {
            if (!refuse) return primary.extensionRows.apply(rows)
            const old = mounts[0]
            if (!old) throw new Error('missing incumbent installation')
            old.unauthorized()
            await old.refresh()
            expect(runtime.status('alpha')?.connectionState).toBe('unavailable')
            throw new Error('synthetic refusal')
          },
        },
      },
      opener,
      onStatus: (_id, status) => reports.push(status),
    })
    const http = {
      serverId: 'alpha',
      displayName: 'alpha',
      transport: { kind: 'http', url: 'https://mcp.example.test/api' },
      secretBinding: { kind: 'none' },
    } satisfies McpServerDefinitionInput
    const original: McpServerSnapshotEntry = { ...entry('alpha', 'r1', null), definition: http }
    await runtime.apply([original])
    refuse = true
    await expect(
      runtime.apply([
        {
          ...original,
          revision: 'r2',
          definition: { ...http, secretBinding: { kind: 'oauth' } },
        },
      ]),
    ).rejects.toThrow('synthetic refusal')
    expect(reports.at(-1)).toMatchObject({
      connectionState: 'unavailable',
      observedRevision: null,
      lastSafeError: { code: 'MCP_AUTH_REQUIRED' },
    })
    expect(runtime.status('alpha')).toEqual(reports.at(-1))
  })

  it('keeps the installed catalog on reconnect refusal and publishes the restored installation after rollback', async () => {
    const primary = await testHost()
    const { opener, mounts } = gatedCatalogs()
    const reports: McpStatus[] = []
    type Input = Parameters<Host['extensionRows']['prepare']>[0]
    let initial: Input | undefined
    let phase: 'accept' | 'refuse' | 'rollback' = 'accept'
    const runtime = createMcpRowRuntime({
      opener,
      onStatus: (_id, status) => reports.push(status),
      host: {
        extensionRows: {
          ...primary.extensionRows,
          prepare(input) {
            initial ??= input
            return primary.extensionRows.prepare(input)
          },
          async apply(rows) {
            if (phase === 'refuse') throw new Error('synthetic refusal before replacement')
            const previous = primary.extensionRows.current()
            const report = await primary.extensionRows.apply(rows)
            if (phase !== 'rollback') return report
            if (!initial) throw new Error('missing original definition')
            const restore = primary.extensionRows.prepare(initial)
            await primary.extensionRows.apply(previous.map((row) => (row.id === restore.id ? restore : row)))
            throw new Error('synthetic rollback after replacement')
          },
        },
      },
    })
    await runtime.apply([entry('alpha')])
    const original = runtime.status('alpha')
    runtime.reconnect('alpha')
    phase = 'refuse'
    await expect(runtime.apply([entry('alpha')])).rejects.toThrow('synthetic refusal')
    expect(runtime.status('alpha')).toEqual(original)
    expect(runtime.tools('alpha', 'r1')?.items.map(({ name }) => name)).toEqual(['mount-1'])

    phase = 'rollback'
    reports.length = 0
    await expect(runtime.apply([entry('alpha', 'r2')])).rejects.toThrow('synthetic rollback')
    await expect(runtime.waitForStatus('alpha')).resolves.toMatchObject({
      connectionState: 'ready',
      observedRevision: 'r1',
    })
    expect(
      reports.map(({ connectionState, observedRevision }) => [connectionState, observedRevision]),
    ).toEqual([
      ['connecting', null],
      ['ready', 'r1'],
    ])
    expect(runtime.tools('alpha', 'r1')?.items.map(({ name }) => name)).toEqual(['mount-3'])
    expect(runtime.tools('alpha', 'r2')).toBeUndefined()
    expect(mounts).toHaveLength(3)
  })

  it.each(['disable', 'remove'] as const)(
    'mounts a fresh installation after %s and same-version replay',
    async (change) => {
      const host = await testHost()
      const { opener, blockNext } = gatedCatalogs()
      const reports: McpStatus[] = []
      const runtime = createMcpRowRuntime({ host, opener, onStatus: (_id, status) => reports.push(status) })
      const definition = entry('alpha')
      const boot = '1'.repeat(32)
      await runtime.apply([definition], { bootObservation: boot })
      expect(runtime.tools('alpha', 'r1')?.items.map(({ name }) => name)).toEqual(['mount-1'])
      const original = runtime.status('alpha')
      if (!original) throw new Error('missing boot observation')
      const evidence = runtime.evidence?.(original)
      expect(evidence?.observation.id).toBe(boot)
      await runtime.apply(change === 'disable' ? [{ ...definition, desired: 'disabled' }] : [])
      expect(runtime.tools('alpha', 'r1')).toBeUndefined()
      expect(evidence?.isCurrent()).toBe(false)
      expect(runtime.status('alpha')?.connectionState).toBe(change === 'disable' ? 'disabled' : undefined)

      const release = blockNext()
      reports.length = 0
      const ticket = { id: '2'.repeat(32), revision: definition.revision }
      await runtime.apply([definition], {
        settleCatalogs: false,
        changes: new Map([['alpha', { ticket, reconnect: false }]]),
      })
      await runtime.apply([{ ...definition }])
      expect(reports.map(({ connectionState }) => connectionState)).toEqual(['connecting'])
      const connecting = reports[0]
      if (!connecting) throw new Error('missing first report')
      expect(runtime.evidence?.(connecting)?.observation).toMatchObject(ticket)
      const waiter = runtime.waitForStatus('alpha')
      release()
      await expect(waiter).resolves.toMatchObject({ connectionState: 'ready', observedRevision: 'r1' })
      expect(runtime.tools('alpha', 'r1')?.items.map(({ name }) => name)).toEqual(['mount-2'])
    },
  )

  it('revokes observations at sign-out even if Host refuses to release the old authorization', async () => {
    const primary = await testHost()
    const { opener, mounts, blockNext } = gatedCatalogs()
    const reports: McpStatus[] = []
    let refuse = false
    const runtime = createMcpRowRuntime({
      opener,
      onStatus: (_id, status) => reports.push(status),
      host: {
        extensionRows: {
          ...primary.extensionRows,
          apply(rows) {
            if (refuse) return Promise.reject(new Error('synthetic unmount refusal'))
            return primary.extensionRows.apply(rows)
          },
        },
      },
    })
    const definition = entry('alpha')
    const releaseOld = blockNext()
    await runtime.apply([definition], { settleCatalogs: false })
    const old = mounts[0]
    if (!old) throw new Error('missing signed-in installation')
    const waiter = runtime.waitForStatus('alpha')
    const preparing = runtime.prepareTurn?.()
    runtime.signOut('alpha')
    await expect(waiter).resolves.toMatchObject({ lastSafeError: { code: 'MCP_OAUTH_NEEDS_RECONNECT' } })
    await preparing
    refuse = true
    await expect(runtime.apply([definition])).rejects.toThrow('synthetic unmount refusal')

    releaseOld()
    await old.refresh()
    expect(runtime.status('alpha')).toMatchObject({ lastSafeError: { code: 'MCP_OAUTH_NEEDS_RECONNECT' } })
    expect(runtime.tools('alpha', 'r1')).toBeUndefined()
    expect(reports.map(({ connectionState }) => connectionState)).toEqual(['connecting'])

    runtime.reconnect('alpha')
    await expect(runtime.apply([definition])).rejects.toThrow('synthetic unmount refusal')
    expect(runtime.status('alpha')).toMatchObject({ lastSafeError: { code: 'MCP_OAUTH_NEEDS_RECONNECT' } })
    refuse = false
    await runtime.apply([definition])
    expect(runtime.tools('alpha', 'r1')?.items.map(({ name }) => name)).toEqual(['mount-2'])
  })

  it('restores the surviving catalog when an extra Host installation of the same live plan retires', async () => {
    const primary = await testHost()
    const restored = await testHost()
    const { opener, mounts, blockNext } = gatedCatalogs()
    const reports: McpStatus[] = []
    const initialCatalogs = createMcpInitialCatalogs()
    let data: NonNullable<Parameters<Host['extensionRows']['prepare']>[0]['dynamic']>['generation']
    const runtime = createMcpRowRuntime({
      opener,
      initialCatalogs,
      onStatus: (_id, status) => reports.push(status),
      host: {
        extensionRows: {
          ...primary.extensionRows,
          prepare(input) {
            data = input.dynamic?.generation
            return primary.extensionRows.prepare(input)
          },
        },
      },
    })
    const definition = entry('alpha', 'r1', [fixtureTool('mount-2')])
    await runtime.apply([definition])
    runtime.reconnect('alpha')
    await runtime.apply([definition])
    const incumbent = mounts[1]
    if (!data || !incumbent) throw new Error('missing live generation')
    const originalTool = mcpPublicToolName('alpha', 'mount-2')
    expect(tool(primary, originalTool)).toBeDefined()

    const restore = generationExtensionRestorer({ env: {} } as never, opener, initialCatalogs)
    const dynamic = await restore(data)
    const prepare = () => restored.extensionRows.prepare({ extensionId: dynamic.spec.id, dynamic })
    const originalRows = restored.extensionRows.current()
    const release = blockNext()
    reports.length = 0
    await restored.extensionRows.apply([...originalRows, prepare()])
    expect(reports.map(({ connectionState }) => connectionState)).toEqual(['connecting'])
    await incumbent.refresh()
    expect(reports.map(({ connectionState }) => connectionState)).toEqual(['connecting'])
    const turn = new AbortController()
    const waiting = runtime.waitForStatus('alpha', undefined, turn.signal)
    turn.abort()
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' })
    const preparing = runtime.prepareTurn?.(undefined, () => [`${ALPHA_PREFIX}ping`])
    release()
    await preparing
    expect(runtime.status('alpha')).toMatchObject({ connectionState: 'ready', observedRevision: 'r1' })
    expect(runtime.tools('alpha', 'r1')?.items.map(({ name }) => name)).toEqual(['mount-3'])

    const extra = mounts[2]
    if (!extra) throw new Error('missing extra Host installation')
    const releaseRefresh = extra.block()
    const refreshing = extra.refresh()
    const unmount = restored.extensionRows.apply(originalRows)
    await vi.waitFor(() =>
      expect(runtime.tools('alpha', 'r1')?.items.map(({ name }) => name)).toEqual(['mount-2']),
    )
    const reportCount = reports.length
    releaseRefresh()
    await Promise.all([unmount, refreshing])
    expect(reports).toHaveLength(reportCount)
    expect(tool(primary, originalTool)).toBeDefined()
    await incumbent.refresh()
    expect(runtime.tools('alpha', 'r1')?.items.map(({ name }) => name)).toEqual(['mount-2'])
    expect(reports.slice(reportCount).map(({ connectionState }) => connectionState)).toEqual([
      'connecting',
      'ready',
    ])

    const releasePending = blockNext()
    await restored.extensionRows.apply([...originalRows, prepare()])
    let settled = false
    const recovering = initialCatalogs.settle().then(() => {
      settled = true
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(settled).toBe(false)
    const retirePending = restored.extensionRows.apply(originalRows)
    await vi.waitFor(() => expect(settled).toBe(true))
    releasePending()
    await Promise.all([retirePending, recovering])
    expect(runtime.tools('alpha', 'r1')?.items.map(({ name }) => name)).toEqual(['mount-2'])

    runtime.signOut('alpha')
    const releaseRevoked = blockNext()
    await restored.extensionRows.apply([...originalRows, prepare()])
    expect(mounts).toHaveLength(5)
    let recovered = false
    const recoveryAfterSignOut = initialCatalogs.settle().then(() => {
      recovered = true
    })
    await vi.waitFor(() => expect(recovered).toBe(true))
    releaseRevoked()
    await recoveryAfterSignOut
    await restored.extensionRows.apply(originalRows)
    expect(runtime.status('alpha')).toMatchObject({ lastSafeError: { code: 'MCP_OAUTH_NEEDS_RECONNECT' } })
  })
})
