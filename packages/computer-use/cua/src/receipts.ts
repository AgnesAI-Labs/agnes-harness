import type { Failure, Lease, StopResult } from '@agnes/cua-contract'
import type { verifySend } from './policy.js'

/** Local execution evidence only. Never include a request, permit or native payload. */
export type WriteReceipt = Readonly<{
  operationId: string
  connection: string
  epoch: number
  dispatch: 'not_sent' | 'may_have_sent' | 'partial' | 'sent'
  effect: 'not_attempted' | 'effect_verified' | 'effect_mismatch' | 'effect_unconfirmed'
  cleanup: StopResult['cleanup']
  evidence?: ReturnType<typeof verifySend>
}>

// Only the authenticated RPC reader creates these errors. Error messages from
// a transport, a scoped observer or the model cannot attest to a queue refusal.
const refusals = new WeakMap<Error, { code: Failure; operationId: string; lease: Lease }>()
export function nativeRefusal(code: Failure, operationId: string, lease: Lease) {
  const error = new Error(code)
  refusals.set(error, { code, operationId, lease })
  return error
}

export function trackWrite(lease: Lease, operationId: string) {
  let dispatch: WriteReceipt['dispatch'] = 'not_sent'
  let cleanup: WriteReceipt['cleanup'] = 'clear'
  let evidence: WriteReceipt['evidence']
  return {
    sending() {
      dispatch = 'may_have_sent'
    },
    rejected(error: unknown) {
      const refusal = error instanceof Error && refusals.get(error)
      if (
        !refusal ||
        refusal.operationId !== operationId ||
        refusal.lease.id !== lease.id ||
        refusal.lease.connection !== lease.connection ||
        refusal.lease.epoch !== lease.epoch
      )
        return
      switch (refusal.code) {
        case 'DESKTOP_QUEUE_TIMEOUT':
          dispatch = 'not_sent'
          break
        case 'PARTIAL':
          dispatch = 'partial'
          break
        case 'READBACK_FAILED':
          dispatch = 'sent'
          break
        case 'CLEANUP_FAILED':
          cleanup = 'failed'
          break
      }
    },
    acknowledged(sent: boolean) {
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
      return Object.freeze({
        operationId,
        connection: lease.connection,
        epoch: lease.epoch,
        dispatch,
        effect,
        cleanup: isolated && cleanup === 'clear' ? 'unknown' : cleanup,
        ...(evidence && { evidence }),
      })
    },
  }
}
