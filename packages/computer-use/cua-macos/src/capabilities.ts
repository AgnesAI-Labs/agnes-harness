import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  type DeviceMethod,
  declareCapabilities,
  type MethodError,
  type ProviderCapabilities,
} from '@agnes/cua'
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

// One decoder for the authenticated cold worker and the connected provider.
export function readStatus(bytes: Buffer) {
  const value = parseJson(bytes)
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
  const { accessibility, screen, locked, inputMonitoring } = value
  return { accessibility, screen, locked, inputMonitoring }
}

export function probeFailure(error: unknown) {
  const failure = error as { status?: number; code?: string | number } | null
  const status = failure?.status
  const code =
    status === 75 || failure?.code === 75 || failure?.code === 'ETIMEDOUT'
      ? 'TIMEOUT'
      : status === 78 || failure?.code === 78
        ? 'DESKTOP_UPDATE_REQUIRED'
        : 'DESKTOP_UNAVAILABLE'
  return code satisfies MethodError['code']
}

// Only routes with no independent AX implementation disappear. Element clicks,
// semantic hover and AX scrolling still validate their specific target at dispatch.
export function macLiveCapabilities(
  capabilities: ProviderCapabilities,
  status: ReturnType<typeof readStatus>,
) {
  if (!status.accessibility)
    return declareCapabilities({
      ...capabilities,
      methods: [],
      keyboard: [],
      systemInput: [],
      directedScroll: false,
      features: [],
    })
  if (status.screen && status.inputMonitoring) return capabilities
  return declareCapabilities({
    ...capabilities,
    methods: capabilities.methods.filter(
      (method) => (status.screen || method !== 'screenshot') && (status.inputMonitoring || method !== 'drag'),
    ),
    features: capabilities.features.filter(
      (feature) =>
        (status.screen || feature !== 'backgroundScreenshot') &&
        (status.inputMonitoring || feature !== 'heldInput'),
    ),
  })
}

// A paired connection has its own authenticated isolation fence.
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
      }).catch((error) => {
        signal.throwIfAborted()
        throw Error(probeFailure(error))
      })
      signal.throwIfAborted()
      const current = macControlStamp(bin)
      if (
        peer.closed.aborted ||
        current.instance !== stamp.instance ||
        current.controlEpoch !== stamp.controlEpoch
      )
        throw Error('CONTROL_LOST')
      const value = readStatus(stdout)
      const inputIsolated = peer.inputIsolation?.aborted ?? null
      const key = JSON.stringify([value.accessibility, value.inputMonitoring, value.locked, inputIsolated])
      if (key !== previous || value.screen !== previousScreen) {
        capabilityRevision++
        if (key !== previous) nonPixelRevision = capabilityRevision
        previous = key
        previousScreen = value.screen
      }
      return {
        kind: 'execution',
        spec: peer.spec,
        connection: peer.connection,
        capabilityRevision,
        nonPixelRevision,
        capabilities: macLiveCapabilities(capabilities, value),
        permissions: { accessibility: value.accessibility, screenRecording: value.screen },
        sessionLocked: value.locked,
        // Pairing acquired the input lock. The session fence and cleanup result
        // remain authoritative for each dispatch during this connection.
        inputIsolated,
      }
    },
  }
}
