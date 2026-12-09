import { type JsonValue, validateAgainst } from '@agnes/protocol'
import { DecisionSnapshot } from '@agnes/protocol/gen/session-v1'
import type { Client } from './client.js'
import { JsonRpcError } from './errors.js'
import type { LedgerEvent } from './session.js'

type Question = {
  id: string
  question: string
  options?: string[]
  multiple?: boolean
  allowFreeText?: boolean
  label?: string
}
export type ClarificationHandler = (
  request: { questions: Question[]; context?: string },
  signal: AbortSignal,
) => Record<string, string | string[]> | Promise<Record<string, string | string[]>>

const object = (value: JsonValue): value is Record<string, JsonValue> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

export type ClarificationApproval = Pick<Client['approval'], 'decide'> &
  Partial<Pick<Client['approval'], 'list'>>

export async function answerClarification(
  event: LedgerEvent,
  sessionId: string,
  approval: ClarificationApproval,
  answer: ClarificationHandler,
  seen: Set<string>,
  signal: AbortSignal,
): Promise<void> {
  if (event.type !== 'decision/state' || event.origin !== 'system' || event.trust !== 'trusted') return
  const checked = validateAgainst<DecisionSnapshot>(DecisionSnapshot, event.data)
  if (!checked.ok) return
  const { handle, revision, request, result, invalidation } = checked.value
  const { subject, options, purpose } = request.spec
  if (
    result ||
    invalidation ||
    request.category ||
    handle.sessionId === null ||
    request.owner !== 'agnes/interaction' ||
    request.sourcePackage !== '@agnes/base' ||
    purpose !== 'interaction.clarify' ||
    options.length !== 1 ||
    options[0] !== 'answer' ||
    !object(subject) ||
    !Array.isArray(subject.questions) ||
    seen.has(handle.id)
  )
    return
  if (
    !subject.questions.every((q) => object(q) && typeof q.id === 'string' && typeof q.question === 'string')
  )
    return
  seen.add(handle.id)
  signal.throwIfAborted()
  const duration = subject.timeoutMs
  const window =
    typeof duration === 'number' && Number.isSafeInteger(duration) && duration > 0 && duration <= 60000
      ? duration
      : 60000
  const expires = Math.min(
    request.expiresAt === null ? Infinity : Date.parse(request.expiresAt),
    Date.parse(request.createdAt) + window,
  )
  const remaining = expires - Date.now()
  if (remaining <= 0) return
  const deadline = AbortSignal.timeout(Math.min(2147483647, remaining))
  const timeout = AbortSignal.any([signal, deadline])
  let abort!: () => void
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(timeout.reason)
  })
  timeout.addEventListener('abort', abort, { once: true })
  try {
    const value = await Promise.race([
      cancelled,
      answer(
        {
          questions: subject.questions as Question[],
          ...(typeof subject.context === 'string' ? { context: subject.context } : {}),
        },
        timeout,
      ),
    ])
    timeout.throwIfAborted()
    const timeoutMs = expires - Date.now()
    if (timeoutMs <= 0) return
    await Promise.race([
      cancelled,
      approval
        .decide(
          {
            sessionId,
            id: handle.id,
            revision,
            commandId: 'answer-' + handle.id,
            response: { option: 'answer', value },
          },
          undefined,
          { signal: timeout, timeoutMs },
        )
        .catch(async (error: unknown) => {
          timeout.throwIfAborted()
          if (error instanceof JsonRpcError && error.data.code === 'APPROVAL_REJECTED' && approval.list) {
            const state = await approval.list(sessionId, { signal: timeout })
            if (
              state.decisions.some((row) => row.handle.id === handle.id && (row.result || row.invalidation))
            )
              return
          }
          throw error
        }),
    ])
  } catch (error) {
    signal.throwIfAborted()
    if (deadline.aborted || Date.now() >= expires) return
    throw error
  } finally {
    timeout.removeEventListener('abort', abort)
  }
}
