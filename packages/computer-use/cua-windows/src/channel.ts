import { type NativeAuthority, openNativeChannel } from '@agnes/cua'
import type { Call } from '@agnes/cua-contract'
import {
  createProvider,
  type DesktopStamp,
  type DevelopmentTarget,
  windowsDevelopmentDial,
  windowsExecutionCapabilities,
  windowsLaunchSpec,
} from './index.js'
import { type VerifiedWindows, windowsArchitecture } from './install.js'

export function windowsTarget(install: VerifiedWindows, owner: Pick<Call, 'device' | 'desktop'>) {
  return windowsLaunchSpec(install, windowsArchitecture(), owner)
}

export function windowsProvider(
  install: VerifiedWindows & { desktopControl?: DesktopStamp },
  target: DevelopmentTarget,
  authority: NativeAuthority,
) {
  return createProvider(windowsDevelopmentDial({ ...install, ...authority }, target))
}

export async function openWindowsChannel(
  install: VerifiedWindows & { desktopControl?: DesktopStamp },
  target: DevelopmentTarget,
  owner: Call,
  signal: AbortSignal,
  current: () => boolean,
  revision: () => number,
) {
  return openNativeChannel(
    {
      owner,
      current,
      revision,
      target: windowsTarget(install, owner),
      capabilities: windowsExecutionCapabilities,
      provider: (authority) => windowsProvider(install, target, authority),
    },
    signal,
  )
}
