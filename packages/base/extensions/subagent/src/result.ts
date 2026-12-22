import type { ChildStatus, ToolContext, ToolResult } from '@agnes/extension-api'
import type { JsonValue } from '@agnes/protocol'

export function childShortfall(child: ChildStatus, waited = false) {
  const running = child.status === 'running' || child.status === 'starting'
  if (running && !child.waitTimedOut && (!waited || child.text?.trim())) return
  const done = child.status === 'completed' || child.status === 'idle'
  if (done && child.text?.trim()) return
  const lastTool = child.receipt?.tools.filter((tool) => tool.isError).at(-1)
  const lastError = child.error ?? (lastTool ? { tool: lastTool.name, seq: lastTool.seq } : null)
  const reason = child.waitTimedOut
    ? 'wait_timeout'
    : done
      ? 'empty_output'
      : (child.stopReason ?? (child.status === 'failed' ? child.terminalReason : undefined) ?? child.status)
  const recoveryHint =
    reason === 'wait_timeout' || running
      ? 'The child is still running. Collect it again to get its result.'
      : child.status === 'waiting_approval'
        ? 'Resolve the pending approval before collecting the child again.'
        : reason === 'budget' || reason === 'max_steps'
          ? 'Delegate a narrower task or adjust its limit before retrying.'
          : reason === 'empty_output'
            ? 'The child returned no findings. Request a concrete result or report the missing evidence.'
            : 'Inspect the child session before retrying or reporting partial findings.'
  return {
    isShortfall: true,
    stopReason: reason,
    stepsUsed: child.stepsUsed ?? null,
    lastError,
    recoveryHint,
  }
}

/** A refused admission has no child transcript or executed child steps. */
export function refusedDispatch(result: ToolResult): ToolResult {
  const details = result.details as Record<string, JsonValue> | undefined
  if (details?.isShortfall) return result
  const message = result.content.find((block) => block.type === 'text')?.text ?? 'Child admission refused'
  return {
    ...result,
    structured: {
      ...details,
      isShortfall: true,
      stopReason: 'admission_refused',
      childKey: null,
      stepsUsed: 0,
      lastError: message,
      recoveryHint: message,
    },
  }
}

export function dispatchFields(
  child: Pick<ChildStatus, 'dispatchSeq' | 'laneId' | 'toolUseId'>,
): Record<string, JsonValue> {
  return child.dispatchSeq !== undefined && child.laneId !== undefined && child.toolUseId !== undefined
    ? { dispatchSeq: child.dispatchSeq, laneId: child.laneId, toolUseId: child.toolUseId }
    : {}
}

/** Why a failed child ended, for `details`; nothing for any other outcome. */
export function failureDetails(status: ChildStatus): Record<string, JsonValue> {
  if (status.status !== 'failed') return {}
  return {
    ...(status.error ? { error: status.error } : {}),
    ...(status.stopReason ? { stopReason: status.stopReason } : {}),
  }
}

export function collectionFailure(
  child: Pick<ChildStatus, 'childKey' | 'dispatchSeq' | 'laneId' | 'toolUseId'>,
  cause: unknown,
  code: string,
  extra?: Record<string, JsonValue>,
): ToolResult {
  const readError = cause instanceof Error ? cause.message : String(cause)
  const recoveryHint =
    code === 'E_CHILD_NOT_FOUND' ? 'Check the childKey with subagent_list.' : 'Retry with subagent_collect.'
  const details = {
    ...extra,
    childKey: child.childKey,
    ...dispatchFields(child),
    code,
    retryable: code !== 'E_CHILD_NOT_FOUND',
    readError,
    isShortfall: true,
    stopReason: 'collection_error',
    stepsUsed: null,
    lastError: readError,
    recoveryHint,
  }
  return {
    content: [
      {
        type: 'text',
        text: `Reading the result for child ${child.childKey} failed (${readError}). ${recoveryHint}`,
      },
    ],
    isError: true,
    details,
    structured: details,
  }
}

export function spawnReceipt(
  spawned: Awaited<ReturnType<ToolContext['subagent']['spawn']>>,
  task: string,
  worktree?: string,
  collected?: ChildStatus,
) {
  const details: Record<string, JsonValue> = {
    childKey: spawned.childKey,
    ...dispatchFields(spawned),
    ...(spawned.role
      ? {
          role: spawned.role,
          task,
          status: collected?.status === 'idle' ? 'completed' : (collected?.status ?? 'running'),
        }
      : {}),
    isolation: worktree ? 'worktree' : 'shared',
  }
  if (worktree) details.worktree = worktree
  if (collected) Object.assign(details, failureDetails(collected))
  const shortfall = collected && childShortfall(collected, true)
  if (shortfall) Object.assign(details, shortfall)
  return { details, shortfall }
}

export function backgroundFollowUp(ctx: ToolContext) {
  return ctx.tools.availability?.('subagent_list').status === 'offered'
    ? 'Use subagent_list for the handle if follow-up is needed'
    : 'Keep the task reference for follow-up'
}
