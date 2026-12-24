import type { Ref } from '@agnes/cua-contract'
export type NativePublication = Readonly<{
  packageId: string
  rowId: string
  exportName: string
  runtime: string
  toolName: string
  canonicalSource: boolean
  pairedDigest: boolean
  releaseGrant: boolean
  abi: number
  published: boolean
  currentOwner: boolean
  ready: boolean
  enabled: boolean
  desktopEligible: boolean
  ambiguousShutdown: boolean
  definitionCount: number
  activation: Ref
  incarnation: Ref
  epoch: number
  fingerprint: Ref
}>
export type ViewBinding = Readonly<{
  activation: Ref
  incarnation: Ref
  epoch: number
  fingerprint: Ref
  generation: Ref
  session: Ref
  lane: Ref
  actor: Ref
  profile: Ref
}>
export type PluginGate = 'reject' | 'dormant' | 'blocked' | 'stale' | 'eligible'
export function pluginGate(p: NativePublication, b: ViewBinding): PluginGate {
  if (
    p.packageId !== '@agnes/computer-use' ||
    p.rowId !== 'ext:agnes.computer-use/main' ||
    p.exportName !== 'main' ||
    p.runtime !== 'in-process' ||
    p.toolName !== 'computer_use' ||
    p.definitionCount !== 1 ||
    !p.canonicalSource ||
    !p.pairedDigest ||
    !p.releaseGrant ||
    p.abi !== 1
  )
    return 'reject'
  if (!p.enabled || !p.published || !p.currentOwner) return 'dormant'
  if (!p.ready || !p.desktopEligible || p.ambiguousShutdown) return 'blocked'
  if (
    p.epoch !== b.epoch ||
    p.activation !== b.activation ||
    p.incarnation !== b.incarnation ||
    p.fingerprint !== b.fingerprint
  )
    return 'stale'
  return 'eligible'
}
