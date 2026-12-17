import type { Session } from '@agnes/sdk/browser'
import type { AppSessionContext } from '../app.js'
import {
  applyThinkingChoice,
  canSwitchLiveSession,
  type FusionChoices,
  type FusionPair,
  isTurnBusy,
  liveRollbackChoices,
  updateFusionOnLiveSession,
} from './fusion-selection.js'

export type FusionComposerContext = Pick<
  AppSessionContext,
  | 'connected'
  | 'configured'
  | 'current'
  | 'draftBundles'
  | 'draftPreset'
  | 'draftingNew'
  | 'pendingSessionKey'
  | 'runtimeCatalog'
  | 'runtimeModels'
  | 'sessionRows'
  | 'sessionPending'
  | 'sessionBinding'
  | 'submissions'
  | 'syncDraftPermission'
> &
  Partial<
    Pick<
      AppSessionContext,
      | 'draftLoop'
      | 'draftLoopEdited'
      | 'draftSessionRequest'
      | 'initialModelPending'
      | 'knownSessionModel'
      | 'live'
      | 'modelChangePending'
      | 'modelDefaults'
      | 'modelSelectionSeq'
      | 'newSessionCatalog'
      | 'projection'
      | 'readOnly'
      | 'showError'
      | 't'
    >
  >

export type LiveThinkingCoalescer = {
  readonly busy: boolean
  clear(): void
  wait(): Promise<void>
  schedule(input: {
    session: Session
    nextChoices: FusionChoices
    initialRollback: FusionChoices | undefined
    previousChoices: FusionChoices
    canRun: () => boolean
    stillCurrent: () => boolean
    onOptimistic: (choices: FusionChoices) => void
    onCommit: (pair: FusionPair, choices: FusionChoices, effectiveFromSeq: number) => void
    onRevert: (choices: FusionChoices, error?: unknown) => void
  }): Promise<boolean>
}

type ActiveState = {
  sessionId: string
  latest: FusionChoices
  rollback: FusionChoices | undefined
  revertChoices: FusionChoices
  drain: Promise<boolean>
}

export function createLiveThinkingCoalescer(): LiveThinkingCoalescer {
  let active: ActiveState | undefined
  const isCurrentState = (state: ActiveState) => active === state
  return {
    get busy() {
      return active !== undefined
    },
    clear() {
      active = undefined
    },
    async wait() {
      await active?.drain.catch(() => false)
    },
    schedule(input) {
      if (!active && !input.canRun()) return Promise.resolve(false)
      if (active && active.sessionId !== input.session.id) return Promise.resolve(false)
      input.onOptimistic(input.nextChoices)
      if (active) {
        active.latest = input.nextChoices
        return active.drain
      }
      const state: ActiveState = {
        sessionId: input.session.id,
        latest: input.nextChoices,
        rollback: input.initialRollback,
        revertChoices: { ...input.previousChoices },
        drain: Promise.resolve(false),
      }
      state.drain = (async () => {
        let lastResult: { pair: FusionPair; choices: FusionChoices; effectiveFromSeq: number } | undefined
        try {
          for (;;) {
            const target = state.latest
            const result = await updateFusionOnLiveSession(
              input.session,
              target,
              undefined,
              state.rollback,
              input.stillCurrent,
            )
            if (!isCurrentState(state)) return false
            if (!result) {
              active = undefined
              if (input.stillCurrent()) {
                if (lastResult)
                  input.onCommit(lastResult.pair, lastResult.choices, lastResult.effectiveFromSeq)
                input.onRevert(state.revertChoices)
              }
              return false
            }
            lastResult = result
            state.rollback = liveRollbackChoices(result.pair, result.choices)
            state.revertChoices = { ...result.choices }
            if (state.latest === target) break
          }
          active = undefined
          if (lastResult && input.stillCurrent())
            input.onCommit(lastResult.pair, lastResult.choices, lastResult.effectiveFromSeq)
          return Boolean(lastResult)
        } catch (error) {
          if (isCurrentState(state)) active = undefined
          if (input.stillCurrent()) {
            if (lastResult) input.onCommit(lastResult.pair, lastResult.choices, lastResult.effectiveFromSeq)
            input.onRevert(state.revertChoices, error)
          }
          return false
        }
      })()
      active = state
      return state.drain
    },
  }
}

export function chooseLiveThinking(input: {
  coalescer: LiveThinkingCoalescer
  context: FusionComposerContext
  session: Session
  isFusion: boolean
  loading: boolean
  hasPreviewSelection: boolean
  currentChoices: FusionChoices
  currentPair: FusionPair | undefined
  livePendingToken: () => number
  role: 'planner' | 'worker'
  value: string
  enableLive: (choices: FusionChoices) => Promise<boolean>
  setOptimisticChoices: (choices: FusionChoices) => void
  commitLive: (pair: FusionPair, choices: FusionChoices, seq: number) => void
  changed: () => void
}): Promise<boolean> {
  if (input.loading) return Promise.resolve(false)
  const { next, same } = applyThinkingChoice(input.currentChoices, input.role, input.value)
  if (same) return Promise.resolve(true)
  if (!input.isFusion) return input.hasPreviewSelection ? input.enableLive(next) : Promise.resolve(false)
  const { context, session } = input
  const epoch = context.sessionBinding.capture()
  return input.coalescer.schedule({
    session,
    nextChoices: next,
    initialRollback: liveRollbackChoices(input.currentPair, input.currentChoices),
    previousChoices: input.currentChoices,
    canRun: () =>
      !context.draftingNew &&
      !context.sessionPending &&
      !context.submissions.sending &&
      !context.modelChangePending &&
      input.livePendingToken() === 0 &&
      !isTurnBusy(context) &&
      canSwitchLiveSession(context, session),
    stillCurrent: () => context.sessionBinding.isCurrent(epoch, session) && !context.sessionPending,
    onOptimistic: (choices) => {
      input.setOptimisticChoices(choices)
      input.changed()
    },
    onCommit: (pair, choices, seq) => {
      input.commitLive(pair, choices, seq)
      input.changed()
    },
    onRevert: (choices, error) => {
      input.setOptimisticChoices(choices)
      if (error !== undefined) context.showError?.(error)
      input.changed()
    },
  })
}
