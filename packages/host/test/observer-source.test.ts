import { inspectJsonData } from '@agnes/protocol'
import { describe, expect, it } from 'vitest'
import { parsedJsonWithin } from '../src/runtime/services/observer-source.js'

function random(seed: number) {
  let x = seed || 1
  return (n: number) => {
    x ^= x << 13
    x ^= x >>> 17
    x ^= x << 5
    return (x >>> 0) % n
  }
}

function generate(next: (n: number) => number, depth: number, budget: { left: number }): string {
  const atoms = [
    '0',
    '-0',
    '1e400',
    '-1e400',
    '1e2',
    '1.5',
    'true',
    'false',
    'null',
    '"a"',
    '"\\ud800"',
    '"雪"',
    '"\\u0000"',
  ]
  const kind = budget.left-- <= 0 ? 0 : next(5)
  if (kind === 0) return atoms[next(atoms.length)] as string
  if (kind === 1) return JSON.stringify('x'.repeat(next(3) === 0 ? next(70_000) : next(20)))
  const width = depth > 2 ? next(2) + (next(6) === 0 ? 1 : 0) : next(4)
  if (kind < 4) return `[${Array.from({ length: width }, () => generate(next, depth + 1, budget)).join(',')}]`
  const keys = ['a', 'b', '__proto__', 'constructor', '0', '雪']
  return `{${Array.from({ length: width }, (_, i) => `"${keys[(i + next(6)) % keys.length]}${i}":${generate(next, depth + 1, budget)}`).join(',')}}`
}

describe('parsed Observer event bound', () => {
  it('gives the same verdict as inspectJsonData for every JSON.parse result', () => {
    const cases: string[] = [
      `${'['.repeat(32)}0${']'.repeat(32)}`,
      `${'['.repeat(33)}0${']'.repeat(33)}`,
      `${'{"k":'.repeat(32)}{}${'}'.repeat(32)}`,
      `${'{"k":'.repeat(33)}{}${'}'.repeat(33)}`,
      JSON.stringify({ text: 'x'.repeat(65_536 - 11) }),
      JSON.stringify({ text: 'x'.repeat(65_536 - 10) }),
      JSON.stringify({ text: '雪'.repeat(21_840) }),
      '{"n":1e400}',
      '{"__proto__":{"a":[1,2]}}',
    ]
    for (let seed = 1; seed <= 500; seed++) {
      const next = random(seed)
      const text = generate(next, 0, { left: 300 })
      cases.push(text)
      const wrap = 28 + next(8)
      cases.push(`${'['.repeat(wrap)}${text}${']'.repeat(wrap)}`)
    }
    const seen = new Map<boolean, number>()
    for (const text of cases) {
      const value: unknown = JSON.parse(text)
      const expected = inspectJsonData(value, 65_536).ok
      expect({ text: text.slice(0, 120), ok: parsedJsonWithin(value, 65_536) }).toEqual({
        text: text.slice(0, 120),
        ok: expected,
      })
      seen.set(expected, (seen.get(expected) ?? 0) + 1)
    }
    expect(seen.get(true)).toBeGreaterThan(100)
    expect(seen.get(false)).toBeGreaterThan(100)
  })
})
