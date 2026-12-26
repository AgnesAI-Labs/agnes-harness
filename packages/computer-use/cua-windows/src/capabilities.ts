import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  type DeviceMethod,
  declareCapabilities,
  type MethodError,
  type ProviderCapabilities,
  type SystemInputMethod,
} from '@agnes/cua'
import type { ConnectionPeer, DeviceSource } from '@agnes/cua-contract'
import { parseJson } from '@agnes/cua-contract/wire'
import { type DesktopStamp, windowsControlStamp } from './control.js'

export const windowsExecutionCapabilities = declareCapabilities({
  capabilitySet: 'windows-uia-v1',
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
  keyboard: ['window'],
  directedScroll: true,
  systemInput: ['toggleMouse', 'mouseMove', 'click', 'pressKey', 'sendKeyEvent', 'drag', 'scroll'],
  features: [
    'backgroundScreenshot',
    'backgroundKeyboard',
    'backgroundPointer',
    'dynamicActions',
    'heldInput',
    'menus',
    'html',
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
    typeof value.integrity !== 'boolean' ||
    typeof value.interactiveDesktop !== 'boolean'
  )
    throw Error('UNVERIFIED_HELPER')
  const { accessibility, screen, locked, integrity, interactiveDesktop } = value
  return { accessibility, screen, locked, integrity, interactiveDesktop }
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

export function windowsLiveCapabilities(
  capabilities: ProviderCapabilities,
  status: ReturnType<typeof readStatus>,
) {
  if (!status.accessibility || !status.integrity || !status.interactiveDesktop)
    return declareCapabilities({
      ...capabilities,
      methods: [],
      keyboard: [],
      systemInput: [],
      directedScroll: false,
      features: [],
    })
  if (status.screen) return capabilities
  return declareCapabilities({
    ...capabilities,
    methods: capabilities.methods.filter((method) => method !== 'screenshot'),
    features: capabilities.features.filter((feature) => feature !== 'backgroundScreenshot'),
  })
}

// A paired connection has its own authenticated isolation fence.
export function windowsDevice(
  peer: ConnectionPeer,
  verify: () => string,
  executableSha256: string,
  stamp: DesktopStamp,
  mode: 'sample' | 'desktop' | 'model' | 'local-user',
): DeviceSource<DeviceMethod> {
  const capabilities =
    mode === 'desktop'
      ? windowsExecutionCapabilities
      : declareCapabilities({
          ...windowsExecutionCapabilities,
          methods: windowsExecutionCapabilities.methods.filter(
            (method) => !['launchApp', 'sendKeyEvent', 'toggleMouse', 'paste', 'pressKey'].includes(method),
          ),
          systemInput: windowsExecutionCapabilities.systemInput.filter(
            (method): method is SystemInputMethod =>
              !['toggleMouse', 'sendKeyEvent', 'pressKey'].includes(method),
          ),
          features: ['backgroundScreenshot', 'backgroundPointer', 'dynamicActions'],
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
      const { stdout } = await run(bin, ['--capability-status', executableSha256], {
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
      const current = windowsControlStamp(bin)
      if (
        peer.closed.aborted ||
        current.instance !== stamp.instance ||
        current.controlEpoch !== stamp.controlEpoch
      )
        throw Error('CONTROL_LOST')
      const value = readStatus(stdout)
      const inputIsolated = peer.inputIsolation?.aborted ?? null
      const key = JSON.stringify([
        value.accessibility,
        value.locked,
        value.integrity,
        value.interactiveDesktop,
        inputIsolated,
      ])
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
        capabilities: windowsLiveCapabilities(capabilities, value),
        permissions: { accessibility: value.accessibility, screenRecording: value.screen },
        sessionLocked: value.locked,
        // Pairing acquired the input lock. The session fence and cleanup result
        // remain authoritative for each dispatch during this connection.
        inputIsolated,
        windows: { integrity: value.integrity, interactiveDesktop: value.interactiveDesktop },
      }
    },
  }
}
