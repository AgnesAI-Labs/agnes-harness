import type { DaemonNotice, UINode, UITimeline } from '@agnes/protocol'
import { type ChannelAdapter, type ChannelEvent, sessionKeyFor } from '../adapter.js'
import { ChannelError } from '../errors.js'
import type { RefStore } from './ref-store.js'

export function cancelled(): ChannelError {
  return new ChannelError('E_CONNECT_FAILED', 'channel runner startup was cancelled')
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

export function settleTasks(tasks: Set<Promise<void>>, timeoutMs: number): Promise<boolean> {
  return settlePromises([...tasks], timeoutMs)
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
