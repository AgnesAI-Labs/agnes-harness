import { rpcError } from '@agnes/protocol'
import type { WorkerCommandOptions } from './worker-command.js'
import type { WorkerSessionChannel } from './worker-link.js'
import {
  type CancellableReadOptions,
  type SessionReadCancellationOptions,
  workspaceReadCancellationUnavailable,
} from './workspace-read-cancellation.js'

type UIProjectionParams = { upto?: number | undefined; surface?: string | undefined }

export type UIPatchReadCommand =
  | { method: 'projectUIPatch'; params: UIProjectionParams & { after: number } }
  | { method: 'projectUI'; params: UIProjectionParams; patchFallback: true }

type UIPatchReadPort = {
  plain: (params: Record<string, unknown>, options: WorkerCommandOptions) => Promise<unknown>
  cancellable: (command: UIPatchReadCommand, options: CancellableReadOptions) => Promise<unknown>
}

/** A patch lifetime follows the actual session channel, including for workers without the offer. */
export class WorkerUIPatchReads {
  private readonly channels = new Map<string, { channel: WorkerSessionChannel; lifetime: AbortController }>()

  replace(sessionKey: string, error: unknown, channel?: WorkerSessionChannel): void {
    const previous = this.channels.get(sessionKey)
    if (channel) this.channels.set(sessionKey, { channel, lifetime: new AbortController() })
    else this.channels.delete(sessionKey)
    previous?.lifetime.abort(error)
  }

  clear(): void {
    for (const key of this.channels.keys()) this.replace(key, new Error('worker link closed'))
  }

  private signalFor(channel: WorkerSessionChannel): AbortSignal | undefined {
    const current = this.channels.get(channel.sessionKey)
    return current?.channel === channel ? current.lifetime.signal : undefined
  }

  async plain(
    channel: WorkerSessionChannel,
    params: Record<string, unknown>,
    options: WorkerCommandOptions,
    send: UIPatchReadPort['plain'],
  ): Promise<unknown> {
    const lifetime = this.signalFor(channel)
    if (!lifetime) throw new Error('worker session replaced')
    const signal = options.signal ? AbortSignal.any([options.signal, lifetime]) : lifetime
    try {
      return await send(params, { ...options, signal })
    } finally {
      signal.throwIfAborted()
    }
  }

  async read(
    channel: WorkerSessionChannel,
    command: UIPatchReadCommand,
    access: SessionReadCancellationOptions,
    send: UIPatchReadPort['cancellable'],
  ): Promise<unknown> {
    const lifetime = this.signalFor(channel)
    const unavailable = workspaceReadCancellationUnavailable
    const binding = access?.binding
    const caller = access?.signal
    const isAdmitted = () => typeof binding === 'symbol' && binding === channel.uiPatchCancellationBinding
    if (!lifetime || !isAdmitted() || !(caller instanceof AbortSignal)) throw unavailable()
    const signal = AbortSignal.any([caller, lifetime])
    signal.throwIfAborted()
    if (
      command.method !== 'projectUIPatch' &&
      (command.method !== 'projectUI' || command.patchFallback !== true)
    )
      throw unavailable()
    const { upto, surface } = command.params
    const after = command.method === 'projectUIPatch' ? command.params.after : undefined
    if (
      (upto !== undefined && (!Number.isSafeInteger(upto) || upto < 0)) ||
      (surface !== undefined && typeof surface !== 'string') ||
      (command.method === 'projectUIPatch' &&
        (after === undefined ||
          !Number.isSafeInteger(after) ||
          after < 0 ||
          (upto !== undefined && upto < after)))
    )
      throw rpcError('INVALID_PARAMS')
    const input: UIPatchReadCommand =
      after !== undefined
        ? { method: 'projectUIPatch', params: { after, upto, surface } }
        : { method: 'projectUI', params: { upto, surface }, patchFallback: true }
    const assertCurrent = () => {
      signal.throwIfAborted()
      if (!isAdmitted()) throw unavailable()
    }
    const result = await send(input, { signal, isAdmitted, unavailable, cancelAfterRetirement: true }).catch(
      (error: unknown) => {
        assertCurrent()
        throw error
      },
    )
    assertCurrent()
    return result
  }
}
