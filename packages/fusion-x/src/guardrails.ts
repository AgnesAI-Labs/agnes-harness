import type { ThinkingLevel } from '@agnes/protocol'
import type {
  DownshiftLevel,
  FusionConfig,
  FusionRoleTarget,
  FusionSelection,
  FusionState,
  NudgeKind,
} from './types.js'

const THINKING_LEVELS: readonly ThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const WORKING_LEVELS = {
  integration: ['medium', 'low'],
  routine: ['low', 'medium'],
} as const

export const NUDGE_PREFIX = '[fusion-x guardrail] '

const NUDGE_TEXT: Record<Exclude<NudgeKind, 'downshift'>, string> = {
  restore:
    'An image or image path was encountered. Confirm that pixels are available before making visual judgments; consider review depth on a capable model.',
  'fail-escalate':
    'Shell or job_output has failed repeatedly. Stop shallow retries, inspect the evidence, and reconsider your approach. A running background job is not a failure.',
  'auto-return':
    'Repeated failures returned this session to the Planner at its normal thinking level. Reassess the failures before taking further action; leave unrelated background jobs alone.',
  'worker-cadence':
    'Compare progress with the plan. If a targeted fix failed again, assumptions changed or review is due, return to Planner with the evidence. Otherwise continue the checked steps.',
  'high-thinking-spawn':
    'A Worker child spawned now would inherit the current elevated thinking level. Consider whether routine work needs that depth.',
}

export function nudgeEventText(
  kind: NudgeKind,
  evidenceSeq: number,
  level: DownshiftLevel = 'medium',
  workerAvailable = true,
): string {
  const text =
    kind === 'downshift'
      ? 'If planned work remains here and you have not yet adjusted this main loop, choose before continuing: ' +
        `lower Planner effort with fusion_set_thinking({level:"${level}"})` +
        (workerAvailable ? ' or use fusion_switch_tier({tier:"worker"}) for sustained, checkable work' : '') +
        '. Delegation does not change this session. Respect user settings. Return to review depth for uncertainty or final judgment.'
      : NUDGE_TEXT[kind]
  return `${text}\n[Guardrail evidence: ${evidenceSeq}]`
}

export const DELIVERY_NOTE =
  '[fusion-x] Returned to Planner at its normal review level. Check the result against the user’s requirements and resolve any remaining gaps before delivery.'

export const AUTO_RETURN_NOTE =
  '[fusion-x] Returned to the Planner after repeated failures. Investigate the cause before concluding.'

export function thinkingBelow(level: ThinkingLevel | null, target: ThinkingLevel | null): boolean {
  // An unset level delegates to the provider. It is not evidence that an explicit downshift occurred.
  return level !== null && target !== null && THINKING_LEVELS.indexOf(level) < THINKING_LEVELS.indexOf(target)
}

// An unset effort is not a confirmed downshift, but cannot establish an explicit review level either.
export function needsEffortRestore(level: ThinkingLevel | null, normal: ThinkingLevel | null): boolean {
  return normal !== null && (level === null || thinkingBelow(level, normal))
}

export function plannerDownshift(
  { supportedThinking, defaultThinking }: FusionRoleTarget,
  current: ThinkingLevel | null,
  work: keyof typeof WORKING_LEVELS = 'routine',
): DownshiftLevel | null {
  if (current === null || defaultThinking === null || !supportedThinking.includes(defaultThinking))
    return null
  for (const level of WORKING_LEVELS[work]) {
    if (
      supportedThinking.includes(level) &&
      thinkingBelow(level, defaultThinking) &&
      thinkingBelow(level, current)
    )
      return level
  }
  return null
}

export function isImagePathRead(name: string, args: unknown): boolean {
  return (
    name === 'read' &&
    args !== null &&
    typeof args === 'object' &&
    'path' in args &&
    typeof args.path === 'string' &&
    /\.(?:png|jpe?g|webp|gif|avif|bmp|svg|tiff?|ico|heic|heif)$/i.test(args.path)
  )
}

type ResultSignal = {
  isError?: boolean
  exitCode?: number | null
  structured?: unknown
  content: readonly {
    type: string
    mimeType?: string
    mime?: string
    ref?: { mime: string }
  }[]
}

/** Supports both committed content blocks and the artifact references in tool_result hooks. */
export function hasImage(content: ResultSignal['content']): boolean {
  return content.some(
    (block) =>
      block.type === 'image' ||
      ((block.type === 'resource_link' || block.type === 'ref') &&
        (block.mimeType ?? block.mime ?? block.ref?.mime)?.startsWith('image/')),
  )
}

export function observesImage(readImagePath: boolean, result: ResultSignal): boolean {
  return hasImage(result.content) || (readImagePath && !result.isError)
}

export function isProcessTool(name: string | undefined): boolean {
  return name === 'shell' || name === 'job_output'
}

export function processOutcome(result: ResultSignal): 'error' | 'success' | 'pending' {
  // job_output includes the process receipt in structured data. When present, the top-level
  // receipt is authoritative, including a null exit status for a background job that is still running.
  const { structured } = result
  const code =
    result.exitCode !== undefined
      ? result.exitCode
      : structured !== null && typeof structured === 'object' && 'exitCode' in structured
        ? structured.exitCode
        : undefined
  if (result.isError || (typeof code === 'number' && code !== 0)) return 'error'
  return code === 0 ? 'success' : 'pending'
}

export type GuardrailRules = {
  downshift(state: FusionState, selection: FusionSelection): DownshiftLevel | null
  restore(state: FusionState, selection: FusionSelection): boolean
  autoRestore(state: FusionState, selection: FusionSelection): boolean
  escalate(state: FusionState, failStreak?: number): boolean
  autoReturn(state: FusionState): boolean
  cadence(state: FusionState): boolean
  delivery(state: FusionState, selection: FusionSelection): boolean
}

export function guardrailRules(config: FusionConfig): GuardrailRules {
  const { features, thresholds } = config
  const failThreshold = thresholds?.failEscalateStreak ?? 4
  const phaseSteps = thresholds?.phaseDownshiftSteps ?? 8
  const restoreEnabled = features?.restoreForJudgment !== false
  const failEnabled = features?.failEscalate !== false
  return {
    downshift(state: FusionState, selection: FusionSelection) {
      if (
        features?.phaseNudge === false ||
        state.currentTier !== 'planner' ||
        state.downshiftCount >= 2 ||
        state.loweredForExecution
      )
        return null
      const phase = state.execution
      // One early decision reminder, then require fresh execution evidence. Repeated
      // checklist updates or a wave of children must not exhaust the session's budget.
      const boundary =
        phase?.last === 'boundary' &&
        state.downshiftCount === 0 &&
        !thinkingBelow(state.thinking, selection.planner.defaultThinking)
      const mixed =
        phase &&
        phase.actions >= phaseSteps &&
        phase.stepsSinceCommand !== null &&
        phase.stepsSinceCommand < phaseSteps &&
        state.mechanicalStepStreak > 0
      if (!boundary && !mixed && state.mechanicalStepStreak < phaseSteps) return null
      // A handoff establishes a work boundary, not that the main loop's next step is mechanical.
      return plannerDownshift(selection.planner, state.thinking, boundary ? 'integration' : 'routine')
    },
    restore(state: FusionState, selection: FusionSelection) {
      return (
        restoreEnabled &&
        state.currentTier === 'planner' &&
        !state.restoreNotified &&
        thinkingBelow(state.thinking, selection.planner.defaultThinking)
      )
    },
    autoRestore(state: FusionState, selection: FusionSelection) {
      return (
        restoreEnabled &&
        features?.autoRestoreOnImage === true &&
        state.currentTier === 'planner' &&
        state.restoreNotified &&
        thinkingBelow(state.thinking, selection.planner.defaultThinking)
      )
    },
    escalate(state: FusionState, failStreak = state.failStreak) {
      return failEnabled && !state.failureNotified && failStreak >= failThreshold
    },
    autoReturn(state: FusionState) {
      return (
        features?.autoReturn !== false && state.currentTier === 'worker' && state.failStreak >= failThreshold
      )
    },
    cadence(state: FusionState) {
      return (
        features?.workerCadence !== false &&
        state.currentTier === 'worker' &&
        !state.cadenceNotified &&
        state.workerStepCount >= (thresholds?.workerCadenceSteps ?? 25)
      )
    },
    delivery(state: FusionState, selection: FusionSelection) {
      return (
        features?.preDeliveryCheck !== false &&
        !state.deliveryChecked &&
        state.fileModified &&
        (state.currentTier === 'worker' ||
          state.sessionHasImages ||
          state.subagentSpawnCount > 0 ||
          state.modifiedStepCount >= (thresholds?.preDeliveryMinSteps ?? 3)) &&
        (state.currentTier === 'worker' ||
          needsEffortRestore(state.thinking, selection.planner.defaultThinking))
      )
    },
  }
}
