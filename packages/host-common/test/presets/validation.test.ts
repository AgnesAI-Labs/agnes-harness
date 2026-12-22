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
  // FrontierHarness bench build: fh-lean turns on its changes by name; a misspelt name must not
  // silently leave a change off, so both arms would run the same harness.
  it('reads tools.eval_tweaks, defaults it to none and refuses an unknown name', () => {
    expect(resolve({ name: 'custom' }).view.tools.evalTweaks).toEqual([])
    expect(
      resolve({ name: 'custom', tools: { eval_tweaks: ['arg-aliases', 'compact-job-list'] } }).view.tools
        .evalTweaks,
    ).toEqual(['arg-aliases', 'compact-job-list'])
    expect(
      resolve({ name: 'custom', tools: { eval_tweaks: ['no-write-chunk-advice'] } }).view.tools.evalTweaks,
    ).toEqual(['no-write-chunk-advice'])
    expect(
      resolve({ name: 'custom', tools: { eval_tweaks: ['minimal-harness'] } }).view.tools.evalTweaks,
    ).toEqual(['minimal-harness'])
    expect(
      resolve({ name: 'custom', tools: { eval_tweaks: ['minimal-harness', 'minimal-harness-limits'] } }).view
        .tools.evalTweaks,
    ).toEqual(['minimal-harness', 'minimal-harness-limits'])
    expect(
      resolve({ name: 'custom', tools: { eval_tweaks: ['closed-book', 'one-shot-images'] } }).view.tools
        .evalTweaks,
    ).toEqual(['closed-book', 'one-shot-images'])
    expect(
      resolve({
        name: 'custom',
        tools: { eval_tweaks: ['leave-background-running', 'no-untrusted-envelope'] },
      }).view.tools.evalTweaks,
    ).toEqual(['leave-background-running', 'no-untrusted-envelope'])
    expect(
      resolve({
        name: 'custom',
        tools: {
          eval_tweaks: ['oom-notice', 'protect-harness', 'container-limits', 'engine-reply-rerun'],
        },
      }).view.tools.evalTweaks,
    ).toEqual(['oom-notice', 'protect-harness', 'container-limits', 'engine-reply-rerun'])
    expect(
      resolve({ name: 'custom', tools: { eval_tweaks: ['one-shot-images', 'keep-first-images'] } }).view.tools
        .evalTweaks,
    ).toEqual(['one-shot-images', 'keep-first-images'])
    expect(
      resolve({ name: 'custom', tools: { eval_tweaks: ['closed-book', 'engine-probe-ok'] } }).view.tools
        .evalTweaks,
    ).toEqual(['closed-book', 'engine-probe-ok'])
    expect(
      resolve({
        name: 'custom',
        tools: { eval_tweaks: ['one-shot-images', 'burst-images', 'plain-shell-args'] },
      }).view.tools.evalTweaks,
    ).toEqual(['one-shot-images', 'burst-images', 'plain-shell-args'])
    expect(
      resolve({ name: 'custom', tools: { eval_tweaks: ['closed-book', 'spec-fidelity'] } }).view.tools
        .evalTweaks,
    ).toEqual(['closed-book', 'spec-fidelity'])
    expect(
      resolve({ name: 'custom', tools: { eval_tweaks: ['closed-book', 'spec-fidelity-2'] } }).view.tools
        .evalTweaks,
    ).toEqual(['closed-book', 'spec-fidelity-2'])
    expect(
      resolve({ name: 'custom', tools: { eval_tweaks: ['spec-fidelity-2', 'delivery-check-2'] } }).view.tools
        .evalTweaks,
    ).toEqual(['spec-fidelity-2', 'delivery-check-2'])
    expect(
      resolve({ name: 'custom', tools: { eval_tweaks: ['closed-book', 'formal-id-ok'] } }).view.tools
        .evalTweaks,
    ).toEqual(['closed-book', 'formal-id-ok'])
    for (const near of [
      'burst-image',
      'plain-shell-arg',
      'spec-fidelit',
      'spec_fidelity',
      'spec-fidelity-3',
      'spec-fidelity2',
      'delivery-check',
      'delivery-check-3',
      'delivery_check_2',
      'formal-id-o',
      'formal_id_ok',
      'formal-id-ok-2',
    ])
      expect(() => resolve({ name: 'custom', tools: { eval_tweaks: [near] } })).toThrow(
        /E_PRESET_UNSUPPORTED/,
      )
    expect(() => resolve({ name: 'custom', tools: { eval_tweaks: ['minimal-harnes'] } })).toThrow(
      /E_PRESET_UNSUPPORTED/,
    )
    expect(() => resolve({ name: 'custom', tools: { eval_tweaks: ['no-such-tweak'] } })).toThrow(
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
