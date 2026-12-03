import type { DaemonNotice, UINode } from '@agnes/protocol'
import { ChannelError } from '../errors.js'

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

export function sessionIdOf(payload: unknown): string | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined
  const sessionId = (payload as { sessionId?: unknown }).sessionId
  return typeof sessionId === 'string' ? sessionId : undefined
}

export function isDaemonNotice(payload: unknown): payload is DaemonNotice {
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
