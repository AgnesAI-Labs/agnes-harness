import { askSideQuestion, type HostSession, sideQuestionRpcError } from '@agnes/host'
import type { SessionBtwResult } from '@agnes/protocol'
import { workerVoice } from './voice.js'

/** The session commands that are one side call each, answered by `workerSideCall`. */
export const SIDE_CALL_COMMANDS = {
  btw: true,
  'channels.group.answer': true,
  'voice.transcribe': true,
  'voice.speak': true,
} as const

/** A side call for a session this worker holds: a side question or one voice call. */
export function workerSideCall(
  session: HostSession,
  cmd: { method: string; params: unknown },
  aborts: Map<string, AbortController>,
): Promise<unknown> {
  const params = cmd.params as Readonly<Record<string, unknown>>
  if (cmd.method === 'voice.transcribe' || cmd.method === 'voice.speak')
    return workerVoice(session, cmd.method, params, aborts)
  return workerSideQuestion(session, params, aborts, cmd.method === 'channels.group.answer')
}

/** A question for a session this worker holds; the daemon cancels it with `abort` by run id. */
export async function workerSideQuestion(
  session: HostSession,
  params: Readonly<Record<string, unknown>>,
  aborts: Map<string, AbortController>,
  contextOnly = false,
): Promise<SessionBtwResult> {
  const runId = String(params.runId)
  if (!runId.startsWith(contextOnly ? 'channel-group:' : 'btw:') || aborts.has(runId))
    throw new Error('Invalid side question id')
  const question = contextOnly && typeof params.question !== 'string' ? '' : String(params.question)
  if (contextOnly && (!question.trim() || question.length > 4000))
    throw new Error('Invalid channel group question')
  const abort = new AbortController()
  aborts.set(runId, abort)
  try {
    return await askSideQuestion(session, contextOnly ? question.trim() : question, {
      signal: abort.signal,
      ...(contextOnly ? ({ contextOnly: true, label: 'channel-group' } as const) : {}),
    })
  } catch (error) {
    throw sideQuestionRpcError(error)
  } finally {
    if (aborts.get(runId) === abort) aborts.delete(runId)
  }
}
