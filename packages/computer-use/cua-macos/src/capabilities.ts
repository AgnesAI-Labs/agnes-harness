import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { type DeviceMethod, declareCapabilities } from '@agnes/cua'
import type { ConnectionPeer, DeviceSource } from '@agnes/cua-contract'
import { parseJson } from '@agnes/cua-contract/wire'
import { type DesktopStamp, macControlStamp } from './control.js'

export const macCapabilities = declareCapabilities({
  capabilitySet: 'macos-ax-v1',
  methods: [
    'getApp',
    'launchApp',
    'activate',
    'show',
    'listWindows',
    'getState',
    'screenshot',
    'listActions',
    'getActionSchema',
    'performAction',
    'invoke',
    'setValue',
    'selectText',
    'typeText',
    'paste',
    'pressKey',
    'sendKeyEvent',
    'toggleMouse',
    'mouseMove',
    'click',
    'scroll',
    'drag',
    'wait',
    'moveWindow',
    'resizeWindow',
    'minimizeWindow',
    'restoreWindow',
    'closeWindow',
  ],
  appLevelAccessibility: false,
  keyboard: ['app', 'window'],
  directedScroll: true,
  systemInput: [],
  features: [
    'backgroundScreenshot',
    'semanticClick',
    'semanticHover',
    'dynamicActions',
    'heldInput',
    'expandedState',
    'statePages',
    'menus',
  ],
})

const run = promisify(execFile)

// This is the read-only, authenticated Launch Services worker. The guide
// would contend with the execution session's login lock and must not be run.
export function macDevice(
  peer: ConnectionPeer,
  verify: () => string,
  executableSha256: string,
  stamp: DesktopStamp,
  mode: 'sample' | 'desktop' | 'model' | 'local-user',
): DeviceSource<DeviceMethod> {
  const capabilities =
    mode === 'desktop'
      ? macCapabilities
      : declareCapabilities({
          ...macCapabilities,
          methods: macCapabilities.methods.filter(
            (method) => !['launchApp', 'sendKeyEvent', 'toggleMouse', 'paste', 'pressKey'].includes(method),
          ),
          features: [
            'backgroundScreenshot',
            'semanticClick',
            'dynamicActions',
            'expandedState',
            'statePages',
          ],
          keyboard: [],
        })
  // Shared review gates pixel waits and frame-based points on screenshot support.
  const withoutScreen = declareCapabilities({
    ...capabilities,
    methods: capabilities.methods.filter((method) => method !== 'screenshot'),
    features: capabilities.features.filter((feature) => feature !== 'backgroundScreenshot'),
  })
  // Screen permission alone does not prove window ownership or privacy.
  const withoutAccessibility = declareCapabilities({
    ...capabilities,
    methods: [],
    keyboard: [],
    systemInput: [],
    directedScroll: false,
    features: [],
  })
  let previous: string | undefined
  let previousScreen: boolean | undefined
  let nonPixelRevision = 0
  let capabilityRevision = 0
  return {
    capabilities,
    async inspect(signal) {
      signal.throwIfAborted()
      if (peer.closed.aborted) throw Error('CONTROL_LOST')
      const bin = verify()
      const { stdout } = await run(bin, ['--launch', '--capability-status', executableSha256], {
        env: {},
        timeout: 8500,
        maxBuffer: 1024,
        signal,
        encoding: 'buffer',
      })
      signal.throwIfAborted()
      const current = macControlStamp(bin)
      if (
        peer.closed.aborted ||
        current.instance !== stamp.instance ||
        current.controlEpoch !== stamp.controlEpoch
      )
        throw Error('CONTROL_LOST')
      const value = parseJson(stdout)
      if (
        !value ||
        typeof value !== 'object' ||
        Array.isArray(value) ||
        typeof value.accessibility !== 'boolean' ||
        typeof value.screen !== 'boolean' ||
        typeof value.locked !== 'boolean' ||
        typeof value.inputMonitoring !== 'boolean'
      )
        throw Error('UNVERIFIED_HELPER')
      const inputIsolated = peer.inputIsolation?.aborted ?? null
      const key = JSON.stringify([value.accessibility, value.inputMonitoring, value.locked, inputIsolated])
      if (key !== previous || value.screen !== previousScreen) {
        capabilityRevision++
        if (key !== previous) nonPixelRevision = capabilityRevision
        previous = key
        previousScreen = value.screen
      }
      const scoped = value.screen ? capabilities : withoutScreen
      return {
        kind: 'execution',
        spec: peer.spec,
        connection: peer.connection,
        capabilityRevision,
        nonPixelRevision,
        capabilities: value.accessibility ? scoped : withoutAccessibility,
        permissions: { accessibility: value.accessibility, screenRecording: value.screen },
        sessionLocked: value.locked,
        // Pairing acquired the input lock. The session fence and cleanup result
        // remain authoritative for each dispatch during this connection.
        inputIsolated,
      }
    },
  }
}
