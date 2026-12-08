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
