import type { SessionReplyFrame, SupervisorToWorker, WorkerReplyFrame } from './frames.js'
import type { HostedSessions } from './hosted-sessions.js'

type CommandFrame = Extract<
  SupervisorToWorker,
  { kind: 'command' | 'session.open' | 'session.tail' | 'session.close' }
>

export function commandReply(
  frame: CommandFrame,
  payload: Pick<WorkerReplyFrame, 'result' | 'error'>,
): WorkerReplyFrame | SessionReplyFrame {
  return {
    kind: 'reply',
    requestId: frame.requestId,
    ...('sessionKey' in frame ? { sessionKey: frame.sessionKey } : {}),
    ...payload,
  }
}

/** Cleanup can still reach the current owner while shutdown drains business commands. */
function isCommandCleanup(frame: CommandFrame): boolean {
  if (frame.kind === 'session.close') return true
  if (frame.kind !== 'command') return false
  if ('sessionKey' in frame) return frame.method === 'abort'
  return (
    frame.method === 'abortService' ||
    frame.method === 'channels.auth.cancel' ||
    frame.method === 'computerUse.operationCancel' ||
    frame.method === 'sessionEnvironment.release'
  )
}

function commandSessionKey(frame: CommandFrame, scopedKey?: string): string | undefined {
  if (frame.kind === 'session.tail') return frame.sessionKey
  if (frame.kind !== 'command') return undefined
  return 'sessionKey' in frame ? frame.sessionKey : scopedKey
}

/** Take the snapshot before LocalGate can yield to a close, reopen, or wake. */
export function captureWorkerCommand(
  frame: CommandFrame,
  hosted: HostedSessions | undefined,
  isClosing: () => boolean,
  scopedKey?: string,
): () => void {
  const cleanup = isCommandCleanup(frame)
  const checkWorker = () => {
    if (!cleanup && isClosing()) throw new Error('shared worker is closing')
  }
  checkWorker()
  const key = commandSessionKey(frame, scopedKey)
  const method = frame.kind === 'command' ? frame.method : frame.kind
  const checkSession = key === undefined ? undefined : hosted?.captureCommand(method, key)
  const runKey = method === 'run' ? key : undefined
  const receivedSession = runKey === undefined ? undefined : hosted?.openSessionInstance(runKey)
  return () => {
    checkWorker()
    checkSession?.()
    // A run has no claim on work revealed by a wake that took place while it waited.
    // Let HostedSessions handle it if it can still enter through the stub.
    const current = runKey === undefined ? undefined : hosted?.openSessionInstance(runKey)
    if (current && current !== receivedSession) throw new Error('run cannot identify pending work after wake')
  }
}
