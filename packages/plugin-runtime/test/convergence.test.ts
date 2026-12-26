import { describe, expect, expectTypeOf, it } from 'vitest'
import {
  canonicalRowRevision,
  createTreeSnapshot,
  pluginConfigDigest,
  type RowState,
  type RuntimeConvergenceReport,
  type TreeSnapshot,
  verifyTreeSnapshot,
} from '../src/convergence.js'
import type { PluginRow } from '../src/plugin-row.js'

function row(id: string, config: unknown = { nested: { enabled: true } }): PluginRow {
  return {
    id,
    plugin: `@example/plugin:${id}`,
    config,
    inject: Object.freeze([]),
    disabled: false,
    isolate: Object.freeze({}),
    provides: Object.freeze([]),
    runtime: 'in-process',
    mountIdentity: `identity:${id}` as PluginRow['mountIdentity'],
    mountRevision: 'mount-1',
    entryRevision: 'entry-1',
    extrasRevision: 'extras-1',
  }
}

describe('Task 7 convergence contracts', () => {
  it('freezes a canonical, content-addressed tree snapshot', () => {
    const config = { nested: { enabled: true } }
    const first = createTreeSnapshot([row('b'), row('a', config)])
    const second = createTreeSnapshot([row('a', config), row('b')])

    expect(first.hash).toMatch(/^[a-f0-9]{64}$/)
    expect(first.hash).toBe(second.hash)
    expect(canonicalRowRevision(row('a'))).toBe(createTreeSnapshot([row('a')]).hash)
    expect(first.rows.map(({ id }) => id)).toEqual(['a', 'b'])
    expect(Object.isFrozen(first)).toBe(true)
    expect(Object.isFrozen(first.rows)).toBe(true)
    expect(Object.isFrozen(first.rows[0])).toBe(true)
    expect(Object.isFrozen(first.rows[0]?.config)).toBe(true)

    config.nested.enabled = false
    expect(first.rows[0]?.config).toEqual({ nested: { enabled: true } })
    expect(createTreeSnapshot(first.rows)).toEqual(first)
    expect(createTreeSnapshot([row('b'), row('a', config)]).hash).not.toBe(first.hash)
  })

  it('rejects a forged hash and returns a fresh immutable snapshot', () => {
    const snapshot = createTreeSnapshot([row('a')])
    expect(() => verifyTreeSnapshot({ ...snapshot, hash: '0'.repeat(64) })).toThrow(/E_TREE_HASH/)

    const verified = verifyTreeSnapshot(structuredClone(snapshot))
    expect(verified).toEqual(snapshot)
    expect(verified).not.toBe(snapshot)
    expect(Object.isFrozen(verified.rows[0])).toBe(true)
  })

  it('normalizes negative zero to the same returned value and hash as zero', () => {
    const negative = createTreeSnapshot([row('number', { value: -0 })])
    const positive = createTreeSnapshot([row('number', { value: 0 })])

    expect(negative.hash).toBe(positive.hash)
    const negativeConfig = negative.rows.at(0)?.config
    expect(negativeConfig).toEqual({ value: 0 })
    if (!negativeConfig) throw new Error('expected normalized config')
    expect(Object.is((negativeConfig as { value: number }).value, -0)).toBe(false)
  })

  it('normalizes sparse array entries to explicit null values before hashing', () => {
    const values = new Array<unknown>(2)
    values[1] = 'present'
    const sparse = createTreeSnapshot([row('array', { values })])
    const explicit = createTreeSnapshot([row('array', { values: [null, 'present'] })])

    expect(sparse.hash).toBe(explicit.hash)
    const sparseConfig = sparse.rows.at(0)?.config
    expect(sparseConfig).toEqual({ values: [null, 'present'] })
    if (!sparseConfig) throw new Error('expected normalized config')
    expect(0 in (sparseConfig as { values: unknown[] }).values).toBe(true)

    const sparseInject = new Array<string>(1)
    expect(() => createTreeSnapshot([{ ...row('inject'), inject: sparseInject }])).toThrow(
      /row\.inject must be a string array/,
    )
    const sparseRows = new Array<PluginRow>(1)
    expect(() => createTreeSnapshot(sparseRows)).toThrow(/rows must not be sparse/)
  })

  it('sorts row and record keys by Unicode code point without locale dependence', () => {
    const keys = {
      '\u{10000}x': 'prefix extension',
      '\u{10000}': 'non-BMP',
      '\uffff': 'BMP',
      a: 'lowercase',
      Z: 'uppercase',
    }
    const snapshot = createTreeSnapshot([
      row('\u{10000}x'),
      { ...row('\u{10000}', keys), isolate: keys },
      row('\uffff'),
      row('a'),
      row('Z'),
    ])

    const order = ['Z', 'a', '\uffff', '\u{10000}', '\u{10000}x']
    const configured = snapshot.rows.find(({ id }) => id === '\u{10000}')
    expect(snapshot.rows.map(({ id }) => id)).toEqual(order)
    expect(Object.keys(configured?.config ?? {})).toEqual(order)
    expect(Object.keys(configured?.isolate ?? {})).toEqual(order)
    expect(snapshot.hash).toBe('83445ded1efd7b69c4a7ef8056475cda132b2b4656417a0de8c9159fa43374b4')
    expect(pluginConfigDigest(keys)).toBe('b8c73d0229d15039a3888b522dc36d2659a620319a5e25540155957f52a88873')
  })

  it('keeps the Task 7 report independent from Task 8 runtime targets', () => {
    const state: RowState = 'pending'
    const report: RuntimeConvergenceReport = {
      hash: 'a'.repeat(64),
      ok: true,
      rows: [{ id: 'ext:example', state }],
    }
    expect(report).toEqual({
      hash: 'a'.repeat(64),
      ok: true,
      rows: [{ id: 'ext:example', state: 'pending' }],
    })
    expectTypeOf<TreeSnapshot['rows']>().toMatchTypeOf<readonly Readonly<PluginRow>[]>()
    expectTypeOf(report).not.toHaveProperty('target')
    expectTypeOf(report).not.toHaveProperty('resource')
  })
})
