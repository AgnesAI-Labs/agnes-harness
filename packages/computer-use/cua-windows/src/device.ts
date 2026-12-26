import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import {
  probeFailure,
  readStatus,
  windowsExecutionCapabilities,
  windowsLiveCapabilities,
} from './capabilities.js'
import { windowsControlStamp } from './control.js'
import { executable } from './files.js'
import {
  type VerifiedWindows,
  type WindowsPayload,
  windowsArchitecture,
  windowsInstaller,
} from './install.js'

function capabilityStatus(install: VerifiedWindows) {
  const bytes = execFileSync(
    join(install.app, executable),
    ['--capability-status', install.executableSha256],
    {
      env: {},
      timeout: 8500,
      maxBuffer: 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    },
  )
  return readStatus(bytes)
}

export async function probeAccess(install: VerifiedWindows) {
  let connection: 'verified' | 'timeout' | 'version' | 'unavailable' = 'unavailable'
  let worker: ReturnType<typeof capabilityStatus> | undefined
  try {
    worker = capabilityStatus(install)
    connection = 'verified'
  } catch (error) {
    const failure = probeFailure(error)
    if (failure === 'TIMEOUT') connection = 'timeout'
    if (failure === 'DESKTOP_UPDATE_REQUIRED') connection = 'version'
  }
  const accessibility = worker?.accessibility ?? null
  const screen = worker?.screen ?? null
  const available = !!worker && worker.integrity && worker.interactiveDesktop
  const ready =
    !!worker &&
    worker.accessibility &&
    worker.screen &&
    !worker.locked &&
    worker.integrity &&
    worker.interactiveDesktop
  return {
    installed: true,
    channel: install.channel ?? 'debug',
    app: install.app,
    helperBuild: install.helperBuild,
    available,
    connection,
    ...(connection === 'verified' ? { desktopPeer: 'verified' } : { desktopPeer: 'unavailable' }),
    locked: worker?.locked ?? null,
    permissions: { accessibility, screenRecording: screen },
    inputIsolated: false,
    ready,
  }
}

export async function probe(install: VerifiedWindows) {
  return probeAccess(install)
}

export async function acquireWindowsDevice(
  payload: WindowsPayload,
  owner: { home: string; profile: string },
  signal: AbortSignal,
  summary = false,
  _socket?: string,
  _catalog = false,
) {
  windowsArchitecture()
  const installer = windowsInstaller(payload, owner.home, owner)
  const verified = installer.verify()
  function inspect() {
    const current = installer.verify()
    if (current.manifestDigest !== verified.manifestDigest) throw Error('UNVERIFIED_HELPER')
    let status: ReturnType<typeof capabilityStatus>
    try {
      status = capabilityStatus(current)
    } catch (error) {
      throw Error(probeFailure(error))
    }
    return {
      ...status,
      inputIsolated: false,
      capabilities: windowsLiveCapabilities(windowsExecutionCapabilities, status),
    }
  }
  signal.throwIfAborted()
  if (summary) return { verified, inspect, release() {} }
  const bin = join(verified.app, executable)
  const desktopControl = windowsControlStamp(bin)
  const status = await probe(verified)
  signal.throwIfAborted()
  if (status.connection === 'timeout') throw Error('TIMEOUT')
  if (status.connection === 'version') throw Error('DESKTOP_UPDATE_REQUIRED')
  if (status.connection !== 'verified' || status.locked === null) throw Error('DESKTOP_UNAVAILABLE')
  if (status.locked) throw Error('SESSION_LOCKED')
  if (status.permissions.accessibility === false) throw Error('PERMISSION_REQUIRED')
  if (!status.available) throw Error('DESKTOP_UNAVAILABLE')
  return {
    verified: { ...verified, desktopControl },
    inspect,
    release() {},
  }
}
