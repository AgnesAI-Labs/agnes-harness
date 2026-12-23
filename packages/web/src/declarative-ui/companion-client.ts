import { type ProfileServiceCallResult, validateMethod } from '@agnes/protocol'
import { backendFrame } from '../backends/frame-context.js'
import { selectedRemoteOrigin } from '../remote-frontend.js'

export type CompanionStatus = { supported: boolean; configured: boolean; running: boolean }
type Effect = 'skypilot.launch' | 'skypilot.stop'
type Request =
  | { service: 'skypilot.companion.status' }
  | { service: Effect; operationId: string; read?: true }

export function isCompanionLocal(): boolean {
  return (
    location.protocol === 'http:' &&
    location.hostname === '127.0.0.1' &&
    !backendFrame() &&
    !selectedRemoteOrigin() &&
    document.body.dataset.aghActiveBackend !== 'cloud'
  )
}

export function companionClient(
  { profile, integrity }: { profile: string; integrity: string },
  signal?: AbortSignal,
  requestApproval?: (receipt: unknown) => void,
) {
  const pending: Partial<Record<Effect, string>> = {}
  const post = async (request: Request): Promise<ProfileServiceCallResult> => {
    if (!isCompanionLocal()) throw new Error('unavailable')
    const response = await fetch('/api/skypilot/companion', {
      method: 'POST',
      credentials: 'same-origin',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', 'x-agnes-companion-local': '1' },
      body: JSON.stringify({ profile, integrity, ...request }),
      ...(signal ? { signal } : {}),
    })
    const result: unknown = response.ok ? await response.json() : undefined
    signal?.throwIfAborted()
    if (!validateMethod('_agnes/v1/extension.callScoped', 'result', result).ok) throw new Error('unavailable')
    return result as ProfileServiceCallResult
  }
  const status = async (): Promise<CompanionStatus> => {
    const result = await post({ service: 'skypilot.companion.status' })
    const { output } = result
    if (
      'state' in result ||
      !output ||
      typeof output !== 'object' ||
      Array.isArray(output) ||
      typeof output.supported !== 'boolean' ||
      typeof output.configured !== 'boolean' ||
      typeof output.running !== 'boolean'
    )
      throw new Error('unavailable')
    return { supported: output.supported, configured: output.configured, running: output.running }
  }
  const effect = async <T extends string>(service: Effect, actions: readonly T[]) => {
    const prior = pending[service]
    const operationId = prior ?? crypto.randomUUID()
    pending[service] = operationId
    const send = async (read: boolean) => {
      const result = await post({ service, operationId, ...(read ? { read: true } : {}) })
      if (!('state' in result) || result.operationId !== operationId) throw new Error('unknown')
      return result
    }
    // A second click reads the same operation. Only native approval permits resubmission.
    let receipt = await send(!!prior)
    if (prior && receipt.state === 'approval-required' && receipt.approvalStatus === 'allowed')
      receipt = await send(false)
    if (
      receipt.state === 'approval-required' &&
      (!receipt.approvalStatus || receipt.approvalStatus === 'pending')
    ) {
      requestApproval?.(receipt)
      throw new Error('approval-required')
    }
    // A failed handler can leave a permanent unknown receipt. Reconcile live state
    // before releasing the id. Only a subsequent user gesture can issue a new effect.
    if (prior && receipt.state === 'unknown') {
      await status()
      delete pending[service]
    }
    if (receipt.state === 'unknown' || receipt.state === 'running') throw new Error(receipt.state)
    if (receipt.state !== 'completed') {
      delete pending[service]
      throw new Error('refused')
    }
    const { output } = receipt
    const action =
      output && typeof output === 'object' && !Array.isArray(output)
        ? actions.find((item) => item === output.action)
        : undefined
    if (!action) throw new Error('unknown')
    delete pending[service]
    return { action }
  }
  return {
    status,
    launch: () => effect('skypilot.launch', ['launched', 'focused', 'configure']),
    stop: () => effect('skypilot.stop', ['stopped']),
  }
}
