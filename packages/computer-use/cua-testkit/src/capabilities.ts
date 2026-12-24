import { randomUUID } from 'node:crypto'
import type {
  Call,
  DeviceCapabilities,
  DeviceFeature,
  DeviceInspection,
  LaunchSpec,
  Platform,
} from '@agnes/cua-contract'
import { wireMethods } from '@agnes/cua-contract/wire'

type Method = (typeof wireMethods)[number]
export const systemMethods = [
  'toggleMouse',
  'mouseMove',
  'click',
  'pressKey',
  'sendKeyEvent',
  'drag',
] as const
type Execution = Extract<DeviceInspection<Method>, { kind: 'execution' }>
export type DeviceFixture = 'full' | 'no-screenshot' | 'diagnostics'

/** Independent declaration and mutable live evidence. No OS permissions are consulted. */
export function syntheticDevice(call: Call, platform: Platform, fixture: DeviceFixture = 'full') {
  const spec: LaunchSpec = {
    platform,
    arch: platform === 'darwin' ? 'arm64' : 'x64',
    device: call.device,
    desktop: call.desktop,
    helperBuild: 'fixture',
    manifestDigest: '0'.repeat(64),
    protocol: 2,
  }
  const diagnostics = fixture === 'diagnostics'
  const capabilities = {
    capabilitySet: diagnostics ? 'diagnostics-v1' : 'fixture-v1',
    methods: diagnostics ? [] : [...wireMethods],
    appLevelAccessibility: !diagnostics,
    keyboard: diagnostics ? [] : ['app', 'window'],
    directedScroll: !diagnostics,
    systemInput: diagnostics
      ? []
      : platform === 'win32'
        ? [...systemMethods, 'scroll' as const]
        : [...systemMethods],
    features: diagnostics
      ? []
      : ([
          'backgroundScreenshot',
          'backgroundPointer',
          'backgroundKeyboard',
          'dynamicActions',
          'heldInput',
          'html',
          'menus',
          ...(platform === 'darwin' ? ['expandedState', 'statePages', 'semanticHover', 'menuPaste'] : []),
        ] as DeviceFeature[]),
  } satisfies DeviceCapabilities<Method>
  const lifetime = new AbortController()
  const peer = { spec: Object.freeze(spec), connection: randomUUID(), closed: lifetime.signal }
  const live = structuredClone(capabilities)
  if (fixture === 'no-screenshot') live.methods = live.methods.filter((m) => m !== 'screenshot')
  const status: Execution = {
    kind: 'execution',
    spec,
    connection: peer.connection,
    capabilityRevision: 1,
    capabilities: live,
    permissions: { accessibility: true, screenRecording: true },
    sessionLocked: false,
    inputIsolated: false,
    ...(platform === 'win32' && { windows: { integrity: true, interactiveDesktop: true } }),
  }
  const device = {
    capabilities,
    async inspect(signal: AbortSignal): Promise<DeviceInspection<Method>> {
      signal.throwIfAborted()
      if (peer.closed.aborted) throw Error('CONTROL_LOST')
      if (diagnostics) return { kind: 'diagnostics', platform, capabilitySet: 'diagnostics-v1' }
      return structuredClone(status)
    },
  }
  return {
    device,
    peer,
    live,
    disconnect: () => lifetime.abort(),
    change(patch: Partial<Execution>) {
      Object.assign(status, patch)
    },
  }
}
