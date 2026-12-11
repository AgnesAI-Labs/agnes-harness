import type { DaemonNotice, UINode, UITimeline } from '@agnes/protocol'
import { type ChannelAdapter, type ChannelEvent, sessionKeyFor } from '../adapter.js'
import { ChannelError } from '../errors.js'
import type { RefStore } from './ref-store.js'
import type { BoundSession, SessionCache } from './session-cache.js'

export type RunnerLog = {
  info(message: string, meta?: Record<string, unknown>): void
  warn(message: string, meta?: Record<string, unknown>): void
  error(message: string, meta?: Record<string, unknown>): void
}

export function cancelled(): ChannelError {
  return new ChannelError('E_CONNECT_FAILED', 'channel runner startup was cancelled')
}

/** Track admitted work and keep a replay from replacing a queued message with a retry notice. */
export function createInboundScheduler(capacity: number) {
  const pending = new Set<Promise<void>>()
  const ordinaryMessages = new Map<string, Promise<void>>()
  return {
    get size() {
      return pending.size
    },
    schedule(
      event: ChannelEvent,
      work: () => Promise<void>,
      log: { dropped(): Promise<void>; failed(): void },
    ): Promise<void> {
      const key =
        event.kind === 'message' && !event.groupQuestion
          ? JSON.stringify([event.accountId, event.eventId])
          : undefined
      const existing = key === undefined ? undefined : ordinaryMessages.get(key)
      if (existing) return existing
      if (pending.size >= capacity) {
        return log.dropped()
      }
      const task = Promise.resolve()
        .then(work)
        .finally(() => {
          pending.delete(task)
          if (key !== undefined) ordinaryMessages.delete(key)
        })
      pending.add(task)
      if (key !== undefined) ordinaryMessages.set(key, task)
      void task.catch(log.failed)
      return task
    },
    settle(notices: Iterable<Promise<void>>, timeoutMs: number) {
      return settlePromises([...pending, ...notices], timeoutMs)
    },
  }
}

export function createChannelClaim(
  claim: { once(namespace: string, key: string): Promise<boolean> },
  channel: string,
  warn: (message: string) => void,
) {
  return async (event: ChannelEvent): Promise<boolean> => {
    try {
      return await claim.once('channel-event', `${channel}:${event.accountId}:${event.eventId}`)
    } catch {
      warn('channel event claim unavailable; treating event as already processed')
      return false
    }
  }
}

export function nodeHasSlotAction(node: UINode, requestSeq: number, actionId: string): boolean {
  const fills = node.kind === 'tool' ? (node.slots ?? []) : node.kind === 'slot' ? [node.fill] : []
  return fills.some((fill) => {
    if (fill.requestSeq !== requestSeq || typeof fill.payload !== 'object' || fill.payload === null)
      return false
    const actions = (fill.payload as { actions?: unknown }).actions
    return (
      Array.isArray(actions) &&
      actions.some(
        (action) =>
          typeof action === 'object' && action !== null && (action as { id?: unknown }).id === actionId,
      )
    )
  })
}

export function matchingSlotSessionId(
  timeline: UITimeline,
  refs: RefStore,
  sessionKey: string,
  sessionId: string,
  event: Extract<ChannelEvent, { kind: 'cardAction' }>,
  requestSeq: number,
  actionId: string,
): string | false {
  for (const node of timeline.nodes) {
    if (!nodeHasSlotAction(node, requestSeq, actionId)) continue
    const delivered = refs.getState(sessionKey, node.id, sessionId)
    if (
      delivered?.complete === true &&
      delivered.parts.some(
        ({ ref }) => ref.chatId === event.chat.id && (ref.cardBizId ?? ref.messageId) === event.cardBizId,
      )
    )
      return sessionId
  }
  return false
}

export function sessionIdOf(payload: unknown): string | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined
  const sessionId = (payload as { sessionId?: unknown }).sessionId
  return typeof sessionId === 'string' ? sessionId : undefined
}

type SessionDaemonNotice = Exclude<
  DaemonNotice,
  { kind: 'packages_changed' | 'tree_changed' | 'decisions_changed' | 'credential_deleted' }
>

export function isDaemonNotice(payload: unknown): payload is SessionDaemonNotice {
  if (typeof payload !== 'object' || payload === null) return false
  const notice = payload as { kind?: unknown; detail?: unknown; at?: unknown }
  return (
    typeof notice.kind === 'string' &&
    [
      'resumed',
      'worker_crashed',
      'worker_quarantined',
      'overloaded',
      'job_dispatched',
      'job_dead',
      'automation_attention',
      'shutting_down',
    ].includes(notice.kind) &&
    'detail' in notice &&
    typeof notice.at === 'string'
  )
}

export function abortableDelay(delayMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(cancelled())
  return new Promise((resolve, reject) => {
    const timer = setTimeout(finish, delayMs)
    function finish(): void {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }
    function onAbort(): void {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      reject(cancelled())
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export function settlePromises(tasks: Promise<unknown>[], timeoutMs: number): Promise<boolean> {
  if (tasks.length === 0) return Promise.resolve(true)
  return new Promise((resolve) => {
    let settled = false
    const finish = (drained: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(drained)
    }
    const timer = setTimeout(() => finish(false), Math.max(0, timeoutMs))
    timer.unref?.()
    void Promise.allSettled([...tasks]).then(() => finish(true))
  })
}

export function remaining(deadline: number): number {
  return Math.max(0, deadline - Date.now())
}

export function safeLog(
  log: {
    warn(message: string, meta?: Record<string, unknown>): void
    error(message: string, meta?: Record<string, unknown>): void
  },
  level: 'warn' | 'error',
  message: string,
  meta?: Record<string, unknown>,
): void {
  try {
    log[level](message, meta)
  } catch {
    // A diagnostic sink cannot affect runner lifecycle.
  }
}

export function uniqueNoticeTargetKeys(
  targets: Iterable<[string, { chatId: string; threadId?: string }]>,
  sessionId: string | undefined,
  currentSessionId: (key: string) => string | undefined,
): string[] {
  const unique = new Map<string, string>()
  for (const [key, target] of targets) {
    if (sessionId !== undefined && currentSessionId(key) !== sessionId) continue
    unique.set(`${target.chatId}\0${target.threadId ?? ''}`, key)
  }
  return [...unique.values()]
}

const MAX_SENT_ECHOES = 1024

/** Bounded tracker of recent outbound `(chatId, messageId)` pairs to suppress platform echo loops. */
export function createSentEchoTracker() {
  const seen = new Set<string>()
  const keyOf = (chatId: string, messageId: string) => `${chatId}\0${messageId}`
  return {
    remember(ref: { chatId?: string; messageId?: string } | undefined): void {
      if (!ref?.chatId || !ref.messageId) return
      const key = keyOf(ref.chatId, ref.messageId)
      seen.delete(key)
      seen.add(key)
      if (seen.size > MAX_SENT_ECHOES) {
        const oldest = seen.values().next().value
        if (oldest !== undefined) seen.delete(oldest)
      }
    },
    isEcho(event: { kind: string; chat?: { id?: string }; messageId?: string }): boolean {
      return (
        event.kind === 'message' &&
        typeof event.chat?.id === 'string' &&
        typeof event.messageId === 'string' &&
        seen.has(keyOf(event.chat.id, event.messageId))
      )
    },
  }
}

export function routeKeyForEvent(
  adapter: ChannelAdapter,
  cfg: { tenant: string; agent: string },
  event: ChannelEvent,
): string {
  const agent = cfg.agent || 'default'
  return (
    adapter.toSession(event, { tenant: cfg.tenant, agent })?.sessionKey ??
    sessionKeyFor({ tenant: cfg.tenant, agent, channel: adapter.manifest.id, chat: event.chat })
  )
}

export function slotSessionKeyFor(
  adapter: ChannelAdapter,
  cfg: { tenant: string; agent: string },
  event: ChannelEvent,
): string {
  return sessionKeyFor({
    tenant: cfg.tenant,
    agent: cfg.agent || 'default',
    channel: adapter.manifest.id,
    chat: event.chat,
  })
}

export function notifyEventSubscribers(
  subscribers: ReadonlyArray<(event: ChannelEvent) => void>,
  event: ChannelEvent,
  safeWarn: (message: string, meta?: Record<string, unknown>) => void,
): void {
  for (const subscriber of subscribers) {
    try {
      subscriber(event)
    } catch {
      safeWarn('channel event subscriber failed', { eventId: event.eventId })
    }
  }
}

export function trimTrackedEntries<T>(
  targets: Map<string, T>,
  degraded: Map<string, Set<string>>,
  maxTrackedSessions: number,
  onEvictTarget: (key: string) => void,
): void {
  while (targets.size > maxTrackedSessions) {
    const oldest = targets.keys().next().value as string | undefined
    if (oldest === undefined) break
    targets.delete(oldest)
    degraded.delete(oldest)
    onEvictTarget(oldest)
  }
  while (degraded.size > maxTrackedSessions) {
    const oldest = degraded.keys().next().value as string | undefined
    if (oldest === undefined) break
    degraded.delete(oldest)
  }
}

export type ResolvedBindingLike = {
  sessionId: string
  mode?: 'sync' | 'notify-approve' | 'context-only'
}

export function resolveActiveSessionId(
  resolve: ((key: string) => ResolvedBindingLike | undefined) | undefined,
  key: string,
): string | undefined {
  const resolved = resolve?.(key)
  return resolved && (resolved.mode ?? 'sync') !== 'context-only' ? resolved.sessionId : undefined
}

export function bindingAllowsSession(
  resolve: ((key: string) => ResolvedBindingLike | undefined) | undefined,
  key: string,
  sessionId: string,
): boolean {
  if (!resolve) return true
  const resolved = resolve(key)
  return Boolean(resolved && (resolved.mode ?? 'sync') !== 'context-only' && resolved.sessionId === sessionId)
}

export function bindingAllowsInbound(
  resolve: ((key: string) => ResolvedBindingLike | undefined) | undefined,
  key: string,
  session?: { id: string },
): boolean {
  if (!resolve) return true
  const resolved = resolve(key)
  return Boolean(
    resolved && (resolved.mode ?? 'sync') === 'sync' && (!session || resolved.sessionId === session.id),
  )
}

export function bindingAllowsEvent(
  resolve: ((key: string) => ResolvedBindingLike | undefined) | undefined,
  key: string,
  expectedSessionId: string | undefined,
  eventKind: ChannelEvent['kind'],
): boolean {
  if (!resolve) return true
  const current = resolve(key)
  const mode = current?.mode ?? 'sync'
  return Boolean(
    current &&
      mode !== 'context-only' &&
      current.sessionId === expectedSessionId &&
      (mode !== 'notify-approve' || eventKind === 'cardAction'),
  )
}

export type InteractionRoute = { key: string; sessionId: string; closedOnly?: true }

export function resolveInteractionRoutes(
  keys: readonly string[],
  managed: ReadonlyMap<string, { id: string }>,
  cache: Pick<SessionCache, 'current'>,
  resolve: ((key: string) => ResolvedBindingLike | undefined) | undefined,
  isLive: () => boolean,
  routeAllowed?: (sessionId: string) => boolean,
): InteractionRoute[] {
  if (!isLive()) return []
  return keys
    .flatMap<InteractionRoute>((key) => {
      const managedSession = managed.get(key)
      if (managedSession) return [{ key, sessionId: managedSession.id }]
      const session = cache.current(key)
      if (session && bindingAllowsSession(resolve, key, session.id)) return [{ key, sessionId: session.id }]
      // An account-checked binding can answer a settled card before its lane is loaded.
      const sessionId = routeAllowed && resolveActiveSessionId(resolve, key)
      return sessionId ? [{ key, sessionId, closedOnly: true }] : []
    })
    .filter(({ sessionId }) => !routeAllowed || routeAllowed(sessionId))
}

export function createSlotActionValidator(deps: {
  refs: RefStore
  managed: ReadonlyMap<string, unknown>
  currentSession: (key: string) => { id: string; projectUI: BoundSession['projectUI'] } | undefined
  resolve: ((key: string) => ResolvedBindingLike | undefined) | undefined
  isAvailable?: () => boolean
}) {
  return async (
    sessionKey: string,
    event: ChannelEvent,
    requestSeq: number,
    actionId: string,
  ): Promise<string | false> => {
    if (event.kind !== 'cardAction') return false
    if (deps.isAvailable && !deps.isAvailable()) return false
    const session = deps.currentSession(sessionKey)
    if (session === undefined) return false
    if (!deps.managed.has(sessionKey) && !bindingAllowsSession(deps.resolve, sessionKey, session.id))
      return false
    const timeline = await session.projectUI(undefined, { surface: 'channel' })
    if (deps.isAvailable && !deps.isAvailable()) return false
    if (deps.currentSession(sessionKey) !== session) return false
    if (!deps.managed.has(sessionKey) && !bindingAllowsSession(deps.resolve, sessionKey, session.id))
      return false
    return matchingSlotSessionId(timeline, deps.refs, sessionKey, session.id, event, requestSeq, actionId)
  }
}
