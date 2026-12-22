import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openKnowledgeStore } from '../src/index.js'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const me = { principal: 'alice' }
const bob = { principal: 'bob' }
const shared = { principal: null }
const text = { kind: 'text' } as const
const day = (d: string) => Date.parse(`${d}T00:00:00Z`)

function open(start = day('2026-03-01')) {
  const dir = mkdtempSync(join(tmpdir(), 'kb-versions-'))
  dirs.push(dir)
  const clock = { now: start }
  const store = openKnowledgeStore(join(dir, 'kb.db'), () => clock.now)
  return { store, clock }
}

const expectCode = (run: () => unknown, code: string, message?: string) =>
  expect(run).toThrow(expect.objectContaining({ code, ...(message ? { message } : {}) }))

describe('read', () => {
  it('reports a deleted source with no lines and the last content version', () => {
    const { store, clock } = open()
    store.ingest(
      { uri: 'guest-wifi', title: 'Guest Wi-Fi', text: 'password rotates monthly', origin: text },
      me,
    )
    clock.now = day('2026-09-01')
    store.ingest({ uri: 'guest-wifi', deleted: true, origin: text }, me)
    const read = store.read({ uri: 'guest-wifi', ...me })
    expect(read).toMatchObject({
      cite: '[kb:guest-wifi@v2]',
      seq: 2,
      sourceStatus: 'deleted',
      lines: [],
      deleted: { at: '2026-09-01T00:00:00.000Z', lastSeq: 1 },
      truncated: false,
    })
    expect(store.read({ uri: 'guest-wifi', seq: 1, ...me })).toMatchObject({
      sourceStatus: 'deleted',
      lines: [{ from: 1, to: 1, role: 'source', text: 'password rotates monthly' }],
    })
    store.close()
  })

  it('returns an explicit old version with its status now', () => {
    const { store, clock } = open()
    store.ingest({ uri: 'doc', text: 'version one', origin: text }, me)
    clock.now = day('2026-06-01')
    store.ingest({ uri: 'doc', text: 'version two', origin: text }, me)
    expect(store.read({ uri: 'doc', seq: 1, ...me })).toMatchObject({
      seq: 1,
      sourceStatus: 'superseded',
      effectiveAt: '2026-03-01T00:00:00.000Z',
      validTo: '2026-06-01T00:00:00.000Z',
      lines: [{ text: 'version one' }],
    })
    expect(store.read({ uri: 'doc', ...me })).toMatchObject({
      seq: 2,
      sourceStatus: 'current',
      lines: [{ text: 'version two' }],
    })
    store.close()
  })

  it('reads a cite with roles per range and checks a quote', () => {
    const { store } = open()
    store.ingest(
      {
        uri: 'chat',
        turns: [
          { role: 'user', text: 'How much is the bus?' },
          { role: 'assistant', text: 'About 3,200 yen.\nIt runs hourly.' },
        ],
        origin: text,
      },
      me,
    )
    const read = store.read({ cite: '[kb:chat@v1#L2-6]', quote: '3,200 yen', ...me })
    expect(read.lines).toEqual([
      { from: 2, to: 2, role: 'user', text: 'How much is the bus?' },
      { from: 4, to: 6, role: 'assistant', text: '[assistant]\nAbout 3,200 yen.\nIt runs hourly.' },
    ])
    expect(read).toMatchObject({ quoteFound: true, cite: '[kb:chat@v1#L2-6]' })
    expect(store.read({ cite: 'kb:chat@v1#L2-2', quote: '3,200 yen', ...me }).quoteFound).toBe(false)
    expect(store.read({ cite: '[kb:chat@v1#L2-2]', ...me })).not.toHaveProperty('quoteFound')
    store.close()
  })

  it('starts a read with a quote and no line range a few lines before its first occurrence', () => {
    const { store } = open()
    const lines = Array.from({ length: 5000 }, (_, i) => `${i}. Fact number ${i}.`)
    store.ingest({ uri: 'facts', text: [...lines, lines[2000]].join('\n'), origin: text }, me)
    const read = store.read({ uri: 'facts', quote: 'Fact number 2000.', ...me })
    expect(read).toMatchObject({ quoteFound: true, truncated: true })
    expect(read.lines[0]?.from).toBe(1998)
    expect(read.lines[0]?.text.split('\n').slice(0, 4)).toEqual(lines.slice(1997, 2001))
    expect(read.cite).toMatch(/^\[kb:facts@v1#L1998-\d+\]$/)
    expect(store.read({ cite: '[kb:facts@v1]', quote: '1. Fact number 1.', ...me }).lines[0]?.from).toBe(1)
    expect(
      store.read({ uri: 'facts', quote: 'Fact number 2000.', lineStart: 1, lineEnd: 2, ...me }),
    ).toMatchObject({ quoteFound: false, cite: '[kb:facts@v1#L1-2]', lines: [{ from: 1, to: 2 }] })
    expect(store.read({ uri: 'facts', quote: 'Fact number 9999.', ...me })).toMatchObject({
      cite: '[kb:facts@v1]',
      quoteFound: false,
      lines: [],
      claims: [],
      truncated: false,
    })
    store.close()
  })

  it('answers KB_NOT_FOUND for an unknown uri, version or line', () => {
    const { store } = open()
    store.ingest({ uri: 'doc', text: 'one\ntwo', origin: text }, me)
    expectCode(
      () => store.read({ cite: '[kb:nope@v1]', ...me }),
      'KB_NOT_FOUND',
      'No such record: [kb:nope@v1].',
    )
    expectCode(
      () => store.read({ cite: '[kb:doc@v2]', ...me }),
      'KB_NOT_FOUND',
      'No such record: [kb:doc@v2].',
    )
    expectCode(
      () => store.read({ cite: '[kb:doc@v1#L2-3]', ...me }),
      'KB_NOT_FOUND',
      'No such record: [kb:doc@v1#L2-3].',
    )
    expectCode(
      () => store.read({ uri: 'doc', seq: 1, lineStart: 3, ...me }),
      'KB_NOT_FOUND',
      'No such record: [kb:doc@v1#L3-3].',
    )
    expectCode(() => store.read({ uri: 'missing', ...me }), 'KB_NOT_FOUND', 'No such record: [kb:missing].')
    store.close()
  })

  it('lists a retracted claim whose quote overlaps the read lines, with its reason', () => {
    const { store, clock } = open()
    store.ingest({ uri: 'advisory', text: 'Affected: 3.2 and below.\nFixed in 3.3.', origin: text }, me)
    clock.now += 1000
    const { id } = store.addClaim(
      {
        subject: 'affected versions',
        text: 'Versions up to 3.2 are affected',
        origin: 'source',
        cite: '[kb:advisory@v1#L1-1]',
        quote: '3.2 and below',
      },
      me,
    )
    clock.now = day('2026-05-06')
    store.retract({ id, reason: 'range was misjudged' }, me)
    expect(store.read({ uri: 'advisory', lineStart: 1, lineEnd: 1, ...me }).claims).toEqual([
      expect.objectContaining({
        id,
        status: 'retracted',
        citable: false,
        reason: 'retracted',
        note: 'range was misjudged',
        changedAt: '2026-05-06T00:00:00.000Z',
      }),
    ])
    expect(store.read({ uri: 'advisory', lineStart: 2, lineEnd: 2, ...me }).claims).toEqual([])
    store.close()
  })

  it('cuts the result at 16 KiB of lines', () => {
    const { store } = open()
    const lines = Array.from({ length: 400 }, (_, i) => `line ${i} ${'x'.repeat(60)}`)
    store.ingest({ uri: 'long', text: lines.join('\n'), origin: text }, me)
    const read = store.read({ uri: 'long', ...me })
    expect(read.truncated).toBe(true)
    const body = read.lines.map((l) => l.text).join('\n')
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(16 * 1024)
    expect(read.cite).toBe(`[kb:long@v1#L1-${read.lines.at(-1)?.to}]`)
    store.ingest({ uri: 'wide', text: 'y'.repeat(20_000), origin: text }, me)
    const wide = store.read({ uri: 'wide', ...me })
    expect(wide).toMatchObject({ truncated: true })
    expect(wide.lines[0]?.text.length).toBe(16 * 1024)
    expect(store.read({ uri: 'long', lineStart: 1, lineEnd: 3, ...me }).truncated).toBe(false)
    store.close()
  })
})

describe('search at a point in time', () => {
  function history() {
    const { store, clock } = open(day('2026-03-01'))
    store.ingest(
      { uri: 'guest-wifi', title: 'Guest Wi-Fi', text: 'Guest password is spring-tulip.', origin: text },
      me,
    )
    clock.now = day('2026-06-01')
    store.ingest(
      { uri: 'guest-wifi', title: 'Guest Wi-Fi', text: 'Guest password is summer-iris.', origin: text },
      me,
    )
    clock.now = day('2026-09-01')
    store.ingest({ uri: 'guest-wifi', deleted: true, origin: text }, me)
    clock.now = day('2026-10-01')
    return { store, clock }
  }
  const texts = (hits: { text: string }[]) => hits.map((h) => h.text)

  it('takes the version in effect at asOf, to the millisecond', () => {
    const { store } = history()
    const v2 = store.search({ query: 'guest password', asOf: day('2026-06-01'), ...me })
    expect(v2.hits.map((h) => [h.kind, h.seq, h.sourceStatus, h.text])).toEqual([
      ['passage', 2, 'current', 'Guest password is summer-iris.'],
    ])
    expect(v2.hits[0]?.laterChange).toEqual({ status: 'deleted', at: '2026-09-01T00:00:00.000Z' })
    const v1 = store.search({ query: 'guest password', asOf: day('2026-06-01') - 1, ...me })
    expect(v1.hits.map((h) => [h.seq, h.validTo])).toEqual([[1, '2026-06-01T00:00:00.000Z']])
    expect(v1.hits[0]?.laterChange).toEqual({ status: 'superseded', at: '2026-06-01T00:00:00.000Z' })
    store.close()
  })

  it('says there was no record before the first version, but not for a word never recorded', () => {
    const { store } = history()
    expect(store.search({ query: 'guest password', asOf: day('2026-01-01'), ...me })).toEqual({
      hits: [],
      sources: 0,
      noRecordAtTime: true,
    })
    expect(store.search({ query: 'printer toner', asOf: day('2026-07-01'), ...me })).toEqual({
      hits: [],
      sources: 1,
    })
    expect(store.search({ query: 'printer toner', ...me })).toEqual({ hits: [], sources: 1 })
    store.close()
  })

  /** An older page that shares words with the question, and the page the question is about, added later. */
  function library() {
    const { store } = open(day('2026-03-01'))
    const at = (d: string) => ({ origin: text, effectiveAt: day(d) })
    store.ingest(
      {
        uri: 'team-pricing',
        title: 'Team plan pricing',
        text: 'Team plan: 49 per month.',
        ...at('2025-06-01'),
      },
      shared,
    )
    store.ingest(
      { uri: 'pro-pricing', title: 'Pro plan pricing', text: 'Pro plan: 99 per month.', ...at('2026-02-01') },
      shared,
    )
    return { store, at }
  }
  const question = 'plan per month'
  const uris = (hits: { uri: string }[]) => [...new Set(hits.map((h) => h.uri))].sort()

  it('without a uri, flags no record only when nothing matched at that time', () => {
    const { store } = library()
    const then = store.search({ query: question, asOf: day('2026-01-15'), ...me })
    expect(then.noRecordAtTime).toBeUndefined()
    expect(uris(then.hits)).toEqual(['team-pricing'])
    store.close()
  })

  it('with a uri, says there was no record before that source took effect', () => {
    const { store } = library()
    expect(store.search({ query: question, asOf: day('2026-01-15'), uri: 'pro-pricing', ...me })).toEqual({
      hits: [],
      sources: 0,
      noRecordAtTime: true,
    })
    store.close()
  })

  it('with a uri, returns only that source once it existed, at that time and now', () => {
    const { store } = library()
    const then = store.search({ query: question, asOf: day('2026-02-15'), uri: 'pro-pricing', ...me })
    expect(then.noRecordAtTime).toBeUndefined()
    expect(then.sources).toBe(1)
    expect(then.hits.map((h) => [h.uri, h.seq, h.effectiveAt])).toEqual([
      ['pro-pricing', 1, '2026-02-01T00:00:00.000Z'],
    ])
    expect(uris(store.search({ query: question, uri: 'team-pricing', ...me }).hits)).toEqual(['team-pricing'])
    expect(uris(store.search({ query: question, ...me }).hits)).toEqual(['pro-pricing', 'team-pricing'])
    store.close()
  })

  it('with a uri, leaves out conflict sides from other sources', () => {
    const { store } = library()
    const claim = (uri: string, price: string) => ({
      subject: 'monthly price',
      text: `Monthly price is ${price}`,
      origin: 'source' as const,
      cite: `[kb:${uri}@v1#L1-1]`,
      quote: price,
    })
    store.addClaim(claim('team-pricing', '49'), shared)
    store.addClaim(claim('pro-pricing', '99'), shared)
    expect(uris(store.search({ query: 'monthly price', ...me }).hits)).toEqual([
      'pro-pricing',
      'team-pricing',
    ])
    expect(uris(store.search({ query: 'monthly price', uri: 'pro-pricing', ...me }).hits)).toEqual([
      'pro-pricing',
    ])
    store.close()
  })

  it("treats another principal's uri exactly like a uri that never existed", () => {
    const { store, at } = library()
    store.ingest({ uri: 'bob-pricing', text: 'Bob plan: 79 per month.', ...at('2025-07-01') }, bob)
    for (const asOf of [{ asOf: day('2026-02-15') }, {}]) {
      const hidden = store.search({ query: question, uri: 'bob-pricing', ...asOf, ...me })
      expect(hidden).toEqual(store.search({ query: question, uri: 'no-such-page', ...asOf, ...me }))
      expect(hidden.hits).toEqual([])
    }
    expect(
      store.search({ query: question, uri: 'bob-pricing', asOf: day('2026-02-15'), ...bob }).hits,
    ).not.toEqual([])
    store.close()
  })

  it('shows a deleted source only as a notice, with no superseded or deleted text, and asOf still finds the old content', () => {
    const { store } = history()
    const now = store.search({ query: 'guest password', ...me })
    expect(now.hits).toEqual([
      expect.objectContaining({
        kind: 'deleted',
        cite: '[kb:guest-wifi@v3]',
        seq: 3,
        title: 'Guest Wi-Fi',
        text: '',
        sourceStatus: 'deleted',
        deleted: { at: '2026-09-01T00:00:00.000Z', lastSeq: 2, lastEffectiveAt: '2026-06-01T00:00:00.000Z' },
      }),
    ])
    expect(JSON.stringify(now)).not.toMatch(/spring-tulip|summer-iris/)
    // Only the last version before the deletion turns into a notice; older ones stay history for asOf.
    expect(texts(store.search({ query: 'summer iris', ...me }).hits)).toEqual([''])
    expect(store.search({ query: 'spring tulip', ...me }).hits).toEqual([])
    const may = store.search({ query: 'guest password', asOf: day('2026-05-15'), ...me })
    expect(texts(may.hits)).toEqual(['Guest password is spring-tulip.'])
    store.close()
  })
})
