import { createHash } from 'node:crypto'
import type { PluginProjectionDef, ProjectionEvent } from '@agnes/extension-api'
import type { ContentBlock, ThinkingLevel } from '@agnes/protocol'
import {
  hasImage,
  isImagePathRead,
  isProcessTool,
  NUDGE_PREFIX,
  nudgeEventText,
  processOutcome,
  thinkingBelow,
} from './guardrails.js'
import type {
  FusionRole,
  FusionRoleTarget,
  FusionSelection,
  FusionState,
  NudgeKind,
  Tier,
  VisibleNudge,
} from './types.js'

export const PLUGIN_EVENT_PREFIX = 'x/plugin/6917775c7c7e027e/'
const MAX_PENDING_CALLS = 64
// Retain recent surface evidence, not a second transcript. Even with the largest safe sequence
// numbers, these fixed-size tuples occupy less than 30 KiB of the projection state.
const MAX_VISIBLE_NUDGES = 512
const MAX_LITERAL_NUDGE_BYTES = 4096
// Core stamps the hook's registration source, not the source the author puts on its section.
const NUDGE_ID = 'fusion-x:nudge'
const NUDGE_HASH = createHash('sha256')
  .update(JSON.stringify([PLUGIN_EVENT_PREFIX.slice(2, -1), NUDGE_ID]))
  .digest('hex')
const NUDGE_HEADER = `[live context ${NUDGE_HASH}]\n${NUDGE_ID}\n`

const emptyStep = (): FusionState['step'] => ({
  mechanical: false,
  error: false,
  write: false,
  image: false,
  modified: false,
  command: false,
  pending: false,
  boundary: false,
  controlled: false,
})

function init(): FusionState {
  return {
    role: 'none',
    isChild: false,
    selection: null,
    selectionError: null,
    currentTier: 'planner',
    thinking: null,
    sessionHasImages: false,
    pendingToolCalls: {},
    pendingToolOrder: [],
    failStreak: 0,
    mechanicalStepStreak: 0,
    loweredForExecution: false,
    execution: null,
    workerStepCount: 0,
    modifiedStepCount: 0,
    fileModified: false,
    subagentSpawnCount: 0,
    deliveryChecked: false,
    downshiftCount: 0,
    restoreNotified: false,
    failureNotified: false,
    cadenceNotified: false,
    highSpawnNotified: false,
    step: emptyStep(),
    stepTier: null,
    activeNudge: null,
    visibleNudges: [],
    pendingCompactionRangeStart: null,
    pendingCompactionRangeEnd: null,
    pendingForkSync: false,
  }
}

export function matchesTarget(current: { route: string; model: string }, target: FusionRoleTarget): boolean {
  return current.route === target.route && current.model === target.model
}

function modelChanged(state: FusionState, tier: Tier, thinking: ThinkingLevel | null): FusionState {
  const switched = tier !== state.currentTier
  const restoreNotified =
    state.restoreNotified &&
    !switched &&
    tier === 'planner' &&
    thinkingBelow(thinking, state.selection?.planner.defaultThinking ?? null)
  if (!switched && state.thinking === thinking && state.restoreNotified === restoreNotified) return state
  return {
    ...state,
    currentTier: tier,
    thinking,
    restoreNotified,
    loweredForExecution: false,
    mechanicalStepStreak: 0,
    execution: null,
    ...(switched
      ? {
          workerStepCount: 0,
          cadenceNotified: false,
          stepTier: state.stepTier === null ? null : 'changed',
        }
      : {}),
  }
}

function sameJson(left: FusionState, right: FusionState): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

function resetRoleState(state: FusionState, role: FusionRole, isChild = state.isChild): FusionState {
  const next: FusionState = {
    ...state,
    role,
    isChild,
    ...(role === 'none'
      ? {
          selection: null,
          selectionError: null,
          currentTier: 'planner',
          thinking: null,
          visibleNudges: [],
          downshiftCount: 0,
          highSpawnNotified: false,
          fileModified: false,
          modifiedStepCount: 0,
          subagentSpawnCount: 0,
        }
      : {}),
    step: emptyStep(),
    stepTier: null,
    execution: null,
    mechanicalStepStreak: 0,
    workerStepCount: 0,
    failStreak: 0,
    failureNotified: false,
    cadenceNotified: false,
    restoreNotified: false,
    loweredForExecution: false,
    deliveryChecked: false,
    activeNudge: null,
    pendingForkSync: false,
  }
  return sameJson(state, next) ? state : next
}

function startSession(state: FusionState, row: ProjectionEvent): FusionState {
  const data = row.data as {
    preset?: string
    delegation?: unknown
    parent?: unknown
    fork?: unknown
    modelSettings?: { slot: string; settings: { thinking?: ThinkingLevel } }[]
  }
  const isChild = Boolean(data.delegation || data.parent || data.fork)
  const role: FusionRole = data.preset !== 'fusion-x' ? 'none' : isChild ? 'child' : 'main'
  if (role === 'none') return resetRoleState(state, 'none', isChild)
  const thinking =
    role === 'main'
      ? (data.modelSettings?.find((model) => model.slot === 'primary')?.settings.thinking ?? null)
      : state.thinking
  return role === state.role && isChild === state.isChild && thinking === state.thinking
    ? state
    : { ...state, role, isChild, thinking }
}

function humanForked(state: FusionState, row: ProjectionEvent): FusionState {
  if (row.origin !== 'system' || row.trust !== 'trusted' || !state.isChild) return state
  const role: FusionRole = state.role === 'child' ? 'main' : state.role
  return { ...state, isChild: false, role }
}

function presetSwitched(state: FusionState, row: ProjectionEvent): FusionState {
  if (row.origin !== 'system' || row.trust !== 'trusted' || state.isChild) return state
  const { to } = row.data as { from?: string; to?: string }
  if (typeof to !== 'string') return state
  const nextRole: FusionRole | null = to === 'fusion-x' ? 'main' : state.role === 'main' ? 'none' : null
  if (nextRole === null) return state
  return resetRoleState(state, nextRole)
}

function trackIdleImages(state: FusionState, row: ProjectionEvent): FusionState {
  if (state.isChild) return state
  if (row.type === 'user/message') {
    if (state.sessionHasImages) return state
    const { content } = row.data as { content: ContentBlock[] }
    if (!hasImage(content)) return state
    return { ...state, sessionHasImages: true, pendingToolCalls: {}, pendingToolOrder: [] }
  }
  if (row.type === 'tool/call') {
    if (state.sessionHasImages) return state
    const { name, args } = row.data as { name: string; args: unknown }
    return isImagePathRead(name, args) ? toolCalled(state, row) : state
  }
  if (row.type === 'tool/result') {
    const data = row.data as { toolUseId: string; content: ContentBlock[]; isError: boolean }
    const call = Object.hasOwn(state.pendingToolCalls, data.toolUseId)
      ? state.pendingToolCalls[data.toolUseId]
      : undefined
    const found =
      !state.sessionHasImages && (hasImage(data.content) || (call?.readImagePath === true && !data.isError))
    if (!found && !call) return state
    if (found) return { ...state, sessionHasImages: true, pendingToolCalls: {}, pendingToolOrder: [] }
    const pendingToolCalls = { ...state.pendingToolCalls }
    delete pendingToolCalls[data.toolUseId]
    return {
      ...state,
      pendingToolCalls,
      pendingToolOrder: state.pendingToolOrder.filter((id) => id !== data.toolUseId),
    }
  }
  return state
}

function selectionApplied(state: FusionState, row: ProjectionEvent): FusionState {
  const data = row.data as FusionSelection | { error: string }
  if ('error' in data)
    return state.selectionError === data.error ? state : { ...state, selectionError: data.error }
  const next: FusionState = {
    ...state,
    selection: data,
    selectionError: null,
    currentTier: 'planner',
    thinking: data.planner.defaultThinking,
    stepTier: null,
    workerStepCount: 0,
    cadenceNotified: false,
    restoreNotified: false,
    loweredForExecution: false,
    activeNudge: null,
    pendingForkSync: false,
  }
  return sameJson(state, next) ? state : next
}

// A checklist revision is evidence of a transition, not proof the plan is sound.
// Keep no task descriptions or file names in the projection.
function advancesPlan(name: string, args: unknown): boolean {
  if (name !== 'todo' && name !== 'update_plan') return false
  const plan = args as { action?: string; items?: { status?: string }[] } | null
  if (!Array.isArray(plan?.items) || (plan.action ?? 'replace') !== 'replace') return false
  return (
    plan.items.some((item) => item?.status === 'completed') &&
    plan.items.some((item) => item?.status === 'in_progress')
  )
}

function toolCalled(state: FusionState, row: ProjectionEvent): FusionState {
  const { toolUseId, name, args } = row.data as { toolUseId: string; name: string; args: unknown }
  const pendingToolCalls = {
    ...state.pendingToolCalls,
    [toolUseId]: {
      name,
      readImagePath: isImagePathRead(name, args),
      ...(advancesPlan(name, args) ? { planAdvanced: true } : {}),
    },
  }
  const oldest = state.pendingToolOrder.length === MAX_PENDING_CALLS ? state.pendingToolOrder[0] : undefined
  const pendingToolOrder = state.pendingToolOrder.slice(oldest === undefined ? 0 : 1)
  if (oldest !== undefined) delete pendingToolCalls[oldest]
  pendingToolOrder.push(toolUseId)
  return { ...state, pendingToolCalls, pendingToolOrder }
}

function toolSettled(state: FusionState, row: ProjectionEvent): FusionState {
  const data = row.data as {
    toolUseId: string
    content: ContentBlock[]
    isError: boolean
    exitCode?: number | null
    structured?: unknown
  }
  const call = Object.hasOwn(state.pendingToolCalls, data.toolUseId)
    ? state.pendingToolCalls[data.toolUseId]
    : undefined
  const name = call?.name
  const outcome = name && isProcessTool(name) ? processOutcome(data) : undefined
  const failed = data.isError || outcome === 'error'
  const modified = !failed && (name === 'write' || name === 'edit')
  const spawned =
    name === 'subagent_spawn' &&
    !failed &&
    (data.structured as { isShortfall?: boolean } | undefined)?.isShortfall !== true
  const image = hasImage(data.content)
  if (
    !call &&
    (!image || state.sessionHasImages) &&
    (!failed || state.step.error) &&
    (!image || state.step.image)
  )
    return state
  const next: FusionState = {
    ...state,
    sessionHasImages: state.sessionHasImages || image,
    failStreak: outcome === 'error' ? state.failStreak + 1 : outcome === 'success' ? 0 : state.failStreak,
    failureNotified: outcome === 'success' ? false : state.failureNotified,
    fileModified: state.fileModified || modified,
    subagentSpawnCount: state.subagentSpawnCount + (!failed && name === 'subagent_spawn' ? 1 : 0),
    step: {
      boundary: state.step.boundary || spawned || (!failed && call?.planAdvanced === true),
      controlled: state.step.controlled || name === 'fusion_set_thinking' || name === 'fusion_switch_tier',
      command: state.step.command || (name === 'shell' && outcome === 'success'),
      pending: state.step.pending || outcome === 'pending',
      mechanical:
        state.step.mechanical ||
        (!failed && (name === 'edit' || (name === 'shell' && outcome === 'success'))),
      error: state.step.error || failed,
      // The built-in write result distinguishes `overwrote` from `created`; absent that evidence
      // a successful write isn't a known mechanical edit.
      write:
        state.step.write ||
        (!failed &&
          name === 'write' &&
          !(data.content[0]?.type === 'text' && data.content[0].text.startsWith('overwrote '))),
      image: state.step.image || image || (call?.readImagePath === true && !failed),
      modified: state.step.modified || modified,
    },
  }
  if (call) {
    next.pendingToolCalls = { ...state.pendingToolCalls }
    delete next.pendingToolCalls[data.toolUseId]
    next.pendingToolOrder = state.pendingToolOrder.filter((id) => id !== data.toolUseId)
  }
  return next
}

// Core quarantines a projection if a fold returns a new reference with identical JSON.
function hasStep(state: FusionState): boolean {
  const { step } = state
  return (
    state.stepTier !== null ||
    step.mechanical ||
    step.error ||
    step.image ||
    step.modified ||
    step.boundary ||
    step.pending ||
    step.controlled
  )
}

// A mixed execution phase begins at a change. A later successful foreground command is a
// checkpoint, not a claim that it tested the change. One inspection can separate active steps.
function advanceExecution({ step, execution, downshiftCount }: FusionState): FusionState['execution'] {
  if (step.boundary && downshiftCount === 0) return { actions: 0, stepsSinceCommand: null, last: 'boundary' }
  if (!execution?.actions && !step.modified) return null
  const work = step.modified || step.command
  if (!work && execution?.last === 'pause') return null
  const age = execution?.stepsSinceCommand
  return {
    actions: (execution?.actions ?? 0) + Number(work),
    stepsSinceCommand: step.command && execution?.actions ? 0 : age == null ? null : age + 1,
    last: work ? 'work' : 'pause',
  }
}

function closeStep(state: FusionState): FusionState {
  const { step } = state
  // The assistant row precedes tool execution. A tool can switch model before step/end without
  // making the inference that called it part of the newly selected tier's cadence.
  const tier = state.stepTier ?? state.currentTier
  if (!hasStep(state) && !state.mechanicalStepStreak && !state.execution && tier !== 'worker') return state
  const clean = tier === 'planner' && !step.error && !step.image && !step.pending && !step.controlled
  const mechanical = clean && step.mechanical && !step.write && !step.boundary
  return {
    ...state,
    mechanicalStepStreak: mechanical ? state.mechanicalStepStreak + 1 : 0,
    // An unresolved command failure disqualifies early checkpoints, not a later
    // independent run of clean edits. Only actual process results affect failStreak.
    execution: clean && !state.failStreak && state.downshiftCount < 2 ? advanceExecution(state) : null,
    workerStepCount: state.workerStepCount + (tier === 'worker' ? 1 : 0),
    modifiedStepCount: state.modifiedStepCount + (step.modified ? 1 : 0),
    step: emptyStep(),
    stepTier: null,
  }
}

function retainNudge(
  history: VisibleNudge[],
  seq: number,
  nudge: NonNullable<FusionState['activeNudge']>,
): VisibleNudge[] {
  const match = /\n\[Guardrail evidence: (0|[1-9]\d*)\]$/.exec(nudge.text)
  const evidenceSeq = match ? Number(match[1]) : NaN
  const recent = history.slice(-(MAX_VISIBLE_NUDGES - 1))
  if (Number.isSafeInteger(evidenceSeq)) {
    if (nudge.text === NUDGE_PREFIX + nudgeEventText(nudge.kind, evidenceSeq)) {
      recent.push([seq, nudge.kind, evidenceSeq])
      return recent
    }
    // Preserve the level that was delivered, even if the current effort has since changed.
    if (
      nudge.kind === 'downshift' &&
      nudge.text === NUDGE_PREFIX + nudgeEventText(nudge.kind, evidenceSeq, 'low')
    ) {
      recent.push([seq, nudge.kind, evidenceSeq, 'low'])
      return recent
    }
  }

  // Unrecognized historical templates cannot be reconstructed. Keep their literal text under a
  // separate small byte budget so they cannot consume the projection budget.
  const literal: VisibleNudge = [seq, nudge.text]
  let bytes = Buffer.byteLength(JSON.stringify(literal)) + 1
  if (bytes > MAX_LITERAL_NUDGE_BYTES) return history
  for (let i = recent.length - 1; i >= 0; i--) {
    const entry = recent[i]
    if (entry?.length !== 2) continue
    const size = Buffer.byteLength(JSON.stringify(entry)) + 1
    if (bytes + size > MAX_LITERAL_NUDGE_BYTES) recent.splice(i, 1)
    else bytes += size
  }
  recent.push(literal)
  return recent
}

function userMessage(state: FusionState, row: ProjectionEvent): FusionState {
  const { content, kind } = row.data as { content: ContentBlock[]; kind?: string }
  let next = state
  if (!state.sessionHasImages && hasImage(content)) next = { ...state, sessionHasImages: true }
  const nudge = state.activeNudge
  if (
    !nudge ||
    nudge.deliveredSeq !== null ||
    row.origin !== 'system' ||
    row.trust !== 'trusted' ||
    kind !== 'runtime_context'
  )
    return next
  const first = content[0]
  if (
    first?.type !== 'text' ||
    first.text.length !== NUDGE_HEADER.length + nudge.text.length ||
    !first.text.startsWith(NUDGE_HEADER) ||
    !first.text.endsWith(nudge.text)
  )
    return next
  return {
    ...next,
    activeNudge: { ...nudge, deliveredSeq: row.seq },
    visibleNudges: retainNudge(state.visibleNudges, row.seq, nudge),
  }
}

function finishCompaction(state: FusionState, start: number | null, end: number | null): FusionState {
  if (start === null || end === null) return state
  const removed = (seq: number) => start <= seq && seq <= end
  const delivered = state.activeNudge?.deliveredSeq
  const visibleNudges = state.visibleNudges.some(([seq]) => removed(seq))
    ? state.visibleNudges.filter(([seq]) => !removed(seq))
    : state.visibleNudges
  const activeNudge = delivered != null && removed(delivered) ? null : state.activeNudge
  if (
    state.pendingCompactionRangeEnd === null &&
    activeNudge === state.activeNudge &&
    visibleNudges === state.visibleNudges
  )
    return state
  return {
    ...state,
    activeNudge,
    visibleNudges,
    pendingCompactionRangeStart: null,
    pendingCompactionRangeEnd: null,
    pendingForkSync: false,
  }
}

function nudgeRaised(state: FusionState, row: ProjectionEvent): FusionState {
  const { kind, text } = row.data as { kind: NudgeKind; text: string }
  return {
    ...state,
    downshiftCount: state.downshiftCount + (kind === 'downshift' ? 1 : 0),
    mechanicalStepStreak: kind === 'downshift' ? 0 : state.mechanicalStepStreak,
    execution: kind === 'downshift' ? null : state.execution,
    restoreNotified: state.restoreNotified || kind === 'restore',
    failureNotified: state.failureNotified || kind === 'fail-escalate',
    cadenceNotified: state.cadenceNotified || kind === 'worker-cadence',
    highSpawnNotified: state.highSpawnNotified || kind === 'high-thinking-spawn',
    activeNudge: { eventSeq: row.seq, deliveredSeq: null, kind, text: NUDGE_PREFIX + text },
  }
}

function apply(state: Readonly<FusionState>, row: ProjectionEvent): FusionState {
  if (row.type === 'session/start') return startSession(state, row)
  if (row.type === 'x/core/human-fork') return humanForked(state, row)
  if (row.type === 'x/core/preset-switch') return presetSwitched(state, row)
  if (state.role !== 'main') return trackIdleImages(state, row)
  switch (row.type) {
    case 'user/message':
      return userMessage(state, row)
    case 'assistant/message': {
      const op = row.surfaceOp
      if (typeof op === 'object' && op.op === 'replace') return finishCompaction(state, op.start, op.end)
      return state.stepTier === state.currentTier ? state : { ...state, stepTier: state.currentTier }
    }
    case 'turn/start':
    case 'turn/end':
      if (!hasStep(state) && !state.execution && !state.mechanicalStepStreak && !state.loweredForExecution)
        return state
      return {
        ...state,
        step: emptyStep(),
        stepTier: null,
        execution: null,
        mechanicalStepStreak: 0,
        loweredForExecution: false,
      }
    case 'step/end':
      return closeStep(state)
    case 'tool/call':
      return toolCalled(state, row)
    case 'tool/result':
      return toolSettled(state, row)
    case 'x/core/model-switch': {
      const { slot, to, reason } = row.data as {
        slot: string
        to: { route: string; model: string; thinking?: ThinkingLevel }
        reason?: string
      }
      if (slot !== 'primary' || !state.selection) return state
      if (reason === 'fork-origin') {
        const target = state.selection[state.currentTier]
        const pendingForkSync = !matchesTarget(to, target) || (to.thinking ?? null) !== state.thinking
        return pendingForkSync === state.pendingForkSync ? state : { ...state, pendingForkSync }
      }
      const cleared = state.pendingForkSync ? { ...state, pendingForkSync: false } : state
      if (matchesTarget(to, state.selection.planner))
        return modelChanged(cleared, 'planner', to.thinking ?? null)
      if (matchesTarget(to, state.selection.worker))
        return modelChanged(cleared, 'worker', to.thinking ?? null)
      return cleared
    }
    case 'x/core/compaction-begin': {
      const { range } = row.data as { range: [number, number] }
      if (state.pendingCompactionRangeStart === range[0] && state.pendingCompactionRangeEnd === range[1])
        return state
      return { ...state, pendingCompactionRangeStart: range[0], pendingCompactionRangeEnd: range[1] }
    }
    case 'x/core/compaction-end':
      return finishCompaction(state, state.pendingCompactionRangeStart, state.pendingCompactionRangeEnd)
    case `${PLUGIN_EVENT_PREFIX}selection`:
      return selectionApplied(state, row)
    case `${PLUGIN_EVENT_PREFIX}thinking`: {
      const { tier, from, to } = row.data as {
        tier: Tier
        from: ThinkingLevel | null
        to: ThinkingLevel | null
      }
      if (tier !== state.currentTier) return state
      // The Core switch may already have been folded. Only the tool receipt tells
      // us whether this was a deliberate downshift, including xhigh -> high.
      const next = modelChanged(state, tier, to)
      const loweredForExecution = tier === 'planner' && thinkingBelow(to, from)
      return loweredForExecution === next.loweredForExecution ? next : { ...next, loweredForExecution }
    }
    case `${PLUGIN_EVENT_PREFIX}tier-switch`: {
      const { toTier } = row.data as { toTier: Tier }
      return toTier === state.currentTier
        ? state
        : modelChanged(state, toTier, state.selection?.[toTier].defaultThinking ?? null)
    }
    case `${PLUGIN_EVENT_PREFIX}nudge`:
      return nudgeRaised(state, row)
    case `${PLUGIN_EVENT_PREFIX}delivery-check`:
      return state.deliveryChecked ? state : { ...state, deliveryChecked: true }
    default:
      return state
  }
}

export const fusionProjection: PluginProjectionDef<FusionState> = {
  name: 'fusion',
  stateVersion: 4,
  maxStateBytes: 65536,
  inputEventTypes: [
    'session/start',
    'user/message',
    'assistant/message',
    'turn/start',
    'turn/end',
    'step/end',
    'tool/call',
    'tool/result',
    'x/core/model-switch',
    'x/core/preset-switch',
    'x/core/human-fork',
    'x/core/compaction-begin',
    'x/core/compaction-end',
    `${PLUGIN_EVENT_PREFIX}selection`,
    `${PLUGIN_EVENT_PREFIX}thinking`,
    `${PLUGIN_EVENT_PREFIX}tier-switch`,
    `${PLUGIN_EVENT_PREFIX}nudge`,
    `${PLUGIN_EVENT_PREFIX}delivery-check`,
  ],
  stateSchema: { type: 'object' },
  init,
  apply,
}
