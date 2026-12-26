import { type CuaProvider, createNativeProvider, declareCapabilities, type ProviderProbe } from '@agnes/cua'
import type { NativeDial } from '@agnes/cua/native-client'
import type { LaunchSpec } from '@agnes/cua-contract'
import { nativeProtocol } from '@agnes/cua-contract/manifest'
import { windowsActionCatalog } from './action-schema.js'
import { windowsExecutionCapabilities } from './capabilities.js'
import type { WindowsInstallation } from './launcher.js'

export { windowsActionCatalog } from './action-schema.js'
export {
  probeFailure,
  readStatus,
  windowsDevice,
  windowsExecutionCapabilities,
  windowsLiveCapabilities,
} from './capabilities.js'
export { readCatalog } from './catalog.js'
export { openWindowsChannel, windowsProvider, windowsTarget } from './channel.js'
export { type DesktopStamp, stopWindowsDesktop, windowsControlStamp } from './control.js'
export { acquireWindowsDevice, probe, probeAccess } from './device.js'
export { executable, name, requireSafe } from './files.js'
export { type VerifiedWindows, windowsInstaller } from './install.js'
export { type DevelopmentTarget, type WindowsInstallation, windowsDevelopmentDial } from './launcher.js'
export {
  matchesWindowsCapabilities,
  paired,
  type WindowsPayload,
  type WindowsSource,
  windowsArchitecture,
} from './pair.js'

// Retained for the diagnostics-only discovery path and its external consumers.
export const windowsCapabilities = declareCapabilities({
  capabilitySet: 'diagnostics-v1',
  methods: [],
  appLevelAccessibility: false,
  keyboard: [],
  directedScroll: false,
  systemInput: [],
  features: [],
})

export function createProvider(dial?: NativeDial, probe?: ProviderProbe): CuaProvider {
  const provider = createNativeProvider('win32', windowsExecutionCapabilities, dial, probe)
  return Object.freeze({ ...provider, actionCatalog: windowsActionCatalog })
}

export function windowsLaunchSpec(
  installation: Pick<WindowsInstallation, 'helperBuild' | 'manifestDigest'>,
  arch: LaunchSpec['arch'],
  owner: Pick<LaunchSpec, 'device' | 'desktop'>,
): LaunchSpec {
  return Object.freeze({
    platform: 'win32',
    arch,
    protocol: nativeProtocol,
    device: owner.device,
    desktop: owner.desktop,
    helperBuild: installation.helperBuild,
    manifestDigest: installation.manifestDigest,
  })
}
