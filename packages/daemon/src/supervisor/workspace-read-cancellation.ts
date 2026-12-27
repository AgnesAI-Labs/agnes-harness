import { addAbortListener } from 'node:events'
import {
  rpcError,
  type SessionWorkspaceChangeSummaryParams,
  type SessionWorkspaceReadIfChangedParams,
} from '@agnes/protocol'
import type { SessionCommandFrame, WorkerHello } from './frames.js'
import { encodeFrame } from './framing.js'

export const workspaceReadModes = {
  'session.workspace.browse': { operation: 'list', browse: true },
  'session.workspace.list': { operation: 'list', browse: false },
  'session.workspace.read': { operation: 'read', browse: false },
} as const

type WorkspaceFileReadMethod = keyof typeof workspaceReadModes
export const workspaceReadIfChangedMethod = 'session.workspace.readIfChanged'
export const workspaceChangeSummaryMethod = 'session.workspace.changeSummary'
export const workspaceListBatchMethod = 'session.workspace.listBatch'
const workspaceProjectionOffers = [
  [workspaceReadIfChangedMethod, 'workspaceReadIfChanged', 'session.workspace.read'],
  [workspaceChangeSummaryMethod, 'workspaceChangeSummary', 'session.workspace.changes'],
  [workspaceListBatchMethod, 'workspaceListBatch', 'session.workspace.list'],
] as const
export type WorkspaceProjectionMethod = (typeof workspaceProjectionOffers)[number][0]
export const uiOpeningReadMethod = 'session.projectUIOpening'
export const uiHistoryReadMethod = 'session.projectUIHistory'
export const uiPatchReadMethod = 'session.projectUIPatch'
export type SessionReadCancellationMethod =
  | WorkspaceFileReadMethod
  | 'session.workspace.changes'
  | typeof uiOpeningReadMethod
  | typeof uiHistoryReadMethod
  | typeof uiPatchReadMethod

export type WorkspaceChangesInput = {
  scope?: 'session' | 'turn'
  path?: string
  expectedRevision?: string
}

export type WorkspaceReadCondition = Pick<SessionWorkspaceReadIfChangedParams, 'path' | 'revision'>
export type WorkspaceChangeSummaryInput = Pick<SessionWorkspaceChangeSummaryParams, 'mode'>

export type WorkspaceReadRequest =
  | [method: WorkspaceFileReadMethod, path: string]
  | [method: 'session.workspace.changes', input: WorkspaceChangesInput]
  | [method: typeof workspaceChangeSummaryMethod, input: WorkspaceChangeSummaryInput]
  | [method: typeof workspaceReadIfChangedMethod, input: WorkspaceReadCondition]

export type SessionReadCancellationOptions = Readonly<{ signal: AbortSignal; binding: symbol }>
export type CancellableWorkspaceRead = [
  ...WorkspaceReadRequest,
  cancellation: SessionReadCancellationOptions,
  timeoutMs?: number,
]

function workspaceReadCommand([method, input]: CancellableWorkspaceRead) {
  if (method === workspaceChangeSummaryMethod) {
    if (
      !input ||
      typeof input !== 'object' ||
      Reflect.ownKeys(input).length !== 1 ||
      !Object.hasOwn(input, 'mode') ||
      (input.mode !== 'count' && input.mode !== 'marks')
    )
      throw rpcError('INVALID_PARAMS')
    return { method: 'workspaceChangeSummary' as const, params: { mode: input.mode } }
  }
  if (method === workspaceReadIfChangedMethod) {
    if (!input || !Object.hasOwn(input, 'path') || !Object.hasOwn(input, 'revision'))
      throw rpcError('INVALID_PARAMS')
    const { path, revision } = input
    if (
      typeof path !== 'string' ||
      path.length === 0 ||
      path.length > 8192 ||
      (path.length > 4096 && Array.from(path).length > 4096) ||
      typeof revision !== 'string' ||
      revision.length !== 64 ||
      !/^[0-9a-f]{64}$/.test(revision)
    )
      throw rpcError('INVALID_PARAMS')
    return { method: 'workspaceReadIfChanged' as const, params: { path, revision } }
  }
  return method === 'session.workspace.changes'
    ? { method: 'workspaceChanges' as const, params: input }
    : { method: 'workspaceFiles' as const, params: { ...workspaceReadModes[method], path: input } }
}

export const workspaceReadCancellationUnavailable = () =>
  rpcError('SEMANTIC_REJECTED', { code: 'SESSION_READ_CANCELLATION_UNAVAILABLE' })
export const workspaceReadIfChangedUnavailable = () =>
  rpcError('SEMANTIC_REJECTED', { code: 'SESSION_WORKSPACE_READ_IF_CHANGED_UNAVAILABLE' })
export const workspaceChangeSummaryUnavailable = () =>
  rpcError('SEMANTIC_REJECTED', { code: 'SESSION_WORKSPACE_CHANGE_SUMMARY_UNAVAILABLE' })
export const workspaceListBatchUnavailable = () =>
  rpcError('SEMANTIC_REJECTED', { code: 'SESSION_WORKSPACE_LIST_BATCH_UNAVAILABLE' })

/** Translate a Worker offer to a token unique to this channel and projection. */
export function createWorkspaceProjectionAccess(
  offer: (method: WorkspaceProjectionMethod) => symbol | undefined,
) {
  const bindings = new Map(workspaceProjectionOffers.map(([method]) => [method, Symbol()]))
  return (binding: symbol, method: WorkspaceProjectionMethod): symbol | undefined => {
    if (typeof binding === 'symbol' && offer(method) === binding) return bindings.get(method)
  }
}

type WorkspaceReadLink = {
  readonly sessionReadCancellationBinding: symbol | undefined
  readonly sessionReadCancellationMethods: readonly SessionReadCancellationMethod[] | undefined
  workspaceProjectionBinding: (method: WorkspaceProjectionMethod) => symbol | undefined
}
type WorkspaceReadChannel = {
  readonly sessionReadCancellationBinding: symbol | undefined
  workspaceProjectionAccess: (workerBinding: symbol, method: WorkspaceProjectionMethod) => symbol | undefined
}

export async function dispatchWorkspaceRead(
  worker: WorkspaceReadLink,
  channel: WorkspaceReadChannel,
  read: CancellableWorkspaceRead,
  lifetime: AbortSignal | undefined,
  send: (
    command: Pick<SessionCommandFrame, 'method' | 'params'>,
    options: CancellableReadOptions,
    timeoutMs?: number,
  ) => Promise<unknown>,
) {
  const [method, , { binding, signal: caller }, timeoutMs] = read
  const summary = method === workspaceChangeSummaryMethod
  const conditional = method === workspaceReadIfChangedMethod
  const workerMethod = summary ? 'session.workspace.changes' : conditional ? 'session.workspace.read' : method
  const unavailable = summary
    ? workspaceChangeSummaryUnavailable
    : conditional
      ? workspaceReadIfChangedUnavailable
      : workspaceReadCancellationUnavailable
  const isAdmitted = () => {
    const current = worker.sessionReadCancellationBinding
    if (
      typeof binding !== 'symbol' ||
      current === undefined ||
      current !== channel.sessionReadCancellationBinding ||
      worker.sessionReadCancellationMethods?.includes(workerMethod) !== true
    )
      return false
    if (!summary && !conditional) return current === binding
    const offer = worker.workspaceProjectionBinding(method)
    return offer !== undefined && channel.workspaceProjectionAccess(offer, method) === binding
  }
  if (!isAdmitted()) throw unavailable()
  if (summary && (!lifetime || !(caller instanceof AbortSignal))) throw unavailable()
  const signal = summary && lifetime ? AbortSignal.any([caller, lifetime]) : caller
  signal.throwIfAborted()
  const command = workspaceReadCommand(read)
  const result = await send(
    command,
    { signal, isAdmitted, unavailable, ...(summary ? { cancelAfterRetirement: true } : {}) },
    timeoutMs,
  )
  signal.throwIfAborted()
  if (!isAdmitted()) throw unavailable()
  return result
}

export function workspaceReadCancellationMethod(
  operation: 'list' | 'read',
  browse: boolean,
): WorkspaceFileReadMethod | undefined {
  if (operation === 'list') {
    if (browse === true) return 'session.workspace.browse'
    if (browse === false) return 'session.workspace.list'
  }
  if (operation === 'read' && browse === false) return 'session.workspace.read'
  return undefined
}

function workspaceReadCancellationOffer(
  hello: WorkerHello,
): readonly SessionReadCancellationMethod[] | undefined {
  const base = hello.sessionReadCancellation
  const hasBrowse =
    hello.workerKey === '@shared' &&
    hello.workerKind === 'session' &&
    Object.hasOwn(hello, 'sessionReadCancellation') &&
    Array.isArray(base) &&
    base.length === 1 &&
    base[0] === 'session.workspace.browse'
  const hasAdditional = Object.hasOwn(hello, 'sessionReadCancellationAdditional')
  const changes = Object.getOwnPropertyDescriptor(hello, 'sessionWorkspaceChangesCancellation')
  const opening = Object.getOwnPropertyDescriptor(hello, 'sessionUIOpeningCancellation')
  const history = Object.getOwnPropertyDescriptor(hello, 'sessionUIHistoryCancellation')
  const patch = Object.getOwnPropertyDescriptor(hello, 'sessionUIPatchCancellation')
  if ([changes, opening, history, patch].some((offer) => offer && offer.value !== true))
    throw new Error('invalid worker hello')
  if (!hasBrowse) {
    if (hasAdditional || changes || opening || history || patch) throw new Error('invalid worker hello')
    return undefined
  }

  const methods: SessionReadCancellationMethod[] = ['session.workspace.browse']
  if (hasAdditional) {
    const additional = hello.sessionReadCancellationAdditional
    if (!Array.isArray(additional) || additional.length === 0 || additional.length > 2)
      throw new Error('invalid worker hello')
    for (const method of additional) {
      if (
        (method !== 'session.workspace.list' && method !== 'session.workspace.read') ||
        methods.includes(method)
      )
        throw new Error('invalid worker hello')
      methods.push(method)
    }
  }
  if (changes) methods.push('session.workspace.changes')
  if (opening) methods.push(uiOpeningReadMethod)
  if (history) methods.push(uiHistoryReadMethod)
  if (patch) methods.push(uiPatchReadMethod)
  return Object.freeze(methods)
}

export class WorkerReadCancellation {
  private offered?: {
    hello: WorkerHello
    generation: WorkerHello['workerGeneration']
    methods: readonly SessionReadCancellationMethod[]
    projections: readonly WorkspaceProjectionMethod[]
  }
  binding: symbol | undefined
  private readonly projections = new Map<WorkspaceProjectionMethod, symbol>()

  observe(frame: WorkerHello, hello: WorkerHello, first: boolean): void {
    const methods = workspaceReadCancellationOffer(frame)
    const projections: WorkspaceProjectionMethod[] = []
    for (const [method, flag, required] of workspaceProjectionOffers) {
      const offer = Object.getOwnPropertyDescriptor(frame, flag)
      if (!offer) continue
      if (offer.value !== true || !methods?.includes(required)) throw new Error('invalid worker hello')
      projections.push(method)
    }
    if (first && methods)
      this.offered = {
        hello,
        generation: frame.workerGeneration,
        methods,
        projections,
      }
  }

  admit(hello: WorkerHello): void {
    if (this.offered?.hello === hello && this.offered.generation === hello.workerGeneration) {
      this.binding ??= Symbol()
      for (const method of this.offered.projections)
        if (!this.projections.has(method)) this.projections.set(method, Symbol())
    }
  }

  get methods(): readonly SessionReadCancellationMethod[] | undefined {
    return this.binding === undefined ? undefined : this.offered?.methods
  }

  projectionBinding(method: WorkspaceProjectionMethod): symbol | undefined {
    if (this.binding !== undefined) return this.projections.get(method)
  }
}

export type CancellableReadOptions = {
  signal: AbortSignal
  isAdmitted: () => boolean
  unavailable: () => unknown
  cancelAfterRetirement?: true
}

type CancellableReadWaiter = {
  sessionKey: string
  resolve: (value: unknown) => void
  reject: (error: unknown) => void
  timer?: ReturnType<typeof setTimeout>
  cancellableRead: true
  cancelAfterRetirement?: true
  cancelOnSessionEnd?: (error: unknown) => void
  cleanup: () => void
}

/** Registers the wait before writing so synchronous cancellation follows its command. */
export async function dispatchCancellableRead(
  command: SessionCommandFrame,
  { signal, isAdmitted, unavailable, cancelAfterRetirement }: CancellableReadOptions,
  port: {
    register: (pending: CancellableReadWaiter) => void
    reject: (error: unknown) => boolean
    write: (frame: Buffer) => void
    writable: () => boolean
  },
  timeoutMs?: number,
): Promise<unknown> {
  const frame = encodeFrame(command)
  return new Promise((resolve, reject) => {
    let sent = false
    let cancelAfterWrite = false
    const history = command.method === 'projectUIHistory'
    const sendCancel = () => {
      // A retired session can still cancel its registered request on the same writable link.
      const retires = history || command.method === 'projectUIOpening' || cancelAfterRetirement
      if (retires ? !port.writable() : !isAdmitted()) return
      try {
        port.write(
          encodeFrame({
            kind: 'session.read.cancel',
            requestId: command.requestId,
            sessionKey: command.sessionKey,
          }),
        )
      } catch {
        // Local settlement is final even if the worker cannot receive its control frame.
      }
    }
    const cancel = (error: unknown) => {
      if (!port.reject(error)) return
      if (sent) sendCancel()
      else cancelAfterWrite = true
    }
    const listener = addAbortListener(signal, () => cancel(signal.reason))
    const pending: CancellableReadWaiter = {
      sessionKey: command.sessionKey,
      resolve,
      reject,
      cancellableRead: true,
      ...(cancelAfterRetirement ? { cancelAfterRetirement } : {}),
      ...(history ? { cancelOnSessionEnd: cancel } : {}),
      cleanup: () => listener[Symbol.dispose](),
    }
    port.register(pending)
    if (timeoutMs) {
      pending.timer = setTimeout(
        () => cancel(new Error(`worker command ${command.method} timed out`)),
        timeoutMs,
      )
      pending.timer.unref()
    }
    try {
      if (!isAdmitted()) throw unavailable()
      signal.throwIfAborted()
      port.write(frame)
      sent = true
      if (cancelAfterWrite) sendCancel()
    } catch (error) {
      port.reject(error)
    }
  })
}
