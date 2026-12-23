import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { search as kernelSearch } from '@agnes/lexical-search'
import { afterEach, describe, expect, it } from 'vitest'
import { formatCite, type KnowledgeStore, openKnowledgeStore, parseCite } from '../src/index.js'
import { visibleWhere } from '../src/visible.js'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const me = { principal: 'me' }
const text = { kind: 'text' } as const
const at = (value: string) => Date.parse(value)

function open(start = at('2026-01-01T00:00:00Z')) {
  const dir = mkdtempSync(join(tmpdir(), 'kb-search-'))
  dirs.push(dir)
  const file = join(dir, 'kb.db')
  const clock = { now: start }
  const store = openKnowledgeStore(file, () => clock.now)
  return { store, file, clock }
}

const brief = (store: KnowledgeStore, query: string, extra: { limit?: number; asOf?: number } = {}) =>
  store
    .search({ query, ...me, ...extra })
    .hits.map((h) => ({ uri: h.uri, kind: h.kind, newest: h.newest, newer: h.newerSources }))

describe('time order and the newest source', () => {
  it('orders by effective time and marks the latest source with a user passage', () => {
    const { store, clock } = open(at('2023-06-01T00:00:00Z'))
    const say = (uri: string, when: string, turns: { role: 'user' | 'assistant'; text: string }[]) =>
      store.ingest({ uri, turns, origin: text, effectiveAt: at(when), trust: 'trusted' }, { principal: null })
    say('s07', '2023-05-25T10:04:00Z', [
      { role: 'user', text: 'I keep my old sneakers under my bed for storage.' },
    ])
    say('s33', '2023-05-29T15:01:00Z', [
      { role: 'user', text: 'I am storing my old sneakers in a shoe rack now.' },
    ])
    say('s40', '2023-05-30T09:00:00Z', [
      { role: 'user', text: 'Any tips for the closet?' },
      { role: 'assistant', text: 'Old sneakers can go in clear boxes.' },
    ])
    clock.now = at('2023-06-02T00:00:00Z')
    const { hits } = store.search({ query: 'old sneakers', ...me })
    expect(hits.map((h) => [h.uri, h.role, h.newest, h.newerSources])).toEqual([
      ['s07', 'user', false, 1],
      ['s33', 'user', true, 0],
      ['s40', 'assistant', false, 0],
    ])
    expect(hits.map((h) => h.effectiveAt)).toEqual([
      '2023-05-25T10:04:00.000Z',
      '2023-05-29T15:01:00.000Z',
      '2023-05-30T09:00:00.000Z',
    ])
    expect(hits[0]?.cite).toBe('[kb:s07@v1#L2-2]')
    store.close()
  })

  it('marks nothing for a single source and keeps at most three passages per source unless uri names it', () => {
    const { store } = open()
    const paragraphs = Array.from({ length: 5 }, (_, i) => `Fact ${i}: the budget rose again.`).join('\n\n')
    store.ingest({ uri: 'facts', text: paragraphs, origin: text }, me)
    const hits = store.search({ query: 'budget', ...me }).hits
    expect(hits).toHaveLength(3)
    expect(hits.every((h) => !h.newest && h.newerSources === 0)).toBe(true)
    expect(store.search({ query: 'budget', uri: 'facts', ...me }).hits).toHaveLength(5)
    expect(store.search({ query: 'budget', uri: 'facts', limit: 4, ...me }).hits).toHaveLength(4)
    store.close()
  })

  it('puts newest on a trusted source even when an untrusted one is later, and labels untrusted passages', () => {
    const { store, clock } = open()
    store.ingest(
      {
        uri: 'docs/wifi.md',
        text: 'The guest network password rotates monthly.',
        origin: { kind: 'file', ref: 'docs/wifi.md' },
      },
      me,
    )
    clock.now += 60_000
    store.ingest(
      {
        uri: 'https://x.test/wifi',
        text: 'The guest network password never rotates.',
        origin: { kind: 'web', ref: 'https://x.test/wifi' },
      },
      me,
    )
    const hits = store.search({ query: 'guest network password', ...me }).hits
    expect(hits.map((h) => [h.uri, h.trust, h.newest, h.newerSources])).toEqual([
      ['docs/wifi.md', 'trusted', true, 0],
      ['https://x.test/wifi', 'untrusted', false, 0],
    ])
    store.close()
  })
})

describe('filtering before each channel limit', () => {
  it('finds the one visible hit among 1,200 invisible or superseded better matches in every channel', () => {
    const { store, file, clock } = open()
    const decoy = 'key rotation 密钥轮换 批 批 批'
    for (let i = 0; i < 600; i++)
      store.ingest({ uri: `other-${i}`, text: decoy, origin: text }, { principal: 'other' })
    for (let i = 0; i < 600; i++) {
      clock.now += 1
      store.ingest({ uri: 'old', text: i % 2 ? decoy : `${decoy}.`, origin: text }, me)
    }
    clock.now += 1
    store.ingest({ uri: 'old', text: 'nothing relevant any more', origin: text }, me)
    store.ingest(
      {
        uri: 'visible',
        text: 'Notes: the key rotation for staging follows the operations handbook; 密钥轮换按手册执行，需要审批 批',
        origin: text,
      },
      me,
    )
    for (const query of ['key rotation', '密钥轮换', '批']) {
      {
        using db = new DatabaseSync(file)
        const unfiltered = kernelSearch(db, query).slice(0, 200)
        expect(
          unfiltered.some((hit) => hit.text.startsWith('Notes:')),
          query,
        ).toBe(false)
      }
      expect(
        store.search({ query, ...me, limit: 60 }).hits.map((h) => h.uri),
        query,
      ).toEqual(['visible'])
    }
    store.close()
  }, 30_000) // 1,201 committed writes; each commit syncs the WAL.

  it('drops claims whose evidence version is no longer in effect, so they never crowd the current passage', () => {
    const { store, clock } = open()
    store.ingest({ uri: 'faq', text: 'The office opens at nine.', origin: text }, me)
    for (let i = 0; i < 201; i++)
      store.addClaim(
        {
          subject: 'office hours',
          text: 'office opens office opens',
          origin: 'source',
          cite: '[kb:faq@v1#L1-1]',
          quote: 'nine',
        },
        me,
      )
    clock.now += 1000
    store.ingest(
      {
        uri: 'faq',
        text: 'The office opens at ten, on weekdays, unless the building is closed.',
        origin: text,
      },
      me,
    )
    expect(brief(store, 'office opens', { limit: 60 })).toEqual([
      { uri: 'faq', kind: 'passage', newest: false, newer: 0 },
    ])
    store.close()
  })

  it('uses the kb_versions primary key in the visibility predicate', () => {
    const { store, file } = open()
    store.ingest({ uri: 'a', text: 'alpha', origin: text }, me)
    store.close()
    using db = new DatabaseSync(file)
    const where = visibleWhere('me', Date.now())
    expect(where.params).toEqual([
      'me',
      ...Array(4).fill(where.params[1]),
      'me',
      'me',
      ...Array(4).fill(where.params[1]),
    ])
    const plan = db
      .prepare(`EXPLAIN QUERY PLAN SELECT c.id FROM chunks c WHERE ${where.sql}`)
      .all(...where.params)
    expect(plan.map((row) => String(row.detail))).toEqual(
      expect.arrayContaining([expect.stringMatching(/^SEARCH v USING INTEGER PRIMARY KEY \(rowid=\?\)/)]),
    )
  })
})

describe('conflicts', () => {
  it('keeps a conflict group whole even with limit 1', () => {
    const { store } = open()
    store.ingest({ uri: 'policy-a', text: 'Returns accepted for 30 days.', origin: text }, me)
    store.ingest({ uri: 'policy-b', text: 'Returns accepted for 14 days.', origin: text }, me)
    const add = (uri: string, days: string, subject = 'Refund window') =>
      store.addClaim(
        {
          subject,
          text: `refund window is ${days} days`,
          origin: 'source',
          cite: `[kb:${uri}@v1#L1-1]`,
          quote: days,
        },
        me,
      )
    add('policy-a', '30')
    add('policy-b', '14')
    store.ingest({ uri: 'copy', text: 'Returns accepted for 30 days.', origin: text }, me)
    store.ingest({ uri: 'other-subject', text: 'Returns accepted for 90 days.', origin: text }, me)
    add('copy', '30')
    add('other-subject', '90', 'Exchange window')
    const { hits } = store.search({ query: 'refund window', ...me, limit: 1 })
    expect(hits.map((h) => [h.kind, h.cite, h.rank, h.claims[0]?.conflict])).toEqual([
      ['claim', '[kb:policy-a@v1#L1-1]', 1, 'refund window'],
      ['claim', '[kb:policy-b@v1#L1-1]', 2, 'refund window'],
    ])
    store.close()
  })
})

describe('cite markers', () => {
  it('round-trips passages, whole versions and uris that contain @v', () => {
    for (const parts of [
      { uri: 'docs/a.md', seq: 3, lineStart: 4, lineEnd: 9 },
      { uri: 'guest-wifi', seq: 2 },
      { uri: 'notes@v2/b', seq: 12, lineStart: 1, lineEnd: 1 },
      { uri: 'file:资料/说明.md', seq: 1 },
    ]) {
      const cite = formatCite(parts)
      expect(parseCite(cite)).toEqual(parts)
      expect(parseCite(cite.slice(1, -1))).toEqual(parts)
    }
    expect(formatCite({ uri: 'guest-wifi', seq: 2 })).toBe('[kb:guest-wifi@v2]')
    expect(parseCite('[kb:guest-wifi@v2#L11]')).toEqual({
      uri: 'guest-wifi',
      seq: 2,
      lineStart: 11,
      lineEnd: 11,
    })
    for (const bad of ['[kb:x]', 'x@v0', '[kb:x@v1#L3-2]', '[x@v1]', '[kb:x@v1', 'x@vone'])
      expect(parseCite(bad), bad).toBeUndefined()
  })
})
