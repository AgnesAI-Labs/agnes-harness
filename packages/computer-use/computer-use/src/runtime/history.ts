import { randomUUID } from 'node:crypto'
import { digest, type NativeChannel } from '@agnes/cua'
import type { CuaMethod } from '@agnes/cua/protocol'
import type { Call, EvidenceStep, EvidenceStore, Principal } from '@agnes/cua-contract'

export function samePrincipal(p: Principal, owner: Principal) {
  return (
    p.actor === owner.actor &&
    p.session === owner.session &&
    p.lane === owner.lane &&
    p.profile === owner.profile &&
    p.generation === owner.generation
  )
}

export interface SessionHistory {
  current(owner: Principal): string | undefined
  record(
    owner: Principal,
    step: EvidenceStep,
    take: Parameters<NonNullable<EvidenceStore['record']>>[2],
    signal: AbortSignal,
    validate: () => void,
    source: 'history' | 'reuse',
  ): Promise<void>
  reserve(owner: Principal, kind: 'screenshot' | 'wait'): void
  settle(call: Call, operationId: string, method: CuaMethod, dispatched?: boolean): void
  close(): void
}

interface HistoryCapture {
  owner: Call
  appIdentity: string
  appHandle: string | undefined
  windowId: string | undefined
  toolUseId: string
  operationId: string
  grantRevision: number
  signal: AbortSignal
  validate(): void
}

export function historyRecorder(history: SessionHistory, session: NativeChannel, capture: HistoryCapture) {
  const { owner, appIdentity, appHandle, windowId, toolUseId, operationId, grantRevision, signal, validate } =
    capture
  if (!windowId || !appHandle) return
  // Pin consent before dispatch. A grant accepted during model delivery
  // cannot authorize earlier pixels or replace a withdrawn receipt.
  let receipt: string | undefined
  try {
    receipt = history.current(owner)
  } catch {
    return
  }
  if (!receipt) return
  const verify = () => {
    validate()
    if (history.current(owner) !== receipt) throw Error('STALE_TARGET')
  }
  return async (phase: 'before' | 'after' | 'observation', sameFrame?: () => Buffer) => {
    const observation = randomUUID()
    try {
      verify()
      await history.record(
        owner,
        {
          appIdentity,
          toolUseId,
          operationId,
          phase,
          observation,
          ...(phase !== 'observation' ? { actionId: operationId } : {}),
          targetDigest: digest({ appHandle, windowId }),
          geometryRevision: 1,
          grantRevision,
          controlEpoch: owner.cancelEpoch,
        },
        async (consent) => {
          consent()
          if (sameFrame) return sameFrame()
          const frame = await session.operate(
            { method: 'screenshot', params: { appHandle, windowId } },
            observation,
            randomUUID(),
            signal,
            'history',
          )
          consent()
          if (
            !('pixelWidth' in frame) ||
            frame.mimeType !== 'image/png' ||
            Math.max(frame.pixelWidth, frame.pixelHeight) > 320
          )
            throw Error('NATIVE_UNAVAILABLE')
          return Buffer.from(frame.data, 'base64')
        },
        signal,
        verify,
        sameFrame ? 'reuse' : 'history',
      )
    } catch (error) {
      if (error instanceof Error && error.message === 'CLEANUP_FAILED') throw error
      // History is optional. Losing it can never cause another write.
    }
    signal.throwIfAborted()
    validate()
  }
}
