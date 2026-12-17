import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { NewSessionOptions } from '@agnes/sdk'
import { describe, expect, it, vi } from 'vitest'
import type { TuiApp } from '../src/app.js'
import { runSlash } from '../src/commands.js'
import { FUSION_EXTENSION, type FusionPreview, type FusionSelection } from '../src/fusion-session.js'
import { ModelChooser } from '../src/model-chooser.js'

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

function makeHarness(
  input: { locale?: string; active?: boolean; preset?: string; preview?: FusionPreview } = {},
) {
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
    if (params.service === 'fusion.previewSelection') {
      events.push('service:fusion.previewSelection')
      return { output: preview }
    }
    if (params.service === 'fusion.stageSelection') {
      if (params.input?.clear === true) {
        events.push('service:fusion.stageSelection:clear')
        return { state: 'completed', operationId: params.operationId, output: { cleared: true } }
      }
      events.push('service:fusion.stageSelection')
      return {
        state: 'completed',
        operationId: params.operationId,
        output: { staged: true, resolvedSelection: resolved },
      }
    }
    throw new Error(`unexpected service ${params.service ?? ''}`)
  })
  const newSession = vi.fn(async (_options: NewSessionOptions) => {
    events.push('session:new')
    return created
  })
  const apis = vi.fn(async () => ({
    profile: {
      models: [
        {
          route: 'anthropic',
          id: 'claude-opus-4-6',
          reasoning: true,
          thinkingLevels: ['low', 'medium', 'high'],
        },
        { route: 'openai', id: 'gpt-5-mini', reasoning: true, thinkingLevels: ['low', 'medium'] },
      ],
    },
  }))
  const client = { call, apis, session: { new: newSession } }
  const activeState = { preset: input.active === true ? 'fusion-x' : (input.preset ?? 'standard') }
  const childModels = [
    { id: resolved.planner.selector, enabled: true, reasons: [] },
    { id: resolved.worker.selector, enabled: true, reasons: [] },
  ]
  const capabilities = vi.fn(async () => ({
    preset: activeState.preset,
    bundles: [],
    childModels: activeState.preset === 'fusion-x' ? childModels : [],
  }))
  const setPreset = vi.fn(async (name: string) => {
    events.push(`session:setPreset:${name}`)
    activeState.preset = name
    return { effectiveFromSeq: 5 }
  })
  const setModel = vi.fn(async () => {
    events.push('session:setModel')
    return { effectiveFromSeq: 7 }
  })
  const statusBar = {
    setPreset: vi.fn((name: string) => {
      events.push(`statusBar:setPreset:${name}`)
    }),
    setNotice: vi.fn(),
  }
  const session = { id: 'cur', client, capabilities, setPreset, setModel }
  const app = {
    cwd: '/w/a',
    locale: input.locale ?? 'en',
    profile: 'default',
    refuseSwitch: () => false,
    showError: vi.fn(),
    renderer: { requestRender: vi.fn() },
    o: {},
    session,
    statusBar,
    currentPrimaryModel: (): { route: string; id: string; thinking: string } | undefined =>
      app.models.current,
  } as unknown as TuiApp
  ;(app as { models: ModelChooser }).models = new ModelChooser(
    app,
    () => false,
    () => false,
  )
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
    setPreset,
    setModel,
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
    expect((await runSlash(h.app, '/fusion on planner worker')).text).toContain('route/model')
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
    expect(h.setPreset).not.toHaveBeenCalled()
    await runSlash(h.app, '/new')
    expect(h.events.filter((event) => event === 'service:fusion.stageSelection')).toEqual([])
    expect(h.newSession).toHaveBeenCalledTimes(1)
  })

  it('switches an active session live on /fusion on and hot-updates when already in Fusion', async () => {
    const h = makeHarness()
    const on = await runSlash(h.app, '/fusion on')
    expect(on.text).toContain('Fusion is on for this session and new sessions.')
    expect(h.events).toEqual([
      'service:fusion.previewSelection',
      'service:fusion.stageSelection',
      'session:setPreset:fusion-x',
      'statusBar:setPreset:fusion-x',
      'session:setModel',
    ])
    expect(stageCalls(h.call)[0]?.[1]).toMatchObject({
      input: { sessionKey: 'cur', activateNow: true },
    })
    expect(h.setModel).toHaveBeenCalledWith({
      slot: 'primary',
      route: 'anthropic',
      model: 'claude-opus-4-6',
      thinking: 'high',
    })

    const status = await runSlash(h.app, '/fusion status')
    expect(status.text).toContain(
      'Current session: Fusion (Planner anthropic/claude-opus-4-6 · Worker openai/gpt-5-mini)',
    )

    // Hot-update while already in Fusion: stages with activateNow and updates planner without calling setPreset again.
    h.events.length = 0
    const updated = await runSlash(h.app, '/fusion on anthropic/claude-opus-4-6 openai/gpt-5-mini')
    expect(updated.text).toContain('Fusion models updated for this session and new sessions.')
    expect(h.events).toEqual([
      'service:fusion.previewSelection',
      'service:fusion.stageSelection',
      'session:setModel',
      'statusBar:setPreset:fusion-x',
    ])
    expect(stageCalls(h.call).at(-1)?.[1]).toMatchObject({
      input: {
        sessionKey: 'cur',
        planner: 'anthropic/claude-opus-4-6',
        worker: 'openai/gpt-5-mini',
        activateNow: true,
      },
    })

    // `/fusion models auto` while active hot-updates the pair live as well.
    h.events.length = 0
    const modelsUpdated = await runSlash(h.app, '/fusion models auto')
    expect(modelsUpdated.text).toContain('Fusion model selection updated')
    expect(h.events).toEqual([
      'service:fusion.previewSelection',
      'service:fusion.stageSelection',
      'session:setModel',
    ])
    expect(stageCalls(h.call).at(-1)?.[1]).toMatchObject({
      input: { sessionKey: 'cur', planner: 'auto', worker: 'auto', activateNow: true },
    })

    // If setModel fails while hot-updating an active Fusion session, re-stage the previous live pair.
    h.events.length = 0
    h.setModel.mockRejectedValueOnce(new Error('model rejected'))
    await expect(
      runSlash(h.app, '/fusion models openai/gpt-5-mini anthropic/claude-opus-4-6'),
    ).rejects.toThrow('model rejected')
    expect(stageCalls(h.call).at(-1)?.[1]).toMatchObject({
      input: {
        sessionKey: 'cur',
        planner: 'anthropic/claude-opus-4-6',
        worker: 'openai/gpt-5-mini',
        activateNow: true,
      },
    })

    h.setModel.mockRejectedValueOnce(new Error('enable update rejected'))
    await expect(runSlash(h.app, '/fusion on openai/gpt-5-mini anthropic/claude-opus-4-6')).rejects.toThrow(
      'enable update rejected',
    )
    expect(stageCalls(h.call).at(-1)?.[1]).toMatchObject({
      input: {
        sessionKey: 'cur',
        planner: 'anthropic/claude-opus-4-6',
        worker: 'openai/gpt-5-mini',
        activateNow: true,
      },
    })

    // Syncs app.models.current on /fusion on and /fusion models so Shift+Tab cycles Planner thinking instead of a stale pre-switch model.
    const shiftTabHarness = makeHarness()
    shiftTabHarness.app.models.current = { route: 'openai', id: 'gpt-5-mini', thinking: 'medium' }
    await runSlash(shiftTabHarness.app, '/fusion on')
    expect(shiftTabHarness.app.models.current).toEqual({
      route: 'anthropic',
      id: 'claude-opus-4-6',
      thinking: 'high',
    })
    shiftTabHarness.setModel.mockClear()
    shiftTabHarness.app.models.cycleThinking()
    await vi.waitFor(() =>
      expect(shiftTabHarness.setModel).toHaveBeenCalledWith(
        expect.objectContaining({ slot: 'primary', route: 'anthropic', model: 'claude-opus-4-6' }),
      ),
    )
    shiftTabHarness.app.models.current = { route: 'openai', id: 'gpt-5-mini', thinking: 'medium' }
    await runSlash(shiftTabHarness.app, '/fusion models auto')
    expect(shiftTabHarness.app.models.current).toEqual({
      route: 'anthropic',
      id: 'claude-opus-4-6',
      thinking: 'high',
    })

    // Entering Fusion when setPreset succeeds and setModel throws rolls back setPreset(basePreset) before clearing staged state.
    const enteringFail = makeHarness({ preset: 'code' })
    enteringFail.setModel.mockRejectedValueOnce(new Error('initial planner rejected'))
    await expect(runSlash(enteringFail.app, '/fusion on')).rejects.toThrow('initial planner rejected')
    expect(enteringFail.activeState.preset).toBe('code')
    expect(enteringFail.events).toEqual([
      'service:fusion.previewSelection',
      'service:fusion.stageSelection',
      'session:setPreset:fusion-x',
      'statusBar:setPreset:fusion-x',
      'session:setPreset:code',
      'statusBar:setPreset:code',
      'service:fusion.stageSelection:clear',
    ])

    // If rolling back setPreset(basePreset) also fails, keep statusBar on fusion-x and keep staged selection for before_step self-heal.
    const unrecoverableRollback = makeHarness({ preset: 'code' })
    unrecoverableRollback.setModel.mockRejectedValueOnce(new Error('initial planner rejected'))
    unrecoverableRollback.setPreset.mockImplementation(async (name: string) => {
      unrecoverableRollback.events.push(`session:setPreset:${name}`)
      if (name !== 'fusion-x') throw new Error('rollback preset rejected')
      unrecoverableRollback.activeState.preset = name
      return { effectiveFromSeq: 5 }
    })
    await expect(runSlash(unrecoverableRollback.app, '/fusion on')).rejects.toThrow(
      'initial planner rejected',
    )
    expect(unrecoverableRollback.events).toEqual([
      'service:fusion.previewSelection',
      'service:fusion.stageSelection',
      'session:setPreset:fusion-x',
      'statusBar:setPreset:fusion-x',
      'session:setPreset:code',
    ])
  })

  it('switches an active Fusion session back to standard on /fusion off and disables future sessions', async () => {
    const h = makeHarness()
    await runSlash(h.app, '/fusion on')
    await runSlash(h.app, '/new')
    expect(h.newSession.mock.calls[0]?.[0]).toMatchObject({ preset: 'fusion-x' })
    expect(h.newSession.mock.calls[0]?.[0]).not.toHaveProperty('bundles')

    // If setPreset fails on /fusion off, Fusion staged/allowlist state must NOT be cleared first.
    h.events.length = 0
    h.setPreset.mockRejectedValueOnce(new Error('leave preset rejected'))
    await expect(runSlash(h.app, '/fusion off')).rejects.toThrow('leave preset rejected')
    expect(h.events).toEqual([])

    h.events.length = 0
    const off = await runSlash(h.app, '/fusion off')
    expect(off.text).toContain('Fusion is off for this session and new sessions.')
    expect(h.events).toEqual([
      'session:setPreset:standard',
      'service:fusion.stageSelection:clear',
      'statusBar:setPreset:standard',
    ])
    expect(stageCalls(h.call).at(-1)?.[1]).toMatchObject({
      input: { sessionKey: 'cur', clear: true },
    })

    // Calling /fusion off when already non-Fusion does not touch the active session.
    h.events.length = 0
    expect((await runSlash(h.app, '/fusion off')).text).toBe('Fusion is off for new sessions.')
    expect(h.events).toEqual([])

    await runSlash(h.app, '/new')
    expect(h.events).toEqual(['session:new'])
    expect(h.newSession.mock.calls[1]?.[0]).not.toMatchObject({ preset: 'fusion-x' })
    expect(h.newSession.mock.calls[1]?.[0]).not.toHaveProperty('bundles')
    expect(h.created.setModel).toHaveBeenCalledTimes(1)

    // Restores a non-standard base preset (e.g. code) when leaving Fusion, and clears staged state on setPreset failure.
    const custom = makeHarness({ preset: 'code' })
    await runSlash(custom.app, '/fusion on')
    custom.events.length = 0
    await runSlash(custom.app, '/fusion off')
    expect(custom.events).toEqual([
      'session:setPreset:code',
      'service:fusion.stageSelection:clear',
      'statusBar:setPreset:code',
    ])

    const failing = makeHarness({ preset: 'code' })
    failing.setPreset.mockRejectedValueOnce(new Error('preset rejected'))
    await expect(runSlash(failing.app, '/fusion on')).rejects.toThrow('preset rejected')
    await Promise.resolve()
    expect(failing.events).toContain('service:fusion.stageSelection:clear')
  })

  it('coordinates /preset fusion-x and /preset standard with Fusion staging and clearing', async () => {
    const h = makeHarness()
    const into = await runSlash(h.app, '/preset fusion-x')
    expect(into.text).toBe('preset fusion-x from seq 5')
    expect(h.events).toEqual([
      'service:fusion.stageSelection',
      'session:setPreset:fusion-x',
      'statusBar:setPreset:fusion-x',
      'session:setModel',
    ])
    expect(stageCalls(h.call)[0]?.[1]).toMatchObject({
      input: { sessionKey: 'cur', activateNow: true },
    })

    // If leaving Fusion via /preset <other> fails in setPreset, do not clear Fusion selection or overwrite base preset.
    h.events.length = 0
    h.setPreset.mockRejectedValueOnce(new Error('unknown preset'))
    await expect(runSlash(h.app, '/preset broken')).rejects.toThrow('unknown preset')
    expect(h.events).toEqual([])

    h.events.length = 0
    const out = await runSlash(h.app, '/preset standard')
    expect(out.text).toBe('preset standard from seq 5')
    expect(h.events).toEqual([
      'session:setPreset:standard',
      'service:fusion.stageSelection:clear',
      'statusBar:setPreset:standard',
    ])
    expect(stageCalls(h.call).at(-1)?.[1]).toMatchObject({
      input: { sessionKey: 'cur', clear: true },
    })

    // Entering /preset fusion-x syncs app.models.current; when setModel fails, rolls back setPreset(basePreset) before clearing staged state.
    h.app.models.current = { route: 'openai', id: 'gpt-5-mini', thinking: '' }
    await runSlash(h.app, '/preset fusion-x')
    expect(h.app.models.current).toEqual({
      route: 'anthropic',
      id: 'claude-opus-4-6',
      thinking: 'high',
    })

    const modelFail = makeHarness()
    modelFail.setModel.mockRejectedValueOnce(new Error('switch planner failed'))
    await expect(runSlash(modelFail.app, '/preset fusion-x')).rejects.toThrow('switch planner failed')
    expect(modelFail.activeState.preset).toBe('standard')
    expect(modelFail.events).toEqual([
      'service:fusion.stageSelection',
      'session:setPreset:fusion-x',
      'statusBar:setPreset:fusion-x',
      'session:setPreset:standard',
      'statusBar:setPreset:standard',
      'service:fusion.stageSelection:clear',
    ])

    const stickyStageFail = makeHarness({ preset: 'code' })
    stickyStageFail.setModel.mockRejectedValueOnce(new Error('switch planner failed'))
    stickyStageFail.setPreset.mockImplementation(async (name: string) => {
      stickyStageFail.events.push(`session:setPreset:${name}`)
      if (name !== 'fusion-x') throw new Error('rollback preset failed')
      stickyStageFail.activeState.preset = name
      return { effectiveFromSeq: 5 }
    })
    await expect(runSlash(stickyStageFail.app, '/preset fusion-x')).rejects.toThrow('switch planner failed')
    expect(stickyStageFail.events).toEqual([
      'service:fusion.stageSelection',
      'session:setPreset:fusion-x',
      'statusBar:setPreset:fusion-x',
      'session:setPreset:code',
    ])
  })

  it('stages before session/new with preset fusion-x (no bundle) and preserves the planner', async () => {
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
    })
    expect(options).not.toHaveProperty('bundles')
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
    h.call.mockClear()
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

  it('refuses primary model rewrites while in Fusion and unlocks immediately after /fusion off', async () => {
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

      // Leaving Fusion live must immediately unlock primary model writes on the same session.
      await runSlash(h.app, '/fusion off')
      const unlocked = await runSlash(h.app, '/model primary openai/gpt-5-mini')
      expect(unlocked.text).toContain('model from seq 7')
      expect(existsSync(mutable.composerSelectionPath)).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('restores the pre-Fusion primary model and syncs app.models.current on /fusion off and /preset standard', async () => {
    const h = makeHarness()
    h.app.models.current = { route: 'openai', id: 'gpt-5-mini', thinking: 'medium' }
    await runSlash(h.app, '/fusion on')
    expect(h.app.models.current).toEqual({
      route: 'anthropic',
      id: 'claude-opus-4-6',
      thinking: 'high',
    })

    h.setModel.mockClear()
    await runSlash(h.app, '/fusion off')
    expect(h.setModel).toHaveBeenCalledWith({
      slot: 'primary',
      route: 'openai',
      model: 'gpt-5-mini',
      thinking: 'medium',
    })
    expect(h.app.models.current).toEqual({
      route: 'openai',
      id: 'gpt-5-mini',
      thinking: 'medium',
    })

    // Also restores pre-Fusion primary model when entering via /preset fusion-x and exiting via /preset standard.
    await runSlash(h.app, '/preset fusion-x')
    expect(h.app.models.current).toEqual({
      route: 'anthropic',
      id: 'claude-opus-4-6',
      thinking: 'high',
    })
    h.setModel.mockClear()
    await runSlash(h.app, '/preset standard')
    expect(h.setModel).toHaveBeenCalledWith({
      slot: 'primary',
      route: 'openai',
      model: 'gpt-5-mini',
      thinking: 'medium',
    })
    expect(h.app.models.current).toEqual({
      route: 'openai',
      id: 'gpt-5-mini',
      thinking: 'medium',
    })
  })
})
