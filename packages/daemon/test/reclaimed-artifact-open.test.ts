import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { captureToolResult } from '@agnes/base/computer-use'
import { toLedgerContent } from '@agnes/core-effects/effects/tool-result'
import {
  createArtifactReadAuthorityPort,
  PersistentArtifactReadAuthorityIndex,
} from '@agnes/daemon-rpc/local/artifact-read-authority'
import { createSqliteStorage } from '@agnes/host'
import type { ArtifactRef, EventEnvelope } from '@agnes/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { sqliteTables } from '../../daemon-foundation/test/sqlite-tables.js'
import { workspaceBinding } from '../../daemon-foundation/test/workspace-authority.js'
import { composeProductionProjectedArtifactRead } from '../src/supervisor/artifact-read.js'
import { WorkerRegistry } from '../src/supervisor/registry.js'
import { artifactHistoryReader } from '../src/supervisor/session-reads.js'
import type { WorkerPool } from '../src/supervisor/worker-pool.js'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

/** A data directory whose one screenshot was reclaimed by retention: tombstone, no bytes. */
async function reclaimedStore(options: {
  tombstone: boolean
  classified?: boolean
  maxArtifactBytes?: number
}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'agnes-reclaimed-open-'))
  roots.push(dataDir)
  const bytes = new TextEncoder().encode('screenshot reclaimed by retention')
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  if (options.tombstone || options.classified) {
    const metadataRoot = join(dataDir, 'artifacts', 'computer-use-meta')
    const shard = join(metadataRoot, sha256.slice(0, 2))
    await mkdir(shard, { recursive: true, mode: 0o700 })
    for (const directory of [join(dataDir, 'artifacts'), metadataRoot, shard]) await chmod(directory, 0o700)
    const path = join(shard, `${sha256}.json`)
    await writeFile(
      path,
      `${JSON.stringify(
        options.tombstone
          ? { schemaVersion: 2, sha256, size: bytes.byteLength, createdAtMs: 0, collectedAtMs: 1 }
          : { schemaVersion: 1, sha256, size: bytes.byteLength, createdAtMs: 0 },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    )
    await chmod(path, 0o600)
  }
  const tables = sqliteTables(join(dataDir, 'authority.sqlite'))
  const compose = (tables: ReturnType<typeof sqliteTables>) => {
    const index = new PersistentArtifactReadAuthorityIndex(tables.table('artifact-read-authority'))
    return composeProductionProjectedArtifactRead(dataDir, {
      authority: createArtifactReadAuthorityPort(index),
      writer: Object.freeze({ append: index.append.bind(index), revoke: index.revoke.bind(index) }),
      ownership: Object.freeze({
        resolve: async () => Object.freeze({ active: true, principalId: 'local' }),
      }),
      limits: { maxArtifactBytes: options.maxArtifactBytes ?? 1024, maxResponseBytes: 1024 },
      operationTimeoutMs: 1_000,
      scopeTimeoutMs: 1_000,
    })
  }
  return { dataDir, sha256, size: bytes.byteLength, tables, projected: compose(tables), compose }
}

function screenshotRow(sha256: string): EventEnvelope {
  return {
    seq: 3,
    ts: '2026-09-17T00:00:00.000Z',
    id: '01J6ZM2Q3R4S5T6V7W8X9Y0Z03',
    lane: 'main',
    type: 'tool/result',
    v: 1,
    actor: { id: 'local', org: 'local', role: 'owner', deptPath: [], attrs: {} },
    origin: 'tool:computer_use',
    trust: 'untrusted',
    sourceEventSeqs: [2],
    data: {
      toolUseId: 'call-1',
      content: [{ type: 'resource_link', name: 'image', uri: `artifact://${sha256}`, mimeType: 'image/png' }],
      isError: false,
      enforcement: { level: 'full', scope: [] },
      authz: { decisionId: 'n/a' },
    },
  } as unknown as EventEnvelope
}

function registration(artifact: ArtifactRef, seq: number, localCapture = false): EventEnvelope {
  return {
    ...screenshotRow(artifact.sha256),
    seq,
    id: `01J6ZM2Q3R4S5T6V7W8X9Y0Z${String(seq).padStart(2, '0')}`,
    type: 'x/core/artifact.registered',
    origin: 'system',
    trust: 'trusted',
    ignorable: true,
    data: { artifact, ...(localCapture ? { source: 'host-computer-use' } : {}) },
  } as EventEnvelope
}

function deliveredScreenshot(sha256: string, size: number, seq: number, marked = true) {
  const row = screenshotRow(sha256)
  return [
    { ...row, seq, id: `01J6ZM2Q3R4S5T6V7W8X9Y0Z${String(seq).padStart(2, '0')}` },
    registration({ sha256, size, mime: 'image/png' }, seq + 1, marked),
  ]
}

async function openOnWorker(
  store: Awaited<ReturnType<typeof reclaimedStore>>,
  key: string,
  scan: (params: Record<string, unknown>) => Promise<unknown> = async () =>
    deliveredScreenshot(store.sha256, store.size, 1),
  head = 3,
) {
  const link = {
    alive: true,
    hello: Promise.resolve({
      kind: 'hello' as const,
      token: `token-${key}`,
      sessionKey: key,
      writerRunId: `run-${key}`,
      generation: 1,
      profileHash: 'sha256-profile',
      lastSeq: head,
    }),
    onExit: vi.fn(),
    closeSession: vi.fn(async () => undefined),
    command: vi.fn(async (method: string, params: Record<string, unknown>) =>
      method === 'scan' ? scan(params) : undefined,
    ),
  }
  const retire = vi.fn()
  const registry = new WorkerRegistry(
    { acquire: vi.fn(async () => link), retire } as unknown as WorkerPool,
    store.projected.projection,
  )
  const opened = registry.open({
    key,
    cwd: '/workspace',
    resume: true,
    binding: await workspaceBinding(key, '/workspace'),
  })
  return { opened, retire, registry }
}

describe.skipIf(process.platform === 'win32')('reopening a session whose screenshot was reclaimed', () => {
  it.each([
    { scenario: 'large storage', metadata: {} },
    { scenario: 'MIME aliases', metadata: {} },
    { scenario: 'remote provider', metadata: {} },
    { scenario: 'MIME parameters', metadata: { mime: 'text/plain; charset=utf-8' } },
    { scenario: 'MIME case', metadata: { mime: 'Text/Plain' } },
    { scenario: 'empty MIME', metadata: { mime: '' } },
    { scenario: 'MIME trailing terminator', metadata: { mime: 'text/plain\n' } },
    { scenario: 'MIME controls', metadata: { mime: 'text/plain\r\nX-Fixture: synthetic\u0000' } },
    { scenario: 'MIME Unicode at length bound', metadata: { mime: '😀'.repeat(64) } },
    { scenario: 'MIME unpaired surrogate', metadata: { mime: 'text/\ud800' } },
    { scenario: 'wide size', metadata: { size: 2 ** 53 } },
    { scenario: 'maximum number size', metadata: { size: Number.MAX_VALUE } },
  ] satisfies { scenario: string; metadata: Partial<ArtifactRef> }[])(
    'keeps the ordered tail and cold recovery usable after $scenario',
    async ({ scenario, metadata }) => {
      const store = await reclaimedStore({ tombstone: false, maxArtifactBytes: 32 * 1024 * 1024 })
      const key = `storage-${scenario}`
      const small = new TextEncoder().encode('ordinary strict read')
      const ordinary: ArtifactRef = {
        sha256: createHash('sha256').update(small).digest('hex'),
        size: small.byteLength,
        mime: 'text/plain',
      }
      const problematic: ArtifactRef =
        scenario === 'large storage'
          ? {
              sha256: createHash('sha256')
                .update(new Uint8Array(33 * 1024 * 1024))
                .digest('hex'),
              size: 33 * 1024 * 1024,
              mime: 'application/octet-stream',
            }
          : scenario === 'remote provider'
            ? {
                sha256: createHash('sha256').update('remote-only bytes').digest('hex'),
                size: 17,
                mime: 'text/plain',
              }
            : {
                ...ordinary,
                sha256:
                  'size' in metadata ? createHash('sha256').update(scenario).digest('hex') : ordinary.sha256,
                mime: 'text/html',
                ...metadata,
              }
      const put = async (ref: ArtifactRef, bytes: Uint8Array) => {
        const shard = join(store.dataDir, 'artifacts', 'sha256', ref.sha256.slice(0, 2))
        await mkdir(shard, { recursive: true })
        await writeFile(join(shard, ref.sha256), bytes)
      }
      await put(ordinary, small)
      const laterBytes = new TextEncoder().encode('normal file stored after the unsupported reference')
      const later = {
        ...ordinary,
        sha256: createHash('sha256').update(laterBytes).digest('hex'),
        size: laterBytes.byteLength,
      }
      await put(later, laterBytes)
      if (scenario === 'large storage') await put(problematic, new Uint8Array(problematic.size))
      const rows = [registration(ordinary, 1), registration(problematic, 2), registration(later, 3)]
      const read = (artifact: ArtifactRef, laneId = 'main') =>
        store.projected.rpc.read(
          { sessionId: key, laneId, artifact },
          { principalId: 'local', authKind: 'local', sessionId: key, laneId },
        )
      try {
        const live = await openOnWorker(store, key, async () => [])
        await live.opened
        const seen: number[] = []
        const stop = live.registry.subscribe(key, (event) => seen.push(event.seq))
        // Exercise the actual ordered queue, including events queued after the storage fact.
        const delivered = rows.map((row) => live.registry.deliver(key, row))
        await expect(Promise.all(delivered)).resolves.toBeDefined()
        expect(seen).toEqual([1, 2, 3])
        await expect(live.registry.ensureArtifactAuthority(key, 3)).resolves.toBeUndefined()
        await expect(read(later)).resolves.toMatchObject({ ok: true, artifact: later })
        stop()
        await store.tables.close()
        const reopened = sqliteTables(join(store.dataDir, 'authority.sqlite'))
        store.tables = reopened
        store.projected = store.compose(reopened)
        const cold = await openOnWorker(store, key, async () => rows)
        await expect(cold.opened).resolves.toBeDefined()
        expect(cold.retire).not.toHaveBeenCalled()
        await expect(read(later)).resolves.toMatchObject({ ok: true, artifact: later })
        await expect(read(ordinary)).resolves.toMatchObject({
          ok: true,
          artifact: ordinary,
          headers: { contentType: ordinary.mime },
        })
        await expect(read({ ...ordinary, size: ordinary.size + 1 })).resolves.toMatchObject({
          ok: false,
          status: 409,
        })
        await expect(read({ ...ordinary, sha256: 'f'.repeat(64) })).resolves.toMatchObject({
          ok: false,
          status: 404,
        })
        await expect(read(ordinary, 'other')).resolves.toMatchObject({ ok: false })
        if (scenario === 'MIME aliases') {
          await expect(read(problematic)).resolves.toMatchObject({
            ok: true,
            artifact: problematic,
            headers: { contentType: problematic.mime },
          })
          await expect(read({ ...ordinary, mime: 'image/png' })).resolves.toMatchObject({ ok: false })
          store.projected.projection.revokeLane(key, 'main')
          await expect(read(ordinary)).resolves.toMatchObject({ ok: false })
          await expect(read(problematic)).resolves.toMatchObject({ ok: false })
        } else {
          await expect(read(problematic)).resolves.toMatchObject({
            ok: false,
            status: scenario === 'large storage' ? 413 : scenario === 'remote provider' ? 500 : 400,
            code:
              scenario === 'large storage'
                ? 'artifact_too_large'
                : scenario === 'remote provider'
                  ? 'artifact_unavailable'
                  : 'invalid_request',
          })
        }
      } finally {
        await store.tables.close()
      }
    },
  )

  it.each([false, true])(
    'verifies a settled baseline capture on worker and compacted replay (tombstone %s)',
    async (tombstone) => {
      const store = await reclaimedStore({ tombstone })
      const ref = { sha256: store.sha256, size: store.size, mime: 'image/png' }
      const result = screenshotRow(ref.sha256)
      const unused = async () => {
        throw Error('unexpected artifact access')
      }
      const capture = await captureToolResult(
        {
          mode: 'vision',
          width: 100,
          height: 100,
          target: {},
          elements: [],
          image: { ref, mime: 'image/png', width: 100, height: 100, digest: ref.sha256 },
        },
        { artifacts: { put: unused, get: unused, submitJob: unused, poll: unused, cancel: unused } },
      )
      const tool = { toolUseId: 'call-1', name: 'computer_use' }
      const envelope = (seq: number, type: string, data: unknown, extra = {}) =>
        ({
          ...result,
          seq,
          id: '01J6ZM2Q3R4S5T6V7W8X9Y0Z0' + seq,
          type,
          origin: 'system',
          trust: 'trusted',
          data,
          sourceEventSeqs: [],
          ...extra,
        }) as EventEnvelope
      const policy = {
        isReadOnly: true,
        isDestructive: false,
        isOpenWorld: true,
        isConcurrencySafe: false,
        requiresApproval: 'never',
        replay: 'safe',
        approvalScopes: [],
        policyVersion: 'v1',
      }
      const rows = [
        envelope(
          1,
          'tool/call',
          {
            ...tool,
            args: { action: 'capture' },
            ordinal: 0,
            executionDomain: 'host-computer-use',
            resolvedPolicy: policy,
            definitionFingerprint: 'a'.repeat(64),
            policyHash: 'b'.repeat(64),
          },
          { origin: 'model' },
        ),
        envelope(2, 'effect/intent', { effectId: 'capture', kind: 'tool', replay: 'safe', tool, argsSeq: 1 }),
        envelope(
          3,
          'x/core/tool-dispatch',
          { version: 1, toolUseId: tool.toolUseId, phase: 'responded' },
          { ignorable: true, sourceEventSeqs: [1] },
        ),
        envelope(
          4,
          'tool/result',
          {
            ...(result.data as object),
            content: toLedgerContent(capture.content),
            artifactRefs: capture.content.flatMap((block) => (block.type === 'text' ? [] : [block.ref])),
            structured: capture.structured,
          },
          { origin: 'tool:computer_use', trust: 'untrusted', sourceEventSeqs: [1] },
        ),
        envelope(5, 'effect/settled', { effectId: 'capture', outcome: 'ok', durationMs: 12 }),
      ]
      const compacted = await artifactHistoryReader(
        () => async (q) => (q.order === 'desc' ? [rows[4]!] : rows.filter((r) => q.type?.includes(r.type))),
      ).read('old', 'main', new AbortController().signal)
      expect(compacted).toHaveLength(1)
      try {
        for (const [index, events] of [structuredClone(rows), compacted].entries()) {
          const key = 'baseline-' + index
          const { opened, retire } = await openOnWorker(store, key, async () => events, 5)
          if (!tombstone) {
            await expect(opened).rejects.toThrow()
            expect(retire).toHaveBeenCalledWith([key], 'artifact-authority-replay-failed')
          } else {
            await expect(opened).resolves.toBeDefined()
            expect(retire).not.toHaveBeenCalled()
            expect(
              await store.projected.workerRead({
                sessionId: key,
                laneId: 'main',
                ownerId: 'local',
                sha256: ref.sha256,
              }),
            ).toBeUndefined()
          }
        }
      } finally {
        await store.tables.close()
      }
    },
  )

  it.each([false, true])(
    'opens a reclaimed screenshot and reports it only to its lane (marked: %s)',
    async (marked) => {
      const key = 'old-session'
      {
        const store = await reclaimedStore({ tombstone: true })
        const { opened, retire } = await openOnWorker(store, key, async () =>
          deliveredScreenshot(store.sha256, store.size, 1, marked),
        )
        await expect(opened).resolves.toBeDefined()
        expect(retire).not.toHaveBeenCalled()
        const artifact = { sha256: store.sha256, size: store.size, mime: 'image/png' }
        await expect(
          store.projected.rpc.read(
            { sessionId: key, laneId: 'main', artifact },
            { principalId: 'local', authKind: 'local', sessionId: key, laneId: 'main' },
          ),
        ).resolves.toMatchObject({ ok: false, status: 410, code: 'artifact_reclaimed' })
        await expect(
          store.projected.workerRead({
            sessionId: key,
            laneId: 'main',
            ownerId: 'local',
            sha256: store.sha256,
          }),
        ).resolves.toEqual({ reclaimed: true })
        // A lane the screenshot was never bound to learns nothing, reclaimed or not.
        await expect(
          store.projected.workerRead({
            sessionId: key,
            laneId: 'side',
            ownerId: 'local',
            sha256: store.sha256,
          }),
        ).resolves.toBeUndefined()
        await store.tables.close()
      }
    },
  )

  it('opens a real fork whose inherited screenshot was reclaimed, and nothing past its fork point', async () => {
    const store = await reclaimedStore({ tombstone: true })
    const storage = createSqliteStorage({
      file: join(store.dataDir, 'sessions.db'),
      tablesDir: join(store.dataDir, 'tables'),
    })
    try {
      const later = createHash('sha256').update('parent screenshot after the fork').digest('hex')
      const append = (sha256: string, seq: number) =>
        storage.commit('parent', {
          events: deliveredScreenshot(sha256, store.size, seq).map(({ seq: _seq, ...row }) => row),
          expectedWriterRunId: 'r1',
        })
      await storage.open('parent', { writerRunId: 'r1', ttlMs: 1_000 })
      await append(store.sha256, 1)
      await storage.createChild('parent', 2, 'child')
      await append(later, 3)
      const { opened, retire } = await openOnWorker(store, 'child', (params) =>
        storage.scan('child', params as never),
      )
      await expect(opened).resolves.toBeDefined()
      expect(retire).not.toHaveBeenCalled()
      const read = (sha256: string) =>
        store.projected.rpc.read(
          { sessionId: 'child', laneId: 'main', artifact: { sha256, size: store.size, mime: 'image/png' } },
          { principalId: 'local', authKind: 'local', sessionId: 'child', laneId: 'main' },
        )
      await expect(read(store.sha256)).resolves.toMatchObject({
        ok: false,
        status: 410,
        code: 'artifact_reclaimed',
      })
      await expect(read(later)).resolves.toMatchObject({ ok: false, status: 404 })
    } finally {
      await storage.close()
      await store.tables.close()
    }
  })

  it.each([false, true])(
    'retires a session with a missing screenshot and no tombstone (marked: %s)',
    async (marked) => {
      const store = await reclaimedStore({ tombstone: false, classified: !marked })
      const { opened, retire } = await openOnWorker(store, 'lost-session', async () =>
        deliveredScreenshot(store.sha256, store.size, 1, marked),
      )
      await expect(opened).rejects.toThrow()
      expect(retire).toHaveBeenCalledWith(['lost-session'], 'artifact-authority-replay-failed')
      await store.tables.close()
    },
  )
})
