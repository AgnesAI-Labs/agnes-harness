import { describe, expect, it } from 'vitest'
import { nudgeSection, protocolSection, workerSection } from '../src/prompts/protocol.js'
import type { FusionSelection } from '../src/types.js'

function roleTarget(overrides: Partial<FusionSelection['planner']>): FusionSelection['planner'] {
  return {
    route: 'primary',
    model: 'planner-model',
    selector: 'primary/planner-model',
    canonicalId: 'planner-model',
    reasoning: true,
    input: ['text', 'image'],
    supportedThinking: ['low', 'medium', 'high'],
    defaultThinking: 'high',
    costKnown: true,
    ...overrides,
  }
}

function selection(): FusionSelection {
  return {
    schemaVersion: 1,
    snapshotId: 'snap-1',
    mode: { planner: 'auto', worker: 'auto' },
    planner: roleTarget({
      model: 'planner-model',
      selector: 'primary/planner-model',
      canonicalId: 'planner-model',
      defaultThinking: 'high',
    }),
    worker: roleTarget({
      model: 'worker-model',
      selector: 'primary/worker-model',
      canonicalId: 'worker-model',
      input: ['text'],
      reasoning: false,
      supportedThinking: [],
      defaultThinking: null,
    }),
    rationale: { strategy: 'benchmark-priced', warnings: [] },
  }
}

describe('fusion-x prompt sections', () => {
  it('renders the protocol as a frozen stable-section with session-locked model fields', () => {
    const section = protocolSection(selection())
    expect(section.id).toBe('fusion-x:protocol')
    expect(section.order).toBe(184)
    expect(section.delivery).toBeUndefined()
    expect(section.content).toContain('<fusion_x_protocol>')
    expect(section.content).toContain('</fusion_x_protocol>')
    expect(section.content).toContain(
      '"primary/planner-model" [input: text/image | thinking: low/medium/high]',
    )
    expect(section.content).toContain('"primary/worker-model" [input: text | thinking: default]')
    expect(section.content).toContain('Normal main-loop execution level: default')
    expect(section.content).toContain('A new Worker child cannot inherit low/medium/high.')
    expect(section.content).toContain('isolation: "shared"')
    // The on-demand handbook moved to the native main skill; the protocol only points at it.
    expect(section.content).toContain('skill_read({ name: "subagent-coordination" })')
    expect(section.content).toContain('fusion_set_thinking({level:"restore"})')
    expect(section.content).not.toContain('fusion_guide')
    // The protocol must never embed mutable runtime state (tier, current thinking level, counters).
    expect(section.content).not.toContain('snap-1')
  })

  it('recommends a cheaper tier only with positive pricing evidence and renders the actual review level', () => {
    const pair = selection()
    const priced: FusionSelection = {
      ...pair,
      planner: { ...pair.planner, blendedCost: 2 },
      worker: {
        ...pair.worker,
        reasoning: true,
        supportedThinking: ['low', 'high'],
        defaultThinking: 'low',
        blendedCost: 1,
      },
    }
    const { content } = protocolSection(priced)
    expect(content).toContain('lower estimated blended token rate')
    expect(content).toContain('Normal review level: high')
    expect(content).toContain('Normal main-loop execution level: low')
    expect(content).toContain('A new Worker child cannot inherit medium.')
    expect(content).toContain('fusion_set_thinking({level:"medium"})')
    expect(protocolSection({ ...priced, worker: { ...priced.worker, blendedCost: 3 } }).content).toContain(
      'no estimated price advantage',
    )
    const unknown = protocolSection({
      ...priced,
      planner: { ...priced.planner, costKnown: false, supportedThinking: [], defaultThinking: null },
    })
    expect(unknown.content).toContain('Relative price unknown')
    expect(unknown.content).toContain('Normal review level: default')
    expect(unknown.content).not.toMatch(/fusion_set_thinking\(\{level:"(?:low|medium)"/)
  })

  it('only recommends supported working levels strictly below normal Planner review', () => {
    const pair = selection()
    const route = (planner: FusionSelection['planner']) => protocolSection({ ...pair, planner }).content
    for (const levels of [
      ['low', 'high', 'max'],
      ['medium', 'low', 'high'],
    ] as const) {
      const content = route(roleTarget({ supportedThinking: [...levels] }))
      expect(content).toContain('fusion_set_thinking({level:"low"})')
      expect(content).toContain('Normal review level: high')
      expect(content.includes('fusion_set_thinking({level:"medium"})')).toBe(
        levels.some((level) => level === 'medium'),
      )
    }
    expect(route(roleTarget({ supportedThinking: ['medium', 'high'] }))).toContain(
      'fusion_set_thinking({level:"medium"})',
    )
    for (const planner of [
      roleTarget({ supportedThinking: ['minimal', 'high', 'max'] }),
      roleTarget({ defaultThinking: 'low' }),
      roleTarget({ supportedThinking: ['medium', 'high'], defaultThinking: 'medium' }),
      roleTarget({ defaultThinking: null }),
      roleTarget({ defaultThinking: 'xhigh' }),
    ])
      expect(route(planner)).not.toMatch(/fusion_set_thinking\(\{level:"(?:low|medium)"/)
  })

  it('is byte-stable across calls for the same immutable selection', () => {
    const a = protocolSection(selection())
    const b = protocolSection(selection())
    expect(a.content).toBe(b.content)
  })

  it('renders the worker rules as a compile-time constant stable-section', () => {
    expect(workerSection.id).toBe('fusion-x:worker')
    expect(workerSection.order).toBe(185)
    expect(workerSection.delivery).toBeUndefined()
    expect(workerSection.content).toContain('<fusion_x_worker_rules>')
    expect(workerSection.content).toContain('main-session only')
    expect(workerSection.content).not.toContain('skill_read')
    // No placeholders may leak into the worker constant.
    expect(workerSection.content).not.toMatch(/\{\{[A-Z_]+\}\}/)
  })

  it('wraps nudges as sticky live-notes without adding a prefix', () => {
    const section = nudgeSection('[fusion-x guardrail] restore planner depth')
    expect(section.id).toBe('fusion-x:nudge')
    expect(section.order).toBe(186)
    expect(section.delivery).toBe('live-note')
    expect(section.content).toBe('[fusion-x guardrail] restore planner depth')
    expect(nudgeSection('x').content).toBe('x')
  })
})
