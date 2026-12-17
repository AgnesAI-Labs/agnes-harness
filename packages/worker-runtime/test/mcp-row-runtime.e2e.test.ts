import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ScriptedProvider } from '@agnes/ai/testkit'
import { type McpConnection, type McpServerOpener, mcpStablePrefix } from '@agnes/base'
import type { Host, HostSession, ResolvedProfile } from '@agnes/host'
import { createTestHost } from '@agnes/host/testkit'
import { createSkillCandidateRegistry, type SkillCandidate } from '@agnes/resource-control-runtime'
import { describe, expect, it, vi } from 'vitest'
import { createMcpInitialCatalogs } from '../src/mcp-initial-catalogs.js'
import { createMcpRowRuntime } from '../src/mcp-row-runtime.js'
import { generationExtensionRestorer } from '../src/runtime-generation-restore.js'
import { coldHost, runTurn, textDone } from './mcp-cold-test-host.js'
import { fixtureTool } from './mcp-review-fixture.js'
import {
  ALPHA_PREFIX,
  BETA_PREFIX,
  baseDir,
  cleanup,
  countingOpener,
  entry,
  hostDir,
  testHost,
  tool,
} from './mcp-row-test-host.js'

describe('createMcpRowRuntime against a real Host', () => {
  it('shares one catalog read across sequential Host mounts in one apply, then reads fresh on a new apply', async () => {
    const hosts = await Promise.all([testHost(), testHost(), testHost()])
    let connects = 0
    let reads = 0
    const opener: McpServerOpener = {
      async connect(definition) {
        connects++
        return {
          id: definition.serverId,
          async listTools() {
            reads++
            return [{ name: 'ping', description: 'ping', inputSchema: { type: 'object' } }]
          },
          callTool: async () => ({ content: [] }),
          close: async () => {},
          onClose: () => () => {},
          onToolsChanged: () => () => {},
        }
      },
    }
    // Real Host registries with the composition facade's prepare/broadcast behavior.
    const first = hosts[0]
    if (!first) throw new Error('missing Host')
    const host = {
      extensionRows: {
        current: () => first.extensionRows.current(),
        prepare: (input: Parameters<Host['extensionRows']['prepare']>[0]) => {
          const prepared = hosts.map((item) => item.extensionRows.prepare(input))
          if (!prepared[0]) throw new Error('missing prepared row')
          return prepared[0]
        },
        async apply(rows: Parameters<Host['extensionRows']['apply']>[0]) {
          let report: Awaited<ReturnType<Host['extensionRows']['apply']>> | undefined
          for (const item of hosts) {
            report = await item.extensionRows.apply(rows)
            await vi.waitFor(() => expect(tool(item, `${ALPHA_PREFIX}ping`)).toBeDefined())
          }
          if (!report) throw new Error('missing Host report')
          return report
        },
      },
    }
    const runtime = createMcpRowRuntime({ host: host as never, opener })
    await runtime.apply([entry('alpha')])
    expect(connects).toBe(1)
    expect(reads).toBe(1)
    // A fresh revision must fetch a new catalog, rather than reuse the prior apply result.
    await runtime.apply([entry('alpha', 'r2')])
    expect(reads).toBe(2)
  })

  it('mounts one row per server and registers each server’s tools, keeping the builtin rows', async () => {
    const host = await testHost()
    const builtin = host.extensionRows.current().map((row) => row.id)
    const { opener } = countingOpener()
    const beforeApply = vi.fn(async () => {})
    const runtime = createMcpRowRuntime({ host, opener, beforeApply })
    const publication = vi
      .spyOn(host.extensionRows, 'apply')
      .mockRejectedValue(new Error('empty set must not republish'))
    try {
      expect(await runtime.apply([])).toEqual({ rowIds: [], skipped: [], statuses: new Map() })
      expect(host.extensionRows.current().map((row) => row.id)).toEqual(builtin)
      expect(publication).not.toHaveBeenCalled()
      expect(beforeApply).toHaveBeenCalledWith([])
    } finally {
      publication.mockRestore()
    }

    const result = await runtime.apply([
      entry('alpha'),
      entry('beta'),
      { ...entry('off'), desired: 'disabled' },
    ])

    expect(result.rowIds).toHaveLength(2)
    expect(result.skipped).toEqual([{ serverId: 'off', reason: 'disabled' }])
    await vi.waitFor(() => {
      expect(tool(host, `${ALPHA_PREFIX}ping`)).toBeDefined()
      expect(tool(host, `${BETA_PREFIX}ping`)).toBeDefined()
    })
    const ids = host.extensionRows.current().map((row) => row.id)
    expect(ids).toEqual(expect.arrayContaining([...builtin, ...result.rowIds]))
  })

  it('an edited server reconnects alone; an unchanged server keeps its one connection', async () => {
    const host = await testHost()
    const { opener, connects, closes } = countingOpener()
    const runtime = createMcpRowRuntime({ host, opener })
    await runtime.apply([entry('alpha', 'r1'), entry('beta', 'r1')])
    await vi.waitFor(() => expect(connects.sort()).toEqual(['alpha', 'beta']))
    const old = await host.createSession({ key: 'old-code', cwd: hostDir })
    await host.extensionRows.apply(
      host.extensionRows.current().map((row) =>
        row.id === 'ext:agnes/tools-web'
          ? host.extensionRows.prepare({
              extensionId: 'agnes/tools-web',
              entryRevision: 'next-code-version',
            })
          : row,
      ),
    )
    const fresh = await host.createSession({ key: 'new-code', cwd: hostDir })
    expect(fresh.pluginGenerationId).not.toBe(old.pluginGenerationId)
    expect(connects.sort()).toEqual(['alpha', 'beta'])
    expect(closes).toEqual([])
    await runtime.apply([entry('alpha', 'r2'), entry('beta', 'r1')])

    await vi.waitFor(() => expect(connects.filter((id) => id === 'alpha')).toHaveLength(2))
    await vi.waitFor(() => expect(closes).toEqual(['alpha']))
    expect(connects.filter((id) => id === 'beta')).toHaveLength(1)
    await vi.waitFor(() => expect(tool(host, `${ALPHA_PREFIX}ping`)).toBeDefined())
    expect(tool(host, `${BETA_PREFIX}ping`)).toBeDefined()
    await runtime.apply([{ ...entry('alpha', 'r2'), desired: 'disabled' }, entry('beta', 'r1')])
    expect(old.currentTools().resolve(`${ALPHA_PREFIX}ping`)).toBeUndefined()
    expect(old.currentTools().resolve(`${BETA_PREFIX}ping`)).toBeDefined()
    expect(fresh.currentTools().resolve(`${ALPHA_PREFIX}ping`)).toBeUndefined()
    expect(fresh.currentTools().resolve(`${BETA_PREFIX}ping`)).toBeDefined()
    await vi.waitFor(() => expect(closes).toEqual(['alpha', 'alpha']))
    await old.close()
    await host.releaseSessionGeneration?.(old.key)
    expect(closes).toEqual(['alpha', 'alpha'])
    await host.close()
    expect(closes).toEqual(['alpha', 'alpha', 'beta'])
  })

  it('uses live composition-filtered MCP and Skills on old code next turns and cold resume', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'mcp-composition-live-'))
    cleanup.push(() => rm(dataDir, { recursive: true, force: true }))
    const { opener, connects, closes } = countingOpener()
    const skills = async (body: string) => {
      const registry = createSkillCandidateRegistry({
        barrier: { quiesce: async (_id, publish) => publish({}) },
      })
      // Disk resources refresh independently of code. Runtime contributions belong to plugin rows
      // and deliberately do not change the reconstructible Skills row revision.
      const candidates: SkillCandidate[] = (
        [
          ['visible', 'a'],
          ['hidden', 'b'],
        ] as const
      ).map(([name, digit]) => ({
        resourceId: `skill/user/user-agnes/${digit.repeat(64)}`,
        name,
        description: name,
        revision: createHash('sha256').update(`${name}: ${body}`).digest('hex'),
        capabilityHash: 'c'.repeat(64),
        sourceIdentity: { scope: 'user', rootKey: 'user-agnes', sourceId: digit.repeat(64) },
        priority: 400,
        body: `${name}: ${body}`,
      }))
      registry.replaceRoot('user-agnes', candidates)
      registry.setControl({
        desired: candidates.map(({ resourceId }) => ({ resourceId, state: 'enabled' })),
        trust: candidates.map(({ resourceId, revision, capabilityHash }) => ({
          resourceId,
          revision,
          capabilityHash,
          state: 'trusted',
        })),
      })
      await registry.activate('fixture-skills', async () => undefined)
      return registry.snapshot()
    }
    const options = {
      dataDir,
      disableSessionTitle: true,
      packageDirs: { '@agnes/base': baseDir },
      profileInputs: {
        user: { name: 'local-dev', composition: { mcp: ['mcp/alpha', 'mcp/gamma'], skills: ['visible'] } },
      },
      restoreGenerationExtension: generationExtensionRestorer({ env: {} } as never, opener),
      provider: (profile: ResolvedProfile) =>
        new ScriptedProvider({
          models: profile.provider.routes?.flatMap((route) => route.models ?? []) ?? [],
          scripts: [
            (_req, n) =>
              n % 2 === 0
                ? [
                    {
                      type: 'toolcall_end',
                      call: { toolUseId: '', name: 'skill_read', args: { name: 'visible' }, ordinal: 0 },
                      via: 'native',
                    },
                    { type: 'done', reason: 'toolUse' },
                  ]
                : [
                    { type: 'text_delta', delta: 'done' },
                    { type: 'done', reason: 'stop' },
                  ],
          ],
        }),
    }
    const test = await createTestHost({ ...options, skillResources: await skills('archived body') })
    let host = test.host
    cleanup.push(() => host.close())
    let runtime = createMcpRowRuntime({ host, opener })
    await runtime.apply([entry('alpha'), entry('beta')])
    const old = await host.createSession({ key: 'historical-live-resources', cwd: dataDir })
    const pin = old.pluginGenerationId
    const nextTurn = async (session: HostSession) => {
      const from = session.lastSeq + 1
      await session.enqueue('next-turn', {
        content: [{ type: 'text', text: 'Read the visible Skill' }],
        actor: session.d.actor,
        kind: 'prompt',
      })
      expect(await session.run({ until: 'turn-end', signal: new AbortController().signal })).toMatchObject({
        reason: 'completed',
      })
      const results = await session.scan({ fromSeq: from, toSeq: session.lastSeq, type: 'tool/result' })
      const data = JSON.stringify(results)
      expect(data).not.toContain('hidden:')
      expect(session.currentTools().resolve(`${BETA_PREFIX}ping`)).toBeUndefined()
      return data
    }
    expect(await nextTurn(old)).toContain('archived body')
    await host.extensionRows.apply(
      host.extensionRows
        .current()
        .map((row) =>
          row.id === 'ext:agnes/tools-web'
            ? host.extensionRows.prepare({ extensionId: 'agnes/tools-web', entryRevision: 'code-fork' })
            : row,
        ),
    )
    const fresh = await host.createSession({ key: 'current-live-resources', cwd: dataDir })
    expect(fresh.pluginGenerationId).not.toBe(pin)
    expect(connects.sort()).toEqual(['alpha', 'beta'])
    expect(closes).toEqual([])
    await runtime.apply([entry('gamma'), entry('beta')])
    await host.refreshSkillRow(await skills('current body'))
    expect(await nextTurn(old)).toContain('current body')
    expect(old.pluginGenerationId).toBe(pin)
    expect(old.currentTools().resolve(`${ALPHA_PREFIX}ping`)).toBeUndefined()
    expect(old.currentTools().resolve(`${mcpStablePrefix('gamma')}ping`)).toBeDefined()
    await host.close()
    host = (await createTestHost({ ...options, skillResources: await skills('cold current body') })).host
    runtime = createMcpRowRuntime({ host, opener })
    await runtime.apply([entry('gamma'), entry('beta')])
    const resumed = await host.createSession({ key: old.key, cwd: dataDir })
    expect(resumed.pluginGenerationId).toBe(pin)
    const cold = await nextTurn(resumed)
    expect(cold).toContain('cold current body')
    expect(cold).not.toContain('archived body')
    expect(resumed.currentTools().resolve(`${ALPHA_PREFIX}ping`)).toBeUndefined()
    // Cold factories return while the catalog connects. An instant opener still registers on a later tick.
    await vi.waitFor(() =>
      expect(resumed.currentTools().resolve(`${mcpStablePrefix('gamma')}ping`)).toBeDefined(),
    )
  })

  it('reconnect() forces a server to remount on the next apply() even at the same revision, and only that one', async () => {
    const host = await testHost()
    const { opener, connects, closes } = countingOpener()
    const runtime = createMcpRowRuntime({ host, opener })
    await runtime.apply([entry('alpha', 'r1'), entry('beta', 'r1')])
    await vi.waitFor(() => expect(connects.sort()).toEqual(['alpha', 'beta']))

    // Same revision both times: without reconnect() this second apply() would touch nothing (the
    // very next test below pins that). reconnect() must still force alpha's row to remount.
    runtime.reconnect('alpha')
    const result = await runtime.apply([entry('alpha', 'r1'), entry('beta', 'r1')])

    await vi.waitFor(() => expect(connects.filter((id) => id === 'alpha')).toHaveLength(2))
    await vi.waitFor(() => expect(closes).toEqual(['alpha']))
    expect(connects.filter((id) => id === 'beta')).toHaveLength(1)
    // The daemon-authored revision is reported unchanged - the epoch is a worker-internal remount
    // trick, never surfaced as this server's observedRevision.
    expect(result.statuses.get('alpha')).toMatchObject({ connectionState: 'ready', observedRevision: 'r1' })
    // A second reconnect (already at a new epoch) with the daemon revision still unchanged still
    // forces another remount - it is not a one-shot bit, and does not depend on anything else moving.
    runtime.reconnect('alpha')
    await runtime.apply([entry('alpha', 'r1'), entry('beta', 'r1')])
    await vi.waitFor(() => expect(connects.filter((id) => id === 'alpha')).toHaveLength(3))
  })

  it('signOut() drops a server on the next apply() and starts nothing for it until reconnect()', async () => {
    const host = await testHost()
    const { opener, connects, closes } = countingOpener()
    const reported: string[] = []
    const runtime = createMcpRowRuntime({
      host,
      opener,
      onStatus: (serverId, status) => reported.push(`${serverId}:${status.connectionState}`),
    })
    await runtime.apply([entry('alpha'), entry('beta')])
    await vi.waitFor(() => expect(tool(host, `${ALPHA_PREFIX}ping`)).toBeDefined())
    reported.length = 0

    runtime.signOut('alpha')
    const result = await runtime.apply([entry('alpha'), entry('beta')])

    await vi.waitFor(() => expect(closes).toEqual(['alpha']))
    expect(tool(host, `${ALPHA_PREFIX}ping`)).toBeUndefined()
    expect(tool(host, `${BETA_PREFIX}ping`)).toBeDefined()
    const signedOut = {
      connectionState: 'unavailable',
      catalogRevision: null,
      lastSafeError: { code: 'MCP_OAUTH_NEEDS_RECONNECT' },
    }
    expect(result.statuses.get('alpha')).toMatchObject(signedOut)
    expect(runtime.tools('alpha', 'r1')).toBeUndefined()
    // The daemon records this status from the sign-out reply itself, as a sign-out, not as a
    // sign-in that stopped working.
    expect(reported.filter((line) => line.startsWith('alpha:'))).toEqual([])

    // Later applies keep it down; a new sign-in reconnects it.
    await runtime.apply([entry('alpha'), entry('beta')])
    expect(runtime.status('alpha')).toMatchObject(signedOut)
    runtime.reconnect('alpha')
    const back = await runtime.apply([entry('alpha'), entry('beta')])
    expect(back.statuses.get('alpha')).toMatchObject({ connectionState: 'ready' })
    expect(connects.filter((id) => id === 'alpha')).toHaveLength(2)
    expect(connects.filter((id) => id === 'beta')).toHaveLength(1)
  })

  it('a signed-out server comes back when its definition changes', async () => {
    const host = await testHost()
    const { opener, connects } = countingOpener()
    const runtime = createMcpRowRuntime({ host, opener })
    await runtime.apply([entry('alpha', 'r1')])
    runtime.signOut('alpha')
    await runtime.apply([entry('alpha', 'r1')])
    expect(tool(host, `${ALPHA_PREFIX}ping`)).toBeUndefined()

    const edited = await runtime.apply([entry('alpha', 'r2')])

    expect(edited.statuses.get('alpha')).toMatchObject({ connectionState: 'ready', observedRevision: 'r2' })
    expect(connects).toEqual(['alpha', 'alpha'])
  })

  it('an identical snapshot re-applied touches nothing', async () => {
    const host = await testHost()
    const { opener, connects, closes } = countingOpener()
    const runtime = createMcpRowRuntime({ host, opener })
    await runtime.apply([entry('alpha'), entry('beta')])
    await vi.waitFor(() => expect(connects).toHaveLength(2))

    await runtime.apply([entry('alpha'), entry('beta')])
    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(connects).toHaveLength(2)
    expect(closes).toEqual([])
  })

  it('a removed server unmounts and closes alone; the remaining server is untouched', async () => {
    const host = await testHost()
    const { opener, connects, closes } = countingOpener()
    const runtime = createMcpRowRuntime({ host, opener })
    const first = await runtime.apply([entry('alpha'), entry('beta')])
    await vi.waitFor(() => expect(tool(host, `${ALPHA_PREFIX}ping`)).toBeDefined())

    const second = await runtime.apply([entry('beta')])

    await vi.waitFor(() => expect(closes).toEqual(['alpha']))
    expect(tool(host, `${ALPHA_PREFIX}ping`)).toBeUndefined()
    expect(tool(host, `${BETA_PREFIX}ping`)).toBeDefined()
    expect(connects.filter((id) => id === 'beta')).toHaveLength(1)
    expect(host.extensionRows.current().map((row) => row.id)).not.toContain(
      first.rowIds.find((id) => !second.rowIds.includes(id)),
    )
  })
})

describe('createMcpRowRuntime keeps a row live against the real tool registry', () => {
  it('re-syncs on tools/list_changed and re-registers after an unexpected disconnect, as a bound session sees it', async () => {
    const host = await testHost()
    const live: Array<{ fireClose(): void; fireToolsChanged(): void }> = []
    const served: number[] = []
    let toolNames = ['ping']
    const opener: McpServerOpener = {
      async connect(definition) {
        const generation = live.length + 1
        const closeListeners = new Set<() => void>()
        const changedListeners = new Set<() => void>()
        const connection: McpConnection = {
          id: definition.serverId,
          async listTools() {
            return toolNames.map((name) => ({ name, description: name, inputSchema: { type: 'object' } }))
          },
          async callTool() {
            served.push(generation)
            return { content: [{ type: 'text' as const, text: 'pong' }] }
          },
          async close() {},
          onClose: (listener) => {
            closeListeners.add(listener)
            return () => closeListeners.delete(listener)
          },
          onToolsChanged: (listener) => {
            changedListeners.add(listener)
            return () => changedListeners.delete(listener)
          },
        }
        live.push({
          fireClose: () => {
            for (const listener of [...closeListeners]) listener()
          },
          fireToolsChanged: () => {
            for (const listener of [...changedListeners]) listener()
          },
        })
        return connection
      },
    }
    await createMcpRowRuntime({ host, opener }).apply([
      entry(
        'alpha',
        'r1',
        ['ping', 'pong'].map((name) => fixtureTool(name)),
      ),
    ])
    // A session bound now: its tools come from the published generation, which copied the
    // registrations when it was created -- not from the Kernel table the row keeps changing.
    const dir = hostDir
    const session = await host.createSession({ key: 'bound', cwd: dir })
    const seen = (name: string) => session.currentTools().resolve(name)
    const run = (name: string) =>
      (seen(name) as unknown as { execute(args: unknown, ctx: unknown): Promise<unknown> }).execute(
        {},
        {
          signal: new AbortController().signal,
          session: { key: session.key, lane: session.lane, workspaceRoot: dir },
        },
      )
    expect(seen(`${ALPHA_PREFIX}ping`)).toBeDefined()

    // Same names registered again by the re-sync: only works if the old registration went first.
    toolNames = ['ping', 'pong']
    live[0]?.fireToolsChanged()
    await vi.waitFor(() => expect(seen(`${ALPHA_PREFIX}pong`)).toBeDefined())
    expect(seen(`${ALPHA_PREFIX}ping`)).toBeDefined()

    live[0]?.fireClose()
    await vi.waitFor(() => expect(live).toHaveLength(2), { timeout: 5_000 })
    await vi.waitFor(() => expect(seen(`${ALPHA_PREFIX}pong`)).toBeDefined())
    // The bound session's tool is the re-registered one, served by the new connection.
    await run(`${ALPHA_PREFIX}ping`)
    expect(served).toEqual([2])
  })

  it('stores an oversized MCP result as an artifact the model can read back (single block and many blocks)', async () => {
    const host = await testHost()
    const big = Array.from({ length: 400 }, (_, i) => `line ${i} ${'x'.repeat(60)}`).join('\n')
    let content: Array<{ type: 'text'; text: string }> = [{ type: 'text', text: big }]
    const opener: McpServerOpener = {
      async connect(definition) {
        const connection: McpConnection = {
          id: definition.serverId,
          async listTools() {
            return [{ name: 'dump', description: 'dump', inputSchema: { type: 'object' } }]
          },
          async callTool() {
            return { content }
          },
          async close() {},
          onClose: () => () => undefined,
          onToolsChanged: () => () => undefined,
        }
        return connection
      },
    }
    await createMcpRowRuntime({ host, opener }).apply([entry('alpha', 'r1', [fixtureTool('dump')])])
    const session = await host.createSession({ key: 'bound-spill', cwd: hostDir })
    // A content-addressed in-memory store standing in for the artifact seam; what is under test is
    // that the Host lets the MCP row reach it at all.
    const store = new Map<string, Uint8Array>()
    const run = (name: string, args: unknown) =>
      (
        session.currentTools().resolve(name) as unknown as {
          execute(
            args: unknown,
            ctx: unknown,
          ): Promise<{ content: Array<{ type: string; text?: string; ref?: { sha256: string } }> }>
        }
      ).execute(args, {
        signal: new AbortController().signal,
        session: { key: session.key, lane: session.lane, workspaceRoot: hostDir },
        outputMaxBytes: 8192,
        artifacts: {
          async put(bytes: Uint8Array, meta?: { mime?: string }) {
            const sha256 = createHash('sha256').update(bytes).digest('hex')
            store.set(sha256, bytes)
            return { sha256, size: bytes.byteLength, mime: meta?.mime ?? 'text/plain' }
          },
          async get(ref: { sha256: string }) {
            const bytes = store.get(ref.sha256)
            if (!bytes) throw new Error('missing artifact')
            return bytes
          },
        },
      })
    const textOf = (result: Awaited<ReturnType<typeof run>>) =>
      result.content.map((block) => block.text ?? '').join('\n')
    await vi.waitFor(() => expect(session.currentTools().resolve(`${ALPHA_PREFIX}dump`)).toBeDefined())

    const single = await run(`${ALPHA_PREFIX}dump`, {})
    expect(textOf(single)).not.toContain('E_CAPABILITY_UNDECLARED')
    expect(textOf(single)).not.toContain('could not be stored')
    const locator = /artifact:\/\/[0-9a-f]{64}\?size=\d+/.exec(textOf(single))?.[0]
    expect(locator).toBeDefined()
    const readBack = await run('read', { path: locator, offset: 390 })
    // The line the inline view cut away (the tail window starts after it) is reachable.
    expect(textOf(readBack)).toContain('line 399')

    // Many small blocks: each fits on its own, the call as a whole does not.
    content = Array.from({ length: 20 }, (_, i) => ({
      type: 'text' as const,
      text: `row ${i} ${'y'.repeat(7000)}`,
    }))
    const many = await run(`${ALPHA_PREFIX}dump`, {})
    expect(textOf(many)).toContain('full text set stored')
    expect(textOf(many)).not.toContain('could not be stored')
    const setRef = many.content.find((block) => block.type === 'ref')?.ref
    expect(setRef).toBeDefined()
    expect(new TextDecoder().decode(store.get(setRef?.sha256 as string))).toContain('=== text block 20 of 20')
    // The set comes back through the locator in the note, by read and by grep, like a single block.
    const setLocator = /artifact:\/\/[0-9a-f]{64}\?size=\d+/.exec(textOf(many))?.[0]
    expect(setLocator).toBeDefined()
    expect(textOf(await run('read', { path: setLocator }))).toContain('row 0')
    expect(textOf(await run('grep', { pattern: 'row 19 ', path: setLocator }))).toContain('row 19')

    // A result past the most `read` can give back is cut before it is stored, and the note says so.
    content = [{ type: 'text', text: 'z'.repeat(5 * 1024 * 1024) }]
    const huge = await run(`${ALPHA_PREFIX}dump`, {})
    expect(textOf(huge)).toContain('only the first 4194304 bytes were kept')
    const hugeLocator = /artifact:\/\/[0-9a-f]{64}\?size=(\d+)/.exec(textOf(huge))
    expect(Number(hugeLocator?.[1])).toBe(4 * 1024 * 1024)
  })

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
              name: `${serverId}${suffix}`,
              description: 'fixture',
              inputSchema: invalid
                ? { type: 'string', properties: { [`${serverId}${suffix}Field`]: { type: 'string' } } }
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
    const approved = (serverId: string) =>
      entry(
        serverId,
        'r1',
        ['one', 'two'].map((suffix) => fixtureTool(serverId + suffix, 'fixture')),
      )
    await runtime.apply([approved('alpha'), approved('beta')])
    const sessions = []
    for (const [id, prefix] of [
      ['alpha', ALPHA_PREFIX],
      ['beta', BETA_PREFIX],
    ] as const) {
      const name = `${prefix}${id}one`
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
      expect(request).toContain(`${id}oneField`)
      expect(request).toContain(`${i ? BETA_PREFIX : ALPHA_PREFIX}${id}one`)
      expect(request).not.toContain(`${id}two`)
      expect(request).not.toContain(`${i ? 'alpha' : 'beta'}one`)
    }
  })
})
