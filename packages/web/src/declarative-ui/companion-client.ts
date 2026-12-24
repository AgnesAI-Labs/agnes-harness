import { type ProfileServiceCallResult, validateMethod } from '@agnes/protocol'
import { backendFrame } from '../backends/frame-context.js'
import { selectedRemoteOrigin } from '../remote-frontend.js'

import {
  type CompanionSave,
  isCompanionCatalog,
  isCompanionConfig,
  isCompanionSave,
} from './companion-models.js'

export type { CompanionConfig, CompanionModel, CompanionSave } from './companion-models.js'
export type CompanionClient = ReturnType<typeof companionClient>
export type CompanionStatus = { supported: boolean; configured: boolean; running: boolean }
type Effect =
  | 'skypilot.launch'
  | 'skypilot.stop'
  | 'skypilot.config.save'
  | 'skypilot.test.live'
  | 'skypilot.test.cua'
type Request =
  | { service: 'skypilot.companion.status' | 'skypilot.config.get' | 'skypilot.models.catalog' }
  | { service: Effect; operationId: string; read?: true; input?: CompanionSave }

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
  // The editor replaces its draft on every change. Keep its identity without retaining entered keys.
  const drafts = new WeakMap<CompanionSave, string>()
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
    if ((response.status === 400 || response.status === 403) && 'operationId' in request) {
      delete pending[request.service]
      throw new Error('refused')
    }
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
  const effect = async <T extends string>(service: Effect, actions: readonly T[], input?: CompanionSave) => {
    const prior = pending[service]
    const operationId = prior ?? crypto.randomUUID()
    pending[service] = operationId
    if (input && !prior) drafts.set(input, operationId)
    const send = async (read: boolean) => {
      const result = await post({ service, operationId, ...(read ? { read: true } : input ? { input } : {}) })
      if (!('state' in result) || result.operationId !== operationId) throw new Error('unknown')
      return result
    }
    // A second click reads the same operation. Only native approval permits resubmission.
    let receipt = await send(!!prior)
    if (input && drafts.get(input) !== operationId && receipt.state !== 'running') {
      delete pending[service]
      const conflict = actions.find((action) => action === 'conflict')
      if (conflict) return { action: conflict }
    }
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
    delete pending[service]
    const { output } = receipt
    const action =
      output && typeof output === 'object' && !Array.isArray(output)
        ? actions.find((item) => item === output.action)
        : undefined
    if (!action) throw new Error('unknown')
    return { action }
  }
  return {
    status,
    async config() {
      const result = await post({ service: 'skypilot.config.get' })
      if ('state' in result || !isCompanionConfig(result.output)) throw new Error('unavailable')
      return result.output
    },
    async catalog() {
      const result = await post({ service: 'skypilot.models.catalog' })
      if ('state' in result || !isCompanionCatalog(result.output)) throw new Error('unavailable')
      return result.output.models
    },
    save: async (input: CompanionSave) =>
      isCompanionSave(input)
        ? effect('skypilot.config.save', ['saved', 'invalid', 'conflict'], input)
        : { action: 'invalid' as const },
    test: (model: 'live' | 'cua') => effect(`skypilot.test.${model}`, ['ok', 'failed', 'unconfigured']),
    launch: () => effect('skypilot.launch', ['launched', 'focused', 'configure']),
    stop: () => effect('skypilot.stop', ['stopped']),
  }
}
