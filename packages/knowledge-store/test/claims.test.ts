import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { type NewClaim, openKnowledgeStore } from '../src/index.js'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const me = { principal: 'alice' }
const text = { kind: 'text' } as const

function open() {
  const dir = mkdtempSync(join(tmpdir(), 'kb-claims-'))
  dirs.push(dir)
  const file = join(dir, 'kb.db')
  const clock = { now: Date.UTC(2026, 2, 1) }
  const store = openKnowledgeStore(file, () => (clock.now += 1000))
  store.ingest(
    {
      uri: 'policy',
      title: 'Refund policy',
      text: 'Refunds within 30 days.\nShipping is free.\nRefunds need a receipt.',
      origin: text,
    },
    me,
  )
  return { store, file, clock }
}

const claim = (over: Partial<NewClaim> = {}): NewClaim => ({
  subject: 'Refund window',
  text: 'Refunds are accepted within 30 days',
  origin: 'source',
  cite: '[kb:policy@v1#L1-1]',
  quote: '30 days',
  ...over,
})

function rows(file: string, sql: string) {
  using db = new DatabaseSync(file)
  return db.prepare(sql).all() as Record<string, unknown>[]
}

const expectCode = (run: () => unknown, code: string) =>
  expect(run).toThrow(expect.objectContaining({ code }))

describe('claim writes', () => {
  it('checks evidence: missing, repeated, stale and invisible quotes', () => {
    const { store } = open()
    expectCode(() => store.addClaim(claim({ quote: '60 days' }), me), 'KB_EVIDENCE_NOT_FOUND')
    expectCode(
      () => store.addClaim(claim({ cite: '[kb:policy@v1#L1-3]', quote: 'Refunds' }), me),
      'KB_EVIDENCE_AMBIGUOUS',
    )
    expectCode(() => store.addClaim(claim({ cite: '[kb:policy@v1#L1-9]' }), me), 'KB_NOT_FOUND')
    expectCode(() => store.addClaim(claim({ cite: '[kb:policy@v7#L1-1]' }), me), 'KB_NOT_FOUND')
    expectCode(() => store.addClaim(claim({ cite: 'not a cite' }), me), 'KB_NOT_FOUND')
    expectCode(() => store.addClaim(claim(), { principal: 'bob' }), 'KB_NOT_FOUND')
    store.ingest({ uri: 'policy', text: 'Refunds within 14 days.', origin: text }, me)
    expectCode(() => store.addClaim(claim(), me), 'KB_EVIDENCE_STALE')
    store.close()
  })

  it('stores the quote line range, the NFKC lower-case subject and the writer', () => {
    const { store, file } = open()
    const { id } = store.addClaim(
      claim({ subject: ' ＲＥＦＵＮＤ Window ', cite: '[kb:policy@v1]', quote: 'receipt' }),
      me,
    )
    expect(rows(file, 'SELECT * FROM kb_claims')).toEqual([
      expect.objectContaining({
        id,
        subject: 'refund window',
        line_start: 3,
        line_end: 3,
        quote: 'receipt',
        status: 'current',
        valid_to: null,
        principal: 'alice',
      }),
    ])
    store.close()
  })

  it('corrects only a current claim and leaves exactly one current claim for the subject', () => {
    const { store, file } = open()
    const first = store.addClaim(claim(), me)
    const second = store.correct(
      { id: first.id, reason: 'misread', replacement: claim({ text: 'Refunds within thirty days' }) },
      me,
    )
    const all = rows(file, 'SELECT id, status, replaced_by, reason, valid_to FROM kb_claims ORDER BY id')
    expect(all).toEqual([
      {
        id: first.id,
        status: 'corrected',
        replaced_by: second.id,
        reason: 'misread',
        valid_to: expect.any(Number),
      },
      { id: second.id, status: 'current', replaced_by: null, reason: null, valid_to: null },
    ])
    expect(
      rows(
        file,
        "SELECT count(*) AS n FROM kb_claims WHERE subject = 'refund window' AND status = 'current'",
      )[0]?.n,
    ).toBe(1)
    expectCode(
      () => store.correct({ id: first.id, reason: 'again', replacement: claim() }, me),
      'KB_CONFLICT',
    )
    store.close()
  })

  it('lets only one of two connections correct the same claim', () => {
    const { store, file } = open()
    const { id } = store.addClaim(claim(), me)
    const other = openKnowledgeStore(file)
    store.correct({ id, reason: 'first', replacement: claim({ text: 'one' }) }, me)
    expectCode(
      () => other.correct({ id, reason: 'second', replacement: claim({ text: 'two' }) }, me),
      'KB_CONFLICT',
    )
    expect(rows(file, "SELECT text FROM kb_claims WHERE status = 'current'")).toEqual([{ text: 'one' }])
    other.close()
    store.close()
  })

  it('retracts once and refuses to add the retracted claim again', () => {
    const { store } = open()
    const { id } = store.addClaim(claim(), me)
    store.retract({ id, reason: 'wrong range' }, me)
    expectCode(() => store.retract({ id, reason: 'again' }, me), 'KB_CONFLICT')
    expectCode(() => store.addClaim(claim(), me), 'KB_RETRACTED')
    expect(store.addClaim(claim({ text: 'A different statement' }), me).id).toBeGreaterThan(id)
    store.close()
  })
})

describe('claims in search', () => {
  const search = (store: ReturnType<typeof open>['store'], query: string, asOf?: number) =>
    store.search({ query, ...me, ...(asOf === undefined ? {} : { asOf }) }).hits

  it('lists a retracted claim under its passage with the reason, never alone (before and after the retraction)', () => {
    const { store } = open()
    const { id } = store.addClaim(claim({ text: 'Refunds are accepted within thirty days' }), me)
    const before = search(store, 'accepted thirty days')
    expect(before.map((h) => h.kind)).toContain('claim')
    store.retract({ id, reason: 'policy changed' }, me)
    const after = search(store, 'accepted thirty days')
    expect(after.some((h) => h.kind === 'claim')).toBe(false)
    const listed = search(store, 'refunds receipt').flatMap((h) => h.claims)
    expect(listed).toEqual([
      expect.objectContaining({
        id,
        status: 'retracted',
        citable: false,
        reason: 'retracted',
        note: 'policy changed',
      }),
    ])
    const retractedAt = Date.parse(listed[0]?.changedAt ?? '')
    const earlier = search(store, 'accepted thirty days', retractedAt - 1)
    expect(earlier.find((h) => h.kind === 'claim')?.claims[0]).toMatchObject({
      id,
      status: 'current',
      citable: true,
    })
    store.close()
  })

  it('makes claims on a superseded version uncitable', () => {
    const { store } = open()
    const { id } = store.addClaim(claim(), me)
    store.ingest({ uri: 'policy', text: 'Refunds within 14 days.', origin: text }, me)
    expect(store.read({ uri: 'policy', seq: 1, ...me }).claims).toEqual([
      expect.objectContaining({ id, status: 'current', citable: false, reason: 'source_superseded' }),
    ])
    expect(search(store, 'accepted within days').some((h) => h.kind === 'claim')).toBe(false)
    store.ingest({ uri: 'policy', deleted: true, origin: text }, me)
    expect(store.read({ uri: 'policy', seq: 1, ...me }).claims[0]).toMatchObject({ reason: 'source_deleted' })
    store.close()
  })

  it('returns the replacement with correctedFrom and never the corrected claim', () => {
    const { store } = open()
    const old = store.addClaim(claim({ text: 'refund window thirty days' }), me)
    const next = store.correct(
      {
        id: old.id,
        reason: 'calendar days',
        replacement: claim({ text: 'refund window thirty calendar days' }),
      },
      me,
    )
    const hits = search(store, 'refund window')
    const claims = hits.filter((h) => h.kind === 'claim')
    expect(claims.map((h) => h.claims[0]?.id)).toEqual([next.id])
    expect(claims[0]?.claims[0]).toMatchObject({ correctedFrom: old.id, citable: true })
    expect(hits.flatMap((h) => (h.kind === 'passage' ? h.claims : [])).map((c) => [c.id, c.status])).toEqual([
      [old.id, 'corrected'],
      [next.id, 'current'],
    ])
    store.close()
  })

  it('reports conflicts only across sources and only among the caller’s visible claims', () => {
    const { store, clock } = open()
    const statement = 'refund window is 30 days'
    const original = store.addClaim(claim({ text: statement }), me)
    const receipt = store.addClaim(
      claim({ text: 'refund window needs a receipt', cite: '[kb:policy@v1#L3-3]', quote: 'receipt' }),
      me,
    )
    store.ingest(
      {
        uri: 'handbook',
        text: 'Refunds within 30 days.\nExceptions allow 60 days.',
        origin: text,
        trust: 'trusted',
      },
      { principal: null },
    )
    const exception = claim({
      text: 'refund window is 60 days',
      cite: '[kb:handbook@v1#L2-2]',
      quote: '60 days',
    })
    store.addClaim(exception, { principal: 'bob' })
    const mine = search(store, 'refund window').filter((h) => h.kind === 'claim')
    expect(mine).toHaveLength(2)
    expect(mine.every((h) => h.claims[0]?.conflict === undefined)).toBe(true)
    store.addClaim(claim({ text: statement, cite: '[kb:handbook@v1#L1-1]' }), me)
    const byPolicy = (asOf?: number) =>
      store
        .search({ query: 'refund window', uri: 'policy', ...me, ...(asOf === undefined ? {} : { asOf }) })
        .hits.filter((hit) => hit.kind === 'claim')
        .map((hit) => [hit.claims[0]?.id, hit.claims[0]?.conflict])
    const overlap = (line: number) =>
      store
        .read({ uri: 'policy', lineStart: line, lineEnd: line, ...me })
        .claims.map((c) => [c.id, c.conflict])

    const withoutException = [
      [original.id, undefined],
      [receipt.id, 'refund window'],
    ]
    expect(byPolicy()).toEqual(withoutException)
    expect(overlap(1)).toEqual([[original.id, undefined]])
    expect(overlap(3)).toEqual([[receipt.id, 'refund window']])

    const different = store.addClaim(exception, me)
    const conflicted = search(store, 'refund window').filter((h) => h.kind === 'claim')
    expect(conflicted.map((h) => [h.uri, h.claims[0]?.conflict])).toEqual([
      ['policy', 'refund window'],
      ['policy', 'refund window'],
      ['handbook', 'refund window'],
      ['handbook', 'refund window'],
    ])
    const beforeRetraction = clock.now
    store.retract({ id: different.id, reason: 'exception withdrawn' }, me)
    expect(byPolicy(beforeRetraction)).toEqual([
      [original.id, 'refund window'],
      [receipt.id, 'refund window'],
    ])
    expect(byPolicy()).toEqual(withoutException)
    const beforeDeletion = clock.now
    store.ingest({ uri: 'handbook', deleted: true, origin: text }, { principal: null })
    expect(byPolicy(beforeDeletion)).toEqual(withoutException)
    expect(byPolicy()).toEqual([
      [original.id, undefined],
      [receipt.id, undefined],
    ])
    store.close()
  })
})
