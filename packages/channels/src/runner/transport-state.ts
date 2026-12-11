import type {
  ChannelAdapter,
  ChannelAdapterLog,
  ChannelCheckpointPort,
  ChannelTransportState,
  ChannelTransportStateUpdate,
  ConnectOptions,
} from '../adapter.js'
import { ChannelError } from '../errors.js'
import { backoffDelays } from './backoff.js'
import { abortableDelay, cancelled } from './runner-utils.js'

export type RunnerChannelState = ChannelTransportState | 'stopped'

export type RunnerAccountMeta = {
  accountId?: string
  displayName?: string
}

const VALID_TRANSPORT_STATES = new Set<ChannelTransportState>([
  'connecting',
  'connected',
  'reconnecting',
  'degraded',
  'auth-expired',
  'disconnected',
])

const REASON_CODE_RE = /^[a-z0-9-]{1,48}$/
const MAX_ACCOUNT_FIELD_LENGTH = 128

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true
  }
  return false
}

export function isTransportState(value: unknown): value is ChannelTransportState {
  return typeof value === 'string' && VALID_TRANSPORT_STATES.has(value as ChannelTransportState)
}

export function sanitizeReasonCode(code: unknown): string | undefined {
  return typeof code === 'string' && REASON_CODE_RE.test(code) ? code : undefined
}

export function sanitizeAccountField(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_ACCOUNT_FIELD_LENGTH || hasControlChar(trimmed)) {
    return undefined
  }
  return trimmed
}

export function mergeAccountUpdate(
  current: RunnerAccountMeta | undefined,
  update: Pick<ChannelTransportStateUpdate, 'accountId' | 'displayName'>,
): RunnerAccountMeta | undefined {
  const hasAccountId = Object.hasOwn(update, 'accountId')
  const hasDisplayName = Object.hasOwn(update, 'displayName')
  if (!hasAccountId && !hasDisplayName) return current
  const accountId = hasAccountId ? sanitizeAccountField(update.accountId) : current?.accountId
  const displayName = hasDisplayName ? sanitizeAccountField(update.displayName) : current?.displayName
  if (accountId === undefined && displayName === undefined) return undefined
  return {
    ...(accountId === undefined ? {} : { accountId }),
    ...(displayName === undefined ? {} : { displayName }),
  }
}

export function authExpiredError(reasonCode?: string): ChannelError {
  return new ChannelError(
    'E_CONNECT_FAILED',
    'channel authentication expired',
    reasonCode === undefined ? undefined : { reasonCode },
  )
}

export function fenceCheckpointPort(
  port: ChannelCheckpointPort,
  assertActive: () => void,
): ChannelCheckpointPort {
  return {
    async get() {
      assertActive()
      return await port.get()
    },
    async set(value) {
      assertActive()
      await port.set(value)
    },
    async clear() {
      assertActive()
      await port.clear()
    },
  }
}

export function createTransportController(hooks: { onAuthExpired: (reasonCode?: string) => void }) {
  let channel: RunnerChannelState = 'stopped'
  let reasonCode: string | undefined
  let authExpiredReason: string | undefined
  let account: RunnerAccountMeta | undefined
  let authExpired = false
  let epoch = 0
  let stopped = false
  let attemptAbort: AbortController | undefined

  const assertSendable = (): void => {
    if (authExpired) throw authExpiredError(authExpiredReason)
  }

  return {
    isAuthExpired: () => authExpired,
    isStopped: () => stopped,
    assertSendable,
    status: () => ({
      channel,
      ...(reasonCode === undefined ? {} : { reasonCode }),
      ...(account === undefined ? {} : { account }),
    }),
    beginRetryLoop() {
      if (!stopped && !authExpired) {
        channel = 'reconnecting'
        reasonCode = undefined
      }
    },
    beginAttempt(outerSignal: AbortSignal, checkpoint?: ChannelCheckpointPort) {
      attemptAbort?.abort('superseded')
      const myEpoch = ++epoch
      let reported = false
      const controller = new AbortController()
      attemptAbort = controller
      const signal = AbortSignal.any([outerSignal, controller.signal])
      const assertActive = () => {
        if (stopped || myEpoch !== epoch || signal.aborted) {
          throw new Error('Channel runner is not active')
        }
      }
      const onStateChange = (update: ChannelTransportStateUpdate): void => {
        if (stopped || authExpired || myEpoch !== epoch) return
        if (!update || typeof update !== 'object' || !isTransportState(update.status)) return
        reported = true
        channel = update.status
        reasonCode = sanitizeReasonCode(update.code)
        account = mergeAccountUpdate(account, update)
        if (update.status === 'auth-expired') {
          authExpired = true
          authExpiredReason = reasonCode
          epoch++
          if (attemptAbort === controller) attemptAbort = undefined
          controller.abort('auth-expired')
          hooks.onAuthExpired(authExpiredReason)
        }
      }
      return {
        signal,
        onStateChange,
        ...(checkpoint ? { checkpoint: fenceCheckpointPort(checkpoint, assertActive) } : {}),
        finishAttempt() {
          if (stopped || authExpired || myEpoch !== epoch) return
          if (!reported || channel === 'connecting') {
            channel = 'connected'
            reasonCode = undefined
          }
        },
        invalidateAttempt() {
          if (myEpoch === epoch) epoch++
          if (attemptAbort === controller) attemptAbort = undefined
          controller.abort('connect-failed')
        },
      }
    },
    markStopped() {
      stopped = true
      epoch++
      const currentAbort = attemptAbort
      attemptAbort = undefined
      currentAbort?.abort('runner-stopped')
      channel = 'stopped'
      reasonCode = undefined
    },
  }
}

export async function connectAdapterWithRetry(input: {
  adapter: ChannelAdapter
  secrets: Record<string, string>
  log: ChannelAdapterLog
  signal: AbortSignal
  backoff?: { baseMs: number; maxMs: number; jitter?: () => number }
  checkpoint?: ChannelCheckpointPort
  maxAttempts: number
  receiveGroupQuestions?: boolean
  transport: ReturnType<typeof createTransportController>
  onEvent: ConnectOptions['onEvent']
  restore?: () => Promise<void>
  safeWarn: (message: string, meta?: Record<string, unknown>) => void
}): Promise<void> {
  const { adapter, secrets, log, signal, backoff, checkpoint, maxAttempts, transport, onEvent, restore } =
    input
  const delays = backoffDelays(backoff)
  transport.beginRetryLoop()
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (signal.aborted || transport.isStopped()) throw cancelled()
    const handle = transport.beginAttempt(signal, checkpoint)
    try {
      await adapter.connect({
        credentials: secrets,
        signal: handle.signal,
        onEvent(event) {
          const accepted = Promise.resolve(onEvent(event))
          // Adapters written for the original void callback may discard the result.
          void accepted.catch(() => undefined)
          return accepted
        },
        log,
        onStateChange: handle.onStateChange,
        ...(handle.checkpoint ? { checkpoint: handle.checkpoint } : {}),
        ...(input.receiveGroupQuestions ? { receiveGroupQuestions: true } : {}),
      })
      if (transport.isAuthExpired()) {
        await adapter.disconnect().catch(() => undefined)
        return
      }
      if (signal.aborted || transport.isStopped()) {
        handle.invalidateAttempt()
        await adapter.disconnect().catch(() => undefined)
        throw cancelled()
      }
      await restore?.()
      if (transport.isAuthExpired()) {
        await adapter.disconnect().catch(() => undefined)
        return
      }
      if (signal.aborted || transport.isStopped()) {
        handle.invalidateAttempt()
        await adapter.disconnect().catch(() => undefined)
        throw cancelled()
      }
      handle.finishAttempt()
      return
    } catch {
      if (transport.isAuthExpired()) {
        await adapter.disconnect().catch(() => undefined)
        return
      }
      handle.invalidateAttempt()
      await adapter.disconnect().catch(() => undefined)
      if (signal.aborted || transport.isStopped()) throw cancelled()
      input.safeWarn('channel connection attempt failed', { attempt })
      if (attempt === maxAttempts) {
        throw new ChannelError('E_CONNECT_FAILED', `channel connection failed after ${attempt} attempts`)
      }
      await abortableDelay(delays.next().value, signal)
    }
  }
}
