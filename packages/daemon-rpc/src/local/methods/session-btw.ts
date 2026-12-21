import type { CallContext, LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import { askSideQuestion, type HostSession, sideQuestionRpcError } from '@agnes/host'
import { rpcError, type SessionBtwParams, type SessionBtwResult } from '@agnes/protocol'

/** A worker-hosted session is a wire proxy; it asks the worker that holds the real session. */
type RemoteSideQuestion = {
  sideQuestion?: (question: string, signal: AbortSignal) => Promise<SessionBtwResult>
}

type Sessions = { registry: { get(sessionId: string): { session: HostSession } | undefined } }

// The local API and ACP can be registered on separate connections. Use
// the shared session registry as the owner, never a process-wide ID.
const busy = new WeakMap<Sessions['registry'], Set<string>>()

/**
 * Read-only side question: one model call, nothing written to the conversation. At most one runs per
 * session; a second one is refused rather than queued. The returned function is the behaviour both
 * entry points share - the local `_agnes/v1/session.btw` method and ACP's `_agnes/session/btw` - so
 * the in-flight slot, the ownership check and the error mapping are the same on either wire.
 */
export function createSessionBtw(
  cx: Sessions,
  requireOwner: (method: string, sessionId: string, c: CallContext) => void,
): (p: SessionBtwParams, c: CallContext, method?: string) => Promise<SessionBtwResult> {
  const running = busy.get(cx.registry) ?? new Set<string>()
  busy.set(cx.registry, running)
  return async (p, c, method = 'session.btw') => {
    requireOwner(method, p.sessionId, c)
    if (!p.question.trim()) throw rpcError('INVALID_PARAMS', { reason: 'empty side question' })
    const entry = cx.registry.get(p.sessionId)
    if (!entry) throw rpcError('SESSION_NOT_FOUND', { sessionId: p.sessionId })
    if (running.has(p.sessionId)) throw rpcError('SESSION_BUSY', { sessionId: p.sessionId, reason: 'btw' })
    running.add(p.sessionId)
    try {
      c.beforeRespond?.(() => {
        requireOwner(method, p.sessionId, c)
        if (cx.registry.get(p.sessionId)?.session !== entry.session)
          throw rpcError('SESSION_NOT_FOUND', { sessionId: p.sessionId })
      })
      const remote = entry.session as unknown as RemoteSideQuestion
      return remote.sideQuestion
        ? await remote.sideQuestion(p.question, c.signal)
        : await askSideQuestion(entry.session, p.question, { signal: c.signal })
    } catch (error) {
      throw sideQuestionRpcError(error)
    } finally {
      running.delete(p.sessionId)
    }
  }
}

/** Read-only side question: one model call, nothing written to the conversation. */
export function registerSessionBtw(
  ep: LocalEndpoint,
  cx: Sessions,
  requireOwner: (method: string, sessionId: string, c: CallContext) => void,
): void {
  const ask = createSessionBtw(cx, requireOwner)
  ep.register(
    '_agnes/v1/session.btw',
    async (params, c): Promise<SessionBtwResult> => ask(params as SessionBtwParams, c),
  )
}
