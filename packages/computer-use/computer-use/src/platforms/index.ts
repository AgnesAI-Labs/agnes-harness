import type { Manifest } from '@agnes/cua-contract/manifest'
import type { createDesktopMount } from '../runtime/session.js'
import { macOS } from './macos/index.js'
import { windows } from './windows/index.js'

const adapters = [macOS, windows]
export type Artifact = Parameters<typeof macOS.load>[0] | Parameters<typeof windows.load>[0]
export type Mount = ReturnType<typeof createDesktopMount>
export type ManagementCommand =
  | ReturnType<typeof macOS.load>['command']
  | ReturnType<typeof windows.load>['command']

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
    !adapter.accepts(pin, artifact) ||
    !artifact.contractSha256 ||
    pin.contractSha256 !== artifact.contractSha256
  )
    throw Error('UNVERIFIED_HELPER')
  return adapter === macOS
    ? macOS.load(artifact as Parameters<typeof macOS.load>[0], archive())
    : windows.load(artifact as Parameters<typeof windows.load>[0], archive())
}
