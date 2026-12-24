import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { resolvePreset } from '../../src/presets/resolve.js'
import type { PresetDoc } from '../../src/presets/types.js'

const bundle = JSON.parse(
  readFileSync(fileURLToPath(new URL('../../../../bench/fh-eval/package.json', import.meta.url)), 'utf8'),
) as { agnes: { bundles: { fh: { presets: Record<string, PresetDoc> } } } }
const presets = bundle.agnes.bundles.fh.presets
// Stands in for the shipped `standard` preset: only what resolution needs from the parent chain.
const standard: PresetDoc = {
  name: 'standard',
  model: { route: { primary: { route: 'gw', model: 'm' }, fast: 'fast' } },
}

// A run mounts this folder into the container the model works in, so nothing beside the preset
// definitions belongs in it. The description of the presets is in bench/README.md.
describe('fh-eval package folder', () => {
  it('holds the package manifest alone', () => {
    expect(readdirSync(fileURLToPath(new URL('../../../../bench/fh-eval/', import.meta.url)))).toEqual([
      'package.json',
    ])
    expect((bundle as unknown as { files?: unknown }).files).toEqual([])
  })
})

describe('fh-eval bundle: fh-mh', () => {
  it('turns on the minimal-harness switch with the five minimal tools', () => {
    const { view } = resolvePreset('fh-mh', { standard, ...presets })
    expect(view.tools.evalTweaks).toEqual(['minimal-harness'])
    expect(view.tools.allow).toEqual(['edit', 'read', 'shell', 'stop', 'write'])
  })
  it('replaces the system prompt with the minimal prompt, byte for byte', () => {
    const { view } = resolvePreset('fh-mh', { standard, ...presets })
    const text = view.model.systemPrompt?.fullOverride ?? ''
    expect(Buffer.byteLength(text, 'utf8')).toBe(3694)
    expect(createHash('sha256').update(text, 'utf8').digest('hex')).toBe(
      '741aad0c0a15dc1c6c49c846191faab60a0cea73c8ea2f6dbbd047da92a9bbe0',
    )
    expect(text.endsWith('\n')).toBe(false)
  })
  it('fh-mh-t is fh-mh with the limits switch added and nothing else changed', () => {
    const base = resolvePreset('fh-mh', { standard, ...presets }).view
    const { view } = resolvePreset('fh-mh-t', { standard, ...presets })
    expect(view.tools.evalTweaks).toEqual(['minimal-harness', 'minimal-harness-limits'])
    expect({ ...view, name: base.name, tools: { ...view.tools, evalTweaks: base.tools.evalTweaks } }).toEqual(
      base,
    )
  })
  it('the closed-book and one-shot-image arms are their base with switches added and nothing else', () => {
    for (const [name, base, added] of [
      ['fh-std-cb', 'fh-std', ['closed-book']],
      ['fh-std-f', 'fh-std', ['closed-book', 'one-shot-images']],
      ['fh-mh-t-f', 'fh-mh-t', ['closed-book', 'one-shot-images']],
    ] as const) {
      const from = resolvePreset(base, { standard, ...presets }).view
      const { view } = resolvePreset(name, { standard, ...presets })
      expect(view.tools.evalTweaks).toEqual([...from.tools.evalTweaks, ...added])
      expect({
        ...view,
        name: from.name,
        tools: { ...view.tools, evalTweaks: from.tools.evalTweaks },
      }).toEqual(from)
    }
  })
  // Second leaderboard preset: the ten tools and no subagents of fh-std-t, the switches of fh-std-f,
  // and three more (one line per job in job_list, no end-of-run note with background work left
  // running, no envelope around tool output).
  it('fh-std-g is fh-std-t with the switches of fh-std-f and three more, nothing else', () => {
    const lean = resolvePreset('fh-std-t', { standard, ...presets }).view
    const from = resolvePreset('fh-std-f', { standard, ...presets }).view
    const { view } = resolvePreset('fh-std-g', { standard, ...presets })
    expect(view.tools.evalTweaks).toEqual([
      ...from.tools.evalTweaks,
      'compact-job-list',
      'leave-background-running',
      'no-untrusted-envelope',
    ])
    expect(view.tools.allow).toHaveLength(10)
    expect({ ...view, name: lean.name, tools: { ...view.tools, evalTweaks: lean.tools.evalTweaks } }).toEqual(
      lean,
    )
  })
  // Third leaderboard preset: fh-std-g plus what it tells the model about the container's memory
  // limit, which processes the kernel kills first, and the reply to a refused engine call.
  it('fh-std-h is fh-std-g with four more switches, nothing else', () => {
    const from = resolvePreset('fh-std-g', { standard, ...presets }).view
    const { view } = resolvePreset('fh-std-h', { standard, ...presets })
    expect(view.tools.evalTweaks).toEqual([
      ...from.tools.evalTweaks,
      'oom-notice',
      'protect-harness',
      'container-limits',
      'engine-reply-rerun',
    ])
    expect({ ...view, name: from.name, tools: { ...view.tools, evalTweaks: from.tools.evalTweaks } }).toEqual(
      from,
    )
  })
  // Diagnostic arm, not a leaderboard preset: fh-std-h with tool images delivered the default way
  // (the latest read image stays in the request until another arrives), to measure what one-shot
  // delivery does to the model's output on tasks it solves by looking at pictures.
  it('fh-std-h-li is fh-std-h without one-shot-images, nothing else', () => {
    const from = resolvePreset('fh-std-h', { standard, ...presets }).view
    const { view } = resolvePreset('fh-std-h-li', { standard, ...presets })
    expect(from.tools.evalTweaks).toContain('one-shot-images')
    expect(view.tools.evalTweaks).toEqual(from.tools.evalTweaks.filter((t) => t !== 'one-shot-images'))
    expect({ ...view, name: from.name, tools: { ...view.tools, evalTweaks: from.tools.evalTweaks } }).toEqual(
      from,
    )
  })
  // Measuring arm: fh-std-h with the session's earliest tool images kept in every request.
  it('fh-std-h-kf is fh-std-h with keep-first-images, nothing else', () => {
    const from = resolvePreset('fh-std-h', { standard, ...presets }).view
    const { view } = resolvePreset('fh-std-h-kf', { standard, ...presets })
    expect(view.tools.evalTweaks).toEqual([...from.tools.evalTweaks, 'keep-first-images'])
    expect(view.tools.evalTweaks).toContain('one-shot-images')
    expect({ ...view, name: from.name, tools: { ...view.tools, evalTweaks: from.tools.evalTweaks } }).toEqual(
      from,
    )
  })
  // Candidate for the next leaderboard version, not one until it is chosen: fh-std-h with every
  // image of one step sent in the next request, and shell shown without its description argument.
  it('fh-std-i is fh-std-h with burst-images and plain-shell-args, nothing else', () => {
    const from = resolvePreset('fh-std-h', { standard, ...presets }).view
    const { view } = resolvePreset('fh-std-i', { standard, ...presets })
    expect(view.tools.evalTweaks).toEqual([...from.tools.evalTweaks, 'burst-images', 'plain-shell-args'])
    expect(view.tools.evalTweaks).toContain('one-shot-images')
    expect({ ...view, name: from.name, tools: { ...view.tools, evalTweaks: from.tools.evalTweaks } }).toEqual(
      from,
    )
  })
  it('fh-std-j is fh-std-h-li with burst-images and plain-shell-args, nothing else', () => {
    const from = resolvePreset('fh-std-h-li', { standard, ...presets }).view
    const { view } = resolvePreset('fh-std-j', { standard, ...presets })
    expect(view.tools.evalTweaks).toEqual([...from.tools.evalTweaks, 'burst-images', 'plain-shell-args'])
    expect(view.tools.evalTweaks).not.toContain('one-shot-images')
    expect({ ...view, name: from.name, tools: { ...view.tools, evalTweaks: from.tools.evalTweaks } }).toEqual(
      from,
    )
  })
  it('fh-std-k is fh-std-j with engine-probe-ok, nothing else', () => {
    const from = resolvePreset('fh-std-j', { standard, ...presets }).view
    const { view } = resolvePreset('fh-std-k', { standard, ...presets })
    expect(view.tools.evalTweaks).toEqual([...from.tools.evalTweaks, 'engine-probe-ok'])
    expect({ ...view, name: from.name, tools: { ...view.tools, evalTweaks: from.tools.evalTweaks } }).toEqual(
      from,
    )
  })
  it('fh-std-l is fh-std-k with spec-fidelity, nothing else', () => {
    const from = resolvePreset('fh-std-k', { standard, ...presets }).view
    const { view } = resolvePreset('fh-std-l', { standard, ...presets })
    expect(view.tools.evalTweaks).toEqual([...from.tools.evalTweaks, 'spec-fidelity'])
    expect({ ...view, name: from.name, tools: { ...view.tools, evalTweaks: from.tools.evalTweaks } }).toEqual(
      from,
    )
  })
  it('fh-std-l2 is fh-std-k with spec-fidelity-2, nothing else, and does not carry the first wording', () => {
    const from = resolvePreset('fh-std-k', { standard, ...presets }).view
    const { view } = resolvePreset('fh-std-l2', { standard, ...presets })
    // Declared on fh-std-k itself, not on fh-std-l: a later change to the first wording's preset
    // must not reach this one.
    expect(presets['fh-std-l2']?.extends).toBe('fh-std-k')
    expect(view.tools.evalTweaks).toEqual([...from.tools.evalTweaks, 'spec-fidelity-2'])
    expect(view.tools.evalTweaks).not.toContain('spec-fidelity')
    expect({ ...view, name: from.name, tools: { ...view.tools, evalTweaks: from.tools.evalTweaks } }).toEqual(
      from,
    )
  })
  it('fh-std-l2-dc2 is fh-std-l2 with delivery-check-2, nothing else', () => {
    const from = resolvePreset('fh-std-l2', { standard, ...presets }).view
    const { view } = resolvePreset('fh-std-l2-dc2', { standard, ...presets })
    // Declared on the preset the full rounds used, so the two differ by this switch alone.
    expect(presets['fh-std-l2-dc2']?.extends).toBe('fh-std-l2')
    expect(view.tools.evalTweaks).toEqual([...from.tools.evalTweaks, 'delivery-check-2'])
    expect(from.tools.evalTweaks).not.toContain('delivery-check-2')
    expect({ ...view, name: from.name, tools: { ...view.tools, evalTweaks: from.tools.evalTweaks } }).toEqual(
      from,
    )
  })
  it('fh-std-l2-dc2-fi is fh-std-l2-dc2 with formal-id-ok, nothing else', () => {
    const from = resolvePreset('fh-std-l2-dc2', { standard, ...presets }).view
    const { view } = resolvePreset('fh-std-l2-dc2-fi', { standard, ...presets })
    // Declared on the final preset, so the two differ by this switch alone.
    expect(presets['fh-std-l2-dc2-fi']?.extends).toBe('fh-std-l2-dc2')
    expect(view.tools.evalTweaks).toEqual([...from.tools.evalTweaks, 'formal-id-ok'])
    expect({ ...view, name: from.name, tools: { ...view.tools, evalTweaks: from.tools.evalTweaks } }).toEqual(
      from,
    )
    // A candidate under test: no other preset of the bundle names the switch.
    for (const [name, doc] of Object.entries(presets)) {
      if (name === 'fh-std-l2-dc2-fi') continue
      const declared = (doc as { tools?: { eval_tweaks?: string[] } }).tools?.eval_tweaks ?? []
      expect(declared, name).not.toContain('formal-id-ok')
    }
  })
  it('the thinking-level arms are fh-mh-t with one level changed and nothing else', () => {
    const base = resolvePreset('fh-mh-t', { standard, ...presets }).view
    expect(base.model.thinking.primary).toBe('max')
    for (const [name, level] of [
      ['fh-mh-t-h', 'high'],
      ['fh-mh-t-l', 'low'],
    ] as const) {
      const { view } = resolvePreset(name, { standard, ...presets })
      expect(view.model.thinking.primary).toBe(level)
      expect({
        ...view,
        name: base.name,
        model: { ...view.model, thinking: { ...view.model.thinking, primary: base.model.thinking.primary } },
      }).toEqual(base)
    }
  })
  // The eval adapter declares thinkingLevelMap {low, high, max} for the benchmark model, and preflight
  // refuses a level the map does not hold, so a preset on any other level errors on every trial.
  // Checked on the declarations: an inherited level comes from fh-std, which is checked here too.
  it('no fh-eval preset declares a thinking level the benchmark model cannot map', () => {
    const mapped = ['low', 'high', 'max']
    // A preset document is typed as loose JSON; this reads the one field the check is about.
    const primaryLevel = (doc: PresetDoc | undefined) =>
      (doc?.model as { thinking?: { primary?: string } } | undefined)?.thinking?.primary
    const declared = Object.entries(presets)
      .map(([name, doc]) => [name, primaryLevel(doc)] as const)
      .filter(([, level]) => level !== undefined)
    expect(declared.length).toBeGreaterThan(2)
    expect(declared.filter(([, level]) => !mapped.includes(level as string))).toEqual([])
    expect(primaryLevel(presets['fh-std'])).toBe('max')
  })
  it('leaves fh-std without the switch', () => {
    expect(resolvePreset('fh-std', { standard, ...presets }).view.tools.evalTweaks).toEqual([])
  })
})
