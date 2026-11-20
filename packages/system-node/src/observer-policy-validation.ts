import { createHash } from 'node:crypto'

export type ObserverPolicyChannel = 'otlp' | 'usage' | 'trajectory'
export type ObserverPolicySelection = {
  enabled: boolean
  destinationId?: string
  routeGeneration: number
  configurationDigest?: string
}
export type ObserverPolicyDocument = {
  version: 1
  bindingId: string
  policyNamespaceId: string
  revision: number
  minimumGrantRevisionByChannel: Record<ObserverPolicyChannel, number>
  channels: Record<ObserverPolicyChannel, ObserverPolicySelection>
}
export type ObserverPolicyHead = {
  version: 1
  bindingId: string
  policyNamespaceId: string
  operationId: string
  phase: 'intent' | 'target' | 'settled'
  baseDigest: string | null
  baseRevision: number | null
  targetDigest: string | null
  revision: number | null
  kind: 'setup' | 'configure'
  target: ObserverPolicyDocument | null
}
export type ObserverPolicyMarker = {
  version: 1
  operationId: string
  headDigest: string
  phase: 'intent' | 'settled'
}
const hex = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)
const keys = (v: unknown, names: string): v is Record<string, unknown> =>
  !!v &&
  typeof v === 'object' &&
  !Array.isArray(v) &&
  Object.keys(v).sort().join() === names.split(',').sort().join()
const channels = ['otlp', 'usage', 'trajectory'] as const
const safeRevision = (n: number) => Number.isSafeInteger(n) && n >= 0

/**
 * The Observer runs only while the owner has enabled operator export (channel 1) or local usage
 * recording (channel 2). Channel 3 (trajectory sharing) was removed: its persisted slot is written
 * disabled and never counts, even in an older policy that enabled it. With every channel off nothing
 * is admitted, read or recorded.
 */
export const observerPolicyObserving = (policy: ObserverPolicyDocument): boolean =>
  policy.channels.otlp.enabled || policy.channels.usage.enabled

export function createObserverPolicyValidation(canonical: (value: unknown) => string) {
  const digest = (value: unknown) =>
    createHash('sha256')
      .update(`${canonical(value)}\n`)
      .digest('hex')
  function policy(v: unknown): v is ObserverPolicyDocument {
    if (
      !keys(v, 'version,bindingId,policyNamespaceId,revision,minimumGrantRevisionByChannel,channels') ||
      v.version !== 1 ||
      !hex(v.bindingId) ||
      !hex(v.policyNamespaceId) ||
      !safeRevision(v.revision as number) ||
      !keys(v.channels, channels.join()) ||
      !keys(v.minimumGrantRevisionByChannel, channels.join())
    )
      return false
    return channels.every((name) => {
      const selected = (v.channels as ObserverPolicyDocument['channels'])[name]
      const floor = (
        v.minimumGrantRevisionByChannel as ObserverPolicyDocument['minimumGrantRevisionByChannel']
      )[name]
      return (
        (keys(selected, 'enabled,routeGeneration') ||
          keys(selected, 'enabled,routeGeneration,destinationId') ||
          keys(selected, 'enabled,routeGeneration,configurationDigest') ||
          keys(selected, 'enabled,routeGeneration,destinationId,configurationDigest')) &&
        // Each channel's route binds its approved configuration; channel 3 binds its receiver like 2.
        (selected.configurationDigest === undefined || hex(selected.configurationDigest)) &&
        typeof selected.enabled === 'boolean' &&
        safeRevision(selected.routeGeneration) &&
        selected.routeGeneration <= (v.revision as number) &&
        (selected.destinationId === undefined ||
          (typeof selected.destinationId === 'string' &&
            selected.destinationId.length > 0 &&
            selected.destinationId.length <= 256)) &&
        safeRevision(floor) &&
        floor <= (v.revision as number)
      )
    })
  }
  function head(v: unknown): v is ObserverPolicyHead {
    if (
      !keys(
        v,
        'version,bindingId,policyNamespaceId,operationId,phase,baseDigest,baseRevision,targetDigest,revision,kind,target',
      ) ||
      v.version !== 1 ||
      !hex(v.bindingId) ||
      !hex(v.policyNamespaceId) ||
      !hex(v.operationId) ||
      !(v.baseDigest === null || hex(v.baseDigest)) ||
      !(v.baseRevision === null || safeRevision(v.baseRevision as number)) ||
      !['setup', 'configure'].includes(v.kind as string)
    )
      return false
    if (v.phase === 'intent')
      return v.kind === 'setup' && v.target === null && v.targetDigest === null && v.revision === null
    if (
      !['target', 'settled'].includes(v.phase as string) ||
      !policy(v.target) ||
      !safeRevision(v.revision as number) ||
      !hex(v.targetDigest)
    )
      return false
    if (
      v.target.bindingId !== v.bindingId ||
      v.target.policyNamespaceId !== v.policyNamespaceId ||
      v.target.revision !== v.revision ||
      digest(v.target) !== v.targetDigest
    )
      return false
    const target = v.target as ObserverPolicyDocument
    return (
      v.kind !== 'setup' ||
      channels.every(
        (name) => !target.channels[name].enabled && target.minimumGrantRevisionByChannel[name] === v.revision,
      )
    )
  }
  function marker(v: unknown): v is ObserverPolicyMarker {
    return (
      keys(v, 'version,operationId,headDigest,phase') &&
      v.version === 1 &&
      hex(v.operationId) &&
      hex(v.headDigest) &&
      ['intent', 'settled'].includes(v.phase as string)
    )
  }

  return { policy, head, marker, digest }
}
