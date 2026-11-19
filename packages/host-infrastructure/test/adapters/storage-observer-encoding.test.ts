import { describe, expect, it } from 'vitest'
import { assertStructure } from '../../src/adapters/storage-observer-encoding.js'

/** The byte-at-a-time structural check this module used before strings were skipped by search. */
async function reference(bytes: Uint8Array): Promise<void> {
  const stack: { object: boolean; key: boolean }[] = []
  let string = false
  let escaped = false
  let primitive = false
  let nodes = 0
  const value = () => {
    if (++nodes > 65_536 || stack.length > 64) throw Error('eventTooLarge')
  }
  for (let at = 0; at < bytes.length; at++) {
    const b = bytes[at] as number
    if (string) {
      if (escaped) escaped = false
      else if (b === 92) escaped = true
      else if (b === 34) string = false
      continue
    }
    if (b === 32 || b === 9 || b === 10 || b === 13) {
      primitive = false
      continue
    }
    const top = stack.at(-1)
    if (b === 34) {
      if (!top?.key) value()
      string = true
      primitive = false
    } else if (b === 123 || b === 91) {
      value()
      stack.push({ object: b === 123, key: b === 123 })
      primitive = false
    } else if (b === 125 || b === 93) {
      stack.pop()
      primitive = false
    } else if (b === 58) {
      if (top) top.key = false
      primitive = false
    } else if (b === 44) {
      if (top) top.key = top.object
      primitive = false
    } else if (!primitive) {
      value()
      primitive = true
    }
  }
}

const outcome = (work: Promise<void>) =>
  work.then(
    () => 'ok',
    (error: unknown) => (/eventTooLarge/.test(String(error)) ? 'eventTooLarge' : `other: ${String(error)}`),
  )

/** Deterministic xorshift, so a failure is reproducible from the printed case. */
function random(seed: number) {
  let x = seed || 1
  return (n: number) => {
    x ^= x << 13
    x ^= x >>> 17
    x ^= x << 5
    return (x >>> 0) % n
  }
}

function generate(next: (n: number) => number, depth: number, budget = { left: 400 }): string {
  const atoms = ['0', '-1.5e3', 'true', 'false', 'null', '"a"', '""', '"\\\\"', '"\\""', '"x\\\\\\"y"']
  // Mostly narrow and occasionally very deep, within a fixed total size.
  const kind = budget.left-- <= 0 ? 0 : next(6)
  if (kind === 0) return atoms[next(atoms.length)] as string
  if (kind === 1) {
    const chars = ['a', '\\\\', '\\"', '"', '{', '[', ':', ',', ' ', '雪', '\\u0000']
    return `"${Array.from({ length: next(8) }, () => chars[next(chars.length)]).join('')}"`
  }
  const array = kind < 4
  const width = depth > 3 ? next(2) + (next(8) === 0 ? 1 : 0) : next(4)
  const items = Array.from({ length: width }, () =>
    array
      ? generate(next, depth + 1, budget)
      : `${generate(next, depth + 1, budget)}:${generate(next, depth + 1, budget)}`,
  )
  const space = [' ', '', '\n', '\t'][next(4)]
  return array ? `[${items.join(`,${space}`)}]` : `{${space}${items.join(',')}}`
}

describe('Observer structural bound', () => {
  it('matches the byte-at-a-time check on valid, malformed and deep inputs', async () => {
    const cases = [
      '',
      '"',
      '"\\',
      '"\\"',
      '"\\\\"',
      '{"a":"\\\\\\""}',
      `${'['.repeat(65)}0${']'.repeat(65)}`,
      `${'['.repeat(66)}0${']'.repeat(66)}`,
      `${'{"k":'.repeat(64)}0${'}'.repeat(64)}`,
      `${'{"k":'.repeat(65)}0${'}'.repeat(65)}`,
      `[${'0,'.repeat(65_534)}0]`,
      `[${'0,'.repeat(65_535)}0]`,
      `[${'"\\"",'.repeat(65_534)}""]`,
      `{${'"k":0,'.repeat(70_000)}"k":0}`,
      `"${'\\\\'.repeat(9)}" 1`,
      '}}]][[{{',
      ':,:,1 2 3',
    ]
    for (let seed = 1; seed <= 400; seed++) {
      const next = random(seed)
      const text = generate(next, 0)
      cases.push(text)
      // Truncations and single-byte corruptions exercise unterminated strings and stray escapes.
      cases.push(text.slice(0, next(text.length + 1)))
      const at = next(text.length + 1)
      cases.push(`${text.slice(0, at)}${['"', '\\', '[', '{', ','][next(5)]}${text.slice(at)}`)
      // Near the depth bound: the generated value nested inside 58 to 66 random containers.
      const wrappers = Array.from({ length: 58 + next(9) }, () => next(2))
      cases.push(
        `${wrappers.map((w) => (w ? '{"\\"k":' : '[')).join('')}${text}${wrappers
          .reverse()
          .map((w) => (w ? '}' : ']'))
          .join('')}`,
      )
    }
    const seen = new Map<string, number>()
    for (const text of cases) {
      const bytes = Buffer.from(text)
      let yields = 0
      const actual = await outcome(
        assertStructure(bytes, async () => {
          yields++
        }),
      )
      expect({ text: text.slice(0, 200), outcome: actual }).toEqual({
        text: text.slice(0, 200),
        outcome: await outcome(reference(bytes)),
      })
      if (bytes.length) expect(yields).toBeGreaterThan(0)
      seen.set(actual, (seen.get(actual) ?? 0) + 1)
    }
    // The generated inputs reach both verdicts, including random nesting beyond the depth bound.
    expect(seen.get('ok')).toBeGreaterThan(100)
    expect(seen.get('eventTooLarge')).toBeGreaterThan(50)
  })
  it('still offers a cooperative point for every 16 KiB of bytes outside strings', async () => {
    const bytes = Buffer.from(`[${'0,'.repeat(40_000)}0]`)
    let yields = 0
    await assertStructure(bytes, async () => {
      yields++
    })
    expect(yields).toBe(Math.ceil(bytes.length / (16 * 1024)))
  })
})
