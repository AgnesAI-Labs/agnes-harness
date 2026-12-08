import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { defaultIds, SessionLogImpl } from '@agnes/core'
import type { AuthDep } from '@agnes/core-common/context-pipeline'
import { createContextAppendAuthority, readContextPrefix } from '@agnes/core-ledger'
import { prepareIntegrity } from '@agnes/core-ledger/log/integrity'
import { sha256Hex } from '@agnes/protocol'
import type { ContextSummaryData, SourceBlock } from '@agnes/protocol/gen/context-pipeline'
import { afterEach, assert, expect, it } from 'vitest'
import { ev } from '../../../host/test/adapters/events.js'
import { createSqliteStorage } from '../../src/adapters/storage-sqlite.js'

const pins = { assembly: 'layered', summary: 'structured-sync', refs: 'scoped-v1', results: 'typed' } as const
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})
async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'agh-w0b4-'))
  const storage = createSqliteStorage({ file: join(dir, 'sessions.db') })
  cleanup.push(async () => {
    await storage.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const key = 'view',
    ids = defaultIds()
  async function open() {
    const log = await SessionLogImpl.open({
      storage,
      key,
      writerRunId: ids.ulid(),
      clock: Date.now,
      ttlMs: 60_000,
      ids,
      contextPipeline: pins,
      contextStart: [
        ev(
          'session/start',
          {
            key,
            contextPipeline: pins,
            agnesVersion: 'test',
            resolvedProfileHash: null,
            preset: null,
          },
          { origin: 'system' },
        ),
      ],
    })
    cleanup.push(() => log.close())
    return log
  }
  return { log: await open(), open, storage }
}
const dep = (session: string, requiredSeq: number): AuthDep => ({
  origin: { session, incarnation: 'first', lane: 'main' },
  requiredSeq,
})
function retainedReceipt(text: string, deps: AuthDep[], extra: AuthDep[] = []) {
  const result = ev('tool/result', {
    toolUseId: 'use',
    content: [{ type: 'text', text }],
    isError: false,
    authz: { decisionId: 'ok' },
    enforcement: { level: 'full', scope: [] },
  })
  const span = { block: 0, byteBounds: [0, Buffer.byteLength(text)] as const, spanSha: sha256Hex(text), deps }
  const data = {
    sourceEventId: result.id,
    sourceOffset: -1,
    decision: 'inline',
    archiveState: 'absent',
    archiveEvidenceIndex: null,
    viewComplete: true,
    captureComplete: true,
    spanComplete: true,
    stamp: {
      policy: { volatility: 'immutable', rereadCost: 'cheap' },
      observedAt: result.ts,
      sourceVersion: null,
      sourceKey: null,
      refresh: null,
      archive: null,
      deps: [...deps, ...extra],
      evidence: [{ block: 0, bytes: [...span.byteBounds], spanSha: span.spanSha }],
    },
  }
  const retention = ev('x/core/tool-retention', data, { origin: 'system', ignorable: true })
  return { result, span, data, retention }
}
it('publishes only same-commit approved retention during cold verification and resolves it by physical receipt', async () => {
  const f = await fixture()
  await f.log.close()
  const log = await f.open()
  const deps = [dep('source', 3)]
  const extra = dep('restricted-retention', 7)
  const { result, span, data, retention } = retainedReceipt('ok', deps, [extra])
  const receiptRef = (sourceEventId: string, batch: number, sourceOffset: number) =>
    ev(
      'x/core/context-ref-batch',
      {
        batch,
        sourceEventId,
        sourceOffset,
        entries: [{ source: 0, block: 0, byteBounds: [0, 2], spanSha: span.spanSha }],
      },
      { origin: 'system' },
    )
  const opts = {
    beforeFullVerify: 'refuse' as const,
    contextAuthority: createContextAppendAuthority(
      log,
      new Map([[result.id, { effectId: 'effect', evidence: [span] }]]),
    ),
  }
  expect(log.historyVerified).toBe(false)
  await expect(log.append([result, retention])).rejects.toMatchObject({ code: 'E_RELATION' })
  for (const rows of [
    [retention],
    [retention, result],
    [result, retention, retention],
    [result, { ...retention, lane: 'elsewhere' }],
    [result, { ...retention, data: { ...data, sourceOffset: -2 } }],
    [result, { ...retention, data: { ...data, sourceEventId: 'older' } }],
    [
      result,
      {
        ...retention,
        data: {
          ...data,
          stamp: { ...data.stamp, evidence: [{ block: 0, bytes: [0, 1], spanSha: span.spanSha }] },
        },
      },
    ],
  ]) {
    await expect(log.append(rows, opts)).rejects.toMatchObject({ code: 'E_RELATION' })
  }
  await log.append([result, retention, receiptRef(result.id, 1, -2)], opts)
  await expect(
    log.append([retention], { contextAuthority: createContextAppendAuthority(log) }),
  ).rejects.toMatchObject({ code: 'E_RELATION' })
  await log.fullVerified()
  const record = log.contextToolRetention('main', result.id)!
  expect(record).toMatchObject({ ...data, origin: { session: log.key, seq: 2, eventId: result.id } })
  expect(log.contextToolRetentions('main')).toEqual([record])
  const prefix = await readContextPrefix(f.storage, log.key, 4)
  expect(prefix.contextToolRetention('main', result.id)).toEqual(record)
  expect(prefix.eventApproval(record.origin)).toEqual({ effectId: 'effect', evidence: [span] })
  expect(prefix.eventDependencies(record.origin)).toEqual(expect.arrayContaining([...deps, extra]))
  expect(prefix.eventDependencies({ ...record.origin, incarnation: 'other' })).toBeUndefined()
  await log.append([result])
  expect(log.contextToolRetention('main', result.id)).toBeUndefined()
  expect(log.contextToolRetention('main', result.id, 2)).toEqual(record)
  expect(log.contextToolRetention('main', result.id, 5)).toBeUndefined()
  const later = dep('successor', 8)
  const next = retainedReceipt('ok', [dep('source', 2)], [later])
  const { sourceOffset: _offset, ...draft } = next.data
  const nextRetention = { ...next.retention, data: draft }
  await log.append([next.result, receiptRef(next.result.id, 2, -1), nextRetention], {
    contextAuthority: createContextAppendAuthority(
      log,
      new Map([[next.result.id, { effectId: 'next', evidence: [next.span] }]]),
    ),
  })
  const nextRecord = log.contextToolRetention('main', next.result.id)
  assert.isDefined(nextRecord)
  expect(nextRecord.sourceOffset).toBe(-2)
  const replay = await readContextPrefix(f.storage, log.key, log.lastSeq)
  const physical = replay.eventDependencies(nextRecord.origin)
  const { session, incarnation, lane, seq } = nextRecord.origin
  expect(physical).toEqual([
    extra,
    ...deps,
    later,
    { origin: { session, incarnation, lane }, requiredSeq: seq },
  ])
  for (const entry of [log.contextRef('main', 'r1.2.1'), replay.ref('main', 'r1.2.1')]) {
    expect.soft(entry?.deps).toEqual(physical)
  }
  const start = replay.physicalEvent(1)
  assert.isDefined(start)
  expect(replay.eventDependencies(start.origin)).not.toContainEqual(extra)
  expect(replay.eventDependencies(record.origin)).not.toContainEqual(later)
  expect(log.contextRef('main', 'r1.1.1')?.deps).toEqual(replay.eventDependencies(record.origin))
  expect((await f.storage.contextV2.boundary(log.key, 8)).origin?.eventId).toBe(nextRetention.id)
  await log.close()
  const db = new DatabaseSync(f.storage.file)
  try {
    db.prepare('DELETE FROM ledger_context_rows_v2 WHERE session_key=? AND seq IN (3,6)').run(log.key)
  } finally {
    db.close()
  }
  await expect(f.storage.contextV2.boundary(log.key, 8)).rejects.toMatchObject({ code: 'E_LEDGER_INTEGRITY' })
  await expect(readContextPrefix(f.storage, log.key, 5)).rejects.toMatchObject({ code: 'E_LEDGER_INTEGRITY' })
})

function summaryBatch(source: SourceBlock, ticket: string, issue: boolean, seqs = [2], batch = 1) {
  const replace = ev(
    'assistant/message',
    { content: [{ type: 'text', text: 'rewrite' }], stopReason: 'end_turn' },
    {
      origin: 'model',
      surfaceOp: { op: 'replace', start: seqs[0]!, end: seqs.at(-1)! },
      sourceEventSeqs: seqs,
    },
  )
  const summary: ContextSummaryData['summary'] = {
    schema: 'agh.summary/1',
    language: 'en',
    rendererVersion: '1',
    sourceBlocks: [source],
    coreQuotes: [],
    effects: [],
    modelBlock: { text: 'rewrite [1]', markers: [1], deps: [] },
    refTable: [{ source: 1, provisionalId: 1, ref: `r1.${batch.toString(36)}.1` }],
    coverage: { status: 'complete-for-range', omittedSources: [], gaps: [] },
  }
  const row = ev(
    'x/core/context-summary',
    { ticketId: ticket, replaceEventId: replace.id, summary },
    { origin: 'system' },
  )
  return [
    ev('x/core/compaction-begin', {}, { origin: 'system', ignorable: true }),
    replace,
    row,
    ...(issue
      ? [
          ev(
            'x/core/context-ref-batch',
            {
              sourceOffset: -1,
              sourceEventId: row.id,
              batch,
              entries: [
                { source: 1, block: source.block, byteBounds: source.bytes, spanSha: source.spanSha },
              ],
            },
            { origin: 'system' },
          ),
        ]
      : []),
    ev('x/core/compaction-end', {}, { origin: 'system', ignorable: true }),
  ]
}
it('binds new and inherited summary references to the original UTF-8 selection and verified cut', async () => {
  const { storage, log } = await fixture()
  const user = ev('user/message', { content: [{ type: 'text', text: 'a原件z' }] })
  await log.append([user])
  const origin = {
    session: log.key,
    incarnation: log.contextIdentity!.incarnation,
    lane: 'main',
    seq: 2,
    eventId: user.id,
  }
  const digest = (await storage.integrityDigestAt(log.key, 2))!
  const src: SourceBlock = {
    id: 1,
    role: 'user',
    trust: 'trusted',
    purpose: 'owner-task',
    origin,
    objectDigest: digest,
    block: 0,
    bytes: [1, 7],
    spanSha: sha256Hex('原件'),
    deps: [dep('quoted-source', 3)],
  }
  const opts = { contextAuthority: createContextAppendAuthority(log) }
  for (const wrong of [
    { origin: { ...origin, eventId: 'other' } },
    { origin: { ...origin, session: 'sibling' } },
    { origin: { ...origin, seq: 3 } },
    { origin: { ...origin, lane: 'hidden' } },
    { objectDigest: '0'.repeat(64) },
    { spanSha: sha256Hex('rewrite') },
    { block: 1 },
    { bytes: [2, 7] },
  ]) {
    await expect(log.append(summaryBatch({ ...src, ...wrong }, 'ticket:1', true), opts)).rejects.toThrow()
  }
  const before = await readContextPrefix(storage, log.key, 2)
  expect(before.digest).toBe(digest)
  expect(before.physicalEvent(2)).toMatchObject({ origin, digest })
  expect(before.physicalEvent(3)).toBeUndefined()
  expect((await storage.contextV2.boundary(log.key, 2)).origin).toEqual(origin)
  const child = await log.forkInto(2, 'fork', {
    actor: user.actor,
    agnesVersion: 'test',
    preset: null,
    resolvedProfileHash: null,
    writerRunId: 'child',
    lane: 'main',
  })
  cleanup.push(() => child.close())
  await child.fullVerified()
  await child.append(summaryBatch(src, 'ticket:1', true), {
    contextAuthority: createContextAppendAuthority(child),
  })
  const inherited = child.contextRef('main', 'r1.1.1')!
  expect(inherited).toMatchObject({ origin, issuance: { session: 'fork' } })
  expect(inherited.deps).toEqual(expect.arrayContaining(src.deps))
  const grandchild = await child.forkInto(child.lastSeq, 'grandchild', {
    actor: user.actor,
    agnesVersion: 'test',
    preset: null,
    resolvedProfileHash: null,
    writerRunId: 'grandchild',
    lane: 'main',
  })
  cleanup.push(() => grandchild.close())
  await grandchild.fullVerified()
  for (const view of [child, grandchild]) {
    const entry = { ...inherited, viewIncarnation: view.contextIdentity!.incarnation }
    expect(view.contextRef('main', entry.ref)).toEqual(entry)
    expect((await readContextPrefix(storage, view.key, view.lastSeq)).ref('main', entry.ref)).toEqual(entry)
  }
  await log.append(summaryBatch(src, 'ticket:1', true), opts)
  const first = log.contextRef('main', 'r1.1.1')!
  expect(first).toMatchObject({
    origin,
    objectDigest: digest,
    spanSha: src.spanSha,
    byteBounds: [1, 7],
    issuance: { seq: 6 },
  })
  await log.append(summaryBatch(src, 'ticket:2', false), opts)
  expect((await readContextPrefix(storage, log.key, log.lastSeq)).ref('main', first.ref)).toEqual(first)
})

it('carries approved and retained receipt restrictions into physical summaries and their original references', async () => {
  const { storage, log } = await fixture()
  const approved = dep('approved', 4),
    retained = dep('retained', 3),
    quoted = dep('quoted', 5)
  const { result, span, retention, data } = retainedReceipt('source', [approved], [retained])
  const intro = ev(
    'assistant/message',
    { content: [{ type: 'text', text: 'intro' }], stopReason: 'end_turn' },
    { origin: 'model' },
  )
  await log.append([intro])
  const opts = {
    contextAuthority: createContextAppendAuthority(
      log,
      new Map([[result.id, { effectId: 'test', evidence: [span] }]]),
    ),
  }
  const invalid = {
    ...retention,
    data: { ...data, stamp: { ...data.stamp, deps: [dep('uncommitted', 100)] } },
  }
  await expect(
    log.append([invalid], { contextAuthority: createContextAppendAuthority(log) }),
  ).rejects.toMatchObject({ code: 'E_RELATION' })
  await expect(log.append([result, invalid], opts)).rejects.toMatchObject({ code: 'E_RELATION' })
  await log.append([result, retention], opts)
  const receiptSeq = log.contextToolRetention('main', result.id)!.origin.seq
  const answer = ev(
    'assistant/message',
    { content: [{ type: 'text', text: 'answer' }], stopReason: 'end_turn' },
    { origin: 'model' },
  )
  await log.append([answer])
  const answerSeq = log.lastSeq
  const prefix = await readContextPrefix(storage, log.key, answerSeq)
  expect(prefix.eventDependencies(prefix.physicalEvent(2)!.origin)).not.toContainEqual(retained)
  for (const [seq, role, text, range, batch] of [
    [receiptSeq, 'tool', 'source', [2, receiptSeq], 1],
    [answerSeq, 'assistant', 'answer', [answerSeq], 2],
  ] as const) {
    const { origin, digest } = prefix.physicalEvent(seq)!
    const source: SourceBlock = {
      id: 1,
      origin,
      objectDigest: digest,
      role,
      trust: 'trusted',
      purpose: role === 'tool' ? 'kernel-receipt' : 'derived',
      block: 0,
      bytes: [0, text.length],
      spanSha: sha256Hex(text),
      deps: [quoted, dep('quoted', 1)],
    }
    const physical = {
      origin: { session: log.key, incarnation: origin.incarnation, lane: 'main' },
      requiredSeq: seq,
    }
    expect(prefix.eventDependencies(origin)).toEqual(expect.arrayContaining([approved, retained]))
    expect(prefix.eventDependencies(origin)).not.toContainEqual(dep('uncommitted', 100))
    const rows = summaryBatch(source, `ticket:${batch}`, true, [...range], batch)
    await log.append(rows, { contextAuthority: createContextAppendAuthority(log) })
    const entry = log.contextRef('main', `r1.${batch}.1`)!
    expect(entry.deps).toEqual([approved, quoted, retained, physical])
    const replay = await readContextPrefix(storage, log.key, log.lastSeq)
    expect(replay.ref('main', entry.ref)).toEqual(entry)
    for (const offset of [2, 3]) {
      const summaryOrigin = replay.physicalEvent(log.lastSeq - offset)!.origin
      expect(replay.eventDependencies(summaryOrigin)).toEqual(
        expect.arrayContaining([approved, retained, quoted]),
      )
    }
  }
})

it('requires empty UTF-8 selections to start and end on original character boundaries', async () => {
  const { storage, log } = await fixture()
  const row = ev('user/message', { content: [{ type: 'text', text: '原a' }] })
  await log.append([row])
  const original = (await readContextPrefix(storage, log.key, 2)).physicalEvent(2)!
  const source: SourceBlock = {
    id: 1,
    role: 'user',
    trust: 'trusted',
    purpose: 'owner-task',
    origin: original.origin,
    objectDigest: original.digest,
    block: 0,
    bytes: [1, 1],
    spanSha: sha256Hex(''),
    deps: [],
  }
  const opts = { contextAuthority: createContextAppendAuthority(log) }
  await expect(log.append(summaryBatch(source, 'ticket:1', true), opts)).rejects.toMatchObject({
    code: 'E_RELATION',
  })
  let replaceSeq = 2
  for (const [index, at] of [0, 3, 4].entries()) {
    const batch = index + 1
    const ticket = `ticket:${batch}`
    await log.append(summaryBatch({ ...source, bytes: [at, at] }, ticket, true, [replaceSeq], batch), opts)
    replaceSeq = log.contextReplaceSeq(original.origin.incarnation, 'main', ticket)!
    const prefix = await readContextPrefix(storage, log.key, log.lastSeq)
    expect(prefix.ref('main', `r1.${batch}.1`)?.byteBounds).toEqual([at, at])
  }
})

it('matches verified archives to same-batch artifact slots alongside repeated inline evidence', async () => {
  const { log, storage } = await fixture()
  const text = 'x'.repeat(320)
  const { result, retention, data } = retainedReceipt(text, [])
  const spans = Array.from(text, (_, at) => ({
    block: 0,
    byteBounds: [at, at + 1] as const,
    spanSha: sha256Hex('x'),
    deps: [],
  }))
  const artifactIndex = spans.length
  const artifact = { objectSha: sha256Hex('x'), objectSize: 1, codec: 'utf8' as const, mime: 'text/plain' }
  const duplicateDep = dep('duplicate', 4)
  const retained = dep('retention-only', 6)
  const evidence = [
    ...spans,
    { ...spans[0]!, artifact },
    { ...spans[0]!, artifact },
    { ...spans[0]!, deps: [duplicateDep] },
  ]
  const opts = {
    contextAuthority: createContextAppendAuthority(
      log,
      new Map([[result.id, { effectId: 'archive', evidence }]]),
    ),
  }
  const refs = ev(
    'x/core/context-ref-batch',
    {
      batch: 1,
      sourceOffset: -1,
      sourceEventId: result.id,
      entries: [0, artifactIndex, artifactIndex + 1].map((source) => ({
        source,
        block: 0,
        byteBounds: [0, 1],
        spanSha: artifact.objectSha,
      })),
    },
    { origin: 'system' },
  )
  const record = (archive: string | null, sourceOffset: number) => ({
    ...retention,
    data: {
      ...data,
      sourceOffset,
      archiveState: 'verified',
      archiveEvidenceIndex: artifactIndex,
      stamp: {
        ...data.stamp,
        archive,
        deps: [duplicateDep, retained],
        evidence: spans.map((s) => ({ block: s.block, bytes: [...s.byteBounds], spanSha: s.spanSha })),
      },
    },
  })
  for (const archive of [null, 'r1.1.1', 'r1.1.3', 'r1.9.1']) {
    await expect(log.append([result, refs, record(archive, -2)], opts)).rejects.toMatchObject({
      code: 'E_RELATION',
    })
  }
  await expect(log.append([result, record('r1.1.2', -1)], opts)).rejects.toMatchObject({ code: 'E_RELATION' })
  const valid = record('r1.1.2', -2)
  for (const override of [
    { deps: [] },
    {
      evidence: [...valid.data.stamp.evidence, { block: 0, bytes: [319, 321], spanSha: artifact.objectSha }],
    },
  ]) {
    const invalid = { ...valid, data: { ...valid.data, stamp: { ...valid.data.stamp, ...override } } }
    await expect(log.append([result, refs, invalid], opts)).rejects.toMatchObject({ code: 'E_RELATION' })
  }
  await log.append([result, refs, valid], opts)
  const prefix = await readContextPrefix(storage, log.key, log.lastSeq)
  expect(prefix.contextToolRetention('main', result.id)).toMatchObject(record('r1.1.2', -2).data)
  const archive = prefix.ref('main', 'r1.1.2')!
  expect(prefix.eventDependencies(archive.origin)).toEqual(expect.arrayContaining([duplicateDep, retained]))
  expect(archive.deps).toEqual(prefix.eventDependencies(archive.origin))
  expect(log.contextRef('main', archive.ref)).toEqual(archive)
  expect(archive).toMatchObject({
    objectKind: 'artifact',
    objectDigest: artifact.objectSha,
  })
  // Simulate an older writer that persisted a correctly hashed but unresolved verified archive.
  const seq = log.lastSeq
  const [row] = await storage.scanIntegrity(log.key, { fromSeq: seq, toSeq: seq, limit: 1 })
  const event = { ...row!.event, data: record(null, -2).data }
  const { state } = prepareIntegrity(log.key, [event], {
    lastSeq: seq - 1,
    headDigest: row!.integrity!.previousDigest,
    legacyThroughSeq: 0,
  })
  const db = new DatabaseSync(storage.file)
  try {
    db.prepare('UPDATE events SET data=?, integrity_digest=? WHERE session_key=? AND seq=?').run(
      JSON.stringify(event.data),
      state.headDigest,
      log.key,
      seq,
    )
  } finally {
    db.close()
  }
  expect((await storage.contextV2.boundary(log.key, seq)).digest).toBe(state.headDigest)
  await expect(readContextPrefix(storage, log.key, seq)).rejects.toMatchObject({ code: 'E_LEDGER_INTEGRITY' })
})

it('refuses to issue a verified prefix when an intervening message differs from its committed digest', async () => {
  const { log, storage } = await fixture()
  await log.append(
    ['first', 'second'].map((text) => ev('user/message', { content: [{ type: 'text', text }] })),
  )
  const before = await storage.contextV2.boundary(log.key, 3)
  const db = new DatabaseSync(storage.file)
  try {
    db.prepare(
      "UPDATE events SET data = json_set(data, '$.content[0].text', 'changed') WHERE session_key=? AND seq=2",
    ).run(log.key)
  } finally {
    db.close()
  }
  expect(await storage.contextV2.boundary(log.key, 3)).toEqual(before)
  await expect(readContextPrefix(storage, log.key, 3)).rejects.toMatchObject({ code: 'E_LEDGER_INTEGRITY' })
})
