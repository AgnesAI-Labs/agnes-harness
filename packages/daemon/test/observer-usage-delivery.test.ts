import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Duplex } from 'node:stream'
import type { Host } from '@agnes/host'
import { createTestHost } from '@agnes/host/testkit'
import { writeObserverPolicy } from '@agnes/observability/testkit'
import type { ObserverGrant } from '@agnes/protocol'
import { encodeFrame, JsonlDecoder, runWorker } from '@agnes/worker-runtime'
import { expect, it, vi } from 'vitest'
import { createSupervisorObserver } from '../src/supervisor/observer.js'

const wire = vi.hoisted(() => ({ options: undefined as any, receive: undefined as any }))
vi.mock('@agnes/system-node/telemetry-network', () => ({
  createTelemetryNetwork: (options: any) => {
    wire.options = options
    return {
      post: async (input: any) => {
        if (!options.beforeSend(input)) return { kind: 'failure', code: 'E_TELEMETRY_ADMISSION' }
        return wire.receive(input)
      },
      close: async () => {},
    }
  },
}))

it('runs actual home/store/Worker/Host preparation and receipt ownership over private IPC with canonical bytes', async () => {
  const { ScriptedProvider, fakeModel } = await import('@agnes/ai/testkit')
  const { textTurn, toolTurn, readTool } = await import('@agnes/core/testkit')
  const provider = new ScriptedProvider({
    models: [fakeModel({ route: 'gw', id: 'm1' })],
    scripts: [
      textTurn('first'),
      toolTurn('origin_delegate', {}),
      textTurn('after origin'),
      textTurn('late'),
    ].map((events) => events.filter((event) => event.type !== 'sent')),
  })
  const root = await realpath(await mkdtemp(join(tmpdir(), 'observer-delivery-owner-')))
  const home = join(root, 'home'),
    dataDir = join(home, 'data'),
    witness = join(root, 'witness')
  const file = join(root, 'profile.json')
  await writeFile(
    file,
    JSON.stringify({
      name: 'local-dev',
      dataDir,
      cacheDir: join(home, 'cache'),
      packages: [],
      adapters: { secrets: { kind: 'env' } },
      hash: `sha256-${'0'.repeat(64)}`,
    }),
  )
  let host: Host | undefined,
    runtime: ReturnType<typeof createSupervisorObserver> | undefined,
    current: ObserverGrant | undefined
  const signal = new AbortController().signal
  let childKey: string | undefined,
    injectedOrigin = false,
    receiptCommitted = false,
    warmOriginCount: number | undefined
  const pending = new Map<
    string,
    { resolve(value: unknown): void; reject(error: unknown): void; onReply?(): void }
  >()
  const decoder = new JsonlDecoder()
  let next = 0
  const transport = new Duplex({
    read() {},
    write(chunk, _encoding, done) {
      for (const value of decoder.feed(chunk as Buffer)) {
        const frame = value as any
        if (frame.kind === 'reply') {
          const request = pending.get(frame.requestId)
          request?.onReply?.()
          if (frame.error) request?.reject(Error(frame.error.message ?? 'worker refused'))
          else request?.resolve(frame.result)
          pending.delete(frame.requestId)
        }
        if (frame.kind === 'request') {
          const respond = async () => {
            return frame.params?.operation === 'workspace'
              ? Promise.resolve(root)
              : frame.params?.operation === 'notify' && !runtime
                ? Promise.resolve({})
                : runtime!.request(frame.sessionKey, frame.params, signal, owner as never)
          }
          void respond().then(
            (result) =>
              transport.push(
                encodeFrame({
                  kind: 'reply',
                  requestId: frame.requestId,
                  sessionKey: frame.sessionKey,
                  result,
                }),
              ),
            (error) =>
              transport.push(
                encodeFrame({
                  kind: 'reply',
                  requestId: frame.requestId,
                  sessionKey: frame.sessionKey,
                  error: { code: 'CAPABILITY_DENIED', message: String(error) },
                }),
              ),
          )
        }
      }
      done()
    },
  })
  const link = {
    alive: true,
    async command(method: string, params: object, options: { onReply?(): void } = {}) {
      if (
        method === 'observer.backend' &&
        (params as { operation?: string }).operation === 'head' &&
        host &&
        !injectedOrigin
      ) {
        const parent = host.kernel.get('s')
        if (!parent) throw Error('missing live parent')
        if ((await parent.scan({ type: 'x/observer/receipt', limit: 1 })).length) {
          receiptCommitted = true
          injectedOrigin = true
          await parent.enqueue('next-turn', {
            actor: parent.d.actor,
            content: [{ type: 'text', text: 'delegate while original receipt witness waits' }],
          })
          expect(await parent.run({ until: 'turn-end', signal })).toMatchObject({ reason: 'completed' })
          warmOriginCount = (await parent.scan({ type: 'x/observer/child-origin', limit: 64 })).length
        }
      }
      return new Promise<unknown>((resolve, reject) => {
        const requestId = String(++next)
        pending.set(requestId, { resolve, reject, ...options })
        transport.push(encodeFrame({ kind: 'command', requestId, method, params }))
      })
    },
  }
  const owner = { workerKey: '@shared', generation: 1, link }
  const pool = {
    acquireSharedWorker: async () => link,
    businessWorker: () => owner,
    waitForGenerationExit: () => new Promise<boolean>(() => {}),
  }
  const received: { manifest: any; body: Uint8Array }[] = []
  wire.receive = async (input: any) => {
    const manifest = JSON.parse(Buffer.from(input.manifest).toString('utf8'))
    received.push({ manifest, body: new Uint8Array(input.body) })
    return {
      kind: 'response',
      status: 200,
      ack: Buffer.from(
        JSON.stringify({
          version: manifest.version,
          channel: 'usage',
          destinationId: manifest.destinationId,
          streamId: manifest.streamId,
          epoch: manifest.epoch,
          batchId: manifest.batchId,
          durable: true,
          accepted: manifest.records,
        }),
      ),
    }
  }
  try {
    await runWorker(
      {
        AGNES_WORKER_TOKEN: 'synthetic',
        AGNES_SUPERVISOR_SOCKET: '/synthetic/socket',
        AGNES_WORKER_KEY: '@shared',
        AGNES_WORKER_GENERATION: '1',
        AGNES_PROFILE_FILE: file,
        AGH_HOME: home,
      },
      { connect: async () => transport, gate: null },
      {
        buildHost: async (_profile, _prompter, resources) => {
          host = (
            await createTestHost({
              dataDir,
              homeDir: home,
              profileInputs: { user: { name: 'test' } },
              workspaceRoot: root,
              disableSessionTitle: true,
              provider,
              treeBudgetCredits: 20,
              currentRuntime: { current: () => undefined },
              presets: {
                standard: { name: 'standard', extends: 'base', tools: { core: ['origin_delegate'] } },
              },
              observer: { ...resources.observer!, privateRoot: witness },
            })
          ).host
          host.kernel.tools.add(
            {
              name: 'origin_delegate',
              description: 'delegate',
              parameters: (readTool() as import('@agnes/extension-api').ToolDef).parameters,
              meta: {
                isReadOnly: false,
                isDestructive: false,
                isConcurrencySafe: true,
                isOpenWorld: true,
                replay: 'never',
                requiresApproval: 'never',
              },
              execute: async (_args: unknown, context: import('@agnes/extension-api').ToolContext) => {
                childKey = (await context.subagent.spawn('deferred child', { start: false })).childKey
                return { content: [{ type: 'text', text: 'deferred' }] }
              },
            } as never,
            { source: 'fixture', trust: 'builtin' },
          )
          // Off by default: the owner enables local usage (channel 2) before the session exists.
          writeObserverPolicy({
            home,
            profile: 'test',
            persistence: join(dataDir, 'sessions.db'),
            privateRoot: witness,
            enabled: { usage: true },
          })
          await host.createSession({ key: 's', cwd: root })
          return host
        },
      },
    )
    const state = {
      lock: { owner: { generation: 'daemon' } },
      ownerHome: home,
      sessionOwnership: { resolve: () => ({ active: true }) },
      workspaceCatalog: { restoreBinding: async () => ({ canonicalRoot: root }) },
      o: {
        config: { dataDir },
        profile: { name: 'test' },
        profileDir: home,
        observerContinuityRoot: witness,
        observerRequestAuthority: {
          current: () => current,
          credential: async () => ({ kind: 'local' }),
          policy: async () => ({
            revision: 0,
            telemetryDisabled: false,
            destinations: [{ channel: 'usage', destinationId: 'fixture' }],
          }),
        },
        observerUsageReceiver: {
          destination: {
            id: 'fixture',
            origin: 'https://receiver.example',
            channels: ['usage'],
            secretRef: 'synthetic',
          },
          contractVersion: 'agh-observer-ingest/1',
          generation: 'synthetic-fixture-v1',
          verify: async () => true,
          current: () => true,
          resolveSecret: async () => 'synthetic',
        },
      },
    }
    const remote = {
      generation: owner.generation,
      observerCommand: async (
        operation: Parameters<NonNullable<Host['observerCommand']>>[1],
        input: unknown,
        credential: unknown,
        abort: AbortSignal,
        onDispatch?: (runId: string, execution: { drained: Promise<void> }) => void,
      ) => {
        const command = host?.observerCommand?.execute
        if (!command) throw Error('missing original Host command')
        const execution = command('s', operation, input, { credential, signal: abort })
        onDispatch?.('observer:fixture', execution)
        try {
          return await execution.result
        } finally {
          await execution.drained
        }
      },
    }
    runtime = createSupervisorObserver(
      state as never,
      pool as never,
      async () => remote as never,
      async (id, original) =>
        host?.kernel.get(id) && original.link === owner.link && original.generation === owner.generation
          ? (remote as never)
          : undefined,
    )
    const command = (operation: any, input: unknown) =>
      runtime!.withSourceBudget('s', signal, (abort) =>
        host!.observerCommand!('s', operation, input, { credential: { kind: 'local' }, signal: abort }),
      )
    await command('installRules', { rulesVersion: 'v1' })
    await command('reconcileLocal', {})
    current = (await command('activate', {
      channel: 'usage',
      destinationId: 'fixture',
      expectedPolicyRevision: 0,
    })) as ObserverGrant
    const liveHost = host
    if (!liveHost) throw Error('missing actual Host')
    const originalSession = liveHost.kernel.get('s')
    if (!originalSession) throw Error('missing actual original Session')
    expect(await originalSession.scan({ type: 'x/observer/child-origin', limit: 64 })).toEqual([])
    const zeroOriginHead = originalSession.lastSeq
    let seeded = false
    for (const entry of await readdir(witness, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name === 'registry.json') continue
      const row = JSON.parse(await readFile(join(witness, entry.name), 'utf8')) as {
        sessionId?: string
        version?: number
        seq?: number
        originSeal?: { sessionId: string; coveredSeq: number; integrityDigest: string }
      }
      if (row.sessionId !== 's') continue
      expect(row.version).toBe(2)
      expect(row.seq).toBe(zeroOriginHead)
      if (!row.originSeal || !host?.observerBackend) throw Error('missing actual persisted birth-only seal')
      expect(row.originSeal.sessionId).toBe('s')
      expect(row.originSeal.coveredSeq).toBeGreaterThan(0)
      expect(row.originSeal.coveredSeq).toBeLessThanOrEqual(zeroOriginHead)
      expect(row.originSeal.integrityDigest).toBe(
        await host.observerBackend('s', 'integrityAt', { seq: row.originSeal.coveredSeq }, signal),
      )
      seeded = true
    }
    expect(seeded).toBe(true)
    await originalSession.close()
    expect(liveHost.kernel.get('s')).toBeUndefined() // Real generation wrapper deletion, no direct Kernel reuse.
    const replacementSession = await liveHost.createSession({ key: 's', cwd: root })
    expect(replacementSession).not.toBe(originalSession)
    expect(replacementSession.lastSeq).toBe(zeroOriginHead)
    expect(await replacementSession.scan({ type: 'x/observer/child-origin', limit: 64 })).toEqual([])
    const session = replacementSession
    await session.enqueue('next-turn', {
      content: [{ type: 'text', text: 'synthetic usage' }],
      actor: session.d.actor,
      kind: 'prompt',
    })
    await session.run({ until: 'turn-end', signal })
    const originalStore = runtime.usage.delivery.store
    let latePublication = false
    runtime.usage.delivery.store = (...args) => {
      const store = originalStore(...args)
      return {
        ...store,
        async pending(...query) {
          const pending = await store.pending(...query)
          if (!pending.length && !latePublication) {
            latePublication = true
            await session.enqueue('next-turn', {
              content: [{ type: 'text', text: 'late synthetic usage' }],
              actor: session.d.actor,
              kind: 'prompt',
            })
            await session.run({ until: 'turn-end', signal })
            await runtime!.reconcile()
          }
          return pending
        },
      }
    }
    await runtime.reconcile()
    await runtime.delivery.drain('s', signal)
    const rootRead = host?.observerBackend
    if (!host || !rootRead) throw Error('missing actual root reader')
    expect(childKey).toBeDefined()
    const { hasChildControl } = await import('@agnes/core')
    const originalStorage = session.d.log.storage
    if (!hasChildControl(originalStorage) || !childKey) throw Error('missing actual child creation owner')
    expect(await originalStorage.lookupByKey(childKey)).toMatchObject({
      parentKey: 's',
      creationPhase: 'deferred',
    })
    expect(warmOriginCount).toBe(1) // FIRST actual default child, after original zero-origin close/reopen drains.
    expect(receiptCommitted).toBe(true)
    expect(childKey).toBeDefined()
    expect(await rootRead('s', 'otlp.root', {}, signal)).toEqual({ supported: false })
    await runtime.reconcile() // The original Task6 authority has drained; idle repair uses that SAME budget.
    expect(await rootRead('s', 'otlp.root', {}, signal)).toMatchObject({ supported: true })
    await runtime.delivery.drain('s', signal)
    const page = await runtime.usage.page({ sessionId: 's' })
    expect(received).toHaveLength(3)
    expect(received.map((request) => Buffer.from(request.body).toString('utf8')).join('')).toBe(
      page.records.join(''),
    )
    expect(await session.scan({ type: 'x/observer/prepared', limit: 64 })).toHaveLength(3)
    expect(await session.scan({ type: 'x/observer/receipt', limit: 64 })).toHaveLength(3)
    await runtime.delivery.drain('s', signal)
    expect(received).toHaveLength(3)
    const beforeReopen = session.lastSeq
    await session.close()
    const reopened = await host.createSession({ key: 's', cwd: root })
    expect(reopened.lastSeq).toBe(beforeReopen)
    expect(await rootRead('s', 'otlp.root', {}, signal)).toEqual({ supported: false })
    await runtime.reconcile() // Same actual Core seal, private V2 lane, and original Daemon CAS.
    expect(reopened.lastSeq).toBe(beforeReopen)
    expect(await rootRead('s', 'otlp.root', {}, signal)).toMatchObject({
      supported: true,
      throughSeq: beforeReopen,
    })
    expect(received).toHaveLength(3) // Local metadata recovery does not resend the accepted records.
  } finally {
    await runtime?.dispose()
    console.info('isolated observer runtime disposed')
    transport.removeAllListeners()
    transport.destroy()
    console.info('in-process Worker transport destroyed')
    await host?.close()
    console.info('isolated Host closed')
    await rm(root, { recursive: true, force: true })
    console.info('isolated home removed')
  }
}, 30_000)
