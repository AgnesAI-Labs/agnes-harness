import type { ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import { PersistentArtifactReadAuthorityIndex } from '@agnes/daemon-rpc/local/artifact-read-authority'
import { registerArtifactRead } from '@agnes/daemon-rpc/local/methods/artifacts'
import { ARTIFACT_READ_RPC_MAX_BYTES } from '@agnes/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { sqliteTables } from '../../daemon-foundation/test/sqlite-tables.js'
import { createRpcChannelArtifactReader } from '../src/channels/artifact-read.js'
import { SessionPrincipalOwnershipIndex } from '../src/storage/session-ownership.js'
import {
  composeDefaultProductionProjectedArtifactRead,
  readChildSessionArtifactMedia,
} from '../src/supervisor/artifact-read.js'
import { createWorkerRequests } from '../src/supervisor/assembly-worker-requests.js'
import { bindWorkerRequests } from '../src/supervisor/worker-media-permits.js'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

function header(sha256: string, mime = 'image/png') {
  return {
    seq: 4,
    ts: '2026-09-17T00:00:00.000Z',
    id: '01J6ZM2Q3R4S5T6V7W8X9Y0Z04',
    lane: 'main',
    type: 'request/header',
    v: 1,
    actor: { id: 'owner-a', org: 'local', role: 'owner', deptPath: [], attrs: {} },
    origin: 'system',
    trust: 'trusted',
    data: {
      derived_hash: 'a'.repeat(64),
      prompt_prefix_hash: 'b'.repeat(64),
      tool_schema_hash: 'c'.repeat(64),
      parser_version: '1',
      contract_id: null,
      model: 'm',
      envelopeNonce: 'd'.repeat(32),
      media: {
        version: 1,
        selectionOrder: [0],
        route: 'native-image',
        manifest: [
          {
            nodeSeq: 2,
            artifactUri: `artifact://${sha256}`,
            sha256,
            mime,
            width: 8,
            height: 8,
            selected: true,
          },
        ],
      },
    },
  }
}

async function fixture(maxResponseBytes = 1_024) {
  const dataDir = await mkdtemp(join(tmpdir(), 'agnes-default-artifact-projection-'))
  roots.push(dataDir)
  const bytes = new TextEncoder().encode('durable projection bytes')
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const directory = join(dataDir, 'artifacts', 'sha256', sha256.slice(0, 2))
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, sha256), bytes)

  // The artifact index deliberately owns a dedicated schema. Session ownership uses another
  // durable connection, matching the production capability split.
  const artifactTables = sqliteTables()
  const ownershipTables = sqliteTables()
  const artifactAuthority = new PersistentArtifactReadAuthorityIndex(
    artifactTables.table('artifact-read-authority'),
  )
  const ownershipTable = ownershipTables.table('session-principal-ownership')
  const sessionOwnership = new SessionPrincipalOwnershipIndex(ownershipTable)
  const composed = composeDefaultProductionProjectedArtifactRead(dataDir, {
    artifactAuthority,
    sessionOwnership,
    limits: { maxArtifactBytes: 1_024, maxResponseBytes },
    operationTimeoutMs: 1_000,
    scopeTimeoutMs: 1_000,
    readTimeoutMs: 1_000,
  })
  return {
    dataDir,
    artifactTables,
    artifactAuthority,
    ownershipTables,
    ownershipTable,
    sessionOwnership,
    composed,
    artifact: Object.freeze({ sha256, size: bytes.byteLength, mime: 'image/png' }),
  }
}

describe('default durable production artifact projection', () => {
  it('projects only an active durable session owner and denies a cross-session principal', async () => {
    const item = await fixture()
    expect(item.sessionOwnership.bindNew('session-a', 'owner-a')).toBe(true)
    expect(item.sessionOwnership.activateNew('session-a', 'owner-a')).toBe(true)
    expect(item.sessionOwnership.bindNew('session-b', 'owner-b')).toBe(true)
    expect(item.sessionOwnership.activateNew('session-b', 'owner-b')).toBe(true)
    const signal = new AbortController().signal
    const stale = { sessionId: 'session-a', laneId: 'main', ownerId: 'owner-a', artifact: item.artifact }
    expect(
      item.artifactAuthority.append(
        { permission: 'append', sessionId: 'session-a', laneId: 'main', principalId: 'owner-a' },
        stale,
      ).ok,
    ).toBe(true)
    await item.composed.projection.observe(
      'session-a',
      {
        ...header(item.artifact.sha256),
        type: 'x/core/artifact.registered',
        ignorable: true,
        data: { artifact: { ...item.artifact, sha256: 'f'.repeat(64) } },
      },
      signal,
    )
    await expect(
      item.composed.rpc.read(
        { sessionId: 'session-a', laneId: 'main', artifact: item.artifact },
        {
          principalId: 'owner-a',
          authKind: 'local',
          sessionId: 'session-a',
          laneId: 'main',
        },
      ),
    ).resolves.toMatchObject({ ok: false, status: 404 })
    await item.composed.projection.observe(
      'session-a',
      header(item.artifact.sha256),
      new AbortController().signal,
    )

    const request = { sessionId: 'session-a', laneId: 'main', artifact: item.artifact }
    await expect(
      item.composed.rpc.read(request, {
        principalId: 'owner-a',
        authKind: 'local',
        sessionId: 'session-a',
        laneId: 'main',
      }),
    ).resolves.toMatchObject({ ok: true, status: 200 })
    await expect(
      item.composed.workerRead(
        { sessionId: 'session-a', laneId: 'main', ownerId: 'owner-a', sha256: item.artifact.sha256 },
        new AbortController().signal,
      ),
    ).resolves.toMatchObject({ ok: true, artifact: item.artifact })
    await expect(
      item.composed.workerRead(
        { sessionId: 'session-b', laneId: 'main', ownerId: 'owner-b', sha256: item.artifact.sha256 },
        new AbortController().signal,
      ),
    ).resolves.toBeUndefined()
    await expect(
      item.composed.rpc.read(request, {
        principalId: 'owner-b',
        authKind: 'local',
        sessionId: 'session-b',
        laneId: 'main',
      }),
    ).resolves.toMatchObject({ ok: false })
    await item.artifactTables.close()
    await item.ownershipTables.close()
  })

  it('separates negotiated original reads from public and legacy response caps and verifies stored size', async () => {
    const item = await fixture(8)
    const { composed, sessionOwnership, artifact } = item
    sessionOwnership.bindNew('session-a', 'owner-a')
    sessionOwnership.activateNew('session-a', 'owner-a')
    const signal = new AbortController().signal
    await composed.projection.observe('session-a', header(artifact.sha256), signal)
    const scope = { sessionId: 'session-a', laneId: 'main' }
    const request = { ...scope, ownerId: 'owner-a', sha256: artifact.sha256 }
    await expect(
      composed.rpc.read({ ...scope, artifact }, { ...scope, principalId: 'owner-a', authKind: 'local' }),
    ).resolves.toMatchObject({ ok: false, status: 413 })
    await expect(composed.workerRead(request, signal)).resolves.toBeUndefined()
    await expect(composed.workerRead(request, signal, artifact.size)).resolves.toMatchObject({
      ok: true,
      artifact,
    })
    await expect(composed.workerRead(request, signal, 8)).resolves.toEqual({ tooLarge: true })
    for (const change of [{ ownerId: 'other' }, { laneId: 'other' }, { maxBytes: 1 }]) {
      await expect(composed.workerRead({ ...request, ...change }, signal, 8)).resolves.toBeUndefined()
    }
    const path = join(item.dataDir, 'artifacts', 'sha256', artifact.sha256.slice(0, 2), artifact.sha256)
    await writeFile(path, Buffer.alloc(artifact.size))
    await expect(composed.workerRead(request, signal, artifact.size)).resolves.toBeUndefined()
    await writeFile(path, 'short')
    await expect(composed.workerRead(request, signal, 1)).resolves.toBeUndefined()
    await item.artifactTables.close()
    await item.ownershipTables.close()
  })

  it('negotiates only on the hosted generation and withholds replies on ownership drift', async () => {
    const item = await fixture(8)
    const sessionKey = 'session-a'
    item.sessionOwnership.bindNew(sessionKey, 'owner-a')
    item.sessionOwnership.activateNew(sessionKey, 'owner-a')
    const signal = new AbortController().signal
    const sha256 = item.artifact.sha256
    await item.composed.projection.observe(sessionKey, header(sha256), signal)
    const registration = {
      ...header(sha256),
      type: 'x/core/artifact.registered',
      ignorable: true,
      data: { artifact: item.artifact },
    }
    let revoked = false
    let revokeDuringRead = false
    const dispatch = createWorkerRequests(
      {
        o: {
          config: { dataDir: item.dataDir },
          profile: {
            name: 'p',
            get computerUse(): never {
              throw Error('Ordinary artifact reads cannot require a Computer Use profile')
            },
          },
          sessionFactRead: (key: string) => async (q: { fromSeq?: number }) =>
            q.fromSeq !== 2
              ? [registration]
              : [
                  {
                    seq: 2,
                    type: 'tool/result',
                    origin: key === sessionKey ? 'tool:present' : 'tool:read',
                    trust: 'trusted',
                    data: {
                      isError: false,
                      content: [
                        { type: 'resource_link', uri: `artifact://${sha256}`, mimeType: 'image/png' },
                      ],
                    },
                  },
                ],
        },
        ownerHome: item.dataDir,
        resourceControlDirectory: item.dataDir,
        resourceControl: { service: {} },
        savedSkills: { installers: {} },
        profilePorts: { managedSessions: {} },
        sessionOwnership: {
          resolve: (key: string) => (revoked ? undefined : item.sessionOwnership.resolve(key)),
        },
        registry: {
          ensureArtifactAuthority: async () => {
            revoked = revokeDuringRead
          },
        },
        projectedArtifactRead: item.composed,
      } as never,
      { own: () => undefined } as never,
    )
    const channels = new Map([[sessionKey, {}]])
    const child = Object.assign(new EventEmitter(), {
      exitCode: null,
      signalCode: null,
    }) as unknown as ChildProcess
    const connect = (artifactMedia?: number) => {
      const link = { hello: Promise.resolve({ workerGeneration: 3, artifactMedia }) } as never
      const slot = { generation: 3, link, child, channels }
      const handle = bindWorkerRequests(link, () => slot, dispatch)
      return (params: unknown, shared = true, key = sessionKey) =>
        handle(
          { kind: 'request', method: 'artifact-media-read', sessionKey: key, requestId: 'w1', params },
          signal,
          shared,
        )
    }
    const identity = { lane: 'main', nodeSeq: 2, sha256 }
    const limited = { ...identity, maxBytes: 1, permit: '00000000-0000-4000-8000-000000000001' }
    const legacy = connect()
    await expect(legacy(identity)).resolves.toBeUndefined()
    await expect(legacy(limited)).resolves.toBeUndefined()
    const send = connect(1)
    await expect(send({ original: 1, generation: 2 })).resolves.toBeUndefined()
    await expect(send({ original: 1, generation: 3 })).resolves.toBe(3)
    await expect(send({ ...limited, ownerId: 'owner-a' })).resolves.toBeUndefined()
    await expect(send(limited, false)).resolves.toBeUndefined()
    channels.delete(sessionKey)
    await expect(send(limited)).resolves.toBeUndefined()
    channels.set(sessionKey, {})
    await expect(send({ ...limited, nodeSeq: 3 })).resolves.toBeUndefined()
    await expect(send(limited)).resolves.toEqual({ sha256, tooLarge: true })
    await expect(send({ ...limited, maxBytes: 100 })).resolves.toMatchObject({
      sha256,
      size: item.artifact.size,
    })
    await send({ release: limited.permit })
    const nested = 'session-a/child'
    await expect(send(limited, true, nested)).resolves.toEqual({ sha256, tooLarge: true })
    item.sessionOwnership.bindNew(nested, 'owner-b')
    item.sessionOwnership.activateNew(nested, 'owner-b')
    await expect(send(limited, true, nested)).resolves.toBeUndefined()
    revokeDuringRead = true
    await expect(send(limited)).resolves.toBeUndefined()
    revoked = false
    revokeDuringRead = false
    child.emit('exit')
    await expect(send(limited)).resolves.toBeUndefined()
    await item.artifactTables.close()
    await item.ownershipTables.close()
  })

  it('does not mint authority from a pending reservation or an aborted observation', async () => {
    const item = await fixture()
    expect(item.sessionOwnership.bindNew('session-a', 'owner-a')).toBe(true)
    const aborted = new AbortController()
    aborted.abort()
    await item.composed.projection.observe('session-a', header(item.artifact.sha256), aborted.signal)
    const request = { sessionId: 'session-a', laneId: 'main', artifact: item.artifact }
    await expect(
      item.composed.rpc.read(request, {
        principalId: 'owner-a',
        authKind: 'local',
        sessionId: 'session-a',
        laneId: 'main',
      }),
    ).resolves.toMatchObject({ ok: false, status: 404, code: 'artifact_not_found' })
    await item.artifactTables.close()
    await item.ownershipTables.close()
  })

  it('fails closed on a corrupt durable ownership row', async () => {
    const item = await fixture()
    expect(item.sessionOwnership.bindNew('session-a', 'owner-a')).toBe(true)
    expect(item.sessionOwnership.activateNew('session-a', 'owner-a')).toBe(true)
    item.ownershipTable.exec(
      "UPDATE session_principal_ownership SET reservation_state = 'corrupt' WHERE session_id = ?",
      ['session-a'],
    )
    await expect(
      item.composed.projection.observe(
        'session-a',
        header(item.artifact.sha256),
        new AbortController().signal,
      ),
    ).rejects.toThrow('artifact authority projection unavailable')
    await item.artifactTables.close()
    await item.ownershipTables.close()
  })

  it('rejects accessors, extra fields, implicit limits and non-durable capabilities', async () => {
    const item = await fixture()
    let touched = false
    const hostile = Object.defineProperty(
      {
        sessionOwnership: item.sessionOwnership,
        limits: { maxArtifactBytes: 1_024, maxResponseBytes: 1_024 },
        operationTimeoutMs: 1_000,
        scopeTimeoutMs: 1_000,
      },
      'artifactAuthority',
      {
        enumerable: true,
        get() {
          touched = true
          return {}
        },
      },
    )
    expect(() => composeDefaultProductionProjectedArtifactRead('/tmp', hostile as never)).toThrow(
      'default production artifact projection configuration is invalid',
    )
    expect(touched).toBe(false)
    expect(() =>
      composeDefaultProductionProjectedArtifactRead('/tmp', {
        artifactAuthority: {} as never,
        sessionOwnership: item.sessionOwnership,
        limits: { maxArtifactBytes: 1_024, maxResponseBytes: 1_024 },
        operationTimeoutMs: 1_000,
        scopeTimeoutMs: 1_000,
      }),
    ).toThrow('default production artifact projection configuration is invalid')
    expect(() =>
      composeDefaultProductionProjectedArtifactRead('/tmp', {
        artifactAuthority: item.artifactAuthority,
        sessionOwnership: item.sessionOwnership,
        operationTimeoutMs: 1_000,
        scopeTimeoutMs: 1_000,
      } as never),
    ).toThrow('default production artifact projection configuration is invalid')
    expect(() =>
      composeDefaultProductionProjectedArtifactRead('/tmp', {
        artifactAuthority: item.artifactAuthority,
        sessionOwnership: item.sessionOwnership,
        limits: { maxArtifactBytes: 1_024, maxResponseBytes: 1_024 },
        operationTimeoutMs: 1_000,
        scopeTimeoutMs: 1_000,
        extra: true,
      } as never),
    ).toThrow('default production artifact projection configuration is invalid')
    await item.artifactTables.close()
    await item.ownershipTables.close()
  })

  it('authorizes child session media reads from the child durable ledger and fails closed when revoked', async () => {
    const item = await fixture()
    const childKey = 'session-a/01CHILD'
    const childEvent = {
      seq: 9,
      ts: '2026-09-17T00:00:00.000Z',
      id: '01J6ZM2Q3R4S5T6V7W8X9Y0Z09',
      lane: 'main',
      type: 'tool/result',
      v: 1,
      actor: { id: 'owner-a', org: 'local', role: 'owner', deptPath: [], attrs: {} },
      origin: 'tool:read',
      trust: 'trusted',
      data: {
        toolUseId: 't1',
        isError: false,
        content: [
          {
            type: 'resource_link',
            uri: `artifact://${item.artifact.sha256}`,
            mimeType: 'image/png',
            name: 'image',
          },
        ],
      },
    }
    const registration = {
      ...childEvent,
      seq: 10,
      id: '01J6ZM2Q3R4S5T6V7W8X9Y0Z10',
      type: 'x/core/artifact.registered',
      origin: 'system',
      ignorable: true,
      data: { artifact: item.artifact },
    }
    const scan =
      (event = childEvent) =>
      (key: string) =>
      async (q: { fromSeq?: number; order?: string }) =>
        key !== childKey
          ? []
          : q.order === 'desc' || q.fromSeq === 1
            ? [registration as never]
            : [event as never]
    const child = {
      dataDir: item.dataDir,
      maxArtifactBytes: 1_024,
      sessionKey: childKey,
      rootKey: 'session-a',
      lane: 'main',
      nodeSeq: 9,
      sha256: item.artifact.sha256,
      signal: new AbortController().signal,
      sessionFactRead: scan(),
      stillAuthorized: () => true,
    }
    await expect(readChildSessionArtifactMedia(child)).resolves.toMatchObject({
      sha256: item.artifact.sha256,
      mime: 'image/png',
      size: item.artifact.size,
    })
    const limited = { ...child, maxBytes: 1 }
    await expect(readChildSessionArtifactMedia(limited)).resolves.toEqual({
      sha256: item.artifact.sha256,
      tooLarge: true,
    })
    for (const override of [
      { stillAuthorized: () => false },
      { sessionKey: 'session-b/01CHILD' },
      { lane: 'side' },
      { nodeSeq: 10 },
      { sessionFactRead: () => async () => [childEvent as never] },
      { sessionFactRead: scan({ ...childEvent, origin: 'tool:present' }) },
    ]) {
      await expect(readChildSessionArtifactMedia({ ...limited, ...override })).resolves.toBeUndefined()
    }
    await item.artifactTables.close()
    await item.ownershipTables.close()
  })

  it('enforces session ownership and reads chunked artifacts within the default or declared channel cap', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'agnes-channel-artifact-reader-'))
    roots.push(dataDir)
    const smallBytes = new TextEncoder().encode('session-a owned payload')
    const smallSha = createHash('sha256').update(smallBytes).digest('hex')
    const otherBytes = new TextEncoder().encode('session-b secret payload')
    const otherSha = createHash('sha256').update(otherBytes).digest('hex')
    const multiChunkBytes = new Uint8Array(ARTIFACT_READ_RPC_MAX_BYTES + 128)
    for (let i = 0; i < multiChunkBytes.length; i++) multiChunkBytes[i] = i & 0xff
    const multiSha = createHash('sha256').update(multiChunkBytes).digest('hex')
    const largeBytes = new Uint8Array(30_000_000)
    const largeSha = createHash('sha256').update(largeBytes).digest('hex')
    for (const [sha, bytes] of [
      [smallSha, smallBytes],
      [otherSha, otherBytes],
      [multiSha, multiChunkBytes],
      [largeSha, largeBytes],
    ] as const) {
      const dir = join(dataDir, 'artifacts', 'sha256', sha.slice(0, 2))
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, sha), bytes)
    }

    const artifactTables = sqliteTables()
    const ownershipTables = sqliteTables()
    const artifactAuthority = new PersistentArtifactReadAuthorityIndex(
      artifactTables.table('artifact-read-authority'),
    )
    const sessionOwnership = new SessionPrincipalOwnershipIndex(
      ownershipTables.table('session-principal-ownership'),
    )
    const composed = composeDefaultProductionProjectedArtifactRead(dataDir, {
      artifactAuthority,
      sessionOwnership,
      limits: { maxArtifactBytes: 32 * 1024 * 1024, maxResponseBytes: 4 * 1024 * 1024 },
      operationTimeoutMs: 5_000,
      scopeTimeoutMs: 5_000,
      readTimeoutMs: 5_000,
    })
    expect(sessionOwnership.bindNew('session-a', 'owner-a')).toBe(true)
    expect(sessionOwnership.activateNew('session-a', 'owner-a')).toBe(true)
    expect(sessionOwnership.bindNew('session-b', 'owner-a')).toBe(true)
    expect(sessionOwnership.activateNew('session-b', 'owner-a')).toBe(true)

    const registerEvent = (seq: number, sha256: string, size: number, mime: string) => ({
      seq,
      ts: '2026-09-17T00:00:00.000Z',
      id: `01J6ZM2Q3R4S5T6V7W8X9Y0Z0${seq}`,
      lane: 'main',
      type: 'x/core/artifact.registered',
      v: 1,
      actor: { id: 'owner-a', org: 'local', role: 'owner', deptPath: [], attrs: {} },
      origin: 'system',
      trust: 'trusted',
      ignorable: true,
      data: { artifact: { sha256, size, mime } },
    })
    await composed.projection.observe(
      'session-a',
      registerEvent(1, smallSha, smallBytes.byteLength, 'application/pdf'),
      new AbortController().signal,
    )
    await composed.projection.observe(
      'session-a',
      registerEvent(2, multiSha, multiChunkBytes.byteLength, 'image/png'),
      new AbortController().signal,
    )
    await composed.projection.observe(
      'session-b',
      registerEvent(1, otherSha, otherBytes.byteLength, 'application/pdf'),
      new AbortController().signal,
    )
    await composed.projection.observe(
      'session-a',
      registerEvent(3, largeSha, largeBytes.byteLength, 'application/pdf'),
      new AbortController().signal,
    )

    const endpoint = new LocalEndpoint({ clock: () => 1, principalId: 'owner-a' })
    endpoint.conn.initialized = true
    endpoint.conn.authKind = 'local'
    registerArtifactRead(endpoint, composed.rpc)

    const oversizedSha = '9'.repeat(64)
    const artifactReadCalls: unknown[] = []
    let spoofSessionView = false
    const rpcClient = {
      async call<T>(method: string, params: unknown): Promise<T> {
        if (method === '_agnes/v1/session.view') {
          const { sessionId } = params as { sessionId: string }
          const nodes =
            sessionId === 'session-a'
              ? [
                  {
                    kind: 'artifact',
                    id: 'a-small',
                    seq: 1,
                    name: '/private/root/report.pdf',
                    ref: { sha256: smallSha, size: smallBytes.byteLength, mime: 'application/pdf' },
                  },
                  {
                    kind: 'artifact',
                    id: 'a-multi',
                    seq: 2,
                    name: 'big.png',
                    ref: { sha256: multiSha, size: multiChunkBytes.byteLength, mime: 'image/png' },
                  },
                  {
                    kind: 'artifact',
                    id: 'a-huge',
                    seq: 3,
                    name: 'huge.bin',
                    ref: {
                      sha256: oversizedSha,
                      size: 20 * 1024 * 1024 + 1,
                      mime: 'application/octet-stream',
                    },
                  },
                  ...(spoofSessionView
                    ? [
                        {
                          kind: 'artifact',
                          id: 'a-spoof',
                          seq: 4,
                          name: 'stolen.pdf',
                          ref: { sha256: otherSha, size: otherBytes.byteLength, mime: 'application/pdf' },
                        },
                      ]
                    : []),
                ]
              : [
                  {
                    kind: 'artifact',
                    id: 'b-other',
                    seq: 1,
                    name: 'secret.pdf',
                    ref: { sha256: otherSha, size: otherBytes.byteLength, mime: 'application/pdf' },
                  },
                ]
          return {
            sessionId,
            readOnly: true,
            lastSeq: 4,
            timeline: { sessionId, upto: 4, generation: 1, opState: null, nodes, turns: [] },
            history: { hasEarlier: false, startIndex: 0, totalNodes: nodes.length },
          } as T
        }
        artifactReadCalls.push(params)
        const reply = await endpoint.handle({ jsonrpc: '2.0', id: 'r1', method, params })
        if (!reply || !('result' in reply)) throw new Error('rpc failed')
        return reply.result as T
      },
    }

    const readArtifact = createRpcChannelArtifactReader(async (_signal, work) => work(rpcClient))
    const signal = new AbortController().signal

    // 1. Owned artifact succeeds with real bytes and sanitized basename (no local path).
    const ok = await readArtifact('session-a', smallSha, { maxBytes: 1024, signal })
    expect(ok).toEqual({
      name: 'report.pdf',
      mime: 'application/pdf',
      bytes: smallBytes,
    })

    // 2. Multi-chunk (> 1 MiB) owned artifact succeeds via bounded range reads.
    const multi = await readArtifact('session-a', multiSha, { maxBytes: 5 * 1024 * 1024, signal })
    expect(multi?.name).toBe('big.png')
    expect(multi?.mime).toBe('image/png')
    expect(multi?.bytes).toEqual(multiChunkBytes)

    // 3. Cross-session sha256 returns null (normal view AND even if view is spoofed -> RPC authority denies!).
    await expect(readArtifact('session-a', otherSha, { maxBytes: 1024, signal })).resolves.toBeNull()
    spoofSessionView = true
    await expect(readArtifact('session-a', otherSha, { maxBytes: 1024, signal })).resolves.toBeNull()

    // 4. Hard 20 MiB cap rejects 20 MiB + 1 even when caller passes maxBytes = 30 MiB, without calling artifact.read!
    const callsBeforeHuge = artifactReadCalls.length
    await expect(
      readArtifact('session-a', oversizedSha, { maxBytes: 30 * 1024 * 1024, signal }),
    ).resolves.toBeNull()
    expect(artifactReadCalls.length).toBe(callsBeforeHuge)

    // An explicit platform limit authorizes the larger artifact, with the same chunk and digest checks.
    const large = {
      maxBytes: 30_000_000,
      signal,
      deliverable: {
        name: 'large.pdf',
        artifact: { sha256: largeSha, size: largeBytes.byteLength, mime: 'application/pdf' },
      },
    }
    await expect(readArtifact('session-a', largeSha, large)).resolves.toBeNull()
    const declaredReader = createRpcChannelArtifactReader(
      async (_signal, work) => work(rpcClient),
      30_000_000,
    )
    const result = await declaredReader('session-a', largeSha, large)
    expect(result).not.toBeNull()
    const returnedBytes = result?.bytes ?? new Uint8Array()
    expect(returnedBytes.byteLength).toBe(largeBytes.byteLength)
    expect(createHash('sha256').update(returnedBytes).digest('hex')).toBe(largeSha)

    await artifactTables.close()
    await ownershipTables.close()
  }, 20_000)
})
