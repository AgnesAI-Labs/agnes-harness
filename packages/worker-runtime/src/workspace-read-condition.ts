import type { SessionWorkspaceReadIfChangedParams } from '@agnes/protocol'
import type { SessionCommandFrame } from './frames.js'

type WorkspaceReadCondition = Pick<SessionWorkspaceReadIfChangedParams, 'path' | 'revision'>
const frameKeys = ['kind', 'requestId', 'sessionKey', 'method', 'params', 'cancellableRead']
const active = new WeakMap<object, WorkspaceReadCondition & { sessionKey: string; signal: AbortSignal }>()

export function parseWorkspaceReadCondition(frame: SessionCommandFrame): WorkspaceReadCondition {
  const params = frame.params
  if (
    frame.kind !== 'command' ||
    frame.cancellableRead !== true ||
    Reflect.ownKeys(frame).length !== frameKeys.length ||
    frameKeys.some((key) => !Object.hasOwn(frame, key)) ||
    !params ||
    typeof params !== 'object' ||
    Array.isArray(params) ||
    Reflect.ownKeys(params).length !== 2 ||
    !Object.hasOwn(params, 'path') ||
    !Object.hasOwn(params, 'revision')
  )
    throw new Error('invalid conditional workspace read frame')
  const { path, revision } = params
  if (
    typeof path !== 'string' ||
    path.length === 0 ||
    path.length > 8192 ||
    (path.length > 4096 && Array.from(path).length > 4096) ||
    typeof revision !== 'string' ||
    revision.length !== 64 ||
    !/^[a-f0-9]{64}$/.test(revision)
  )
    throw new Error('invalid conditional workspace read params')
  return { path, revision }
}

/** Only the worker link's cancellable-read registry can bind a condition to a command. */
export function bindWorkspaceReadCondition(
  frame: SessionCommandFrame,
  signal: AbortSignal,
  condition: WorkspaceReadCondition,
): () => void {
  const access = { ...condition, sessionKey: frame.sessionKey, signal }
  active.set(frame, access)
  return () => {
    if (active.get(frame) === access) active.delete(frame)
  }
}

export function requireWorkspaceReadCondition(
  frame: Pick<SessionCommandFrame, 'params'>,
  sessionKey: string,
  signal: AbortSignal | undefined,
) {
  const entry = active.get(frame)
  if (!entry || entry.sessionKey !== sessionKey || entry.signal !== signal)
    throw new Error('conditional workspace read is not registered')
  entry.signal.throwIfAborted()
  return entry
}
