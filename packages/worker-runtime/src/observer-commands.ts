import type { Host, HostSession } from '@agnes/host'
import type { ObserverWriterPort } from '@agnes/observability/observer'

const METHODS = [
  'admitRequest',
  'rebuildLocal',
  'reconcileLocal',
  'installRules',
  'setRulesBoundary',
  'bindLocalRebuild',
  'enrollContinuation',
  'activate',
  'revoke',
  'prepare',
  'acknowledge',
] as const
export type ObserverCommand = keyof ObserverWriterPort | 'admitRequest' | 'rebuildLocal' | 'reconcileLocal'

type Target = { sessionId: string; childIncarnation: string }
const isTarget = (value: unknown): value is Target =>
  !!value &&
  typeof value === 'object' &&
  Object.keys(value).sort().join() === 'childIncarnation,sessionId' &&
  typeof (value as Target).sessionId === 'string' &&
  (value as Target).sessionId.length > 0 &&
  Buffer.byteLength((value as Target).sessionId) <= 512 &&
  typeof (value as Target).childIncarnation === 'string' &&
  /^[a-f0-9]{64}$/.test((value as Target).childIncarnation)

/**
 * A command addressed to a live child of this hosted session runs on that same child object only: its
 * Host lookup must name this session as parent and carry the exact incarnation. Nothing is woken.
 */
async function childTarget(host: Host, session: HostSession, target: unknown, signal: AbortSignal) {
  if (!isTarget(target) || target.sessionId === session.key || !host.observerBackend)
    throw new Error('observerAuthorityDenied')
  const live = (await host
    .observerBackend(target.sessionId, 'otlp.child', { version: 1, childSessionId: target.sessionId }, signal)
    .catch(() => undefined)) as { parentSessionId?: unknown; childIncarnation?: unknown } | undefined
  if (live?.parentSessionId !== session.key || live.childIncarnation !== target.childIncarnation)
    throw new Error('observerAuthorityDenied')
  return target.sessionId
}

/** Supervisor-only command, fitted to the real Host writer authority; never an append escape. */
export async function observerCommand(
  host: Host,
  session: HostSession,
  params: Record<string, unknown>,
  aborts: Map<string, AbortController>,
) {
  if (
    !host.observerCommand?.execute ||
    !Object.keys(params).every((key) =>
      ['operation', 'input', 'credential', 'runId', 'target'].includes(key),
    ) ||
    !METHODS.includes(params.operation as ObserverCommand) ||
    !params.credential ||
    typeof params.runId !== 'string' ||
    !params.runId.startsWith('observer:') ||
    aborts.has(params.runId)
  )
    throw new Error('observerAuthorityDenied')
  const abort = new AbortController()
  const stop = () => abort.abort(session.ac.signal.reason)
  session.ac.signal.addEventListener('abort', stop, { once: true })
  if (session.ac.signal.aborted) stop()
  aborts.set(params.runId, abort)
  let execution: ReturnType<NonNullable<NonNullable<Host['observerCommand']>['execute']>> | undefined
  try {
    const id = Object.hasOwn(params, 'target')
      ? await childTarget(host, session, params.target, abort.signal)
      : session.key
    execution = host.observerCommand.execute(id, params.operation as ObserverCommand, params.input, {
      credential: params.credential,
      runId: params.runId,
      signal: abort.signal,
    })
    return await execution.result
  } finally {
    try {
      await execution?.drained
    } finally {
      aborts.delete(params.runId)
      session.ac.signal.removeEventListener('abort', stop)
    }
  }
}

/** Generic append never accepts Observer authority, including schema-valid reserved events. */
export function appendWorkerEvents(session: HostSession, tx: unknown) {
  if (
    !Array.isArray(tx) ||
    tx.some((row) => typeof row?.type === 'string' && row.type.startsWith('x/observer/'))
  )
    throw new Error('OBSERVER_APPEND_FORBIDDEN')
  return session.append(tx as never)
}
