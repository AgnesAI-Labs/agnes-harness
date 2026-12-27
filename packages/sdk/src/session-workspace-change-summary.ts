import type {
  SessionWorkspaceChangeSummaryParams,
  SessionWorkspaceChangeSummaryResult,
  SessionWorkspaceChangesParams,
  SessionWorkspaceChangesResult,
} from '@agnes/protocol'
import { validateMethod } from '@agnes/protocol'
import {
  projectWorkspaceChangeSummary,
  validateWorkspaceChangeSummary,
} from '@agnes/protocol/workspace-change-summary'
import { ProtocolViolation } from './errors.js'
import { workspaceChangeSummaryMethod, workspaceChangesMethod } from './session-read-cancellation.js'

type Mode = SessionWorkspaceChangeSummaryParams['mode']
export type ChangeReadKind = Mode | 'full'

export const compatibleChangeReads = {
  full: ['full'],
  marks: ['full', 'marks'],
  count: ['full', 'marks', 'count'],
} as const

export function isUnfilteredChanges(params: SessionWorkspaceChangesParams): boolean {
  return (
    (!Object.hasOwn(params, 'scope') || params.scope === 'session') &&
    !Object.hasOwn(params, 'path') &&
    !Object.hasOwn(params, 'expectedRevision') &&
    validateMethod(workspaceChangesMethod, 'params', params).ok
  )
}

export function checkChangeSummary(result: SessionWorkspaceChangeSummaryResult, mode: Mode): void {
  if (!validateWorkspaceChangeSummary(result, mode).ok)
    throw new ProtocolViolation(`${workspaceChangeSummaryMethod} result does not match the requested summary`)
}

export function projectChangeSummary(
  result: SessionWorkspaceChangesResult | SessionWorkspaceChangeSummaryResult,
  mode: Mode,
): SessionWorkspaceChangeSummaryResult {
  if (!('mode' in result)) {
    const projected = projectWorkspaceChangeSummary(result, mode)
    if (!projected.ok)
      throw new ProtocolViolation(`${workspaceChangesMethod} result is not an unfiltered list`)
    return projected.result
  }
  if (result.mode === mode) return structuredClone(result)
  if (mode === 'count') {
    const { count, truncated, unrecorded } = result
    return { mode, count, truncated, unrecorded }
  }
  throw new ProtocolViolation(`${workspaceChangeSummaryMethod} result is missing file marks`)
}
