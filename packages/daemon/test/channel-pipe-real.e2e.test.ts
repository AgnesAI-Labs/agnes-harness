import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFakeClient, FAKE_MANIFEST, FakeChannel } from '@agnes/channels/testkit'
import { publishDaemonDiscovery, resolveDaemonScope } from '@agnes/daemon'
import { LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import { PersistentArtifactReadAuthorityIndex } from '@agnes/daemon-rpc/local/artifact-read-authority'
import { registerArtifactRead } from '@agnes/daemon-rpc/local/methods/artifacts'
import { defaultProcessIdentity } from '@agnes/host-infrastructure/adapters/process-identity-default'
import { listenWindowsPipe } from '@agnes/system-node/windows-pipe'
import { expect, it, vi } from 'vitest'
import { sqliteTables } from '../../daemon-foundation/test/sqlite-tables.js'
import { createRpcChannelArtifactReader } from '../src/channels/artifact-read.js'
import { channelPipeTransport } from '../src/channels/client.js'
import { SessionPrincipalOwnershipIndex } from '../src/storage/session-ownership.js'
import { composeDefaultProductionProjectedArtifactRead } from '../src/supervisor/artifact-read.js'
import { acquireOwnerLock } from '../src/supervisor/owner-lock.js'

const windows = process.platform === 'win32' // guards-allow-platform: real Windows channel pipe verification.

it.runIf(windows).each(['owner', 'other-process'] as const)(
  'verifies a real %s pipe against private discovery before sending channel data',
  async (peer) => {
    const root = await mkdtemp(join(tmpdir(), 'agnes-channel-中文 '))
    const path = `\\\\.\\pipe\\agnes-channel-${randomUUID()}`
    const scope = await resolveDaemonScope({
      home: root,
      dataDir: root,
      workspace: root,
      profile: 'local-dev',
    })
    const lock = await acquireOwnerLock(root, { socketPath: path, processIdentity: defaultProcessIdentity })
    let listener: Awaited<ReturnType<typeof listenWindowsPipe>> | undefined
    let child: ReturnType<typeof spawn> | undefined
    let transport: Awaited<ReturnType<ReturnType<typeof channelPipeTransport>>> | undefined
    try {
      if (peer === 'owner') {
        listener = await listenWindowsPipe(path, 2, (stream) => {
          stream.on('error', () => {})
          stream.on('data', (bytes: Buffer) => stream.write(bytes))
        })
      } else {
        child = spawn(
          process.execPath,
          [
            '-e',
            "require('node:net').createServer(s=>s.on('error',()=>{})).listen(process.argv[1],()=>process.stdout.write('ready'));setTimeout(()=>process.exit(),8000)",
            path,
          ],
          { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
        )
        if (!child.stdout) throw new Error('missing child output pipe')
        expect(String((await once(child.stdout, 'data', { signal: AbortSignal.timeout(2000) }))[0])).toBe(
          'ready',
        )
      }
      await publishDaemonDiscovery(scope, {
        owner: lock.owner,
        socketPath: path,
        profileHash: 'channel-test',
      })
      const factory = channelPipeTransport({
        connect: { kind: 'unix', path },
        workspace: root,
        localDaemon: { home: root, dataDir: root, profile: 'local-dev' },
      })
      const onMessage = vi.fn()
      const connecting = factory({ onMessage, onClose: vi.fn() })
      if (peer === 'other-process') {
        await expect(connecting).rejects.toMatchObject({
          name: 'TransportClosed',
          info: { reason: 'error' },
        })
        expect(onMessage).not.toHaveBeenCalled()
      } else {
        transport = await connecting
        const frame = { jsonrpc: '2.0' as const, id: 1, result: { text: '渠道中文' } }
        await transport.send(frame)
        await vi.waitFor(() => expect(onMessage).toHaveBeenCalledWith(frame))
      }
    } finally {
      await transport?.close()
      await listener?.close()
      if (child && child.exitCode === null) {
        const exited = once(child, 'exit')
        child.kill()
        await exited
      }
      await lock.release()
      await rm(root, { recursive: true, force: true })
    }
  },
  10000,
)

it('delivers session-owned artifacts and degrades cross-session artifacts end-to-end through daemon artifact.read', async () => {
  const { startChannelBridge } = await import('@agnes/channels/bridge')
  const root = await mkdtemp(join(tmpdir(), 'agnes-channel-artifact-e2e-'))
  const artifactTables = sqliteTables()
  const ownershipTables = sqliteTables()
  try {
    const ownedBytes = new TextEncoder().encode('real daemon outbound artifact')
    const ownedSha = createHash('sha256').update(ownedBytes).digest('hex')
    const foreignBytes = new TextEncoder().encode('foreign session secret')
    const foreignSha = createHash('sha256').update(foreignBytes).digest('hex')
    for (const [sha, bytes] of [
      [ownedSha, ownedBytes],
      [foreignSha, foreignBytes],
    ] as const) {
      const dir = join(root, 'artifacts', 'sha256', sha.slice(0, 2))
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, sha), bytes)
    }

    const artifactAuthority = new PersistentArtifactReadAuthorityIndex(
      artifactTables.table('artifact-read-authority'),
    )
    const sessionOwnership = new SessionPrincipalOwnershipIndex(
      ownershipTables.table('session-principal-ownership'),
    )
    const composed = composeDefaultProductionProjectedArtifactRead(root, {
      artifactAuthority,
      sessionOwnership,
      limits: { maxArtifactBytes: 20 * 1024 * 1024, maxResponseBytes: 4 * 1024 * 1024 },
      operationTimeoutMs: 5_000,
      scopeTimeoutMs: 5_000,
      readTimeoutMs: 5_000,
    })
    expect(sessionOwnership.bindNew('session-owned', 'owner-local')).toBe(true)
    expect(sessionOwnership.activateNew('session-owned', 'owner-local')).toBe(true)
    expect(sessionOwnership.bindNew('session-foreign', 'owner-local')).toBe(true)
    expect(sessionOwnership.activateNew('session-foreign', 'owner-local')).toBe(true)
    await composed.projection.observe(
      'session-owned',
      {
        seq: 1,
        ts: '2026-09-17T00:00:00.000Z',
        id: '01J6ZM2Q3R4S5T6V7W8X9Y0Z11',
        lane: 'main',
        type: 'x/core/artifact.registered',
        v: 1,
        actor: { id: 'owner-local', org: 'local', role: 'owner', deptPath: [], attrs: {} },
        origin: 'system',
        trust: 'trusted',
        ignorable: true,
        data: { artifact: { sha256: ownedSha, size: ownedBytes.byteLength, mime: 'image/png' } },
      },
      new AbortController().signal,
    )
    await composed.projection.observe(
      'session-foreign',
      {
        seq: 1,
        ts: '2026-09-17T00:00:00.000Z',
        id: '01J6ZM2Q3R4S5T6V7W8X9Y0Z12',
        lane: 'main',
        type: 'x/core/artifact.registered',
        v: 1,
        actor: { id: 'owner-local', org: 'local', role: 'owner', deptPath: [], attrs: {} },
        origin: 'system',
        trust: 'trusted',
        ignorable: true,
        data: { artifact: { sha256: foreignSha, size: foreignBytes.byteLength, mime: 'image/png' } },
      },
      new AbortController().signal,
    )

    const endpoint = new LocalEndpoint({ clock: () => 1, principalId: 'owner-local' })
    endpoint.conn.initialized = true
    endpoint.conn.authKind = 'local'
    registerArtifactRead(endpoint, composed.rpc)

    const nodes = [
      {
        kind: 'artifact' as const,
        id: 'art-owned',
        seq: 1,
        name: '/tmp/secret/chart.png',
        ref: { sha256: ownedSha, size: ownedBytes.byteLength, mime: 'image/png' },
      },
      {
        kind: 'artifact' as const,
        id: 'art-foreign',
        seq: 2,
        name: 'foreign.png',
        ref: { sha256: foreignSha, size: foreignBytes.byteLength, mime: 'image/png' },
      },
      { kind: 'assistant' as const, id: 'a-1', seq: 3, text: 'Here is your chart.' },
    ]
    const readArtifact = createRpcChannelArtifactReader(async (_signal, work) =>
      work({
        async call<T>(method: string, params: unknown): Promise<T> {
          if (method === '_agnes/v1/session.view') {
            return {
              sessionId: 'session-owned',
              readOnly: true,
              lastSeq: 3,
              timeline: {
                sessionId: 'session-owned',
                upto: 3,
                generation: 1,
                opState: null,
                nodes,
                turns: [],
              },
              history: { hasEarlier: false, startIndex: 0, totalNodes: nodes.length },
            } as T
          }
          const reply = await endpoint.handle({ jsonrpc: '2.0', id: 'e2e-1', method, params })
          if (!reply || !('result' in reply)) throw new Error('artifact rpc failed')
          return reply.result as T
        },
      }),
    )

    const client = createFakeClient()
    const adapter = new FakeChannel({
      manifest: {
        ...FAKE_MANIFEST,
        limits: { ...FAKE_MANIFEST.limits, maxAttachmentBytes: 1024, allowedAttachmentMimes: ['image/*'] },
      },
      caps: { attachment: true },
    })
    const storeMap = new Map<string, unknown>()
    const ac = new AbortController()
    let shutdown: (() => Promise<unknown>) | undefined
    const runtime = await startChannelBridge(
      {
        id: adapter.manifest.id,
        version: '0.1.0',
        manifest: adapter.manifest,
        create: () => adapter,
      },
      {
        config: {
          instances: [
            {
              id: 'bot-a',
              mode: 'shared',
              credentialRefs: {},
              allowFrom: ['owner'],
              requireMention: false,
            },
          ],
        },
        signal: ac.signal,
        assertCurrent: () => {},
        ready: () => {},
        onShutdown: (fn: () => Promise<unknown>) => {
          shutdown = fn
        },
        store: {
          scan: ({ prefix, limit, cursor }: { prefix: string; limit: number; cursor?: string }) => {
            const rows = [...storeMap]
              .filter(([key]) => key.startsWith(prefix) && (!cursor || key > cursor))
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([key, value]) => ({ key, value: value as import('@agnes/protocol').JsonValue }))
            return {
              rows: rows.slice(0, limit),
              ...(rows.length > limit ? { nextCursor: rows[limit - 1]!.key } : {}),
            }
          },
          transaction: <T>(work: () => T) => work(),
          get: (k: string) => storeMap.get(k) as never,
          set: (k: string, v: unknown) => {
            storeMap.set(k, structuredClone(v))
          },
          delete: (k: string) => storeMap.delete(k),
        },
      } as unknown as import('@agnes/extension-api').ProfileManagedInit,
      {
        owner: 'ext:test/channel',
        stateDirectory: join(root, 'channel-state'),
        resolveSecret: () => '',
        createClient: () => client,
        readArtifact,
        log: { info() {}, warn() {}, error() {} },
      },
    )
    try {
      const session = { id: 'session-owned', workspace: root }
      client.setTimeline(session.id, {
        sessionId: session.id,
        upto: 0,
        generation: 1,
        opState: null,
        turns: [],
        nodes: [],
      })
      adapter.emit({
        kind: 'message',
        eventId: 'ev-seed',
        messageId: 'm-seed',
        accountId: 'acc',
        chat: { id: 'chat-1', type: 'dm' },
        sender: { userId: 'owner', raw: {} },
        text: 'hello',
        attachments: [],
        mentions: { bot: false, replyToBot: false, quoteBot: false },
        at: '2026-09-17T00:00:00.000Z',
      })
      const view = (await runtime.session!(session)) as {
        instances: { version: number; targets: { id: string }[] }[]
      }
      await runtime.binding!(
        'bind',
        {
          instanceId: 'bot-a',
          targetId: view.instances[0]!.targets[0]!.id,
          expectedVersion: view.instances[0]!.version,
        },
        session,
      )
      client.setTimeline(session.id, {
        sessionId: session.id,
        upto: 3,
        generation: 1,
        opState: null,
        turns: [],
        nodes,
      })
      client.pushEvent(session.id, {
        seq: 3,
        ts: '2026-09-17T00:00:00.000Z',
        id: '01J6ZM2Q3R4S5T6V7W8X9Y0Z13',
        type: 'turn/end',
        data: { reason: 'completed', lastAssistantSeq: 3 },
        actor: { id: 'owner-local', org: 'local', role: 'owner', deptPath: [], attrs: {} },
        origin: 'system',
        trust: 'trusted',
        _meta: { promptTurnId: '1', eventSequence: 3, generation: 1, lane: 'main', phase: 'event' },
      })
      await vi.waitFor(() => expect(adapter.sent).toHaveLength(3), { timeout: 5_000 })
      expect(adapter.sent[0]?.msg.blocks).toEqual([
        { kind: 'file', name: 'chart.png', mime: 'image/png', bytes: ownedBytes },
      ])
      expect(adapter.sent[1]?.msg.blocks).toEqual([
        { kind: 'text', markdown: 'foreign.png (请在 AGH 中查看)' },
      ])
      expect(adapter.sent[2]?.msg.blocks).toEqual([{ kind: 'text', markdown: 'Here is your chart.' }])
    } finally {
      ac.abort()
      await shutdown?.()
    }
  } finally {
    await artifactTables.close()
    await ownershipTables.close()
    await rm(root, { recursive: true, force: true })
  }
})
