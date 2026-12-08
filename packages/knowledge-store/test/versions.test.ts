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
