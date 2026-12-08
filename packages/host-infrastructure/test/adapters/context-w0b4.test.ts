import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { defaultIds, SessionLogImpl } from '@agnes/core'
import { createContextAppendAuthority, readContextPrefix } from '@agnes/core-ledger'
import { sha256Hex } from '@agnes/protocol'
import type { ContextSummaryData, SourceBlock } from '@agnes/protocol/gen/context-pipeline'
import { afterEach, expect, it } from 'vitest'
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
it('publishes only same-commit approved retention during cold verification and resolves it by physical receipt', async () => {
  const f = await fixture()
  await f.log.close()
  const log = await f.open()
  const result = ev('tool/result', {
    toolUseId: 'use',
    content: [{ type: 'text', text: 'ok' }],
    isError: false,
    authz: { decisionId: 'ok' },
    enforcement: { level: 'full', scope: [] },
  })
  const deps = [{ origin: { session: 'source', incarnation: 'first', lane: 'main' }, requiredSeq: 3 }]
  const span = { block: 0, byteBounds: [0, 2] as const, spanSha: sha256Hex('ok'), deps }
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
      deps,
      evidence: [{ block: 0, bytes: [0, 2], spanSha: span.spanSha }],
    },
  }
  const retention = ev('x/core/tool-retention', data, { origin: 'system', ignorable: true })
  const ref = ev(
    'x/core/context-ref-batch',
    {
      batch: 1,
      sourceEventId: result.id,
      sourceOffset: -2,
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
  await log.append([result, retention, ref], opts)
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
  expect(prefix.eventDependencies(record.origin)).toEqual(expect.arrayContaining(deps))
  expect(prefix.eventDependencies({ ...record.origin, incarnation: 'other' })).toBeUndefined()
  await log.append([result])
  expect(log.contextToolRetention('main', result.id)).toBeUndefined()
  expect(log.contextToolRetention('main', result.id, 2)).toEqual(record)
  expect(log.contextToolRetention('main', result.id, 5)).toBeUndefined()
  const next = { ...result, id: defaultIds().ulid() }
  const { sourceOffset: _offset, ...draft } = data
  const nextRetention = ev(
    'x/core/tool-retention',
    { ...draft, sourceEventId: next.id },
    { origin: 'system', ignorable: true },
  )
  await log.append([next, nextRetention], {
    contextAuthority: createContextAppendAuthority(
      log,
      new Map([[next.id, { effectId: 'next', evidence: [span] }]]),
    ),
  })
  expect(log.contextToolRetention('main', next.id)?.sourceOffset).toBe(-1)
  expect((await f.storage.contextV2.boundary(log.key, 7)).origin?.eventId).toBe(nextRetention.id)
  await log.close()
  const db = new DatabaseSync(f.storage.file)
  try {
    db.prepare('DELETE FROM ledger_context_rows_v2 WHERE session_key=? AND seq IN (3,6)').run(log.key)
  } finally {
    db.close()
  }
  await expect(f.storage.contextV2.boundary(log.key, 7)).rejects.toMatchObject({ code: 'E_LEDGER_INTEGRITY' })
  await expect(readContextPrefix(f.storage, log.key, 5)).rejects.toMatchObject({ code: 'E_LEDGER_INTEGRITY' })
})

function summaryBatch(source: SourceBlock, ticket: string, issue: boolean) {
  const replace = ev(
    'assistant/message',
    { content: [{ type: 'text', text: 'rewrite' }], stopReason: 'end_turn' },
    { origin: 'model', surfaceOp: { op: 'replace', start: 2, end: 2 }, sourceEventSeqs: [2] },
  )
  const summary: ContextSummaryData['summary'] = {
    schema: 'agh.summary/1',
    language: 'en',
    rendererVersion: '1',
    sourceBlocks: [source],
    coreQuotes: [],
    effects: [],
    modelBlock: { text: 'rewrite [1]', markers: [1], deps: [] },
    refTable: [{ source: 1, provisionalId: 1, ref: 'r1.1.1' }],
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
              batch: 1,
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
    deps: [],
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
  expect(child.contextRef('main', 'r1.1.1')).toMatchObject({ origin, issuance: { session: 'fork' } })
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
