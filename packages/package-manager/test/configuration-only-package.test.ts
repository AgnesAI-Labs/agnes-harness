import { expect, it } from 'vitest'
import { type InstalledPackage, isConfigurationOnlyPackage } from '../src/index.js'

type Row = Pick<InstalledPackage, 'contributions' | 'presentation' | 'entry'>
const entry = (agents?: number) =>
  ({
    ...(agents
      ? { agents: Array.from({ length: agents }, (_, i) => ({ ref: `pkg#a${i}`, launch: {} })) }
      : {}),
  }) as unknown as InstalledPackage['entry']

it('recognizes a package that carries only Bundle configuration', () => {
  const bundles: Row = {
    contributions: [],
    presentation: { rows: [], includes: { provides: ['bundle'], counts: { bundles: 1 } } },
    entry: entry(1),
  }
  expect(isConfigurationOnlyPackage(bundles)).toBe(true)
  // Reusable presets without a launch entry are still configuration.
  expect(isConfigurationOnlyPackage({ ...bundles, entry: entry() })).toBe(true)
})

it('does not treat code, skills or an empty declaration as configuration only', () => {
  const base: Row = {
    contributions: [],
    presentation: { rows: [], includes: { provides: ['bundle'], counts: { bundles: 1 } } },
    entry: entry(1),
  }
  expect(
    isConfigurationOnlyPackage({ ...base, presentation: { rows: [{ id: 'ext:x', settings: false }] } }),
  ).toBe(false)
  expect(
    isConfigurationOnlyPackage({
      ...base,
      contributions: [{ kind: 'skill', id: 'x' }] as unknown as InstalledPackage['contributions'],
    }),
  ).toBe(false)
  expect(isConfigurationOnlyPackage({ contributions: [], presentation: { rows: [] }, entry: entry() })).toBe(
    false,
  )
  expect(isConfigurationOnlyPackage({ contributions: [], entry: entry(1) })).toBe(false)
})
