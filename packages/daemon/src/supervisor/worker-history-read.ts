import { rpcError } from '@agnes/protocol'
import type { WorkerHello } from './frames.js'
import type { WorkerSessionChannel } from './worker-link.js'
import {
  type CancellableReadOptions,
  workspaceReadCancellationUnavailable,
} from './workspace-read-cancellation.js'

export type HistoryCutOptions = { surface?: string; limit?: number; maxBytes?: number }
export type HistoryCutParams = HistoryCutOptions & { cut: number; beforeIndex: number }
export type HistoryCutAccess = Readonly<
  { signal: AbortSignal } & (
    | { reader: string; binding: symbol; cancelBinding?: symbol }
    | { reader?: never; binding?: never; cancelBinding: symbol }
  )
>

export const historyCutReaderUnavailable = () =>
  rpcError('SEMANTIC_REJECTED', { code: 'HISTORY_CUT_READER_UNAVAILABLE' })

const uuidV4 = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i

export function historyCutParams(
  cut: number,
  beforeIndex: number,
  { surface, limit, maxBytes }: HistoryCutOptions,
): HistoryCutParams {
  return {
    cut,
    beforeIndex,
    ...(surface === undefined ? {} : { surface }),
    ...(limit === undefined ? {} : { limit }),
    ...(maxBytes === undefined ? {} : { maxBytes }),
  }
}

type HistoryCommand = {
  method: 'projectUIHistory'
  params: HistoryCutParams
  historyCutReader?: string
}

export async function dispatchHistoryRead(
  channel: WorkerSessionChannel,
  params: HistoryCutParams,
  access: HistoryCutAccess,
  isCurrent: () => boolean,
  send: (command: HistoryCommand, options: CancellableReadOptions) => Promise<unknown>,
): Promise<unknown> {
  if (!access || typeof access !== 'object') throw historyCutReaderUnavailable()
  const { binding, cancelBinding, reader, signal } = access
  const wantsReader = 'reader' in access || 'binding' in access
  if (
    wantsReader &&
    (typeof binding !== 'symbol' ||
      typeof reader !== 'string' ||
      reader.length !== 36 ||
      !uuidV4.test(reader))
  )
    throw historyCutReaderUnavailable()
  if ((!wantsReader || cancelBinding !== undefined) && typeof cancelBinding !== 'symbol')
    throw workspaceReadCancellationUnavailable()
  const unavailable =
    wantsReader && cancelBinding === undefined
      ? historyCutReaderUnavailable
      : workspaceReadCancellationUnavailable
  const isAdmitted = () => {
    if (!isCurrent()) return false
    if (wantsReader && binding !== channel.historyCutReaderBinding) return false
    return cancelBinding === undefined || cancelBinding === channel.historyReadCancellationBinding
  }
  const input = historyCutParams(params.cut, params.beforeIndex, params)
  if (!(signal instanceof AbortSignal) || !validHistoryCutParams(input)) throw unavailable()
  const command: HistoryCommand = {
    method: 'projectUIHistory',
    params: input,
    ...(wantsReader && reader !== undefined ? { historyCutReader: reader } : {}),
  }
  const result = await send(command, { signal, isAdmitted, unavailable })
  signal.throwIfAborted()
  if (!isAdmitted()) throw unavailable()
  return result
}

function validHistoryCutParams(params: HistoryCutParams): boolean {
  const { cut, beforeIndex, surface, limit, maxBytes } = params
  return (
    Number.isSafeInteger(cut) &&
    Number.isSafeInteger(beforeIndex) &&
    (surface === undefined || typeof surface === 'string') &&
    (limit === undefined || Number.isSafeInteger(limit)) &&
    (maxBytes === undefined || Number.isSafeInteger(maxBytes))
  )
}

/** Worker-local negotiation and session incarnation bindings for private history reads. */
export class WorkerHistoryReaders {
  private offered: WorkerHello | undefined
  private admitted = false
  private readonly sessions = new Map<
    string,
    { channel: WorkerSessionChannel; binding?: symbol; cancelBinding?: symbol }
  >()

  observeHello(frame: WorkerHello, parsed: WorkerHello, first: boolean): void {
    if (!Object.hasOwn(frame, 'historyCutReader')) return
    if (frame.workerKind !== 'session' || frame.workerKey !== '@shared' || frame.historyCutReader !== true)
      throw new Error('invalid worker hello')
    if (first) this.offered = parsed
  }

  admit(hello: WorkerHello): void {
    if (this.offered === hello) this.admitted = true
  }

  open(channel: WorkerSessionChannel): void {
    this.sessions.set(channel.sessionKey, { channel })
    void channel.hello.catch(() => {
      if (this.sessions.get(channel.sessionKey)?.channel === channel) this.retire(channel.sessionKey)
    })
  }

  retire(sessionKey: string): boolean {
    return this.sessions.delete(sessionKey)
  }

  bindingFor(channel: WorkerSessionChannel): symbol | undefined {
    const current = this.sessions.get(channel.sessionKey)
    if (!this.admitted || current?.channel !== channel) return
    current.binding ??= Symbol()
    return current.binding
  }

  cancellationBindingFor(channel: WorkerSessionChannel): symbol | undefined {
    const current = this.sessions.get(channel.sessionKey)
    if (current?.channel !== channel) return
    current.cancelBinding ??= Symbol()
    return current.cancelBinding
  }

  clear(): void {
    this.offered = undefined
    this.admitted = false
    this.sessions.clear()
  }
}
