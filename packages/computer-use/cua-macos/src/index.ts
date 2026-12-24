import { type CuaProvider, createNativeProvider, type ProviderProbe } from '@agnes/cua'
import type { NativeDial } from '@agnes/cua/native-client'
import type { LaunchSpec } from '@agnes/cua-contract'
import { nativeProtocol } from '@agnes/cua-contract/manifest'
import { macCapabilities } from './capabilities.js'
import type { MacInstallation } from './launcher.js'

export { macCapabilities } from './capabilities.js'
export { type DesktopStamp, macControlStamp, stopMacDesktop } from './control.js'
export { type DevelopmentTarget, type MacInstallation, macDevelopmentDial } from './launcher.js'

export function createProvider(dial?: NativeDial, probe?: ProviderProbe): CuaProvider {
  return createNativeProvider('darwin', macCapabilities, dial, probe)
}

export function macLaunchSpec(
  installation: Pick<MacInstallation, 'helperBuild' | 'manifestDigest'>,
  arch: LaunchSpec['arch'],
  owner: Pick<LaunchSpec, 'device' | 'desktop'>,
): LaunchSpec {
  return Object.freeze({
    platform: 'darwin',
    arch,
    protocol: nativeProtocol,
    device: owner.device,
    desktop: owner.desktop,
    helperBuild: installation.helperBuild,
    manifestDigest: installation.manifestDigest,
  })
}
