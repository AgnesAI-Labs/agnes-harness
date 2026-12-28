import { type AcpStopReason, META_KEY, rpcError, type toAcpPrompt } from '@agnes/protocol'
import type { Client } from './client.js'
import type { CallOptions, SessionLoadOptions } from './client-types.js'
import { JsonRpcError } from './errors.js'
import type { Session } from './session.js'
import { scopedWorkspaceChanges } from './session-reads.js'
import { trackPermissionWorkspaceReads, withOrdinaryWorkspaceReads } from './workspace-read-scope-state.js'

const finished = new WeakMap<object, () => void>()
const active = new WeakMap<object, string>()
const bindings = new WeakMap<object, string | null>()
export const hasActivePromptReceipt = (session: object) => active.has(session)
export const hasPromptReceipt = (session: object) => bindings.has(session)
export function bindPromptReceipt(session: object, receipt: string | null) {
  if (receipt !== null && (typeof receipt !== 'string' || receipt.length !== 36))
    throw new JsonRpcError(rpcError('CAPABILITY_DENIED'))
  bindings.set(session, receipt)
}
export function invalidatePromptReceipt(session: object) {
  active.delete(session)
  if (bindings.has(session)) bindings.set(session, null)
}
export function takePromptReceipt(session: object) {
  const receipt = bindings.get(session)
  if (receipt === null) throw new JsonRpcError(rpcError('CAPABILITY_DENIED'))
  if (receipt) {
    bindings.set(session, null)
    active.set(session, receipt)
  }
  return receipt
}
export function scopedMetadata(meta: { _meta?: Record<string, unknown> }, receipt?: string) {
  if (!receipt) return meta
  return {
    _meta: {
      ...meta._meta,
      [META_KEY]: { ...(meta._meta?.[META_KEY] as object), permissionReceipt: receipt },
    },
  }
}

export const finishScopedPrompt = (session: object) => {
  active.delete(session)
  finished.get(session)?.()
  finished.delete(session)
}
export async function resumePermission(
  client: Client,
  session: Session,
  id: string,
  o: SessionLoadOptions,
  timeoutMs: number,
) {
  if (o.environment !== undefined)
    throw new Error('A one-turn permission resume does not replace the session environment')
  const admission = await client.call<{ receipt: string }>(
    '_agnes/v1/session.resumePermission',
    { sessionId: id, cwd: o.cwd ?? '', permission: o.permission },
    { ...(o.signal ? { signal: o.signal } : {}), timeoutMs },
  )
  bindPromptReceipt(session, admission.receipt)
}
export function callPrompt(
  session: Session,
  prompt: ReturnType<typeof toAcpPrompt>,
  meta: { _meta?: Record<string, unknown> },
  callOptions: CallOptions,
) {
  const admission = takePromptReceipt(session)
  return session.client
    .call<{ stopReason: AcpStopReason; _meta?: Record<string, unknown> }>(
      admission ? '_agnes/v1/session.promptWithPermission' : 'session/prompt',
      { sessionId: session.id, prompt, ...scopedMetadata(meta, admission) },
      callOptions,
    )
    .finally(() => {
      if (admission) finishScopedPrompt(session)
    })
}
export async function cancelScopedPrompt(session: Session) {
  const receipt = active.get(session)
  if (receipt)
    await session.client.notify('session/cancel', { sessionId: session.id, ...scopedMetadata({}, receipt) })
}
export function configurationReceipt(session: Session) {
  if (!bindings.has(session)) return {}
  const receipt = bindings.get(session)
  if (!receipt) throw new JsonRpcError(rpcError('CAPABILITY_DENIED'))
  return { permissionReceipt: receipt }
}
// The subscription owns reads and cursor recovery. Only the separate one-turn
// capability can start/cancel its own prompt or configure its admitted turn.
export function scopedSession(session: Session, subscription: Session, onFinish: () => void): Session {
  finished.set(session, onFinish)
  trackPermissionWorkspaceReads(subscription, () => Boolean(bindings.get(session)) || active.has(session))
  const reads = new Set([
    'attach',
    'joinEventStream',
    'detach',
    'onEvent',
    'onPreview',
    'cursor',
    'budget',
    'controls',
    'factChain',
    'jobsRead',
    'integrity',
    'projectUI',
    'projectUIPatch',
    'projectUIOpening',
    'projectUIHistory',
    'tools',
    'capabilities',
    'readToolDetail',
    'deliverables',
    'navigationCards',
    'workspaceList',
    'workspaceRead',
    'workspaceReadIfChanged',
    'workspaceBrowse',
    'searchReferences',
    'undoPreview',
    'uiRead',
  ])
  const properties = new Set([
    'id',
    'cwd',
    'lastSeq',
    'generation',
    'lastServerSeq',
    'attached',
    'closed',
    'filter',
  ])
  const permitted = new Set(['prompt', 'cancel', 'setModel', 'setToolFilter'])
  const changes = scopedWorkspaceChanges(subscription)
  // The public facade has no backing instance fields to discover or overwrite via reflection.
  const facade: Session = Object.freeze(Object.create(Object.getPrototypeOf(session)))
  return new Proxy(facade, {
    get(_facade, key) {
      if (typeof key !== 'string') return undefined
      if (properties.has(key)) return Reflect.get(subscription, key)
      if (key === 'workspaceChanges' || key === 'workspaceChangeSummary')
        return (...args: unknown[]) =>
          withOrdinaryWorkspaceReads(subscription, () => Reflect.apply(changes[key], undefined, args))
      if (key === 'events')
        return (...args: Parameters<Session['events']>): ReturnType<Session['events']> => {
          const iterable = subscription.events(...args)
          return {
            [Symbol.asyncIterator]: () =>
              withOrdinaryWorkspaceReads(subscription, () => iterable[Symbol.asyncIterator]()),
          }
        }
      if (key === 'onPermissionRequest')
        return (handler: Parameters<Session['onPermissionRequest']>[0]) => {
          if (!bindings.get(session) && !active.has(session))
            throw new JsonRpcError(rpcError('CAPABILITY_DENIED'))
          return session.onPermissionRequest(handler)
        }
      const value = Reflect.get(permitted.has(key) ? session : subscription, key)
      if (typeof value !== 'function') return undefined
      if (permitted.has(key)) return value.bind(session)
      if (reads.has(key))
        return (...args: unknown[]) =>
          withOrdinaryWorkspaceReads(subscription, () => Reflect.apply(value, subscription, args))
      return () => Promise.reject(new JsonRpcError(rpcError('CAPABILITY_DENIED')))
    },
  })
}
