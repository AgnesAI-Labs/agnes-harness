import type { Failure, Lease, MethodCall } from '@agnes/cua-contract'
import type { createHeldInputs } from './inputs.js'

export type NativeDetail = 'HOVER_UNAVAILABLE' | 'TEXT_NOT_FOUND' | 'AMBIGUOUS_TEXT' | 'SHOW_PREFLIGHT_STALE'

// Keep authenticated AX return codes private, including zero. The tool result
// and the caller's error details must never serialize a native return code.
export const axCodes = new WeakMap<object, number>()

// The authenticated client owns the frozen lease. Provider wrappers may sign or
// copy the method call, but the live lease itself never travels on the wire.
export const nativeWrites = new WeakMap<
  Lease,
  {
    check: ReturnType<typeof createHeldInputs>['check']
    active?: {
      call: Readonly<MethodCall>
      dispatched: boolean | undefined
      failure?: Error
      axCode?: number
    }
  }
>()

// Only the authenticated RPC reader creates these errors. Error messages from
// a transport, a scoped observer or the model cannot attest to a refusal.
type Refusal = {
  code: Failure
  operationId: string
  lease: Lease
  detail: NativeDetail | undefined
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

export function refusalFor(error: unknown, lease: Lease, operationId: string) {
  const refusal = error instanceof Error && refusals.get(error)
  if (refusal && refusal.lease === lease && refusal.operationId === operationId) return refusal
}
