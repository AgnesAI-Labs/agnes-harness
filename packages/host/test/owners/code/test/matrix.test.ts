import { presets as basePresets } from '@agnes/base'
import { loadAllPresets, PRESET_NAMES, type PresetDoc } from '@agnes/code'
import { resolvePreset, toPresetView } from '@agnes/host'
import { describe, expect, it } from 'vitest'

/**
 * The recipes this package ships, put through the resolver a deployment uses, against the `base`
 * @agnes/base ships. No stub stands in for either: the whole value of this file is the join, and a
 * stub would turn every assertion below into a statement about a document nobody delivers.
 */
const docs: Record<string, PresetDoc> = {
  ...(basePresets as Record<string, PresetDoc>),
  ...loadAllPresets(),
}

// Permission overlays are merged after a recipe; they are not recipes a session can open.
const RECIPES = PRESET_NAMES.filter((name) => !name.startsWith('permission-'))

describe('preset matrix through the host resolver', () => {
  it('every shipped recipe resolves and projects to a PresetView', () => {
    expect(RECIPES.length).toBeGreaterThan(0)
    for (const name of RECIPES) {
      const r = resolvePreset(name, docs)
      expect(r.doc.name, name).toBe(name)
      expect(() => toPresetView(r.doc), name).not.toThrow()
    }
  })

  // Parent fields survive the merge while standard supplies the product's request-credit cap.
  it('standard inherits the keys base owns and overrides the one it disagrees about', () => {
    const { doc } = resolvePreset('standard', docs)
    expect(doc.checkpoint).toEqual({ keep: 200, max_file_bytes: 10485760 })
    expect(doc.loop).toEqual({ repeat_threshold: 3, no_progress_steps: 4 })
    expect(toPresetView(doc).progressCheck).toEqual({ everySteps: 0 })
    const view = toPresetView(doc)
    expect(view.budget.maxSteps).toBeNull()
    expect(view.budget.perRequestCap).toBe(4000)
    expect(view.disclosure).toBe('standard')
  })

  // The real evidence that standard inherits from base: without base in the table it does not
  // resolve at all. An inheritance test that still passes with the parent removed proved nothing.
  it('standard does not resolve without base', () => {
    const { base: _b, ...noBase } = docs
    expect(() => resolvePreset('standard', noBase)).toThrow(/E_PRESET_UNSUPPORTED/)
  })

  // The park branch in toPresetView, which every other call here skips by passing no opts. cli may
  // not write a preset field through the flags layer, so --park arrives as a Profile limit.
  it('honours an approval.park limit handed in through opts', () => {
    const { doc } = resolvePreset('standard', docs)
    expect(toPresetView(doc).approval.onUnavailable).toBe('deny')
    expect(toPresetView(doc, { limits: { 'approval.park': 1 } }).approval.onUnavailable).toBe('park')
  })

  // Hard rule: the frozen baseline may not be extended. A recipe that did would change what the
  // baseline measures while still being called by its name.
  it('refuses extends: minimal-rl', () => {
    expect(() => resolvePreset('x', { ...docs, x: { name: 'x', extends: 'minimal-rl' } })).toThrow(
      /E_PRESET_UNSUPPORTED/,
    )
    // The sibling case, so the refusal above is about minimal-rl and not about an unknown parent.
    expect(() => resolvePreset('x', { ...docs, x: { name: 'x', extends: 'standard' } })).not.toThrow()
  })

  // A recipe that writes 0 means "never time out"; the view reads it as a deadline of zero and a
  // timed-out approval is a rejection, so the knob inverts. Refused at projection.
  it('refuses an approval timeout of zero, at resolution rather than at the first approval', () => {
    const zero = { name: 'z', extends: 'standard', approval: { timeout_ms: 0 } }
    // resolvePreset projects the view as it resolves, so the refusal lands before anything holds the
    // document - a session never opens on it at all.
    expect(() => resolvePreset('z', { ...docs, z: zero })).toThrow(/approval\.timeout_ms/)
    // And every recipe that ships passes the same check, so the refusal is about this document.
    for (const name of RECIPES) expect(() => resolvePreset(name, docs), name).not.toThrow()
  })

  it('hash is stable across resolutions and differs per preset', () => {
    for (const name of RECIPES)
      expect(resolvePreset(name, docs).hash, name).toBe(resolvePreset(name, docs).hash)
    const hashes = RECIPES.map((n) => resolvePreset(n, docs).hash)
    expect(new Set(hashes).size).toBe(RECIPES.length)
  })
})
