import { type CuaProvider, createNativeProvider, declareCapabilities } from '@agnes/cua'
import type { NativeDial } from '@agnes/cua/native-client'

// The shipped helper has no authenticated execution protocol. A dialer alone
// cannot upgrade the signed diagnostics build into a device provider.
export const windowsCapabilities = declareCapabilities({
  capabilitySet: 'diagnostics-v1',
  methods: [],
  appLevelAccessibility: false,
  keyboard: [],
  directedScroll: false,
  systemInput: [],
  features: [],
})

export function createProvider(dial?: NativeDial): CuaProvider {
  return createNativeProvider('win32', windowsCapabilities, dial)
}
