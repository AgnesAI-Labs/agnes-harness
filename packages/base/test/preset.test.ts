import { readFileSync } from 'node:fs'
import { presetDefaults, readPreset } from '@agnes/core'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { PACKAGE_NAME, parsePreset, presets } from '../src/index.js'

const text = readFileSync(new URL('../presets/base.yaml', import.meta.url), 'utf8')
const doc = parse(text) as Record<string, unknown>

/**
 * The keys a base preset has to carry. protocol's `validatePreset` and the document schema behind
 * it do not exist yet, so the shape is checked here directly; every assertion below is one that
 * schema will subsume, and none of them is weaker than "the parser returned an object".
 */
const REQUIRED_KEYS = [
  'name',
  'tools',
  'compaction',
  'checkpoint',
  'budget',
  'approval',
  'sandbox',
  'loop',
  'repair',
  'verifier',
  'subagent',
  'telemetry',
  'recovery',
  'ext',
  'locale',
]

/**
 * A product package's recipe adds these; the root carries none of them. `extends` is on the list
 * because the root is what everything else extends, so it may not extend anything itself.
 */
const PRODUCT_KEYS = ['model', 'prompt_sections', 'disclosure', 'surfaces', 'extends', 'ext_ui', 'hooks']

const at = (path: string): unknown =>
  path
    .split('.')
    .reduce<unknown>(
      (a, k) => (a && typeof a === 'object' ? (a as Record<string, unknown>)[k] : undefined),
      doc,
    )

describe('presets/base.yaml', () => {
  it('is the document the package exports, under the name it declares', () => {
    expect(presets.base).toEqual(doc)
    expect(Object.keys(presets)).toEqual(['base'])
    expect(presets.base?.name).toBe('base')
    expect(PACKAGE_NAME).toBe('@agnes/base')
  })

  it('carries every required key', () => {
    for (const k of REQUIRED_KEYS) expect(doc, k).toHaveProperty(k)
  })

  it('carries no product opinion', () => {
    for (const k of PRODUCT_KEYS) expect(doc, k).not.toHaveProperty(k)
  })
})

/**
 * The document is snake_case and the kernel reads it by exact path, keeping its own default for a
 * key spelled any other way. So a misspelling here is silent, and the only thing that catches it is
 * asserting the paths exist in the document rather than asserting the resolved view - which would
 * report the default and look correct.
 */
describe('every key the kernel reads is spelled the way the kernel spells it', () => {
  const PATHS = [
    'tools.timeout_ms',
    'tools.output_max_bytes',
    'tools.timeouts',
    'budget.preflight',
    'budget.per_request_cap',
    'budget.on_exceed',
    'budget.max_steps',
    'approval.timeout_ms',
    'approval.on_unavailable',
    'approval.pending_ttl_ms',
    'sandbox.on_unavailable',
    'verifier.timeout_ms',
    'verifier.default_tier',
    'repair.timeout_ms',
    'compaction.enabled',
    'compaction.reserve_tokens',
    'compaction.keep_recent_tokens',
    'telemetry.invariants',
    'telemetry.timing',
    'recovery.unknown_child',
    'subagent.max_depth',
    'ext.events_per_turn',
  ]

  it.each(PATHS)('%s is present in the document', (path) => {
    // `per_request_cap` is deliberately null, which is a value and not an absence.
    expect(at(path), path).not.toBeUndefined()
  })

  it('resolves through the kernel reader to the values the document states', () => {
    const view = readPreset(doc, 'base')
    expect(view.name).toBe('base')
    expect(view.budget.maxSteps).toBe(at('budget.max_steps'))
    expect(view.budget.perRequestCap).toBe(null)
    expect(view.approval.pendingTtlMs).toBe(at('approval.pending_ttl_ms'))
    expect(view.compaction.reserveTokens).toBe(at('compaction.reserve_tokens'))
    // The view counts the total depth; the document counts what a subagent may add.
    expect(view.depthLimit).toBe((at('subagent.max_depth') as number) + 1)
  })

  it('distinguishes explicit product policy from values equal to the kernel default', () => {
    const d = presetDefaults()
    const fromDoc = readPreset(doc, 'base')
    const fromNothing = readPreset({}, 'base')
    expect(fromDoc.budget).toEqual(fromNothing.budget)
    expect(fromDoc.approval).toEqual(fromNothing.approval)
    expect(fromDoc.compaction).toEqual(fromNothing.compaction)
    expect(fromDoc.budget).toEqual(d.budget)
    expect(fromDoc.approval).toEqual(d.approval)
    expect(fromDoc.compaction).toEqual(d.compaction)
    // Product default: Base ships worktree isolation. Kernel empty-doc fallback remains shared.
    expect(fromDoc.isolation).toBe('worktree')
    expect(fromNothing.isolation).toBe('shared')
    expect(fromDoc).toEqual({
      ...fromNothing,
      isolation: 'worktree',
      tools: {
        ...fromNothing.tools,
        timeouts: { shell: 600000, job_output: 310000 },
      },
    })
  })
})

describe('parsePreset', () => {
  it('refuses a document filed under a name it does not declare', () => {
    expect(() => parsePreset(text, 'standard')).toThrow(/declares name=base/)
  })

  it('refuses a document that is not a mapping', () => {
    expect(() => parsePreset('- a\n- b\n', 'base')).toThrow(/not a mapping/)
    expect(() => parsePreset('null\n', 'base')).toThrow(/not a mapping/)
  })
})
