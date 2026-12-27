import { rpcError } from '@agnes/protocol'
import type { WorkerSessionChannel } from './worker-link.js'
import {
  type CancellableReadOptions,
  type SessionReadCancellationOptions,
  uiOpeningReadMethod,
  workspaceReadCancellationUnavailable,
} from './workspace-read-cancellation.js'

export type UIOpeningOptions = { surface?: string; maxNodes?: number; maxBytes?: number }

function uiOpeningParams({ surface, maxNodes, maxBytes }: UIOpeningOptions): UIOpeningOptions {
  if (
    (surface !== undefined && typeof surface !== 'string') ||
    (maxNodes !== undefined && typeof maxNodes !== 'number') ||
    (maxBytes !== undefined && typeof maxBytes !== 'number')
  )
    throw rpcError('INVALID_PARAMS')
  return {
    ...(surface === undefined ? {} : { surface }),
    ...(maxNodes === undefined ? {} : { maxNodes }),
    ...(maxBytes === undefined ? {} : { maxBytes }),
  }
}

type UIOpeningCommand = { method: 'projectUIOpening'; params: UIOpeningOptions }

export async function dispatchUIOpening(
  channel: WorkerSessionChannel,
  lifetime: AbortSignal | undefined,
  opts: UIOpeningOptions,
  access: SessionReadCancellationOptions | undefined,
  send: {
    plain: (command: UIOpeningCommand, signal: AbortSignal) => Promise<unknown>
    cancellable: (command: UIOpeningCommand, options: CancellableReadOptions) => Promise<unknown>
  },
): Promise<unknown> {
  const unavailable = workspaceReadCancellationUnavailable
  if (!lifetime) throw unavailable()
  const command: UIOpeningCommand = { method: 'projectUIOpening', params: uiOpeningParams(opts) }
  if (access === undefined) {
    const result = await send.plain(command, lifetime)
    lifetime.throwIfAborted()
    return result
  }
  const binding = access?.binding
  const caller = access?.signal
  const isAdmitted = () =>
    !lifetime.aborted &&
    typeof binding === 'symbol' &&
    binding === channel.sessionReadCancellationBinding &&
    channel.sessionReadCancellationMethods?.includes(uiOpeningReadMethod) === true
  if (!isAdmitted() || !(caller instanceof AbortSignal)) throw unavailable()
  const signal = AbortSignal.any([caller, lifetime])
  const result = await send.cancellable(command, { signal, isAdmitted, unavailable })
  signal.throwIfAborted()
  return result
}

/** One opening lifetime per channel, independent of public worker and private history bindings. */
export class WorkerOpeningReads {
  private readonly channels = new Map<string, { channel: WorkerSessionChannel; lifetime: AbortController }>()

  replace(sessionKey: string, reason: unknown, channel?: WorkerSessionChannel): void {
    const previous = this.channels.get(sessionKey)
    if (channel) this.channels.set(sessionKey, { channel, lifetime: new AbortController() })
    else this.channels.delete(sessionKey)
    previous?.lifetime.abort(reason)
  }

  signalFor(channel: WorkerSessionChannel): AbortSignal | undefined {
    const current = this.channels.get(channel.sessionKey)
    return current?.channel === channel ? current.lifetime.signal : undefined
  }

  isReplaced(channel: WorkerSessionChannel): boolean {
    const current = this.channels.get(channel.sessionKey)
    return current !== undefined && current.channel !== channel
  }

  has(sessionKey: string): boolean {
    return this.channels.has(sessionKey)
  }

  clear(): void {
    const reason = new Error('worker link closed')
    for (const { lifetime } of this.channels.values()) lifetime.abort(reason)
    this.channels.clear()
  }
}
