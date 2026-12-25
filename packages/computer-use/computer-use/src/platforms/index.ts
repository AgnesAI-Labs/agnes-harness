import type { Manifest } from '@agnes/cua-contract/manifest'
import type { createDesktopMount } from '../runtime/session.js'
import { macOS } from './macos/index.js'

// Only execution-ready adapters belong here. The Windows capability declaration
// remains available for diagnostics without authorizing a device.
const adapters = [macOS]
type Adapter = (typeof adapters)[number]
export type Artifact = Parameters<Adapter['load']>[0]
export type Mount = ReturnType<typeof createDesktopMount>
export type ManagementCommand = ReturnType<Adapter['load']>['command']

export function supportsTarget(triple: string) {
  return adapters.some((candidate) => candidate.targets.includes(triple))
}

// Resolve once from the host and the build pin. Only the selected adapter can
// bind a device. No operation, failure, or preference can change the selection.
export function selectPlatform(artifact: Artifact, pin: Manifest, archive: () => string) {
  const { platform, arch } = process // guards-allow-platform: dispatch the installed helper for this host
  const triple = `${platform}-${arch}`
  const adapter = adapters.find((candidate) => candidate.targets.includes(triple))
  if (!adapter) throw Error('UNSUPPORTED_PLATFORM')
  if (
    pin.triple !== triple ||
    pin.provider !== adapter.provider ||
    pin.identity?.kind !== adapter.identity ||
    pin.channel !== (artifact.channel ?? 'debug') ||
    pin.capabilitySet !== adapter.capabilities[pin.channel] ||
    !artifact.contractSha256 ||
    pin.contractSha256 !== artifact.contractSha256
  )
    throw Error('UNVERIFIED_HELPER')
  return adapter.load(artifact, archive())
}
