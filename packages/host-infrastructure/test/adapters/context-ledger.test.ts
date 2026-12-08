import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { defaultIds, type OpenLogOptions, SessionLogImpl } from '@agnes/core'
import {
  computeSurface,
  createContextAppendAuthority,
  historyPending,
  readContextPrefix,
  splitContextRefBatch,
} from '@agnes/core-ledger'
import { sha256Hex } from '@agnes/protocol'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { answeredDecision, pendingDecision } from '../../../core-ledger/testkit/decision.js'
import { ev } from '../../../host/test/adapters/events.js'
import { openConfiguredPersistence } from '../../src/adapters/storage-provider.js'
import { createSqliteStorage, type SqliteStorage } from '../../src/adapters/storage-sqlite.js'

const pins = { assembly: 'layered', summary: 'structured-sync', results: 'typed', refs: 'scoped-v1' } as const
const ids = defaultIds()
let storage: SqliteStorage, dir: string
const logs: SessionLogImpl[] = []
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agh-context-'))
  storage = createSqliteStorage({ file: join(dir, 'sessions.db') })
})
afterEach(async () => {
  for (const log of logs.splice(0)) await log.close()
  await storage.close()
  rmSync(dir, { recursive: true, force: true })
})
function start(key: string, extra: Record<string, unknown> = {}) {
  return ev(
    'session/start',
    { key, contextPipeline: pins, resolvedProfileHash: null, preset: null, agnesVersion: 'test', ...extra },
    { origin: 'system' },
  )
}
async function open(key: string, opts: Partial<OpenLogOptions> = {}) {
  const log = await SessionLogImpl.open({
    storage,
    key,
    ids,
    writerRunId: ids.ulid(),
    clock: Date.now,
    ttlMs: 60000,
    ...opts,
  })
  logs.push(log)
  return log
}
const root = (key: string) => open(key, { contextPipeline: pins, contextStart: [start(key)] })
const opener = () => ({
  actor: ev('x/test/actor', {}).actor,
  agnesVersion: 'test',
  preset: null,
  resolvedProfileHash: null,
  writerRunId: ids.ulid(),
  lane: 'main',
})
async function fork(log: SessionLogImpl, at: number, key: string) {
  const child = await log.forkInto(at, key, opener())
  logs.push(child)
  return child
}
function approved(log: SessionLogImpl, batch = 1, count = 1, split = true) {
  const text = 'a'.repeat(count)
  const result = ev('tool/result', {
    toolUseId: 'call',
    isError: false,
    content: [{ type: 'text', text }],
    authz: { decisionId: 'approved' },
    enforcement: { level: 'full', scope: [] },
  })
  const evidence = Array.from({ length: count }, (_, i) => ({
    block: 0,
    byteBounds: [i, i + 1] as const,
    spanSha: sha256Hex('a'),
    deps: [],
  }))
  const claim = createContextAppendAuthority(log, new Map([[result.id, { effectId: 'fx', evidence }]]))
  const draft = {
    batch,
    sourceEventId: result.id,
    sourceOffset: -1,
    entries: evidence.map((e, source) => ({
      source,
      block: e.block,
      byteBounds: [...e.byteBounds],
      spanSha: e.spanSha,
    })),
  }
  const refs = split ? splitContextRefBatch(draft) : [draft]
  return {
    events: [result, ...refs.map((d) => ev('x/core/context-ref-batch', d, { origin: 'system' }))],
    opts: { contextAuthority: claim, beforeFullVerify: 'refuse' as const },
  }
}
function compact(log: SessionLogImpl, from: number, to: number) {
  const replace = ev(
    'assistant/message',
    { content: [{ type: 'text', text: 'summary' }], stopReason: 'end_turn' },
    {
      origin: 'model',
      surfaceOp: { op: 'replace', start: from, end: to },
      sourceEventSeqs: [from, to],
    },
  )
  const summary = {
    schema: 'agh.summary/1',
    language: 'en',
    rendererVersion: '1',
    sourceBlocks: [],
    coreQuotes: [],
    effects: [],
    modelBlock: { text: 'summary', markers: [], deps: [] },
    refTable: [],
    coverage: { status: 'complete-for-range', omittedSources: [], gaps: [] },
  }
  const events = [
    ev('x/core/compaction-begin', {}, { origin: 'system', ignorable: true }),
    replace,
    ev(
      'x/core/context-summary',
      { ticketId: 'writer:1', replaceEventId: replace.id, summary },
      { origin: 'system' },
    ),
    ev('x/core/compaction-end', {}, { origin: 'system', ignorable: true }),
  ]
  return {
    events,
    opts: { contextAuthority: createContextAppendAuthority(log), beforeFullVerify: 'refuse' as const },
  }
}

it('coexists with v1, refuses unfinished or conflicting creation and binds every physical parent edge', async () => {
  const { contextV2: _capability, ...undeclared } = storage
  await expect(
    open('unsupported', { contextPipeline: pins, storage: undeclared, contextStart: [start('unsupported')] }),
  ).rejects.toMatchObject({ code: 'E_FORMAT' })
  expect(await storage.existsSession('unsupported')).toBe(false)
  const legacy = await open('old')
  await legacy.close()
  await expect(root('old')).rejects.toMatchObject({ code: 'E_FORMAT' })
  await expect(open('shell', { contextPipeline: pins })).rejects.toMatchObject({ code: 'E_FORMAT' })
  const parent = await root('root')
  const first = parent.contextIdentity!
  const child = await fork(parent, 1, 'branch')
  const grand = await fork(child, 2, 'grand')
  expect(child.contextIdentity).toMatchObject({
    metadata: {
      formatVersion: 2,
      contextPipeline: pins,
      parentAnchor: {
        parentKey: 'root',
        parentIncarnation: first.incarnation,
        boundarySeq: 1,
        boundaryEventId: first.incarnation,
        delegationKind: 'fork',
      },
    },
  })
  expect(grand.contextIdentity?.metadata.parentAnchor).toMatchObject({
    parentKey: 'branch',
    parentIncarnation: child.contextIdentity?.incarnation,
    boundaryEventId: child.contextIdentity?.incarnation,
  })
  const [physical] = await storage.scanIntegrity('branch', { fromSeq: 2, toSeq: 2, limit: 1 })
  expect(physical).toMatchObject({
    sessionKey: 'branch',
    event: { seq: 2, id: child.contextIdentity?.incarnation, data: { key: 'branch' } },
  })
  await child.close()
  await grand.close()
  await parent.discardNewSession()
  const rebuilt = await root('root')
  expect(rebuilt.contextIdentity?.incarnation).not.toBe(first.incarnation)
  await expect(open('grand')).rejects.toMatchObject({ code: 'E_LEDGER_INTEGRITY' })
})

it('uses the same gate and physical receipt coordinates live, during verification and after replay', async () => {
  const initial = await root('p')
  await initial.close()
  const log = await open('p')
  expect(log.historyVerified).toBe(false)
  const receipt = approved(log)
  const [result, ref] = receipt.events
  await expect(log.append([ref!])).rejects.toMatchObject({ code: 'E_RELATION' })
  await expect(log.append([ref!], receipt.opts)).rejects.toMatchObject({ code: 'E_RELATION' })
  await expect(log.append([result!, ref!, { ...ref!, id: ids.ulid() }], receipt.opts)).rejects.toMatchObject({
    code: 'E_RELATION',
  })
  await expect(log.append([result!, { ...ref!, lane: 'foreign' }], receipt.opts)).rejects.toMatchObject({
    code: 'E_RELATION',
  })
  await expect(
    log.append(
      [result!, { ...ref!, data: { ...(ref!.data as object), sourceEventId: 'other' } }],
      receipt.opts,
    ),
  ).rejects.toMatchObject({ code: 'E_RELATION' })
  await expect(log.append([ev('x/core/fact-revision', {})])).rejects.toMatchObject({ code: 'E_RELATION' })
  await expect(log.append(receipt.events, receipt.opts)).resolves.toMatchObject({ seqs: [2, 3] })
  const summary = compact(log, 2, 2)
  const companion = summary.events[2]!
  const mismatched = { ...companion, data: { ...(companion.data as object), replaceEventId: 'wrong' } }
  await expect(
    log.append(
      summary.events.map((e) => (e === companion ? mismatched : e)),
      summary.opts,
    ),
  ).rejects.toMatchObject({ code: 'E_RELATION' })
  await expect(log.append([...summary.events, companion], summary.opts)).rejects.toMatchObject({
    code: 'E_RELATION',
  })
  const failure = await log.append(summary.events, summary.opts).catch((error) => error)
  expect(historyPending(failure)).toBe(true)
  await log.fullVerified()
  const incarnation = log.contextIdentity!.incarnation
  const entry = log.contextRef('main', 'r1.1.1')
  expect(entry).toMatchObject({
    origin: { incarnation, seq: 2, eventId: result!.id },
    issuance: { incarnation, seq: 3, eventId: ref!.id },
    objectDigest: await storage.integrityDigestAt('p', 2),
  })
  expect(log.contextReplaceSeq(incarnation, 'main', 'writer:1')).toBeUndefined()
  const notifications: number[] = []
  log.observeCommitted(['x/core/context-summary'], (events) =>
    notifications.push(...events.map((e) => e.seq)),
  )
  const [applied, retry] = await Promise.allSettled([
    log.append(summary.events, summary.opts),
    log.append(summary.events, summary.opts),
  ])
  expect(applied.status).toBe('fulfilled')
  expect(retry).toMatchObject({ status: 'rejected', reason: { code: 'E_CAS', detail: { replaceSeq: 5 } } })
  expect(notifications).toEqual([6])
  expect(log.contextReplaceSeq(incarnation, 'main', 'writer:1')).toBe(5)
  expect(computeSurface(await log.scan({ toSeq: 7, limit: 7 })).map((n) => n.seq)).not.toContain(2)
  expect(log.contextRefHighWater('main')).toBe(1)
  for (const [cut, prev, next] of [
    [2, 1, 3],
    [4, 3, 7],
    [5, 3, 7],
    [6, 3, 7],
  ] as const) {
    await expect(fork(log, cut, 'bad')).rejects.toMatchObject({
      code: 'E_SURFACE_RANGE',
      detail: { previousLegalCut: prev, nextLegalCut: next },
    })
  }
  for (const [cut, high] of [
    [1, 0],
    [3, 1],
    [7, 1],
  ] as const) {
    const child = await fork(log, cut, 'child' + cut)
    await child.fullVerified()
    expect(child.contextRefHighWater('main')).toBe(high)
    if (high)
      expect(child.contextRef('main', 'r1.1.1')).toEqual({
        ...entry,
        viewIncarnation: child.contextIdentity!.incarnation,
      })
    expect(child.contextReplaceSeq(child.contextIdentity!.incarnation, 'main', 'writer:1')).toBeUndefined()
  }
  await log.close()
  const cold = await open('p')
  await cold.fullVerified()
  expect(cold.contextRef('main', 'r1.1.1')).toEqual(entry)
  expect(cold.contextReplaceSeq(incarnation, 'main', 'writer:1')).toBe(5)
  const collision = approved(cold)
  await expect(cold.append(collision.events, collision.opts)).rejects.toMatchObject({ code: 'E_RELATION' })
})

it('splits 257 slots atomically and fences competing writers at the queued head', async () => {
  const log = await root('split')
  const first = approved(log, 36 ** 6 - 2, 257, false),
    conflict = approved(log, 36 ** 6 - 2)
  const result = await Promise.allSettled([
    log.append(first.events, first.opts),
    log.append(conflict.events, conflict.opts),
  ])
  expect(result.map((r) => r.status)).toEqual(['fulfilled', 'rejected'])
  expect(log.contextRef('main', 'r1.zzzzzy.256')?.byteBounds).toEqual([255, 256])
  expect(log.contextRef('main', 'r1.zzzzzz.1')?.byteBounds).toEqual([256, 257])
  expect(() => approved(log, log.contextRefHighWater('main') + 1)).toThrow(/exhausted/)
  const wrapped = approved(log, 1)
  await expect(log.append(wrapped.events, wrapped.opts)).rejects.toThrow(/exhausted/)
  expect(log.lastSeq).toBe(4)
  await log.close()
  const raw = new DatabaseSync(storage.file)
  raw.prepare('DELETE FROM ledger_context_rows_v2 WHERE session_key=? AND seq=?').run('split', 3)
  raw.close()
  await expect(open('split')).rejects.toThrow()
})

it('checks cold prefix cuts and delegated creation in storage before publishing a child', async () => {
  const parent = await root('parent')
  const batch = approved(parent)
  await parent.append(batch.events, batch.opts)
  await storage.ensureRootScope('parent', 10000000n)
  const input = (id: string, cut: number, fresh = false) => ({
    childKey: id,
    parentKey: 'parent',
    rootTaskId: 'parent',
    creationId: id,
    workspaceId: 'workspace-' + id,
    runtimeOwnerSessionKey: 'parent',
    kind: 'spawn' as const,
    generationDepth: 1,
    generationLimit: 3,
    maxFanOut: 10,
    inputHash: id,
    inputText: 'test',
    cwd: '/synthetic',
    actorId: 'test',
    isolation: 'shared' as const,
    treeCapMicro: 10000000n,
    childCapMicro: null,
    writerRunId: 'creator',
    fresh,
    boundarySeq: cut,
  })
  const interior = { code: 'E_SURFACE_RANGE', detail: { previousLegalCut: 1, nextLegalCut: 3 } }
  await expect(readContextPrefix(storage, 'parent', 2)).rejects.toMatchObject(interior)
  expect((await readContextPrefix(storage, 'parent', 1)).highWater('main')).toBe(0)
  expect((await readContextPrefix(storage, 'parent', 3)).highWater('main')).toBe(1)
  await expect(storage.createDelegatedChild(input('cut', 2))).rejects.toMatchObject(interior)
  expect(await storage.lookupByKey('cut')).toBeNull()
  for (const fresh of [false, true]) {
    const id = fresh ? 'fresh' : 'spawn'
    const request = input(id, 3, fresh)
    if (fresh) await expect(storage.createDelegatedChild(request)).rejects.toMatchObject({ code: 'E_FORMAT' })
    const selected = { ...request, ...(fresh ? { contextPipeline: pins } : {}) }
    expect((await storage.createDelegatedChild(selected)).status).toBe('created')
    expect((await storage.createDelegatedChild(selected)).status).toBe('existing')
    await expect(open(id)).rejects.toMatchObject({ code: 'E_FORMAT' })
    const delegation = { kind: 'spawn' as const, creationId: id, rootTaskId: 'parent', generationDepth: 1 }
    const child = fresh
      ? await open(id, { contextPipeline: pins, contextStart: [start(id, { delegation })] })
      : await parent.forkInto(3, id, { ...opener(), delegation })
    if (!fresh) logs.push(child)
    const at = fresh ? 1 : 4
    const [row] = await storage.scanIntegrity(id, { fromSeq: at, toSeq: at, limit: 1 })
    expect(row).toMatchObject({
      sessionKey: id,
      event: { seq: at, id: child.contextIdentity!.incarnation, type: 'session/start', data: { key: id } },
    })
    expect(child.contextIdentity?.metadata.parentAnchor).toMatchObject({
      parentKey: 'parent',
      parentIncarnation: parent.contextIdentity!.incarnation,
      boundarySeq: 3,
      boundaryEventId: batch.events[1]!.id,
      delegationKind: id,
    })
    expect(child.contextRefHighWater('main')).toBe(fresh ? 0 : 1)
    await child.close()
    expect((await open(id)).contextIdentity).toEqual(child.contextIdentity)
  }
})

it('keeps legacy attestations fenced while new receipt evidence can commit', async () => {
  const first = await root('gate')
  await first.close()
  const log = await open('gate')
  const pending = pendingDecision('gate')
  const answered = answeredDecision(pending, 1)
  const facts = [
    ev('verifier/signal', { scope: 'turn', tier: 1, verdict: 'pass', reasons: [] }),
    ev('x/approval/review', {}),
    ev('x/core/permission-auto-allowed', {}),
    ev('decision/state', answered, { register: 'decision/state', origin: 'system' }),
    ev(
      'decision/state',
      { ...pending, consumption: { operationId: 'gate', effectId: null, at: '2026-01-01T00:00:00Z' } },
      { register: 'decision/state', origin: 'system' },
    ),
  ]
  for (const e of facts)
    await expect(log.append([e], { beforeFullVerify: 'refuse' })).rejects.toMatchObject({
      code: 'E_LANE_BUSY',
      detail: { cause: 'HISTORY_VERIFICATION_PENDING' },
    })
  expect(log.lastSeq).toBe(1)
  const invalidated = ev(
    'decision/state',
    { ...answered, invalidation: { at: '2026-01-01T00:00:00Z', code: 'closed' } },
    { register: 'decision/state', origin: 'system' },
  )
  await expect(log.append([invalidated], { beforeFullVerify: 'refuse' })).resolves.toMatchObject({
    firstSeq: 2,
  })
})

it('rechecks the same gates after an asynchronous pre-commit check', async () => {
  const log = await root('head')
  const receipt = approved(log)
  await log.append(receipt.events, receipt.opts)
  const summary = compact(log, 2, 2)
  const refused = log.append(summary.events, {
    ...summary.opts,
    beforeCommit: async () => {
      await log.verifyHistory({ rehashPrefix: true })
    },
  })
  await expect(refused).rejects.toMatchObject({
    code: 'E_LANE_BUSY',
    detail: { cause: 'HISTORY_VERIFICATION_PENDING' },
  })
  expect(log.lastSeq).toBe(3)
  await log.fullVerified()
  await log.append(summary.events, summary.opts)
  expect(log.contextReplaceSeq(log.contextIdentity!.incarnation, 'main', 'writer:1')).toBe(5)
})

it('opens v2 through the configured persistence provider and fences the metadata port on release', async () => {
  const bridged = await openConfiguredPersistence({ dataDir: dir })
  try {
    const log = await open('hosted', {
      storage: bridged,
      contextPipeline: pins,
      contextStart: [start('hosted')],
    })
    expect((await readContextPrefix(bridged, 'hosted', 1)).identity).toEqual(log.contextIdentity)
    await log.close()
  } finally {
    await bridged.close()
  }
  await expect(readContextPrefix(bridged, 'hosted', 1)).rejects.toMatchObject({ code: 'E_CLOSED' })
})

it('resolves summary aliases against their committed batch and retains earlier issuance mappings', async () => {
  const log = await root('aliases')
  const receipt = approved(log)
  await log.append(receipt.events, receipt.opts)
  const prior = log.contextRef('main', 'r1.1.1')!
  const compacted = compact(log, 2, 2)
  const companion = compacted.events[2]!
  const payload = companion.data as import('@agnes/protocol/gen/context-pipeline').ContextSummaryData
  const source = {
    id: 8,
    origin: prior.origin,
    role: 'tool',
    trust: 'untrusted',
    purpose: 'material' as const,
    objectDigest: prior.objectDigest,
    block: 0,
    bytes: [0, 1],
    spanSha: prior.spanSha,
    deps: [],
  }
  payload.summary.sourceBlocks = [source]
  payload.summary.refTable = [
    { source: 8, provisionalId: 0, ref: prior.ref },
    { source: 8, provisionalId: 1, ref: 'r1.2.1' },
  ]
  const refs = ev(
    'x/core/context-ref-batch',
    {
      sourceOffset: -1,
      sourceEventId: companion.id,
      batch: 2,
      entries: [{ source: 8, block: 0, byteBounds: [0, 1], spanSha: sha256Hex('s') }],
    },
    { origin: 'system' },
  )
  compacted.events.splice(3, 0, refs)
  await expect(log.append(compacted.events, compacted.opts)).rejects.toMatchObject({ code: 'E_RELATION' })
  compacted.events.splice(3, 1)
  payload.summary.refTable.pop()
  await log.append(compacted.events, compacted.opts)
  expect(log.contextRef('main', 'r1.2.1')).toBeUndefined()
  expect((await readContextPrefix(storage, log.key, 7)).ref('main', prior.ref)).toEqual(prior)
})

it('replays members straddling a 500-row page together', async () => {
  const log = await root('pages')
  await log.append(Array.from({ length: 498 }, () => ev('x/test/padding', {})))
  const receipt = approved(log)
  await log.append(receipt.events, receipt.opts)
  await log.close()
  const groups: string[][] = []
  const cold = await open('pages', {
    replay: {
      page(events) {
        const group = events.filter((e) => e.seq >= 500).map((e) => e.type)
        if (group.length) groups.push(group)
      },
    },
  })
  expect(groups).toEqual([['tool/result', 'x/core/context-ref-batch']])
  expect(cold.contextRefHighWater('main')).toBe(1)
})
