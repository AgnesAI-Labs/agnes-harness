import type { EventInput } from '@agnes/core-common/types'
import type { SessionImpl } from '../../step/session.js'
import { boundedDiagnostic } from './tool-result-records.js'

/**
 * Model-facing text for a mutation call whose outcome stays unknown. A deadline or a cancel is ours
 * and is named as such, so it is not mistaken for a lost transport and retried blindly.
 */
export function unknownOutcomeMessage(
  name: string,
  cause: 'timeout' | 'cancelled' | undefined,
  ms: number,
): string {
  if (!cause)
    return `the outcome of ${name} is unknown. Inspect the original target using authorized reads only. Do not repeat the action.`
  const why =
    cause === 'timeout'
      ? `exceeded the ${ms} ms limit for one call and was aborted`
      : 'was cancelled while running'
  return (
    `the outcome of ${name} is unknown: it ${why}, so it may have taken partial effect. ` +
    'Stop dependent writes and do not rerun it unchanged.' +
    (cause === 'timeout' ? ' Inspect the original target only when still authorized.' : '')
  )
}

/**
 * Results for calls that never started, so none is left planned without an answer: by default the
 * calls a parked batch did not reach. `text` says why, for the model reading the result.
 */
export function notStartedResults(
  s: SessionImpl,
  calls: readonly { toolUseId: string; name: string; argsSeq: number }[],
  text = (name: string) =>
    `${name} was not run: the turn paused for a decision on an earlier call in the same batch`,
): EventInput[] {
  return calls.map((call) => {
    const result = { content: [{ type: 'text' as const, text: text(call.name) }] }
    const cost = boundedDiagnostic(s, call.toolUseId, result)
    return s.ev(
      'tool/result',
      {
        toolUseId: call.toolUseId,
        content: result.content,
        ...cost,
        isError: true,
        code: 'TOOL_NOT_STARTED',
        enforcement: s.d.runtime.enforcement(),
        authz: { decisionId: 'n/a' },
      },
      { sourceEventSeqs: [call.argsSeq] },
    )
  })
}
