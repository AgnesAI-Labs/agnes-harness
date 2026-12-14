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

const alice = { principal: 'alice' }
const bob = { principal: 'bob' }
const shared = { principal: null }
const text = { kind: 'text' } as const

function open() {
  const dir = mkdtempSync(join(tmpdir(), 'kb-principal-'))
  dirs.push(dir)
  const file = join(dir, 'kb.db')
  let now = Date.UTC(2026, 0, 1)
  const store = openKnowledgeStore(file, () => (now += 1000))
  return { store, file }
}

const claim = (uri: string): NewClaim => ({
  subject: 'deploy day',
  text: 'Deploys happen on Tuesday',
  origin: 'source',
  cite: `[kb:${uri}@v1#L1-1]`,
  quote: 'Tuesday',
})

function snapshot(file: string) {
  using db = new DatabaseSync(file)
  return ['kb_sources', 'kb_versions', 'kb_claims'].map((table) =>
    db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all(),
  )
}

const expectCode = (run: () => unknown, code: string) =>
  expect(run).toThrow(expect.objectContaining({ code }))

describe('principals', () => {
  it('keeps same-named sources of two principals apart', () => {
    const { store, file } = open()
    store.ingest({ uri: 'plan', text: 'Deploys on Tuesday', origin: text }, alice)
    expect(store.ingest({ uri: 'plan', text: 'Deploys on Friday', origin: text }, bob)).toMatchObject({
      seq: 1,
      created: true,
    })
    store.ingest({ uri: 'plan', deleted: true, origin: text }, bob)
    expect(store.read({ uri: 'plan', ...alice })).toMatchObject({
      sourceStatus: 'current',
      lines: [{ text: 'Deploys on Tuesday' }],
    })
    expect(store.read({ uri: 'plan', ...bob })).toMatchObject({ sourceStatus: 'deleted' })
    using db = new DatabaseSync(file)
    expect(db.prepare('SELECT uri, principal FROM kb_sources ORDER BY id').all()).toEqual([
      { uri: 'plan', principal: 'alice' },
      { uri: 'plan', principal: 'bob' },
    ])
    store.close()
  })

  it("refuses another principal's claims as not found and leaves the file unchanged", () => {
    const { store, file } = open()
    store.ingest({ uri: 'plan', text: 'Deploys on Tuesday', origin: text }, alice)
    const { id } = store.addClaim(claim('plan'), alice)
    const before = snapshot(file)
    expectCode(() => store.correct({ id, reason: 'x', replacement: claim('plan') }, bob), 'KB_NOT_FOUND')
    expectCode(() => store.retract({ id, reason: 'x' }, bob), 'KB_NOT_FOUND')
    expectCode(() => store.addClaim(claim('plan'), bob), 'KB_NOT_FOUND')
    expectCode(() => store.ingest({ uri: 'plan', deleted: true, origin: text }, bob), 'KB_NOT_FOUND')
    expect(snapshot(file)).toEqual(before)
    store.close()
  })

  it('keeps shared rows read-only for tools', () => {
    const { store, file } = open()
    store.ingest({ uri: 'handbook', text: 'Deploys on Tuesday', origin: text, trust: 'trusted' }, shared)
    const { id } = store.addClaim(claim('handbook'), shared)
    const before = snapshot(file)
    expectCode(
      () => store.ingest({ uri: 'handbook', text: 'Deploys on Monday', origin: text }, alice),
      'KB_READ_ONLY',
    )
    expectCode(() => store.ingest({ uri: 'handbook', deleted: true, origin: text }, alice), 'KB_READ_ONLY')
    expectCode(
      () => store.correct({ id, reason: 'x', replacement: claim('handbook') }, alice),
      'KB_READ_ONLY',
    )
    expectCode(() => store.retract({ id, reason: 'x' }, alice), 'KB_READ_ONLY')
    expect(snapshot(file)).toEqual(before)
    expect(
      store.addClaim({ ...claim('handbook'), text: 'Alice notes Tuesday deploys' }, alice).id,
    ).toBeGreaterThan(id)
    store.close()
  })

  it("never lets one uri name both a shared source and a principal's own source", () => {
    const { store, file } = open()
    store.ingest({ uri: 'plan', text: 'Deploys on Tuesday', origin: text }, alice)
    store.ingest({ uri: 'gone', text: 'temporary', origin: text }, bob)
    store.ingest({ uri: 'gone', deleted: true, origin: text }, bob)
    store.ingest({ uri: 'handbook', text: 'Deploys on Tuesday', origin: text }, shared)
    const before = snapshot(file)
    expectCode(
      () => store.ingest({ uri: 'plan', text: 'Deploys on Monday', origin: text }, shared),
      'KB_CONFLICT',
    )
    expectCode(() => store.ingest({ uri: 'gone', text: 'back', origin: text }, shared), 'KB_CONFLICT')
    expectCode(
      () => store.ingest({ uri: 'handbook', text: 'Deploys on Monday', origin: text }, alice),
      'KB_READ_ONLY',
    )
    expect(snapshot(file)).toEqual(before)
    expect(store.ingest({ uri: 'plan', text: 'Deploys on Friday', origin: text }, alice)).toMatchObject({
      seq: 2,
      created: true,
    })
    expect(store.ingest({ uri: 'handbook', text: 'Deploys on Friday', origin: text }, shared)).toMatchObject({
      seq: 2,
      created: true,
    })
    store.close()
  })

  it('refuses an empty principal as a writer and writes nothing', () => {
    const { store, file } = open()
    store.ingest({ uri: 'plan', text: 'Deploys on Tuesday', origin: text }, alice)
    const { id } = store.addClaim(claim('plan'), alice)
    const before = snapshot(file)
    const none = { principal: '' }
    expectCode(() => store.ingest({ uri: 'new', text: 'body', origin: text }, none), 'KB_NO_PRINCIPAL')
    expectCode(() => store.ingest({ uri: 'plan', deleted: true, origin: text }, none), 'KB_NO_PRINCIPAL')
    expectCode(() => store.addClaim(claim('plan'), none), 'KB_NO_PRINCIPAL')
    expectCode(() => store.correct({ id, reason: 'x', replacement: claim('plan') }, none), 'KB_NO_PRINCIPAL')
    expectCode(() => store.retract({ id, reason: 'x' }, none), 'KB_NO_PRINCIPAL')
    expect(snapshot(file)).toEqual(before)
    store.close()
  })

  it("never shows one principal's rows to another in read or catalog; an empty reader sees shared rows only", () => {
    const { store } = open()
    store.ingest({ uri: 'mine', text: 'Deploys on Tuesday', origin: { kind: 'file', ref: 'mine.md' } }, alice)
    store.addClaim(claim('mine'), alice)
    store.ingest({ uri: 'gone', text: 'temporary', origin: text }, alice)
    store.ingest({ uri: 'gone', deleted: true, origin: text }, alice)
    store.ingest(
      { uri: 'handbook', title: 'Handbook', text: 'Deploys on Tuesday', origin: text, trust: 'trusted' },
      shared,
    )
    expect(() => store.read({ uri: 'mine', ...bob })).toThrow(
      expect.objectContaining({ code: 'KB_NOT_FOUND' }),
    )
    expect(store.catalog(bob)).toEqual({
      records: 1,
      current: [
        { uri: 'handbook', title: 'Handbook', seq: 1, effectiveAt: expect.any(Number), trust: 'trusted' },
      ],
    })
    expect(store.catalog({ principal: '' })).toEqual(store.catalog(bob))
    const mine = store.catalog(alice)
    expect(mine.records).toBe(4)
    expect(mine.current.map((c) => c.uri)).toEqual(['handbook', 'mine'])
    expect(store.read({ uri: 'mine', lineStart: 1, lineEnd: 1, ...alice }).claims).toHaveLength(1)
    store.ingest({ uri: 'notes', text: 'Deploys on Tuesday', origin: text }, bob)
    store.addClaim(claim('notes'), bob)
    expect(store.read({ uri: 'mine', ...alice }).claims.map((c) => c.subject)).toEqual(['deploy day'])
    store.close()
  })
})

describe('principals in search', () => {
  it("never returns another principal's passages, claims, conflict sides or deletion notices", () => {
    const { store } = open()
    store.ingest({ uri: 'plan', text: 'Deploys on Tuesday', origin: text }, alice)
    store.addClaim(claim('plan'), alice)
    store.ingest({ uri: 'gone', text: 'Deploys froze in May', origin: text }, alice)
    store.ingest({ uri: 'gone', deleted: true, origin: text }, alice)
    store.ingest({ uri: 'notes', text: 'Deploys on Thursday', origin: text }, bob)
    store.addClaim({ ...claim('notes'), text: 'Deploys happen on Thursday', quote: 'Thursday' }, bob)
    const seen = store.search({ query: 'deploys', ...bob })
    expect(seen.sources).toBe(1)
    expect(seen.hits.map((h) => `${h.kind} ${h.uri}`).sort()).toEqual(['claim notes', 'passage notes'])
    expect(seen.hits.flatMap((h) => h.claims).every((c) => c.conflict === undefined)).toBe(true)
    expect(store.search({ query: 'deploys', principal: '' })).toEqual({ hits: [], sources: 0 })
    expect(
      store
        .search({ query: 'deploys', ...alice })
        .hits.map((h) => h.kind)
        .sort(),
    ).toEqual(['claim', 'deleted', 'passage'])
    store.close()
  })
})
