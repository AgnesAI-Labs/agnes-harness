import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { NewSessionOptions } from '@agnes/sdk'
import { describe, expect, it, vi } from 'vitest'
import type { TuiApp } from '../src/app.js'
import { runSlash } from '../src/commands.js'
import {
  FUSION_BUNDLE,
  FUSION_EXTENSION,
  type FusionPreview,
  type FusionSelection,
} from '../src/fusion-session.js'

type CallParams = {
  service?: string
  operationId?: string
  input?: Record<string, unknown>
}

const target = (
  route: string,
  model: string,
  defaultThinking: 'medium' | 'high',
): FusionSelection['planner'] => ({
  route,
  model,
  selector: `${route}/${model}`,
  canonicalId: model,
  reasoning: true,
  input: ['text'],
  supportedThinking: ['low', 'medium', 'high'],
  defaultThinking,
  costKnown: true,
})

function selection(mode: 'auto' | 'manual' = 'auto'): FusionSelection {
  return {
    schemaVersion: 1,
    snapshotId: 'snapshot-test',
    mode: { planner: mode, worker: mode },
    planner: target('anthropic', 'claude-opus-4-6', 'high'),
    worker: target('openai', 'gpt-5-mini', 'medium'),
    rationale: { strategy: mode === 'manual' ? 'manual' : 'benchmark-priced', warnings: [] },
  }
}

function previewFor(value: FusionSelection): FusionPreview {
  return {
    eligible: true,
    distinctCanonicalCount: 2,
    models: [
      { selector: value.planner.selector, canonicalId: value.planner.canonicalId },
      { selector: value.worker.selector, canonicalId: value.worker.canonicalId },
    ],
    resolvedSelection: value,
    rationale: value.rationale,
  }
}

function makeHarness(input: { locale?: string; active?: boolean; preview?: FusionPreview } = {}) {
  const events: string[] = []
  const resolved = input.preview?.resolvedSelection ?? selection()
  const preview = input.preview ?? previewFor(resolved)
  const created = {
    id: 'created',
    setModel: vi.fn(async () => ({ effectiveFromSeq: 1 })),
    setYolo: vi.fn(async () => ({ effectiveFromSeq: 1 })),
  }
  const call = vi.fn(async (method: string, params: CallParams): Promise<unknown> => {
    if (method !== '_agnes/v1/extension.callScoped') throw new Error(`unexpected method ${method}`)
    events.push(`service:${params.service ?? ''}`)
    if (params.service === 'fusion.previewSelection') return { output: preview }
    if (params.service === 'fusion.stageSelection')
      return {
        state: 'completed',
        operationId: params.operationId,
        output: { staged: true, resolvedSelection: resolved },
      }
    throw new Error(`unexpected service ${params.service ?? ''}`)
  })
  const newSession = vi.fn(async (_options: NewSessionOptions) => {
    events.push('session:new')
    return created
  })
  const client = { call, session: { new: newSession } }
  const activeState = { active: input.active === true }
  const childModels = [
    { id: resolved.planner.selector, enabled: true, reasons: [] },
    { id: resolved.worker.selector, enabled: true, reasons: [] },
  ]
  const capabilities = vi.fn(async () => ({
    preset: activeState.active ? 'fusion-x' : 'standard',
    bundles: activeState.active ? [FUSION_BUNDLE] : [],
    childModels: activeState.active ? childModels : [],
  }))
  const setModel = vi.fn(async () => ({ effectiveFromSeq: 7 }))
  const setPreset = vi.fn(async () => ({ effectiveFromSeq: 8 }))
  const statusBar = { setPreset: vi.fn() }
  const session = { id: 'cur', client, capabilities, setModel, setPreset }
  const app = {
    cwd: '/w/a',
    locale: input.locale ?? 'en',
    profile: 'default',
    refuseSwitch: () => false,
    o: {},
    session,
    statusBar,
    currentPrimaryModel: () => undefined,
  } as unknown as TuiApp
  return {
    app,
    call,
    newSession,
    created,
    events,
    capabilities,
    activeState,
    resolved,
    preview,
    setModel,
    setPreset,
    statusBar,
  }
}

const stageCalls = (call: ReturnType<typeof vi.fn>) =>
  call.mock.calls.filter(([, params]) => (params as CallParams).service === 'fusion.stageSelection')

describe('/fusion command', () => {
  it.each([
    ['en', 'New sessions: off', 'Current session: not Fusion', 'Preview: Planner anthropic/claude-opus-4-6'],
    ['zh-CN', '新会话：关闭', '当前会话：非 Fusion', '预览：Planner anthropic/claude-opus-4-6'],
  ])('bare status previews through the real service in %s', async (locale, next, current, previewLine) => {
    const h = makeHarness({ locale })
    const result = await runSlash(h.app, '/fusion')
    expect(h.call).toHaveBeenCalledWith('_agnes/v1/extension.callScoped', {
      extension: FUSION_EXTENSION,
      service: 'fusion.previewSelection',
      input: {},
    })
    expect(result.presentation).toBe('transcript')
    expect(result.text).toContain(next)
    expect(result.text).toContain(current)
    expect(result.text).toContain(previewLine)
  })

  it('rejects malformed command and selector shapes without a preview call', async () => {
    const h = makeHarness()
    for (const line of ['/fusion wat', '/fusion on now', '/fusion models auto auto extra']) {
      const result = await runSlash(h.app, line)
      expect(result.text).toContain('usage: /fusion [on|off|status]')
    }
    expect((await runSlash(h.app, '/fusion models planner worker')).text).toContain('route/model')
    expect(h.call).not.toHaveBeenCalled()
  })

  it('stores a valid manual pair only after the service accepts it', async () => {
    const manual = selection('manual')
    const h = makeHarness({ preview: previewFor(manual) })
    const result = await runSlash(h.app, '/fusion models anthropic/claude-opus-4-6 openai/gpt-5-mini')
    expect(result.text).toContain('Fusion model selection saved')
    expect(h.call.mock.calls[0]?.[1]).toMatchObject({
      service: 'fusion.previewSelection',
      input: { planner: 'anthropic/claude-opus-4-6', worker: 'openai/gpt-5-mini' },
    })
    h.call.mockClear()
    await runSlash(h.app, '/fusion status')
    expect(h.call.mock.calls[0]?.[1]).toMatchObject({
      input: { planner: 'anthropic/claude-opus-4-6', worker: 'openai/gpt-5-mini' },
    })
    await runSlash(h.app, '/fusion models auto')
    expect(h.call.mock.calls.at(-1)?.[1]).toMatchObject({
      input: { planner: 'auto', worker: 'auto' },
    })
    h.call.mockClear()
    await runSlash(h.app, '/fusion status')
    expect(h.call.mock.calls[0]?.[1]).toMatchObject({
      input: { planner: 'auto', worker: 'auto' },
    })
  })

  it('keeps the previous choice when the service rejects a manual pair', async () => {
    const rejected: FusionPreview = {
      eligible: true,
      distinctCanonicalCount: 2,
      models: [],
      resolvedSelection: null,
      rationale: null,
      error: 'planner and worker must use distinct canonical models',
    }
    const h = makeHarness({ preview: rejected })
    const result = await runSlash(h.app, '/fusion models anthropic/same anthropic/same')
    expect(result.text).toContain('Fusion selection rejected')
    expect(result.text).toContain('distinct canonical models')
    h.call.mockClear()
    h.call.mockImplementation(async (_method: string, params: CallParams) => {
      if (params.service === 'fusion.previewSelection') return { output: previewFor(selection()) }
      throw new Error('unexpected service')
    })
    await runSlash(h.app, '/fusion status')
    expect(h.call.mock.calls[0]?.[1]).toMatchObject({ input: {} })
  })

  it('refuses to enable fusion when the real preview has no resolved selection', async () => {
    const rejected: FusionPreview = {
      eligible: false,
      distinctCanonicalCount: 1,
      models: [],
      resolvedSelection: null,
      rationale: null,
      error: 'at least two distinct models are required',
    }
    const h = makeHarness({ preview: rejected })
    const result = await runSlash(h.app, '/fusion on')
    expect(result.text).toContain('Fusion is unavailable')
    await runSlash(h.app, '/new')
    expect(h.events.filter((event) => event === 'service:fusion.stageSelection')).toEqual([])
    expect(h.newSession).toHaveBeenCalledTimes(1)
  })

  it('locks mutations inside an active fusion session and reads childModels as the authoritative pair', async () => {
    const h = makeHarness({ active: true })
    const status = await runSlash(h.app, '/fusion status')
    expect(status.text).toContain(
      'Current session: Fusion (Planner anthropic/claude-opus-4-6 · Worker openai/gpt-5-mini)',
    )
    for (const line of ['/fusion models auto', '/fusion on', '/preset standard']) {
      expect((await runSlash(h.app, line)).text).toContain('selection is locked')
    }
    expect(h.setPreset).not.toHaveBeenCalled()
    expect((await runSlash(h.app, '/preset fusion-x')).text).toBe('preset fusion-x')
    expect(h.setPreset).not.toHaveBeenCalled()
    expect(h.statusBar.setPreset).toHaveBeenCalledWith('fusion-x')
    expect((await runSlash(h.app, '/fusion models')).text).toContain('Preview: Planner')
    expect(h.events.filter((event) => event === 'service:fusion.stageSelection')).toEqual([])

    const plain = makeHarness({ active: false })
    expect((await runSlash(plain.app, '/preset fusion-x')).text).toContain('selection is locked')
    expect(plain.setPreset).not.toHaveBeenCalled()
    expect((await runSlash(plain.app, '/preset minimal')).text).toBe('preset minimal from seq 8')
    expect(plain.setPreset).toHaveBeenCalledWith('minimal')
  })

  it('lets an active fusion session turn off only the next-session preference', async () => {
    const h = makeHarness()
    await runSlash(h.app, '/fusion on')
    await runSlash(h.app, '/new')
    expect(h.newSession.mock.calls[0]?.[0]).toMatchObject({ preset: 'fusion-x', bundles: [FUSION_BUNDLE] })
    h.activeState.active = true
    expect((await runSlash(h.app, '/fusion off')).text).toContain('Fusion is off for new sessions')
    h.events.length = 0
    await runSlash(h.app, '/new')
    expect(h.events).toEqual(['session:new'])
    expect(h.newSession.mock.calls[1]?.[0]).not.toMatchObject({ preset: 'fusion-x' })
    expect(h.newSession.mock.calls[1]?.[0]).not.toHaveProperty('bundles')
    expect(h.created.setModel).toHaveBeenCalledTimes(1)
  })

  it('stages before session/new, mounts the session preset/bundle, and preserves the planner', async () => {
    const h = makeHarness()
    await runSlash(h.app, '/fusion on')
    h.events.length = 0
    const result = await runSlash(h.app, '/new')
    expect(result.switchSession).toBe(h.created)
    expect(h.events).toEqual(['service:fusion.stageSelection', 'session:new'])
    const stage = stageCalls(h.call).at(-1)?.[1] as CallParams
    expect(stage.operationId).toMatch(/^fusion-stage-/)
    expect(stage.input).toEqual({ sessionKey: expect.any(String) })
    const options = h.newSession.mock.calls.at(-1)?.[0] as NewSessionOptions
    expect(options).toMatchObject({
      cwd: '/w/a',
      sessionKey: stage.input?.sessionKey,
      preset: 'fusion-x',
      bundles: [FUSION_BUNDLE],
    })
    expect(h.created.setModel).toHaveBeenCalledWith({
      slot: 'primary',
      route: 'anthropic',
      model: 'claude-opus-4-6',
      thinking: 'high',
    })
  })

  it('stages explicit auto selectors rather than omitting them', async () => {
    const h = makeHarness()
    await runSlash(h.app, '/fusion models auto')
    await runSlash(h.app, '/fusion on')
    await runSlash(h.app, '/new')
    const stage = stageCalls(h.call).at(-1)?.[1] as CallParams
    expect(stage.input).toMatchObject({ planner: 'auto', worker: 'auto' })
  })

  it('stages manual selectors and mints a unique operation id for each session attempt', async () => {
    const h = makeHarness()
    await runSlash(h.app, '/fusion models anthropic/claude-opus-4-6 openai/gpt-5-mini')
    await runSlash(h.app, '/fusion on')
    await runSlash(h.app, '/new')
    await runSlash(h.app, '/new')
    const stages = stageCalls(h.call).map(([, params]) => params as CallParams)
    expect(stages).toHaveLength(2)
    expect(stages[0]?.input).toMatchObject({
      planner: 'anthropic/claude-opus-4-6',
      worker: 'openai/gpt-5-mini',
    })
    expect(stages[0]?.operationId).not.toBe(stages[1]?.operationId)
    expect(stages[0]?.input?.sessionKey).not.toBe(stages[1]?.input?.sessionKey)
  })

  it('does not create a session when the stage effect is not completed', async () => {
    const h = makeHarness()
    await runSlash(h.app, '/fusion on')
    h.call.mockImplementation(async (_method: string, params: CallParams) => {
      if (params.service === 'fusion.stageSelection')
        return { state: 'refused', operationId: params.operationId, code: 'DENIED' }
      if (params.service === 'fusion.previewSelection') return { output: h.preview }
      throw new Error('unexpected service')
    })
    await expect(runSlash(h.app, '/new')).rejects.toThrow('fusion stageSelection did not complete')
    expect(h.newSession).not.toHaveBeenCalled()
  })

  it('does not create a session when the stage receipt belongs to another operation', async () => {
    const h = makeHarness()
    await runSlash(h.app, '/fusion on')
    h.call.mockImplementation(async (_method: string, params: CallParams) => {
      if (params.service === 'fusion.stageSelection')
        return {
          state: 'completed',
          operationId: `${params.operationId ?? ''}-other`,
          output: { staged: true, resolvedSelection: h.resolved },
        }
      if (params.service === 'fusion.previewSelection') return { output: h.preview }
      throw new Error('unexpected service')
    })
    await expect(runSlash(h.app, '/new')).rejects.toThrow('operation id mismatch')
    expect(h.newSession).not.toHaveBeenCalled()
  })

  it('leaves new sessions untouched while fusion is off', async () => {
    const h = makeHarness()
    const result = await runSlash(h.app, '/new')
    expect(result.switchSession).toBe(h.created)
    expect(h.events).toEqual(['session:new'])
    expect(h.newSession.mock.calls[0]?.[0]).not.toMatchObject({ preset: 'fusion-x' })
    expect(h.newSession.mock.calls[0]?.[0]).not.toHaveProperty('bundles')
    expect(h.created.setModel).not.toHaveBeenCalled()
  })

  it('keeps ordinary primary model writes and memory unchanged outside fusion sessions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'plain-model-write-'))
    try {
      const h = makeHarness()
      const memory = join(dir, 'composer-selection.json')
      ;(h.app as unknown as { composerSelectionPath?: string }).composerSelectionPath = memory
      const result = await runSlash(h.app, '/model primary openai/gpt-5-mini')
      expect(result.text).toContain('model from seq 7')
      expect(h.setModel).toHaveBeenCalledWith({
        slot: 'primary',
        route: 'openai',
        model: 'gpt-5-mini',
      })
      expect(existsSync(memory)).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('refuses primary model rewrites in a fusion session without polluting model memory', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fusion-model-lock-'))
    try {
      const h = makeHarness({ active: true })
      const mutable = h.app as unknown as {
        composerSelectionPath?: string
        currentPrimaryModel(): { route: string; id: string; thinking: string }
      }
      mutable.composerSelectionPath = join(dir, 'composer-selection.json')
      mutable.currentPrimaryModel = () => ({
        route: 'anthropic',
        id: 'claude-opus-4-6',
        thinking: 'high',
      })
      const locked = await runSlash(h.app, '/model primary openai/gpt-5-mini')
      expect(locked.text).toContain('Fusion locks the primary model')
      expect(h.setModel).not.toHaveBeenCalled()
      expect(existsSync(mutable.composerSelectionPath)).toBe(false)

      const same = await runSlash(h.app, '/model primary anthropic/claude-opus-4-6 high')
      expect(same.text).toContain('model from seq 7')
      expect(h.setModel).toHaveBeenCalledWith({
        slot: 'primary',
        route: 'anthropic',
        model: 'claude-opus-4-6',
        thinking: 'high',
      })
      expect(existsSync(mutable.composerSelectionPath)).toBe(false)

      await runSlash(h.app, '/model fast openai/gpt-5-mini')
      expect(h.setModel).toHaveBeenCalledWith({
        slot: 'fast',
        route: 'openai',
        model: 'gpt-5-mini',
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
