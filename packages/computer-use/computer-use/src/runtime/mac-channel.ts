import { type NativeAuthority, openNativeChannel } from '@agnes/cua'
import type { Call } from '@agnes/cua-contract'
import {
  createProvider,
  type DesktopStamp,
  type DevelopmentTarget,
  macCapabilities,
  macDevelopmentDial,
  macLaunchSpec,
} from '@agnes/cua-macos'
import { macArchitecture } from './mac-install.js'
import type { VerifiedMac } from './mac-session.js'

export function macTarget(install: VerifiedMac, owner: Pick<Call, 'device' | 'desktop'>) {
  return macLaunchSpec(install, macArchitecture(), owner)
}

export function macProvider(
  install: VerifiedMac & { desktopControl?: DesktopStamp },
  target: DevelopmentTarget,
  authority: NativeAuthority,
) {
  return createProvider(macDevelopmentDial({ ...install, ...authority }, target))
}

// Used by attended diagnostics and the read-only handoff recheck.
export async function openMacChannel(
  install: VerifiedMac & { desktopControl?: DesktopStamp },
  target: DevelopmentTarget,
  owner: Call,
  signal: AbortSignal,
  current: () => boolean,
  revision: () => number,
  origin: 'plugin' | 'manual-terminal' = 'plugin',
) {
  return openNativeChannel(
    {
      owner,
      current,
      revision,
      manualTerminal: origin === 'manual-terminal',
      sampleReview: target.kind === 'sample' && !!target.review,
      target: macTarget(install, owner),
      capabilities: macCapabilities,
      provider: (authority) => macProvider(install, target, authority),
    },
    signal,
  )
}
