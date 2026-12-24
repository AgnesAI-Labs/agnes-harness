import { type CuaProvider, createNativeProvider, type ProviderProbe } from '@agnes/cua'
import type { NativeDial } from '@agnes/cua/native-client'
import { macCapabilities } from './capabilities.js'

export { macCapabilities } from './capabilities.js'
export { type DesktopStamp, macControlStamp, stopMacDesktop } from './control.js'
export { type DevelopmentTarget, type MacInstallation, macDevelopmentDial } from './launcher.js'

export function createProvider(dial?: NativeDial, probe?: ProviderProbe): CuaProvider {
  return createNativeProvider('darwin', macCapabilities, dial, probe)
}
