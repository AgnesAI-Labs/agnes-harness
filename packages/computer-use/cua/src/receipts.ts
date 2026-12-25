import type { Failure, Lease, MethodCall, StopResult } from '@agnes/cua-contract'
import type { createHeldInputs } from './inputs.js'
import type { verifySend } from './policy.js'

/** Local execution evidence only. Never include a request, permit or native payload. */
export type WriteReceipt = Readonly<{
  operationId: string
  connection: string
  epoch: number
  dispatch: 'not_sent' | 'may_have_sent' | 'partial' | 'sent'
  effect: 'not_attempted' | 'effect_verified' | 'effect_mismatch' | 'effect_unconfirmed'
  cleanup: StopResult['cleanup']
  /** Non-enumerable. Only an authenticated AXUIElementPerformAction return sets this. */
  axCode?: number
  detail?: 'HOVER_UNAVAILABLE' | 'TEXT_NOT_FOUND' | 'AMBIGUOUS_TEXT' | 'SHOW_PREFLIGHT_STALE'
  evidence?: ReturnType<typeof verifySend>
}>

// The authenticated client owns the frozen lease. Provider wrappers may sign or
// copy the method call, but the live lease itself never travels on the wire.
export const nativeWrites = new WeakMap<
  Lease,
  {
    check: ReturnType<typeof createHeldInputs>['check']
    readonly draining: boolean
    active?: {
      call: Readonly<MethodCall>
      sending(): void
      cleanupFailed(): void
      axReturned(code: number, failure?: Error): void
    }
  }
>()

// Only the authenticated RPC reader creates these errors. Error messages from
// a transport, a scoped observer or the model cannot attest to a refusal.
type Refusal = {
  code: Failure
  operationId: string
  lease: Lease
  detail: WriteReceipt['detail']
}
const refusals = new WeakMap<Error, Refusal>()
export function nativeRefusal(code: Failure, operationId: string, lease: Lease, detail?: Refusal['detail']) {
  const error = new Error(code)
  const trusted =
    (code === 'STALE_TARGET' && detail === 'SHOW_PREFLIGHT_STALE') ||
    (code === 'UNSUPPORTED' && detail === 'HOVER_UNAVAILABLE') ||
    (code === 'AMBIGUOUS' && (detail === 'TEXT_NOT_FOUND' || detail === 'AMBIGUOUS_TEXT'))
  if (trusted) Object.defineProperty(error, 'detail', { value: detail })
  refusals.set(error, { code, operationId, lease, detail: trusted ? detail : undefined })
  return error
}

function refusalFor(error: unknown, lease: Lease, operationId: string) {
  const refusal = error instanceof Error && refusals.get(error)
  if (refusal && refusal.lease === lease && refusal.operationId === operationId) return refusal
}

// Only a correlated refusal can narrow an uncertain write. Generic errors,
// including AMBIGUOUS and STALE_TARGET, carry no delivery evidence.
function delivery(refusal?: Refusal): WriteReceipt['dispatch'] | undefined {
  if (refusal?.code === 'DESKTOP_QUEUE_TIMEOUT' || refusal?.detail !== undefined) return 'not_sent'
  if (refusal?.code === 'PARTIAL') return 'partial'
  if (refusal?.code === 'READBACK_FAILED') return 'sent'
}

export function nativeDelivery(error: unknown, lease: Lease, operationId: string) {
  return delivery(refusalFor(error, lease, operationId))
}

export function trackWrite(lease: Lease, operationId: string) {
  let dispatch: WriteReceipt['dispatch'] = 'not_sent'
  let cleanup: WriteReceipt['cleanup'] = 'clear'
  let evidence: WriteReceipt['evidence']
  let detail: WriteReceipt['detail']
  let axCode: number | undefined
  let axFailure: Error | undefined
  return {
    sending() {
      if (axCode === undefined) dispatch = 'may_have_sent'
    },
    axReturned(code: number, failure?: Error) {
      // A returned AXError attests to a call, never to its effect. A wrapper
      // cannot turn an authenticated failure into a successful acknowledgement.
      axCode = code
      axFailure = failure
      dispatch = 'sent'
    },
    get axFailure() {
      return axFailure
    },
    cleanupFailed() {
      cleanup = 'failed'
    },
    rejected(error: unknown) {
      const refusal = refusalFor(error, lease, operationId)
      if (axCode !== undefined && refusal?.code !== 'CLEANUP_FAILED') return
      if (refusal?.code === 'CLEANUP_FAILED') cleanup = 'failed'
      const known = delivery(refusal)
      if (known) dispatch = known
      if (known === 'not_sent') detail = refusal?.detail
    },
    acknowledged(sent: boolean) {
      if (axFailure) throw axFailure
      if (axCode !== undefined && !sent) throw Error('INVALID_RESULT')
      dispatch = sent ? 'sent' : 'not_sent'
    },
    verified(result: NonNullable<WriteReceipt['evidence']>) {
      evidence = result
    },
    finish(isolated: boolean): WriteReceipt {
      const effect =
        dispatch === 'not_sent'
          ? 'not_attempted'
          : evidence === 'confirmed'
            ? 'effect_verified'
            : evidence === 'not_applied'
              ? 'effect_mismatch'
              : 'effect_unconfirmed'
      const receipt: WriteReceipt = {
        operationId,
        connection: lease.connection,
        epoch: lease.epoch,
        dispatch,
        effect,
        cleanup: cleanup === 'clear' && (isolated || nativeWrites.get(lease)?.draining) ? 'unknown' : cleanup,
        ...(detail && { detail }),
        ...(evidence && { evidence }),
      }
      // recordReceipt can inspect the code. Spreads (including MethodError
      // details), serialization and structured clones must not propagate it.
      if (axCode !== undefined) Object.defineProperty(receipt, 'axCode', { value: axCode })
      return Object.freeze(receipt)
    },
  }
}
