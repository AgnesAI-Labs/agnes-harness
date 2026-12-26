/** @vitest-environment happy-dom */
import type { Session } from '@agnes/sdk/browser'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FusionComposer, type FusionView } from '../src/app/fusion-composer.js'
import { SessionBindingOwner } from '../src/app/session-owner.js'
import { createSubmissionController } from '../src/app/submission-controller.js'
import { SubmissionOwner } from '../src/app/submission-owner.js'
import { ComposerDrafts } from '../src/composer-drafts.js'

const planner = {
  route: 'main',
  model: 'alpha',
  selector: 'main/alpha',
  canonicalId: 'alpha',
  defaultThinking: 'high',
}
const worker = {
  route: 'other',
  model: 'beta',
  selector: 'other/beta',
  canonicalId: 'beta',
  defaultThinking: null,
}
const pair = { schemaVersion: 1, planner, worker, mode: { planner: 'auto', worker: 'auto' } }
const preview = {
  eligible: true,
  distinctCanonicalCount: 2,
  models: [planner, worker],
  resolvedSelection: pair,
}
const bundle = '@agnes/fusion-x#fusion-x'

type Context = Parameters<typeof createSubmissionController>[0] & Parameters<FusionComposer['view']>[0]

function body(init?: RequestInit) {
  return JSON.parse(String(init?.body))
}

afterEach(() => {
  localStorage.clear()
  vi.restoreAllMocks()
})

function fixture(options?: { persist?: boolean; draftPreset?: string | undefined; draftBundles?: string[] }) {
  const binding = new SessionBindingOwner()
  const fusion = new FusionComposer(options?.persist ? { persist: true } : undefined)
  const session = { id: 'opened', capabilities: vi.fn() } as unknown as Session
  const create = vi.fn(async (_request: unknown) => session)
  const call = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
    const params = body(init)
    if (params.service === 'fusion.previewSelection') return Response.json({ output: preview })
    return Response.json({
      operationId: params.operationId,
      state: 'completed',
      output: { staged: true, resolvedSelection: { ...pair, planner: worker, worker: planner } },
    })
  })
  let draft = 'keep this draft'
  let view: FusionView | undefined
  const opened = vi.fn(async (id: string, _options: unknown) => {
    const { binding: next } = binding.begin(id)
    binding.attach(next, { session })
    context.draftingNew = false
    context.sessionPending = false
    render()
  })
  const context = {
    get current() {
      return binding.session
    },
    draftingNew: true,
    selectedWorkspace: { path: '/work', available: true },
    draftBundles: options?.draftBundles ?? ['other#task'],
    draftPreset: options && 'draftPreset' in options ? options.draftPreset : 'minimal',
    pendingSessionKey: 'real-draft-key',
    sessionPending: false,
    sessionRows: [],
    sessionBinding: binding,
    submissions: new SubmissionOwner(binding),
    fusion,
    configured: true,
    connected: true,
    client: { session: { new: create } },
    runtimeCatalog: { bundles: [{ id: bundle }] },
    runtimeModels: [planner, worker].map(({ route, model }) => ({ route, id: model })),
    draftSessionRequest: () => ({ preset: context.draftPreset, permission: 'read-only' }),
    draftLoopAvailable: () => true,
    syncDraftPermission() {},
    renderControls: render,
    open: opened,
    selectedModelAvailable: () => !fusion.active || !!fusion.planner,
    t: (key: string) => key,
    settingsText: (key: string) => key,
    composerRuntime: {
      getDraft: () => draft,
      getDraftReferences: () => ({ files: [], skills: [] }),
      setDraft: (text: string) => {
        draft = text
      },
      getAttachmentBlocks: () => [],
      hasPendingImages: () => false,
      clearImageBlocks() {},
    },
    references: { getSnapshot: () => [], clear() {} },
    recoveredReturns: new Set(),
    notice: { setText() {}, setKind() {} },
    renderer: { pinToBottom() {} },
    showError: vi.fn(),
  } as unknown as Context
  function render() {
    view = fusion.view(context, render)
  }
  function draftView() {
    if (view?.kind !== 'draft') throw new Error('expected Fusion draft')
    return view
  }
  async function enable() {
    render()
    await vi.waitFor(() => expect(view?.kind).toBe('draft'))
    draftView().toggle()
  }
  const drafts = new ComposerDrafts(sessionStorage, 'synthetic')
  return {
    context,
    call,
    create,
    opened,
    render,
    enable,
    draftView,
    binding,
    view: () => view,
    controller: createSubmissionController(context, () => drafts),
  }
}

describe('Fusion composer', () => {
  it('ignores a replaced draft preview and gates by the distinct count, not the number of routes', async () => {
    const { context, call, render, view } = fixture()
    render()
    const signal = call.mock.calls[0]?.[1]?.signal
    context.pendingSessionKey = 'other-key'
    call.mockResolvedValueOnce(Response.json({ output: { ...preview, distinctCanonicalCount: 1 } }))
    const changed = vi.fn(render)
    context.fusion.view(context, changed)
    expect(signal?.aborted).toBe(true)
    await vi.waitFor(() => expect(changed).toHaveBeenCalled())
    expect(view()).toMatchObject({ kind: 'draft', active: false, insufficientModels: true })
    expect(view()).not.toHaveProperty('pair')
    context.runtimeModels = []
    render()
    expect(view()).toBeUndefined()
  })

  it('activates the draft only when the user picks a role in the secondary menu', async () => {
    const { context, render, view, draftView, call } = fixture()
    render()
    await vi.waitFor(() => expect(view()?.kind).toBe('draft'))
    expect(context.draftPreset).toBe('minimal')
    draftView().choose('worker', worker.selector)
    await vi.waitFor(() => expect(draftView().loading).toBe(false))
    expect(context.draftPreset).toBe('fusion-x')
    expect(context.draftBundles).toEqual([bundle])
    expect(body(call.mock.lastCall?.[1]).input).toEqual({ worker: worker.selector })
  })

  it('restores the ordinary draft recipe and bundles when switched off', async () => {
    const { context, enable, draftView } = fixture()
    await enable()
    expect(context.draftBundles).toEqual([bundle])
    expect(context.draftPreset).toBe('fusion-x')
    draftView().toggle()
    expect(context.draftBundles).toEqual(['other#task'])
    expect(context.draftPreset).toBe('minimal')
  })

  it('stages Auto before upload creation and opens with the actual confirmed pair, not stale preview models', async () => {
    const { enable, controller, call, create, opened, view } = fixture()
    await enable()
    await expect(controller.prepareAttachmentSession()).resolves.toBe('opened')
    expect(call).toHaveBeenLastCalledWith(
      '/api/fusion/selection',
      expect.objectContaining({
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
      }),
    )
    expect(body(call.mock.lastCall?.[1])).toEqual({
      service: 'fusion.stageSelection',
      operationId: expect.any(String),
      input: { sessionKey: 'real-draft-key' },
    })
    expect(create).toHaveBeenCalledWith({
      cwd: '/work',
      sessionKey: 'real-draft-key',
      bundles: [bundle],
      preset: 'fusion-x',
      permission: 'read-only',
    })
    expect(opened).toHaveBeenCalledWith(
      'opened',
      expect.objectContaining({
        initialModel: { route: 'other', id: 'beta', settings: {} },
        carryDraft: true,
      }),
    )
    expect(view()).toMatchObject({ kind: 'locked', pair: { planner: 'other/beta', worker: 'main/alpha' } })
  })

  it('sends explicit Auto for both slots instead of reapplying configured manual defaults', async () => {
    const { enable, controller, call, draftView } = fixture()
    call.mockResolvedValueOnce(
      Response.json({
        output: { ...preview, resolvedSelection: { ...pair, mode: { planner: 'manual', worker: 'manual' } } },
      }),
    )
    await enable()
    expect(draftView().pair?.mode).toEqual({ planner: 'manual', worker: 'manual' })
    for (const role of ['planner', 'worker'] as const) {
      draftView().choose(role, 'auto')
      await vi.waitFor(() => expect(draftView().loading).toBe(false))
    }
    const choices = { planner: 'auto', worker: 'auto' }
    expect(body(call.mock.lastCall?.[1])).toEqual({ service: 'fusion.previewSelection', input: choices })
    await controller.prepareComposerSession()
    expect(body(call.mock.lastCall?.[1]).input).toEqual({ ...choices, sessionKey: 'real-draft-key' })
  })

  it('previews and confirms both pinned choices and the planner thinking setting', async () => {
    const { enable, controller, call, draftView, opened } = fixture()
    await enable()
    for (const role of ['planner', 'worker'] as const) {
      draftView().choose(role, pair[role].selector)
      await vi.waitFor(() => expect(draftView().loading).toBe(false))
    }
    const choices = { planner: planner.selector, worker: worker.selector }
    expect(call).toHaveBeenLastCalledWith(
      '/api/fusion/selection',
      expect.objectContaining({
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        signal: expect.any(AbortSignal),
      }),
    )
    expect(body(call.mock.lastCall?.[1])).toEqual({ service: 'fusion.previewSelection', input: choices })
    call.mockImplementationOnce(async (_, init) =>
      Response.json({
        operationId: body(init).operationId,
        state: 'completed',
        output: { staged: true, resolvedSelection: pair },
      }),
    )
    await controller.prepareComposerSession()
    expect(body(call.mock.lastCall?.[1])).toEqual({
      service: 'fusion.stageSelection',
      operationId: expect.any(String),
      input: { ...choices, sessionKey: 'real-draft-key' },
    })
    expect(opened).toHaveBeenCalledWith(
      'opened',
      expect.objectContaining({
        initialModel: { route: 'main', id: 'alpha', settings: { thinking: 'high' } },
      }),
    )
  })

  it.each(['refused', 'running', 'completed', 'HTTP 503'])(
    'keeps the draft on %s without a confirmed distinct pair',
    async (state) => {
      const { context, controller, enable, create, call } = fixture()
      await enable()
      call.mockImplementationOnce(async (_, init) =>
        Response.json(
          {
            state: state === 'HTTP 503' ? 'completed' : state,
            operationId: body(init).operationId,
            output: {
              staged: true,
              resolvedSelection: state === 'completed' ? { ...pair, worker: planner } : pair,
            },
          },
          { status: state === 'HTTP 503' ? 503 : 200 },
        ),
      )
      controller.submitComposer()
      await vi.waitFor(() => expect(context.showError).toHaveBeenCalled())
      expect(create).not.toHaveBeenCalled()
      expect(context.composerRuntime.getDraft()).toBe('keep this draft')
      expect(context.sessionPending).toBe(false)
    },
  )

  it('does not open a session when the draft was replaced during staging', async () => {
    const { binding, controller, enable, create } = fixture()
    await enable()
    const pending = controller.prepareComposerSession()
    binding.begin('other')
    await expect(pending).rejects.toThrow('app.session.selectionChanged')
    expect(create).not.toHaveBeenCalled()
  })

  it('reads the pinned roles on resume without running a new Auto preview', async () => {
    const { context, binding, render, view, call } = fixture()
    const session = {
      id: 'saved',
      capabilities: async () => ({
        preset: 'fusion-x',
        childModels: [
          { id: 'a/first', enabled: true },
          { id: 'b/second', enabled: true },
        ],
      }),
    } as unknown as Session
    binding.attach(binding.capture(), { session })
    context.draftingNew = false
    context.sessionRows = [
      { sessionId: 'saved', preset: 'fusion-x', createdAt: '', generation: 1, lastSeq: 1 },
    ]
    render()
    await vi.waitFor(() =>
      expect(view()).toMatchObject({
        kind: 'locked',
        pair: { planner: 'a/first', worker: 'b/second' },
      }),
    )
    expect(call).not.toHaveBeenCalled()
  })

  it('persists Fusion preference across fresh drafts and falls back to Auto when a saved model is unavailable', async () => {
    const first = fixture({ persist: true, draftPreset: undefined, draftBundles: [] })
    await first.enable()
    first.draftView().choose('worker', worker.selector)
    await vi.waitFor(() => expect(first.draftView().loading).toBe(false))
    expect(first.context.draftPreset).toBe('fusion-x')

    // New draft restores Fusion mode and the chosen worker automatically.
    first.context.pendingSessionKey = 'fresh-draft-2'
    first.context.draftPreset = undefined
    first.context.draftBundles = []
    first.render()
    await vi.waitFor(() => expect(first.context.draftPreset).toBe('fusion-x'))
    expect(first.context.draftBundles).toEqual([bundle])
    expect(body(first.call.mock.lastCall?.[1]).input).toEqual({ worker: worker.selector })

    // When a saved manual choice is no longer eligible, it falls back cleanly to Auto.
    first.call.mockResolvedValueOnce(
      Response.json({ output: { ...preview, eligible: false, resolvedSelection: null } }),
    )
    first.context.pendingSessionKey = 'fresh-draft-3'
    first.context.draftPreset = undefined
    first.context.draftBundles = []
    first.render()
    await vi.waitFor(() => expect(first.context.draftPreset).toBe('fusion-x'))
    expect(body(first.call.mock.lastCall?.[1]).input).toEqual({})

    // Switching Fusion off persists single-model mode for subsequent drafts.
    first.draftView().toggle()
    expect(first.context.draftPreset).toBeUndefined()
    first.context.pendingSessionKey = 'fresh-draft-4'
    first.context.draftPreset = undefined
    first.context.draftBundles = []
    first.render()
    await vi.waitFor(() => expect(first.view()?.kind).toBe('draft'))
    expect(first.context.draftPreset).toBeUndefined()
    expect(first.draftView().active).toBe(false)

    // Persisted Fusion never clobbers custom loops, explicit URL launches, or application default agents.
    first.draftView().toggle()
    expect(first.context.draftPreset).toBe('fusion-x')
    first.context.pendingSessionKey = 'loop-draft'
    first.context.draftPreset = undefined
    first.context.draftBundles = []
    first.context.draftLoop = { id: 'custom.loop', version: '1.0.0' }
    first.context.draftLoopEdited = true
    first.render()
    await vi.waitFor(() => expect(first.draftView().loading).toBe(false))
    expect(first.context.draftPreset).toBeUndefined()
    expect(first.draftView().active).toBe(false)

    // Manually enabling Fusion after choosing a custom loop hides it cleanly and restores it on disable.
    first.draftView().toggle()
    expect(first.context.draftPreset).toBe('fusion-x')
    expect(first.context.draftLoop).toBeUndefined()
    expect(first.context.draftLoopEdited).toBe(false)
    expect(first.context.fusion.disable(first.context)).toBe(true)
    expect(first.context.draftPreset).toBeUndefined()
    expect(first.context.draftLoop).toEqual({ id: 'custom.loop', version: '1.0.0' })
    expect(first.context.draftLoopEdited).toBe(true)

    // Re-enable persistence and verify Application Workbench defaultAgent and ?new=1&preset=... are preserved.
    first.draftView().toggle()
    first.context.draftLoop = undefined
    first.context.draftLoopEdited = false
    first.context.pendingSessionKey = 'app-agent-draft'
    first.context.draftPreset = undefined
    first.context.draftBundles = []
    first.context.draftSessionRequest = () => ({ agent: 'app#default', permission: 'read-only' }) as never
    first.render()
    await vi.waitFor(() => expect(first.draftView().loading).toBe(false))
    expect(first.context.draftPreset).toBeUndefined()
    expect(first.draftView().active).toBe(false)
  })

  it('previews, persists, resets and stages independent planner/worker thinking levels', async () => {
    const { context, controller, enable, call, draftView, opened, render } = fixture({
      persist: true,
      draftPreset: undefined,
      draftBundles: [],
    })
    await enable()
    // Dragging across consecutive steps supersedes the earlier in-flight preview cleanly.
    let firstSignal: AbortSignal | undefined
    call.mockImplementationOnce(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          firstSignal = init?.signal as AbortSignal | undefined
          firstSignal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
        }),
    )
    call.mockResolvedValueOnce(
      Response.json({
        output: {
          ...preview,
          resolvedSelection: {
            ...pair,
            planner: {
              ...planner,
              defaultThinking: 'xhigh',
              supportedThinking: ['low', 'medium', 'high', 'xhigh'],
            },
          },
        },
      }),
    )
    draftView().chooseThinking?.('planner', 'medium')
    draftView().chooseThinking?.('planner', 'xhigh')
    expect(firstSignal?.aborted).toBe(true)
    await vi.waitFor(() => expect(draftView().loading).toBe(false))
    expect(body(call.mock.lastCall?.[1])).toEqual({
      service: 'fusion.previewSelection',
      input: { plannerThinking: 'xhigh' },
    })

    call.mockResolvedValueOnce(
      Response.json({
        output: {
          ...preview,
          resolvedSelection: {
            ...pair,
            planner: {
              ...planner,
              defaultThinking: 'xhigh',
              supportedThinking: ['low', 'medium', 'high', 'xhigh'],
            },
            worker: { ...worker, defaultThinking: 'low', supportedThinking: ['low', 'medium'] },
          },
        },
      }),
    )
    draftView().chooseThinking?.('worker', 'low')
    await vi.waitFor(() => expect(draftView().loading).toBe(false))
    expect(body(call.mock.lastCall?.[1])).toEqual({
      service: 'fusion.previewSelection',
      input: { plannerThinking: 'xhigh', workerThinking: 'low' },
    })

    // Switching planner model clears plannerThinking and falls back workerThinking if the new auto worker rejects it.
    call.mockResolvedValueOnce(
      Response.json({ output: { ...preview, eligible: false, resolvedSelection: null } }),
    )
    call.mockResolvedValueOnce(
      Response.json({
        output: { ...preview, resolvedSelection: { ...pair, mode: { planner: 'manual', worker: 'auto' } } },
      }),
    )
    draftView().choose('planner', planner.selector)
    await vi.waitFor(() => expect(draftView().loading).toBe(false))
    expect(body(call.mock.lastCall?.[1])).toEqual({
      service: 'fusion.previewSelection',
      input: { planner: planner.selector },
    })

    // Set plannerThinking again, stage and verify initialModel uses the staged thinking level.
    call.mockResolvedValueOnce(
      Response.json({
        output: {
          ...preview,
          resolvedSelection: {
            ...pair,
            planner: { ...planner, defaultThinking: 'xhigh' },
          },
        },
      }),
    )
    draftView().chooseThinking?.('planner', 'xhigh')
    await vi.waitFor(() => expect(draftView().loading).toBe(false))

    // Guard: disable is refused while sessionPending or sending.
    context.sessionPending = true
    expect(context.fusion.disable(context)).toBe(false)
    context.sessionPending = false

    call.mockImplementationOnce(async (_, init) =>
      Response.json({
        operationId: body(init).operationId,
        state: 'completed',
        output: {
          staged: true,
          resolvedSelection: { ...pair, planner: { ...planner, defaultThinking: 'xhigh' } },
        },
      }),
    )
    await controller.prepareComposerSession()
    expect(body(call.mock.lastCall?.[1]).input).toEqual({
      planner: planner.selector,
      plannerThinking: 'xhigh',
      sessionKey: 'real-draft-key',
    })
    expect(opened).toHaveBeenCalledWith(
      'opened',
      expect.objectContaining({
        initialModel: { route: 'main', id: 'alpha', settings: { thinking: 'xhigh' } },
      }),
    )

    // Persisted thinking level restores on the next draft.
    context.draftingNew = true
    context.pendingSessionKey = 'thinking-draft-2'
    context.draftPreset = undefined
    context.draftBundles = []
    call.mockResolvedValueOnce(
      Response.json({
        output: {
          ...preview,
          resolvedSelection: { ...pair, planner: { ...planner, defaultThinking: 'xhigh' } },
        },
      }),
    )
    render()
    await vi.waitFor(() => expect(context.draftPreset).toBe('fusion-x'))
    expect(body(call.mock.lastCall?.[1]).input).toEqual({
      planner: planner.selector,
      plannerThinking: 'xhigh',
    })
  })

  it('preserves the confirmed locked pair across every phase of open() without flashing single-model UI', async () => {
    const { context, binding, controller, enable, view, render } = fixture()
    const createdSession = {
      id: 'opened',
      capabilities: vi.fn(async () => ({
        preset: 'fusion-x',
        childModels: [
          { id: 'other/beta', enabled: true },
          { id: 'main/alpha', enabled: true },
        ],
      })),
    } as unknown as Session
    context.client.session.new = vi.fn(async () => createdSession) as never
    const expectedLocked = {
      kind: 'locked',
      loading: false,
      pair: { planner: 'other/beta', worker: 'main/alpha' },
    }
    context.open = vi.fn(async (id: string) => {
      // Phase 0: selectComposerDraft runs before sessionPending = true or draftingNew = false.
      render()
      expect(view()).toMatchObject(expectedLocked)
      expect(context.fusion.locked).toBe(true)
      expect(context.fusion.isLocked(id, context.sessionRows)).toBe(true)

      // Phase 1: sessionPending = true, targetId = id, current = undefined, draftingNew = false.
      context.sessionPending = true
      const { binding: epoch } = binding.begin(id)
      context.draftingNew = false
      render()
      expect(context.current).toBeUndefined()
      expect(view()).toMatchObject(expectedLocked)
      expect(context.fusion.isLocked(id, context.sessionRows)).toBe(true)

      // Phase 2: session attached before context.list() populates sessionRows.
      binding.attach(epoch, { session: createdSession })
      expect(context.sessionRows).toEqual([])
      context.sessionPending = false
      render()
      expect(view()).toMatchObject(expectedLocked)
      expect(context.fusion.isLocked(id, context.sessionRows)).toBe(true)
      expect(createdSession.capabilities).not.toHaveBeenCalled()
    })

    await enable()
    await expect(controller.prepareAttachmentSession()).resolves.toBe('opened')
    expect(view()).toMatchObject(expectedLocked)

    // Forking the newly created Fusion session before sessionRows updates also preserves the locked pair.
    context.fusion.forked('opened', 'forked-child', context.sessionRows)
    const { binding: forkEpoch } = binding.begin('forked-child')
    binding.attach(forkEpoch, {
      session: { id: 'forked-child', capabilities: vi.fn() } as unknown as Session,
    })
    render()
    expect(view()).toMatchObject(expectedLocked)
    expect(context.fusion.isLocked('forked-child', context.sessionRows)).toBe(true)
  })
})
