import type { ContentBlock, ReferenceSelection } from '@agnes/protocol'
import type { InitializeInfo } from './client-types.js'
import { ProtocolViolation } from './errors.js'
import type { PromptPolicy } from './prompt-policy.js'

export type TurnLimits = {
  creditLimit?: number | undefined
  maxSteps?: number | undefined
  timeLimitMs?: number | undefined
}
/** Longest time limit a server accepts: one day. */
const TIME_LIMIT_MAX_MS = 86_400_000
/** Per-prompt metadata: the limits above, and whether a person attends the turn. */
export type TurnOptions = TurnLimits &
  PromptPolicy & { unattended?: boolean | undefined; clarificationCallback?: true }

export function negotiatePrompt(limits: TurnOptions & { signal?: AbortSignal } = {}) {
  limits.signal?.throwIfAborted()
  const { creditLimit, maxSteps, timeLimitMs, unattendedApproval, hardTimeLimit } = limits
  if (
    creditLimit !== undefined ||
    maxSteps !== undefined ||
    timeLimitMs !== undefined ||
    unattendedApproval === 'refuse' ||
    hardTimeLimit ||
    limits.signal
  )
    return {
      checkCapabilities: (info: InitializeInfo) => {
        limits.signal?.throwIfAborted()
        checkTurnLimits(info, limits)
      },
    }
  return {}
}

function checkTurnLimits(info: InitializeInfo, limits: TurnOptions): void {
  const { creditLimit, maxSteps, timeLimitMs } = limits
  const refuse = limits.unattendedApproval === 'refuse'
  const hard = limits.hardTimeLimit === true
  if (
    creditLimit !== undefined &&
    (!Number.isFinite(creditLimit) || creditLimit < 0 || creditLimit > Number.MAX_SAFE_INTEGER / 1_000_000)
  )
    throw new ProtocolViolation('invalid turn credit limit')
  if (maxSteps !== undefined && !(Number.isInteger(maxSteps) && maxSteps >= 1 && maxSteps <= 1000))
    throw new ProtocolViolation('invalid turn step cap')
  if (
    timeLimitMs !== undefined &&
    !(Number.isInteger(timeLimitMs) && timeLimitMs >= 1 && timeLimitMs <= TIME_LIMIT_MAX_MS)
  )
    throw new ProtocolViolation('invalid turn time limit')
  const meta = (info.capabilities._meta as Record<string, unknown> | undefined)?.['ai.agnes.harness'] as
    | {
        hardTurnBudget?: boolean
        turnMaxSteps?: boolean
        turnTimeLimit?: boolean
        unattendedRefusal?: boolean
        hardTimeLimit?: boolean
      }
    | undefined
  if (refuse && meta?.unattendedRefusal !== true)
    throw new ProtocolViolation('server does not enforce unattended refusal')
  if (hard && meta?.hardTimeLimit !== true)
    throw new ProtocolViolation('server does not enforce hard turn deadlines')
  if (creditLimit !== undefined && meta?.hardTurnBudget !== true)
    throw new ProtocolViolation('server does not support hard turn budgets')
  if (maxSteps !== undefined && meta?.turnMaxSteps !== true)
    throw new ProtocolViolation('server does not support turn step caps')
  if (timeLimitMs !== undefined && meta?.turnTimeLimit !== true)
    throw new ProtocolViolation('server does not support turn time limits')
}

export function promptMetadata(
  titleLocale?: 'en' | 'zh-CN',
  references?: readonly ReferenceSelection[],
  limits: TurnOptions = {},
) {
  const { creditLimit, maxSteps, timeLimitMs, unattended } = limits
  const { hardTimeLimit, unattendedApproval, wrapUpOnMaxSteps } = limits
  return hardTimeLimit !== undefined ||
    unattendedApproval !== undefined ||
    wrapUpOnMaxSteps !== undefined ||
    titleLocale ||
    references?.length ||
    creditLimit !== undefined ||
    maxSteps !== undefined ||
    timeLimitMs !== undefined ||
    unattended === true
    ? {
        _meta: {
          'ai.agnes.harness': {
            ...(hardTimeLimit === undefined ? {} : { hardTimeLimit }),
            ...(unattendedApproval === undefined ? {} : { unattendedApproval, unattended: true }),
            ...(wrapUpOnMaxSteps === undefined ? {} : { wrapUpOnMaxSteps }),
            ...(titleLocale ? { titleLocale } : {}),
            ...(references?.length ? { references } : {}),
            ...(creditLimit === undefined ? {} : { creditLimit }),
            ...(maxSteps === undefined ? {} : { maxSteps }),
            ...(timeLimitMs === undefined ? {} : { timeLimitMs }),
            ...(unattended === true ? { unattended: true } : {}),
            ...(limits.clarificationCallback ? { clarificationCallback: true } : {}),
          },
        },
      }
    : {}
}

export function toContentBlocks(input: ContentBlock[] | string): ContentBlock[] {
  return typeof input === 'string' ? [{ type: 'text', text: input }] : input
}

export function terminalError(meta: unknown, row?: unknown) {
  const event = row as { type?: unknown; data?: { error?: unknown } } | undefined
  const error =
    (meta as Record<string, unknown> | undefined)?.['ai.agnes.harness.turnError'] ??
    (event?.type === 'turn/end' ? event.data?.error : undefined)
  if (
    typeof error !== 'object' ||
    !error ||
    !('code' in error) ||
    typeof error.code !== 'string' ||
    !('message' in error) ||
    typeof error.message !== 'string'
  )
    return {}
  return { error: { code: error.code, message: error.message } }
}
