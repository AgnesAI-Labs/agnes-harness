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

/** Supervisor-only command, fitted to the real Host writer authority; never an append escape. */
export async function observerCommand(
  host: Host,
  session: HostSession,
  params: Record<string, unknown>,
  aborts: Map<string, AbortController>,
) {
  if (
    !host.observerCommand ||
    !Object.keys(params).every((key) => ['operation', 'input', 'credential', 'runId'].includes(key)) ||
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
  try {
    return await host.observerCommand(session.key, params.operation as ObserverCommand, params.input, {
      credential: params.credential,
      signal: abort.signal,
    })
  } finally {
    aborts.delete(params.runId)
    session.ac.signal.removeEventListener('abort', stop)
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
