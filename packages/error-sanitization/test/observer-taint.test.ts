import { describe, expect, it } from 'vitest'
import { mandatoryObserverEvent, mandatoryObserverTaint } from '../src/observer.js'

// mandatoryObserverTaint must answer exactly what mandatoryObserverEvent(...)?.tainted answers,
// and refuse exactly when it refuses, for every event; this compares both on generated events.
type Privacy = { workspace?: string; privateRoots: string[]; memory: boolean }
type Semantics = { private(event: unknown): boolean; structural(event: unknown): unknown }

function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
// Synthetic credential shapes are assembled so the repository's literal scanner does not flag them.
const credential = ['sk', '-live-', 'a1b2c3d4e5f6g7h8'].join('')
const known = ['orchard', 'lantern'].join('-')
const strings = [
  '',
  'a',
  'hello world',
  '/w/private/notes.md',
  '/w/public/readme.md',
  'private/notes.md',
  '../outside/file',
  'C:\\w\\private\\x',
  `Bearer ${credential}`,
  `password=${known}`,
  `see ${known}`,
  credential,
  'quote " and \\ backslash',
  'line\nbreak\ttab\u0001control',
  'emoji \u{1F600} pair',
  'lone \ud800 surrogate',
  'é ü 中文',
  '0123456789abcdef0123456789abcdef',
]
const keys = ['data', 'path', 'note', 'token', 'tokens', 'apiKey', 'cookie', '/w/private', 'x', 'nested', '']

function generate(next: () => number, depth: number, nonJson: boolean): unknown {
  const pick = <T>(items: readonly T[]) => items[Math.floor(next() * items.length)]!
  const roll = next()
  if (depth > 5 || roll < 0.35) {
    const kind = Math.floor(next() * (nonJson ? 12 : 8))
    switch (kind) {
      case 0:
      case 1:
      case 2:
        return pick(strings)
      case 3:
        return Math.floor(next() * 1e6) - 5e5
      case 4:
        return pick([0, -0, 1.5, 1e21, 1.2345678901234566e-7, Number.MAX_SAFE_INTEGER])
      case 5:
        return next() < 0.5
      case 6:
        return null
      case 7:
        return 'x'.repeat(Math.floor(next() * 64))
      case 8:
        return undefined
      case 9:
        return pick([Number.NaN, Number.POSITIVE_INFINITY])
      case 10:
        return pick([10n, Symbol('s'), () => 1])
      default:
        return new Date(0)
    }
  }
  if (roll < 0.65) {
    const length = Math.floor(next() * 5)
    const array: unknown[] = []
    for (let i = 0; i < length; i++) array.push(generate(next, depth + 1, nonJson))
    // A hole in a sparse array is not JSON; only the non-JSON generations include them.
    if (nonJson && next() < 0.2) array.length += 2
    return array
  }
  const object: Record<string, unknown> = {}
  const count = Math.floor(next() * 5)
  for (let i = 0; i < count; i++) object[pick(keys)] = generate(next, depth + 1, nonJson)
  return object
}

const outcome = (work: () => unknown) => {
  try {
    return { value: work() }
  } catch (error) {
    return { error: error instanceof Error ? `${error.constructor.name}:${error.message}` : String(error) }
  }
}
function compare(
  event: unknown,
  privacy: Privacy,
  tainted: boolean,
  semantics: Semantics,
  secrets?: string[],
) {
  const expected = outcome(() => mandatoryObserverEvent(event, privacy, tainted, semantics, secrets)?.tainted)
  const actual = outcome(() => mandatoryObserverTaint(event, privacy, tainted, semantics, secrets))
  expect(actual).toEqual(expected)
  return expected
}

const privacies: Privacy[] = [
  { workspace: '/w', privateRoots: ['/w/private'], memory: false },
  { workspace: '/w', privateRoots: ['/w/private', '/other'], memory: true },
  { privateRoots: ['/w/private'], memory: false },
  { workspace: 'relative-w', privateRoots: ['/w/private'], memory: false },
  { workspace: 'C:\\w', privateRoots: ['C:\\w\\private'], memory: false },
]
const structural: Semantics['structural'][] = [
  (event) => ({ ...(event as object), data: { memoryContentOmitted: true } }),
  () => ({ data: 'x' }),
  // A structural form larger than its source exercises the second pass's own refusals.
  (event) => ({ wrapped: event, extra: Array.from({ length: 4 }, () => event) }),
]

describe('observer taint without the scrubbed copy', () => {
  it('matches the materializing filter on generated JSON and non-JSON events', () => {
    const next = random(20261120)
    const outcomes = new Map<string, number>()
    for (let round = 0; round < 4000; round++) {
      const nonJson = round % 4 === 3
      const event = { type: 'test', data: generate(next, 0, nonJson) }
      const privacy = privacies[round % privacies.length]!
      const semantics: Semantics = {
        private: (value) => (value as { data?: unknown }).data === 'hello world',
        structural: structural[Math.floor(next() * structural.length)]!,
      }
      const secrets = next() < 0.5 ? undefined : next() < 0.5 ? [] : [known]
      const result = compare(event, privacy, next() < 0.3, semantics, secrets)
      const label = 'error' in result ? result.error : String(result.value)
      outcomes.set(label, (outcomes.get(label) ?? 0) + 1)
    }
    // The generated set reaches every answer: untainted, tainted, withheld and refused.
    expect([...outcomes.keys()].sort()).toEqual(expect.arrayContaining(['false', 'true', 'undefined']))
    expect([...outcomes.keys()].some((label) => label.startsWith('TypeError'))).toBe(true)
  })

  it('refuses exactly at the node, depth and size limits', () => {
    const privacy = privacies[0]!
    const plain: Semantics = { private: () => false, structural: structural[0]! }
    const deep = (levels: number) => {
      let value: unknown = 'leaf'
      for (let i = 0; i < levels; i++) value = i % 2 ? [value] : { x: value }
      return value
    }
    const wide = (count: number) => Array.from({ length: count }, (_, i) => i)
    const results = []
    for (const tainted of [false, true]) {
      for (const levels of [62, 63, 64, 65])
        results.push(compare({ type: 't', data: deep(levels) }, privacy, tainted, plain))
      for (const count of [65530, 65533, 65534, 65535, 65536])
        results.push(compare({ type: 't', data: wide(count) }, privacy, tainted, plain))
      // Near the 4 MiB event bound: escaped text, multi-byte text, and short strings that become
      // longer placeholders when the context redacts them.
      for (const size of [690_000, 700_000, 710_000, 2_000_000, 2_100_000])
        results.push(compare({ type: 't', data: '"'.repeat(size) }, privacy, tainted, plain))
      for (const size of [1_390_000, 1_400_000, 1_410_000])
        results.push(compare({ type: 't', data: '中'.repeat(size) }, privacy, tainted, plain))
      for (const size of [4 * 1024 * 1024 - 64, 4 * 1024 * 1024])
        results.push(compare({ type: 't', data: 'a'.repeat(size) }, privacy, tainted, plain))
      const redacted = Array.from({ length: 40_000 }, () => ({ token: 1 }))
      results.push(compare({ type: 't', data: redacted }, privacy, tainted, plain))
      // A one-character string that becomes the longer `<omitted>`, next to a large plain string.
      const root = { privateRoots: ['/'], memory: false }
      for (const size of [3_400_000, 3_500_000, 3_620_000])
        results.push(
          compare({ type: 't', data: ['x'.repeat(size), ...Array(60_000).fill('/')] }, root, tainted, plain),
        )
      // Short strings of control characters escape to six bytes each.
      for (const count of [150, 200])
        results.push(
          compare({ type: 't', data: Array(count).fill('\u0001'.repeat(4000)) }, privacy, tainted, plain),
        )
      // Holes are not nodes, yet each serializes as null.
      for (const length of [700_000, 1_000_000]) {
        const sparse: unknown[] = []
        sparse.length = length
        results.push(compare({ type: 't', data: sparse }, privacy, tainted, plain))
      }
      // The structural form refuses on its own while the source passes.
      const grows: Semantics = { private: () => false, structural: structural[2]! }
      results.push(compare({ type: 't', data: wide(20_000) }, { ...privacy, memory: true }, tainted, grows))
      results.push(compare({ type: 't', data: deep(30) }, privacy, true, grows))
    }
    expect(results.filter((result) => 'error' in result).length).toBeGreaterThan(8)
    expect(results.filter((result) => 'value' in result).length).toBeGreaterThan(8)
  })

  it('validates privacy and withholds private control events first', () => {
    const plain: Semantics = { private: () => true, structural: structural[0]! }
    compare({ type: 't', data: 1 }, { privateRoots: [], memory: false }, false, plain)
    compare({ type: 't', data: 1 }, { privateRoots: [''], memory: false }, false, plain)
    compare({ type: 't', data: 10n }, privacies[0]!, false, plain)
  })
})
