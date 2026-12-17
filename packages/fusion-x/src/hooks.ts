import type {
  HookContext,
  HookEvent,
  HookHandler,
  HookPayloadMap,
  HookReturnMap,
  SessionModelControlPort,
} from '@agnes/extension-api'
import {
  AUTO_RETURN_NOTE,
  DELIVERY_NOTE,
  type GuardrailRules,
  guardrailRules,
  isImagePathRead,
  isProcessTool,
  NUDGE_PREFIX,
  nudgeEventText,
  observesImage,
  processOutcome,
} from './guardrails.js'
import { matchesTarget } from './projection.js'
import { nudgeSection, protocolSection, workerSection } from './prompts/protocol.js'
import { previewSelection } from './selector.js'
import { peekStagedSelection } from './services.js'
import type {
  ConsumeStagedSelectionFn,
  DownshiftLevel,
  FusionConfig,
  FusionPlugin,
  FusionRoleTarget,
  FusionSelection,
  FusionState,
  NudgeKind,
  PeekStagedSelectionFn,
  VisibleNudge,
} from './types.js'

const EMPTY = Object.freeze({})
const ALLOW = Object.freeze({ allow: true } as const)
const STOP = Object.freeze({ action: 'stop' } as const)
const WORKER_CONTEXT = { sections: [workerSection] }
const NOT_SELECTED =
  'Fusion has no locked model selection. Start a new Fusion session with two available models.'
const NO_MODEL = 'Fusion requires the session model control grant.'
const MAX_SESSION_ROLES = 2048

type StateView = { value: FusionState; asOfSeq: number }
type RoleHook = Exclude<HookEvent, 'session_start' | 'compact'>

async function readState(ctx: HookContext): Promise<StateView> {
  const result = await ctx.projections.readOwn<FusionState>('fusion')
  if (result.status === 'unavailable') throw new Error('Fusion projection is unavailable.')
  return result
}

function liveState(value: FusionState, model: SessionModelControlPort): FusionState | undefined {
  if (!value.selection || value.selectionError) return
  const current = model.current()
  // A selected pair is durable before the first model switch. If startup was cut after that
  // write, membership in the pair is not enough: only the ledger's active tier may infer.
  if (!matchesTarget(current, value.selection[value.currentTier])) return
  const thinking = current.thinking ?? null
  return value.thinking === thinking ? value : { ...value, thinking }
}

function setPrimary(
  model: SessionModelControlPort,
  { route, model: id, defaultThinking: thinking }: FusionRoleTarget,
) {
  return model.setPrimary({ route, model: id, thinking })
}

function retainedNudgeText(
  history: readonly VisibleNudge[],
  getSurface: HookPayloadMap['context']['getSurface'],
): string | undefined {
  if (!history.length) return
  // User rows were appended in sequence order; summaries can have a later seq in an older slot.
  // On the rare non-prefix-compaction fallback, intersect the two ordered user histories.
  const surface = getSurface()
  let candidate = history.length - 1
  for (let i = surface.length - 1; i >= 0 && candidate >= 0; i--) {
    const node = surface[i]
    if (node?.type !== 'user/message' || node.messageKind !== 'runtime_context') continue
    while ((history[candidate]?.[0] ?? 0) > node.seq) candidate--
    const entry = history[candidate]
    if (entry?.[0] === node.seq)
      return entry.length === 2 ? entry[1] : NUDGE_PREFIX + nudgeEventText(entry[1], entry[2], entry[3])
  }
}

class FusionHooks {
  private readonly childSessions = new Set<string>()
  private readonly activeAllowlists = new Set<string>()
  private readonly pendingNudges = new Map<string, Promise<unknown>>()
  private readonly rules: GuardrailRules

  constructor(
    private readonly plugin: FusionPlugin,
    private readonly config: FusionConfig,
    private readonly consume: ConsumeStagedSelectionFn,
    private readonly peek: PeekStagedSelectionFn = peekStagedSelection,
  ) {
    this.rules = guardrailRules(config)
  }

  private addBounded(set: Set<string>, key: string): void {
    if (set.size >= MAX_SESSION_ROLES && !set.has(key)) {
      const oldest = set.values().next().value
      if (oldest !== undefined) set.delete(oldest)
    }
    set.add(key)
  }

  private applyAllowlist(key: string, selection: FusionSelection): void {
    this.plugin.childAgents.setSessionAllowlist(key, {
      models: [selection.planner.selector, selection.worker.selector],
    })
    this.addBounded(this.activeAllowlists, key)
  }

  private clearAllowlist(key: string): void {
    if (!this.activeAllowlists.delete(key)) return
    this.plugin.childAgents.setSessionAllowlist(key, undefined)
  }

  private rememberChild(key: string): void {
    this.addBounded(this.childSessions, key)
  }

  private serializeNudges<T>(key: string, decide: () => Promise<T>): Promise<T> {
    const previous = this.pendingNudges.get(key)
    const pending = (previous ? previous.then(decide, decide) : decide()).finally(() => {
      if (this.pendingNudges.get(key) === pending) this.pendingNudges.delete(key)
    })
    this.pendingNudges.set(key, pending)
    return pending
  }

  forRole<E extends RoleHook>(
    otherwise: HookReturnMap[E],
    child: HookReturnMap[E],
    main: (
      payload: HookPayloadMap[E],
      ctx: HookContext,
      view: StateView,
    ) => HookReturnMap[E] | Promise<HookReturnMap[E]>,
    relevant?: (payload: HookPayloadMap[E]) => boolean,
    serial = false,
  ): HookHandler<E> {
    return (payload, ctx) => {
      const key = ctx.session.key
      if (this.childSessions.has(key)) return child
      const shouldRun = relevant?.(payload) !== false
      if (!shouldRun && otherwise === child) return otherwise
      const run = async () => {
        const view = await readState(ctx)
        if (view.value.role === 'child') {
          if (view.value.isChild) this.rememberChild(key)
          return child
        }
        if (view.value.role === 'none') {
          this.clearAllowlist(key)
          return otherwise
        }
        if (view.value.selection && !view.value.selectionError && !this.activeAllowlists.has(key))
          this.applyAllowlist(key, view.value.selection)
        return shouldRun ? main.call(this, payload, ctx, view) : otherwise
      }
      return serial && shouldRun ? this.serializeNudges(key, run) : run()
    }
  }

  sessionStart(payload: HookPayloadMap['session_start'], ctx: HookContext): void | Promise<void> {
    if (payload.preset !== 'fusion-x' && payload.reason !== 'resume') return
    return this.initialize(ctx, payload.reason)
  }

  private async recordSelectionError(key: string, error: unknown): Promise<void> {
    this.clearAllowlist(key)
    const reason = error instanceof Error ? error.message.slice(0, 512) : NOT_SELECTED
    await this.plugin.eventLog.append('selection', { error: reason || NOT_SELECTED })
  }

  private async lockSelection(
    ctx: HookContext,
    staged?: FusionSelection,
    alreadyConsumed = false,
    forceSync = false,
  ): Promise<void> {
    const key = ctx.session.key
    try {
      const model = ctx.sessionModel
      if (!model) throw new Error(NO_MODEL)
      let selection = staged ?? (alreadyConsumed ? undefined : this.consume(key, ctx.store))
      if (!selection) {
        const preview = previewSelection(model.catalog(), undefined, this.config)
        if (!preview.resolvedSelection) throw new Error(preview.error ?? NOT_SELECTED)
        selection = preview.resolvedSelection
      }
      const current = model.current()
      await this.plugin.eventLog.append('selection', selection)
      this.applyAllowlist(key, selection)
      if (
        forceSync ||
        !matchesTarget(current, selection.planner) ||
        (current.thinking ?? null) !== selection.planner.defaultThinking
      )
        await setPrimary(model, selection.planner)
    } catch (error) {
      await this.recordSelectionError(key, error)
    }
  }

  private async resyncPrimaryOnOpen(ctx: HookContext, state: FusionState): Promise<void> {
    const model = ctx.sessionModel
    if (!model || !state.selection || state.selectionError) return
    const target = state.selection[state.currentTier]
    const current = model.current()
    if (
      !state.pendingForkSync &&
      matchesTarget(current, target) &&
      (current.thinking ?? null) === state.thinking
    )
      return
    try {
      await model.setPrimary({
        route: target.route,
        model: target.model,
        thinking: state.thinking,
      })
    } catch {
      // Keep historical sessions readable when a locked provider route was later removed;
      // beforeStep and provider dispatch still fail closed before inference runs.
    }
  }

  private async initialize(
    ctx: HookContext,
    reason?: HookPayloadMap['session_start']['reason'],
  ): Promise<void> {
    const key = ctx.session.key
    this.childSessions.delete(key)
    const { value } = await readState(ctx)
    if (value.role === 'child') {
      if (value.isChild) this.rememberChild(key)
      return
    }
    if (value.role !== 'main') {
      this.clearAllowlist(key)
      return
    }
    let staged: FusionSelection | undefined
    if (ctx.store) {
      try {
        staged = this.consume(key, ctx.store)
      } catch (error) {
        await this.recordSelectionError(key, error)
        return
      }
    }
    if (!staged && (value.selection || value.selectionError)) {
      if (value.selection && !value.selectionError) {
        this.applyAllowlist(key, value.selection)
        await this.resyncPrimaryOnOpen(ctx, value)
      }
      return
    }
    await this.lockSelection(ctx, staged, Boolean(ctx.store), reason === 'resume')
  }

  private async nudge(
    kind: NudgeKind,
    asOfSeq: number,
    level?: DownshiftLevel,
    workerAvailable = true,
    preface = '',
  ): Promise<void> {
    // A fresh occurrence of the same guardrail must not match the previous live-note revision
    // (which could survive on the surface). Repeated requests for this occurrence are byte-identical.
    await this.plugin.eventLog.append('nudge', {
      kind,
      text: preface + nudgeEventText(kind, asOfSeq, level, workerAvailable),
    })
  }

  private async returnToPlanner(
    model: SessionModelControlPort,
    selection: FusionSelection,
    asOfSeq: number,
  ): Promise<void> {
    await setPrimary(model, selection.planner)
    await this.plugin.eventLog.append('tier-switch', {
      fromTier: 'worker',
      toTier: 'planner',
      cause: 'auto-return',
    })
    await this.nudge('auto-return', asOfSeq)
  }

  private resolveStaged(ctx: HookContext, hasLocked: boolean): FusionSelection | undefined {
    if (!ctx.store && hasLocked) return undefined
    return this.consume(ctx.session.key, ctx.store)
  }

  async beforeStep(
    _payload: HookPayloadMap['before_step'],
    ctx: HookContext,
    initialView: StateView,
  ): Promise<HookReturnMap['before_step']> {
    let view = initialView
    const hasLocked = Boolean(view.value.selection || view.value.selectionError)
    let staged: FusionSelection | undefined
    try {
      staged = this.resolveStaged(ctx, hasLocked)
    } catch (error) {
      await this.recordSelectionError(ctx.session.key, error)
      view = await readState(ctx)
    }
    if (staged || (!view.value.selection && !view.value.selectionError)) {
      await this.lockSelection(ctx, staged, true)
      view = await readState(ctx)
    }
    const { value, asOfSeq } = view
    const { selection, selectionError } = value
    if (!selection || selectionError) return { block: true, reason: selectionError ?? NOT_SELECTED }
    const model = ctx.sessionModel
    if (!model) return { block: true, reason: NO_MODEL }
    const state = liveState(value, model)
    if (!state)
      return {
        block: true,
        reason: 'The current primary model does not match this Fusion session’s locked tier.',
      }
    if (state.currentTier === 'worker' && state.sessionHasImages && !selection.worker.input.includes('image'))
      return {
        block: true,
        reason: `The Fusion session contains images but worker ${selection.worker.selector} does not accept image input. Switch back to the Planner before continuing.`,
      }
    // In parallel batches, two result hooks may both run before either tool/result row is
    // committed. Evaluate the committed streak here as well, before context and model resolution.
    const escalate = this.rules.escalate(state)
    if (escalate) await this.nudge('fail-escalate', asOfSeq)
    if (this.rules.autoReturn(state)) {
      await this.returnToPlanner(model, selection, asOfSeq)
      return EMPTY
    }
    if (this.rules.autoRestore(state, selection)) await setPrimary(model, selection.planner)
    if (escalate) return EMPTY
    const pending = state.activeNudge?.deliveredSeq === null ? state.activeNudge.kind : undefined
    // The elevated-effort notice is queued during tool_call. Combine it with the
    // post-dispatch checkpoint before either note is delivered, not one step later.
    if (pending && pending !== 'high-thinking-spawn') return EMPTY
    const downshift = this.rules.downshift(state, selection)
    if (downshift) {
      const workerAvailable = !state.sessionHasImages || selection.worker.input.includes('image')
      const inherited = pending ? 'A Worker child inherits the explicit effort at launch. ' : ''
      const launch = 'If any planned launches remain, confirm them before changing the main loop. '
      const integration =
        state.execution?.last === 'boundary'
          ? 'What can you integrate now without waiting for child results? '
          : ''
      await this.nudge('downshift', asOfSeq, downshift, workerAvailable, inherited + launch + integration)
    } else if (!pending && this.rules.cadence(state)) await this.nudge('worker-cadence', asOfSeq)
    return EMPTY
  }

  context(
    payload: HookPayloadMap['context'],
    ctx: HookContext,
    { value }: StateView,
  ): HookReturnMap['context'] {
    const selection =
      value.selection ?? (!value.selectionError ? this.peek(ctx.session.key, ctx.store) : undefined)
    if (!selection || value.selectionError) throw new Error(value.selectionError ?? NOT_SELECTED)
    const sections = [protocolSection(selection)]
    // A non-prefix compaction may remove the active revision while leaving an older note on the
    // surface. Keep that older revision unchanged, rather than causing Core to mint a tombstone.
    const text = value.activeNudge?.text ?? retainedNudgeText(value.visibleNudges, payload.getSurface)
    if (text !== undefined) sections.push(nudgeSection(text))
    return { refreshOnRequest: true, sections }
  }

  async toolCall(
    payload: HookPayloadMap['tool_call'],
    ctx: HookContext,
    { value, asOfSeq }: StateView,
  ): Promise<HookReturnMap['tool_call']> {
    if (payload.name === 'subagent_fork')
      return {
        allow: false,
        reason:
          'Fusion does not allow subagent_fork. Use subagent_spawn with an explicit Planner or Worker model and isolation: "shared".',
      }
    const selection = value.selection
    if (!selection || value.selectionError)
      return { allow: false, reason: value.selectionError ?? NOT_SELECTED }
    const { args } = payload
    const options = args && typeof args === 'object' && !Array.isArray(args) ? args : undefined
    const name = options?.model
    const target =
      name === selection.planner.selector
        ? selection.planner
        : name === selection.worker.selector
          ? selection.worker
          : undefined
    if (!target) {
      return {
        allow: false,
        reason: `Fusion requires subagent_spawn.model to be an exact selector: ${selection.planner.selector} or ${selection.worker.selector}.`,
      }
    }
    if (options?.fork === true)
      return { allow: false, reason: 'Fusion does not allow forking through subagent_spawn.' }
    // The base preset defaults to worktree; omission is not a request to share the workspace.
    if (options?.isolation !== 'shared')
      return { allow: false, reason: 'Fusion requires subagent_spawn with explicit isolation: "shared".' }
    const model = ctx.sessionModel
    if (!model) return { allow: false, reason: NO_MODEL }
    const current = model.current().thinking
    if (current !== undefined && !target.supportedThinking.includes(current)) {
      return {
        allow: false,
        reason: `Current thinking level "${current}" is not supported by "${target.selector}" (supported: ${target.supportedThinking.join(', ') || 'none'}; "default" always works). Call fusion_set_thinking first, then retry subagent_spawn.`,
      }
    }
    if (target === selection.worker && (current === 'xhigh' || current === 'max') && !value.highSpawnNotified)
      await this.nudge('high-thinking-spawn', asOfSeq)
    return ALLOW
  }

  async toolResult(
    payload: HookPayloadMap['tool_result'],
    ctx: HookContext,
    { value, asOfSeq }: StateView,
  ): Promise<HookReturnMap['tool_result']> {
    const selection = value.selection
    if (!selection || value.selectionError || !ctx.sessionModel) return EMPTY
    const state = liveState(value, ctx.sessionModel)
    if (!state) return EMPTY
    const { name, args, result } = payload
    if (
      isProcessTool(name) &&
      processOutcome(result) === 'error' &&
      this.rules.escalate(state, state.failStreak + 1) &&
      !state.pendingToolOrder.some(
        (id) => id !== payload.toolUseId && isProcessTool(state.pendingToolCalls[id]?.name),
      )
    ) {
      await this.nudge('fail-escalate', asOfSeq)
    }
    if (observesImage(isImagePathRead(name, args), result) && this.rules.restore(state, selection))
      await this.nudge('restore', asOfSeq)
    return EMPTY
  }

  async turnStopping(
    payload: HookPayloadMap['turn_stopping'],
    ctx: HookContext,
    { value, asOfSeq }: StateView,
  ): Promise<HookReturnMap['turn_stopping']> {
    if (payload.proposedReason !== 'completed' || !value.selection || !ctx.sessionModel) return STOP
    const state = liveState(value, ctx.sessionModel)
    if (!state) return STOP
    const selection = value.selection
    if (this.rules.escalate(state)) await this.nudge('fail-escalate', asOfSeq)
    const returning = this.rules.autoReturn(state)
    const checking = this.rules.delivery(state, selection)
    if (returning) await this.returnToPlanner(ctx.sessionModel, selection, asOfSeq)
    else if (checking) await setPrimary(ctx.sessionModel, selection.planner)
    if (checking) {
      await this.plugin.eventLog.append('delivery-check', {})
      return { action: 'continue', note: DELIVERY_NOTE }
    }
    return returning ? { action: 'continue', note: AUTO_RETURN_NOTE } : STOP
  }

  compact(_payload: HookPayloadMap['compact'], ctx: HookContext): void | Promise<void> {
    const key = ctx.session.key
    if (this.childSessions.has(key) || this.activeAllowlists.has(key)) return
    return readState(ctx).then(({ value }) => {
      if (value.role === 'child') {
        if (value.isChild) this.rememberChild(key)
      } else if (value.role === 'main' && value.selection && !value.selectionError)
        this.applyAllowlist(key, value.selection)
    })
  }
}

export function registerHooks(
  plugin: FusionPlugin,
  config: FusionConfig,
  consume: ConsumeStagedSelectionFn,
  peek: PeekStagedSelectionFn = peekStagedSelection,
): void {
  const hooks = new FusionHooks(plugin, config, consume, peek)
  plugin.hooks.register('session_start', hooks.sessionStart.bind(hooks))
  plugin.hooks.register('before_step', hooks.forRole<'before_step'>(EMPTY, EMPTY, hooks.beforeStep))
  plugin.hooks.register('context', hooks.forRole<'context'>(EMPTY, WORKER_CONTEXT, hooks.context))
  plugin.hooks.register(
    'tool_call',
    hooks.forRole<'tool_call'>(
      ALLOW,
      ALLOW,
      hooks.toolCall,
      ({ name }) => name === 'subagent_spawn' || name === 'subagent_fork',
      true,
    ),
  )
  plugin.hooks.register(
    'tool_result',
    hooks.forRole<'tool_result'>(
      EMPTY,
      EMPTY,
      hooks.toolResult,
      ({ name, args, result }) =>
        (config.features?.failEscalate !== false &&
          isProcessTool(name) &&
          processOutcome(result) === 'error') ||
        (config.features?.restoreForJudgment !== false && observesImage(isImagePathRead(name, args), result)),
      true,
    ),
  )
  plugin.hooks.register(
    'turn_stopping',
    hooks.forRole<'turn_stopping'>(
      STOP,
      STOP,
      hooks.turnStopping,
      ({ proposedReason }) => proposedReason === 'completed',
    ),
  )
  plugin.hooks.register('compact', hooks.compact.bind(hooks))
}
