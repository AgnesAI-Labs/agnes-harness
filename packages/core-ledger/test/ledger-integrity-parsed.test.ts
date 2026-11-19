import type { Event } from '@agnes/core-common/types'
import { jcs } from '@agnes/protocol'
import { describe, expect, it } from 'vitest'
import {
  type IntegrityState,
  prepareIntegrity,
  verifyIntegrityRows,
  verifyParsedIntegrityRow,
} from '../src/log/integrity.js'
import type { IntegrityRow } from '../src/log/storage.js'

const EMPTY: IntegrityState = { lastSeq: 0, legacyThroughSeq: 0, headDigest: null }
const actor = { id: 'u', org: 'local', role: 'owner', deptPath: [], attrs: {} }

function random(seed: number) {
  let x = seed || 1
  return (n: number) => {
    x ^= x << 13
    x ^= x >>> 17
    x ^= x << 5
    return (x >>> 0) % n
  }
}

/** Arbitrary JSON data as a writer may hold it, including keys and numbers JSON.parse treats specially. */
function data(next: (n: number) => number, depth: number): unknown {
  const atoms = [
    0,
    -0,
    1e21,
    1e-7,
    0.1,
    -1.5,
    2 ** 53,
    true,
    false,
    null,
    '',
    'a',
    '雪',
    '😀',
    '\u0000\u001f"\\/',
    String.fromCharCode(0x2028),
  ]
  const kind = depth > 4 ? 0 : next(4)
  if (kind === 0) return atoms[next(atoms.length)]
  if (kind === 1) return Array.from({ length: next(4) }, () => data(next, depth + 1))
  const keys = ['b', 'a', 'B', '__proto__', 'constructor', '10', '9', 'é', 'é', '😀', '￿', '']
  const object: Record<string, unknown> = {}
  for (let i = next(5); i > 0; i--)
    Object.defineProperty(object, keys[next(keys.length)] as string, {
      value: data(next, depth + 1),
      enumerable: true,
      writable: true,
      configurable: true,
    })
  return object
}

/** Rows as a source reader sees them: each event is JSON.parse of the stored JSON text. */
function rows(seed: number, count: number): IntegrityRow[] {
  const next = random(seed)
  const events = Array.from(
    { length: count },
    (_, i) =>
      ({
        seq: i + 1,
        v: 1,
        id: `e${i}`,
        ts: '2026-11-20T00:00:00.000Z',
        type: 'x/test',
        lane: 'main',
        actor,
        origin: 'principal',
        trust: 'trusted',
        data: data(next, 0),
      }) as unknown as Event,
  )
  const { entries } = prepareIntegrity('k', events, EMPTY)
  return events.map((event, i) => {
    const entry = entries[i]
    if (!entry) throw new Error('expected an integrity entry')
    return {
      sessionKey: 'k',
      event: JSON.parse(JSON.stringify(event)) as Event,
      integrity: { mode: entry.mode, previousDigest: entry.previousDigest, digest: entry.digest },
    }
  })
}

describe('parsed-row ledger verification', () => {
  it('accepts exactly what the ordinary verifier accepts, row by row', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const source = rows(seed, 5)
      let state = EMPTY
      for (const row of source) state = verifyParsedIntegrityRow(row, state)
      expect(state).toEqual(verifyIntegrityRows(source, EMPTY))
    }
  })
  it('refuses a changed body, a broken chain, a lone surrogate and a non-finite number', () => {
    const [first, second] = rows(7, 2) as [IntegrityRow, IntegrityRow]
    const changed = structuredClone(first)
    ;(changed.event as unknown as { data: unknown }).data = { other: 1 }
    expect(() => verifyParsedIntegrityRow(changed, EMPTY)).toThrow(/digest mismatch/)
    // Reordered keys and different number spellings still canonicalize to the same text.
    const reordered = JSON.parse(jcs(first.event)) as Event
    expect(verifyParsedIntegrityRow({ ...first, event: reordered }, EMPTY)).toEqual(
      verifyIntegrityRows([first], EMPTY),
    )
    expect(() => verifyParsedIntegrityRow(second, EMPTY)).toThrow(/predecessor|contiguous/)
    for (const text of ['"\\ud800"', '{"\\udc00":1}', '1e400']) {
      const bad = { ...first, event: { ...first.event, data: JSON.parse(text) } as Event }
      expect(() => verifyParsedIntegrityRow(bad, EMPTY)).toThrow(/cannot be canonicalized/)
      expect(() => verifyIntegrityRows([bad], EMPTY)).toThrow(/cannot be canonicalized/)
    }
  })
})
