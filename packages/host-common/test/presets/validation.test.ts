import { presetDefaults } from '@agnes/core'
import { describe, expect, it } from 'vitest'
import { resolvePreset } from '../../src/presets/resolve.js'
import type { PresetDoc } from '../../src/presets/types.js'
import { canonicalJson, sha256hex } from '../../src/profile/canonical.js'

const resolve = (doc: PresetDoc) => resolvePreset('custom', { custom: doc })
describe('merged preset production validation', () => {
  it('validates only after inherited routes are complete and hashes unchanged raw merged content', () => {
    const docs = {
      base: { name: 'base', model: { route: { primary: { route: 'gw', model: 'm' }, fast: 'fast' } } },
      custom: { name: 'custom', extends: 'base', model: { route: { fast: 'other' } } },
    }
    const before = JSON.stringify(docs)
    const result = resolvePreset('custom', docs)
    expect(result.view.model.route).toEqual({ primary: 'gw', fast: 'other' })
    expect(result.view.model.id).toEqual({ primary: 'm' })
    expect(result.doc.model).toEqual({ route: { primary: { route: 'gw', model: 'm' }, fast: 'other' } })
    expect(result.hash).toBe(`sha256-${sha256hex(canonicalJson(result.doc))}`)
    expect(JSON.stringify(docs)).toBe(before)
    expect(() => resolve({ name: 'custom', model: { route: { fast: 'other' } } })).toThrow(
      /E_PRESET_UNSUPPORTED/,
    )
  })
  // Bench build: a preset turns a bench switch on by name. A misspelt name must not silently leave
  // a change off, and a name this build no longer has must not read as if it still did something.
  it('reads tools.eval_tweaks, defaults it to none and refuses an unknown or retired name', () => {
    expect(resolve({ name: 'custom' }).view.tools.evalTweaks).toEqual([])
    const kept = [
      'closed-book',
      'leave-background-running',
      'no-untrusted-envelope',
      'plain-shell-args',
      'spec-fidelity-2',
    ]
    expect(resolve({ name: 'custom', tools: { eval_tweaks: kept } }).view.tools.evalTweaks).toEqual(kept)
    for (const name of kept)
      expect(resolve({ name: 'custom', tools: { eval_tweaks: [name] } }).view.tools.evalTweaks).toEqual([
        name,
      ])
    // Now the build's own behaviour, or folded into `closed-book`, or dropped with the presets that used them.
    const retired = [
      'compact-job-list',
      'oom-notice',
      'protect-harness',
      'container-limits',
      'burst-images',
      'delivery-check-2',
      'engine-reply-rerun',
      'engine-probe-ok',
      'formal-id-ok',
      'one-shot-images',
      'keep-first-images',
      'no-unattended-note',
      'no-turn-time-note',
      'plain-turn-limits',
      'arg-aliases',
      'no-write-chunk-advice',
      'no-retry-hint',
      'short-shell-text',
      'spec-fidelity',
      'minimal-harness',
      'minimal-harness-limits',
    ]
    for (const name of [
      ...retired,
      'plain-shell-arg',
      'spec-fidelit',
      'spec_fidelity',
      'spec-fidelity-3',
      'spec-fidelity2',
      'closed_book',
      'no-such-tweak',
    ])
      expect(() => resolve({ name: 'custom', tools: { eval_tweaks: [name] } }), name).toThrow(
        /E_PRESET_UNSUPPORTED/,
      )
  })
  it('refuses the retired model.id pin, retry alias and recovery spelling', () => {
    for (const fields of [
      { model: { id: { primary: 'legacy' } } },
      { model: { retry: { backoff_ms: 37 } } },
      { recovery: { unknown_child: 'park' } },
    ])
      expect(() => resolve({ name: 'custom', ...fields })).toThrow(/E_PRESET_UNSUPPORTED/)
  })
  it('reads the retry delay and the reconciled fields into the actual core reader', () => {
    const raw = {
      name: 'custom',
      model: { retry: { base_delay_ms: 37 }, timeout_ms: 1234 },
      deferred: { poll_ms: 17 },
      telemetry: { invariants: 'strict' },
      recovery: { unknown_child: 'human' },
    }
    const r = resolve(raw)
    expect(r.view.model.retry.baseDelayMs).toBe(37)
    expect(r.view.model.timeoutMs).toBe(1234)
    expect(r.view.deferred.pollMs).toBe(17)
    expect(r.view.telemetry.invariants).toBe('strict')
    expect(r.view.recovery.unknownChild).toBe('human')
    expect(r.doc).toEqual(raw)
    expect(r.hash).toBe(`sha256-${sha256hex(canonicalJson(raw))}`)
  })
  it('omitted configuration reaches actual core defaults without inserting document fields', () => {
    const r = resolve({ name: 'custom' })
    expect(r.view).toEqual({ ...presetDefaults(), name: 'custom' })
    expect(r.doc).toEqual({ name: 'custom' })
  })
  it.each([
    { tools: { runtime: 'default' } },
    { approval: { policy: 'default' } },
    { loop: { id: 'agnes.default', version: '1.0.0' } },
    { tools: { unknown: true } },
    { model: { retry: { unknown: true } } },
    { deferred: { unknown: true } },
    { custom_script: 'forbidden' },
    { operations: { remove: ['Approval'] } },
    { model: { unknown: true } },
    { approval: { command_policy: [{ tool: 'shell', argv: 'x', action: 'ask', unknown: true }] } },
  ])('rejects unknown keys and protected removals in merged documents: %j', (fields) => {
    expect(() => resolve({ name: 'custom', ...fields })).toThrow(/E_PRESET_UNSUPPORTED/)
  })
})

describe('sandbox.windows_mode', () => {
  it.each(['write-restricted', 'require-full'])('accepts %s', (windows_mode) => {
    expect(resolve({ name: 'custom', sandbox: { level: 'L1', windows_mode } }).doc.sandbox).toEqual({
      level: 'L1',
      windows_mode,
    })
  })
  it.each(['full', 'Write-Restricted', '', true, null, 1, ['write-restricted']])(
    'rejects the value %j',
    (windows_mode) => {
      expect(() => resolve({ name: 'custom', sandbox: { windows_mode } })).toThrow(/E_PRESET_UNSUPPORTED/)
    },
  )
  it('still rejects sibling keys it does not know', () => {
    expect(() => resolve({ name: 'custom', sandbox: { windows: 'write-restricted' } })).toThrow(
      /E_PRESET_UNSUPPORTED/,
    )
  })
})

it('validates inheritance links before merge removes them and keeps minimal-rl standalone', () => {
  expect(() => resolve({ name: 'custom', extends: '' })).toThrow(/invalid extends/)
  expect(() =>
    resolvePreset('minimal-rl', {
      'minimal-rl': { name: 'minimal-rl', extends: 'base' },
      base: { name: 'base' },
    }),
  ).toThrow(/must not extend/)
})
