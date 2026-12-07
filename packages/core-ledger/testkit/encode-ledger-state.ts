// Ledger state as plain data, so tests and shared cases compare two states by content.
import type { LedgerState } from '@agnes/core-ledger/reduce/state'

export type EncodedLedgerState = Omit<
  LedgerState,
  | 'registers'
  | 'openTurn'
  | 'openStep'
  | 'lastTurn'
  | 'completedTurns'
  | 'lastStep'
  | 'pendingEffects'
  | 'resumedRequests'
  | 'pendingReminder'
  | 'securityRevision'
  | 'taint'
  | 'budgetEffects'
  | 'toolCalls'
  | 'refinementRuns'
  | 'refinementEntryMeta'
  | 'refinementTombstones'
  | 'refinementSaves'
> & {
  registers: {
    [K in keyof LedgerState['registers']]: Array<
      [string, LedgerState['registers'][K] extends ReadonlyMap<string, infer V> ? V : never]
    >
  }
  openTurn: Array<[string, LedgerState['openTurn'] extends ReadonlyMap<string, infer V> ? V : never]>
  openStep: Array<[string, LedgerState['openStep'] extends ReadonlyMap<string, infer V> ? V : never]>
  completedTurns: Array<
    [number, LedgerState['completedTurns'] extends ReadonlyMap<number, infer V> ? V : never]
  >
  lastTurn: Array<[string, number]>
  lastStep: Array<[string, number]>
  pendingEffects: Array<
    [string, LedgerState['pendingEffects'] extends ReadonlyMap<string, infer V> ? V : never]
  >
  budgetEffects: string[]
  resumedRequests: string[]
  pendingReminder: Array<[string, number]>
  securityRevision: Array<[string, number]>
  taint: Array<[string, boolean]>
  toolCalls: Array<[string, LedgerState['toolCalls'] extends ReadonlyMap<string, infer V> ? V : never]>
  refinementRuns: Array<
    [string, LedgerState['refinementRuns'] extends ReadonlyMap<string, infer V> ? V : never]
  >
  refinementEntryMeta: Array<
    [string, LedgerState['refinementEntryMeta'] extends ReadonlyMap<string, infer V> ? V : never]
  >
  refinementTombstones: Array<
    [string, LedgerState['refinementTombstones'] extends ReadonlyMap<string, infer V> ? V : never]
  >
  refinementSaves: Array<
    [string, LedgerState['refinementSaves'] extends ReadonlyMap<string, infer V> ? V : never]
  >
}

/** The state as plain data, maps and sets as entry arrays, so two states compare by content. */
export function encodeLedgerState(state: LedgerState): EncodedLedgerState {
  return {
    ...state,
    registers: {
      decisionStates: [...state.registers.decisionStates],
      planItems: [...state.registers.planItems],
      budgetState: [...state.registers.budgetState],
      artifactJobs: [...state.registers.artifactJobs],
      inbox: [...state.registers.inbox],
      harnessEntries: [...state.registers.harnessEntries],
    },
    openTurn: [...state.openTurn],
    openStep: [...state.openStep],
    lastTurn: [...state.lastTurn],
    completedTurns: [...state.completedTurns],
    lastStep: [...state.lastStep],
    pendingEffects: [...state.pendingEffects],
    budgetEffects: [...state.budgetEffects.keys()],
    resumedRequests: [...state.resumedRequests],
    pendingReminder: [...state.pendingReminder],
    securityRevision: [...state.securityRevision],
    taint: [...state.taint],
    toolCalls: [...state.toolCalls],
    refinementRuns: [...state.refinementRuns],
    refinementEntryMeta: [...state.refinementEntryMeta],
    refinementTombstones: [...state.refinementTombstones],
    refinementSaves: [...state.refinementSaves],
  }
}
