import { jcs } from '@agnes/protocol'
import { describe, expect, it } from 'vitest'
import { sameJcsValue } from '../src/project/same-jcs.js'

const outcome = (value: unknown) => {
  try {
    return jcs(value)
  } catch {
    return undefined
  }
}

describe('sameJcsValue', () => {
  const canonical = {
    rulesVersion: 'v1',
    nested: { list: [1, 'two', null, false, { deep: [] }], empty: {} },
    zero: 0,
    text: 'é \u{1F600}',
  }
  it('accepts the JSON round trip and reordered keys of a canonical value', () => {
    expect(sameJcsValue(JSON.parse(JSON.stringify(canonical)), canonical)).toBe(true)
    const { text, zero, ...rest } = canonical
    expect(sameJcsValue({ text, ...rest, zero: -0 }, canonical)).toBe(true)
    expect(sameJcsValue(Object.assign(Object.create(null), canonical), canonical)).toBe(true)
  })
  it('refuses every value whose jcs text differs or that jcs rejects', () => {
    const variants: unknown[] = [
      { ...canonical, zero: 1 },
      { ...canonical, extra: undefined },
      { ...canonical, zero: Number.NaN },
      { ...canonical, text: 'lone \ud800' },
      { ...canonical, nested: { ...canonical.nested, list: [1, 'two', null, false] } },
      {
        ...canonical,
        nested: { ...canonical.nested, list: Object.assign([1, 'two', null, false, { deep: [] }], { x: 1 }) },
      },
      Object.defineProperty({ ...canonical }, 'hidden', { value: 1, enumerable: false }),
      Object.defineProperty({ ...canonical }, 'zero', { get: () => 0, enumerable: true }),
      Object.assign(Object.create({ inherited: true }), canonical),
      { ...canonical, [Symbol('s')]: 1 },
      [canonical],
      'v1',
      null,
    ]
    const holey = [1, 'two', null, false, { deep: [] }]
    holey.length = 6
    variants.push({ ...canonical, nested: { ...canonical.nested, list: holey } })
    // Every variant differs from the canonical text or is not valid JCS at all, and none is accepted.
    expect(variants.filter((value) => sameJcsValue(value, canonical))).toEqual([])
    expect(variants.every((value) => outcome(value) !== jcs(canonical))).toBe(true)
  })
})
