import { type JsonValue, validateAgainst } from '@agnes/protocol'
import { DecisionSnapshot } from '@agnes/protocol/gen/session-v1'
import type { Client } from './client.js'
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

export async function answerClarification(
  event: LedgerEvent,
  sessionId: string,
  approval: Pick<Client['approval'], 'decide'>,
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
  const deadline = AbortSignal.timeout(
    typeof duration === 'number' && Number.isSafeInteger(duration) && duration > 0 && duration <= 60000
      ? duration
      : 60000,
  )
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
    await approval.decide({
      sessionId,
      id: handle.id,
      revision,
      commandId: 'answer-' + handle.id,
      response: { option: 'answer', value },
    })
  } catch (error) {
    if (signal.aborted || !deadline.aborted) throw error
    // The tool reports a missed deadline in its own result and the run can continue.
  } finally {
    timeout.removeEventListener('abort', abort)
  }
}
