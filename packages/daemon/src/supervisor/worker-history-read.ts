import { rpcError } from '@agnes/protocol'
import type { WorkerHello } from './frames.js'
import type { WorkerSessionChannel } from './worker-link.js'

export type HistoryCutOptions = { surface?: string; limit?: number; maxBytes?: number }
export type HistoryCutParams = HistoryCutOptions & { cut: number; beforeIndex: number }
export type HistoryCutAccess = Readonly<{ reader: string; signal: AbortSignal; binding: symbol }>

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

export function historyCutCommand(params: HistoryCutParams, access: HistoryCutAccess) {
  if (!access) throw historyCutReaderUnavailable()
  const { binding, reader, signal } = access
  const input = historyCutParams(params.cut, params.beforeIndex, params)
  if (typeof binding !== 'symbol' || !validHistoryCutReader(reader, signal, input))
    throw historyCutReaderUnavailable()
  return {
    binding,
    signal,
    command: { method: 'projectUIHistory' as const, params: input, historyCutReader: reader },
  }
}

function validHistoryCutReader(reader: string, signal: AbortSignal, params: HistoryCutParams): boolean {
  const { cut, beforeIndex, surface, limit, maxBytes } = params
  return (
    typeof reader === 'string' &&
    reader.length === 36 &&
    uuidV4.test(reader) &&
    signal instanceof AbortSignal &&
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
  private readonly sessions = new Map<string, { channel: WorkerSessionChannel; binding?: symbol }>()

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

  clear(): void {
    this.offered = undefined
    this.admitted = false
    this.sessions.clear()
  }
}
