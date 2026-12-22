import { mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultIds, SessionLogImpl } from '@agnes/core'
import { createContextAppendAuthority } from '@agnes/core-ledger'
import { SessionPrincipalOwnershipIndex } from '@agnes/daemon-foundation/storage/session-ownership'
import { WorkspaceBindingIndex } from '@agnes/daemon-foundation/storage/workspaces'
import { PersistentArtifactReadAuthorityIndex } from '@agnes/daemon-rpc/local/artifact-read-authority'
import { createContextSpillStore, createSqliteStorage } from '@agnes/host'
import { sha256Hex } from '@agnes/protocol'
import { expect, it } from 'vitest'
import { composeDefaultProductionProjectedArtifactRead } from '../src/supervisor/artifact-read.js'
import { connectContextProjection } from '../src/supervisor/context-spill-projection.js'
import { adaptHostTables } from '../src/supervisor/storage-adapters.js'

it('reads an independently registered public copy while identical private bytes are unapproved or lagging', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agh-spill-collision-'))
  const storage = createSqliteStorage({ file: join(root, 'sessions.db') })
  const tables = adaptHostTables(storage.tables('@agnes/daemon'))
  const owners = new SessionPrincipalOwnershipIndex(tables.table('session_principal_ownership'))
  const key = 'session',
    principalId = 'owner'
  const actor = { id: principalId, role: 'owner', org: 'test', deptPath: [], attrs: {} }
  const envelope = { actor, origin: 'system' as const, trust: 'trusted' as const }
  new WorkspaceBindingIndex(tables.table('workspace_bindings')).putIfAbsent({
    sessionKey: key,
    workspaceId: 'test',
    revision: 1,
    canonicalRoot: root,
  })
  const pins = {
    results: 'typed',
    assembly: 'layered',
    refs: 'scoped-v1',
    summary: 'structured-sync',
  } as const
  const log = await SessionLogImpl.open({
    storage,
    key,
    writerRunId: 'writer',
    ttlMs: 60000,
    clock: Date.now,
    ids: defaultIds(),
    contextPipeline: pins,
    contextStart: [
      {
        ...envelope,
        type: 'session/start',
        data: { key, contextPipeline: pins, agnesVersion: 'test', resolvedProfileHash: null, preset: null },
      },
    ],
  })
  const limits = { maxArtifactBytes: 1000, maxResponseBytes: 1000 }
  const publicPort = composeDefaultProductionProjectedArtifactRead(root, {
    artifactAuthority: new PersistentArtifactReadAuthorityIndex(
      adaptHostTables(storage.tables('test.authority')).table('authority'),
    ),
    sessionOwnership: owners,
    limits,
    operationTimeoutMs: 2000,
    scopeTimeoutMs: 2000,
  })
  const state = { projectedArtifactRead: publicPort, artifactRead: publicPort.rpc, sessionOwnership: owners }
  const dispose = connectContextProjection(root, storage, state, 1000, 1000)
  try {
    expect(owners.bindNew(key, principalId) && owners.activateNew(key, principalId)).toBe(true)
    const text = 'same independent bytes'
    const bytes = Buffer.from(text)
    const staged = await createContextSpillStore(root).stage(
      { session: key, incarnation: log.contextIdentity!.incarnation, lane: 'main', effectId: 'held' },
      text,
    )
    const artifact = { sha256: staged.objectSha, size: bytes.length, mime: 'text/plain' }
    const receipt = {
      ...envelope,
      id: defaultIds().ulid(),
      type: 'tool/result',
      data: {
        toolUseId: 'evidence',
        isError: false,
        content: [{ type: 'text', text }],
        authz: { decisionId: 'ok' },
        enforcement: { level: 'full', scope: [] },
      },
    }
    const selection = {
      block: 0,
      spanSha: staged.objectSha,
      byteBounds: [0, staged.size] as const,
      deps: [],
      artifact: {
        objectSha: staged.objectSha,
        objectSize: staged.size,
        codec: 'utf8' as const,
        mime: 'text/plain',
      },
    }
    await log.append(
      [
        receipt,
        {
          ...envelope,
          type: 'x/core/context-ref-batch',
          data: {
            batch: 1,
            sourceEventId: receipt.id,
            sourceOffset: -1,
            entries: [
              { source: 0, block: 0, spanSha: selection.spanSha, byteBounds: [...selection.byteBounds] },
            ],
          },
        },
        {
          ...envelope,
          type: 'x/core/tool-retention',
          ignorable: true,
          data: {
            sourceEventId: receipt.id,
            sourceOffset: -2,
            decision: 'inline',
            archiveState: 'absent',
            archiveEvidenceIndex: null,
            captureComplete: true,
            spanComplete: true,
            viewComplete: true,
            stamp: {
              policy: { volatility: 'immutable', rereadCost: 'cheap' },
              observedAt: new Date(0).toISOString(),
              sourceVersion: null,
              sourceKey: null,
              refresh: null,
              deps: [
                { origin: { session: 'restricted', incarnation: 'other', lane: 'main' }, requiredSeq: 1 },
              ],
              archive: null,
              evidence: [],
            },
          },
        },
      ],
      {
        contextAuthority: createContextAppendAuthority(
          log,
          new Map([[receipt.id, { effectId: 'held', evidence: [selection] }]]),
        ),
      },
    )
    const path = join(root, 'artifacts', 'sha256', artifact.sha256.slice(0, 2))
    await mkdir(path, { recursive: true })
    const file = join(path, artifact.sha256)
    await writeFile(file, bytes)
    const { firstSeq } = await log.append([
      { ...envelope, type: 'x/core/artifact.registered', data: { artifact }, ignorable: true },
    ])
    const [published] = await log.scan({ fromSeq: firstSeq, limit: 1 })
    await state.projectedArtifactRead.projection.observe(key, published, new AbortController().signal)
    const read = (laneId: string, range?: string) =>
      state.artifactRead.read(
        { sessionId: key, laneId, artifact, ...(range ? { range } : {}) },
        { sessionId: key, laneId, principalId, authKind: 'local' },
      )
    const worker = (laneId: string) =>
      state.projectedArtifactRead.workerRead({
        sessionId: key,
        laneId,
        ownerId: principalId,
        sha256: artifact.sha256,
      })
    expect(await read('main', 'bytes=0-3')).toMatchObject({
      ok: true,
      status: 206,
      body: new Uint8Array(bytes.subarray(0, 4)),
    })
    expect(await worker('main')).toMatchObject({ ok: true, body: new Uint8Array(bytes) })
    // A negotiated image read cannot return the text artifact or its private spill.
    await expect(
      state.projectedArtifactRead.workerRead(
        { sessionId: key, laneId: 'main', ownerId: principalId, sha256: artifact.sha256 },
        undefined,
        bytes.length,
      ),
    ).resolves.toBeUndefined()
    expect(await read('private')).toMatchObject({ ok: false, code: 'artifact_unavailable' })
    await expect.poll(() => read('private')).toMatchObject({ ok: false, code: 'artifact_forbidden' })
    expect(await worker('private')).toBeUndefined()
    expect(await read('main')).toMatchObject({ ok: true, status: 200 })
    const otherBytes = Buffer.from('only in another session')
    const otherSha = sha256Hex(otherBytes.toString())
    const other = { sha256: otherSha, size: otherBytes.length, mime: 'text/plain' }
    const miss = () =>
      state.artifactRead.read(
        { sessionId: key, laneId: 'main', artifact: other },
        { sessionId: key, laneId: 'main', principalId, authKind: 'local' },
      )
    const workerMiss = () =>
      state.projectedArtifactRead.workerRead({
        sessionId: key,
        laneId: 'main',
        ownerId: principalId,
        sha256: otherSha,
      })
    const before = await miss()
    expect(before).toMatchObject({ ok: false, status: 404 })
    expect(await workerMiss()).toBeUndefined()
    await createContextSpillStore(root).stage(
      { session: 'other', incarnation: 'other-start', lane: 'main', effectId: 'other-effect' },
      otherBytes.toString(),
    )
    expect(await miss()).toEqual(before)
    expect(await workerMiss()).toBeUndefined()

    // A new public registration restores its own read authority after a lane reset.
    state.projectedArtifactRead.projection.revokeLane(key, 'main')
    await state.projectedArtifactRead.projection.observe(key, published, new AbortController().signal)
    expect(await read('main')).toMatchObject({ ok: true })
    expect(await worker('main')).toMatchObject({ ok: true })
    // Retain the approved public binding but remove only its bytes.
    await unlink(file)
    expect(await read('main')).toMatchObject({ ok: false })
    expect(await worker('main')).toBeUndefined()
  } finally {
    dispose?.()
    await log.close()
    await storage.close()
    await rm(root, { recursive: true, force: true })
  }
})
