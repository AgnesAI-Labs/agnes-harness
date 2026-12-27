import { execFileSync } from 'node:child_process'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { macCapabilities, macLiveCapabilities, probeFailure, readStatus } from './capabilities.js'
import { macControlStamp } from './control.js'
import { executable, requireSafe } from './files.js'
import { type MacPayload, macArchitecture, macInstaller, type VerifiedMac } from './install.js'
import { acquire } from './lock.js'
import type { MacOwner } from './registry.js'

function probeDesktopPeer(bin: string, socket: string | null) {
  if (!socket) return 'unavailable'
  try {
    const response = execFileSync(bin, ['--desktop-peer-status', socket], {
      env: {},
      timeout: 5000,
      maxBuffer: 64,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .toString()
      .trim()
    if (response === 'verified' || response === 'mismatch') return response
  } catch {
    // Missing or old helper and a dead Desktop are never proof of a trusted peer.
  }
  return 'unavailable'
}

function checkAvailability(bin: string, catalog: boolean) {
  const check = catalog ? '--catalog-check' : '--guide-check'
  const expected = catalog ? 'agh-cu-catalog-v2' : 'agh-cu-guide-v1'
  try {
    const result = execFileSync(bin, [check], {
      env: {},
      timeout: 5000,
      maxBuffer: 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .toString()
      .trim()
    if (result === expected) return 'available'
    if (!catalog && result === 'input-isolated') return 'INPUT_ISOLATED'
    return 'DESKTOP_UNAVAILABLE'
  } catch (error) {
    return probeFailure(error)
  }
}

// undefined is a standalone CLI probe. A Desktop probe requires its live
// authenticated endpoint, including when the locator has disappeared (null).
async function probeAccess(install: VerifiedMac, socket?: string | null, catalog = false) {
  const bin = join(install.app, executable)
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
  // A failed handshake cannot tell us whether macOS granted access. Preserve
  // the connection error and never launch a second, unchecked permission probe.
  const accessibility = worker?.accessibility ?? null
  const screen = worker?.screen ?? null
  const check = worker && checkAvailability(bin, catalog)
  const available = check === 'available'
  if (check === 'TIMEOUT') connection = 'timeout'
  if (check === 'DESKTOP_UPDATE_REQUIRED') connection = 'version'
  const desktopPeer = socket === undefined ? undefined : probeDesktopPeer(bin, worker ? socket : null)
  return {
    ...(desktopPeer && { desktopPeer }),
    ...(check === 'INPUT_ISOLATED' && { inputIsolated: true }),
    locked: worker?.locked ?? null,
    installed: true,
    channel: install.channel ?? 'debug',
    app: install.app,
    helperBuild: install.helperBuild,
    available,
    permissions: { accessibility, screenRecording: screen },
    connection,
    axReady:
      (desktopPeer === undefined || desktopPeer === 'verified') &&
      available &&
      worker?.locked === false &&
      accessibility === true,
  }
}

// Management reports full readiness, including capture. AX requests use the
// same authenticated checks without requiring a screen recording grant.
export async function probe(install: VerifiedMac, socket?: string | null, catalog = false) {
  const { axReady, ...status } = await probeAccess(install, socket, catalog)
  return { ...status, ready: axReady && status.permissions.screenRecording === true }
}

export async function withLease<T>(home: string, exclusive: boolean, run: () => Promise<T>) {
  const release = acquire(home, exclusive)
  try {
    return await run()
  } finally {
    release()
  }
}

// Use the same authenticated Launch Services worker as pairing, without showing a chooser.
export function capabilityStatus(install: VerifiedMac) {
  const bytes = execFileSync(
    join(install.app, executable),
    ['--launch', '--capability-status', install.executableSha256],
    {
      env: {},
      timeout: 8500,
      maxBuffer: 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    },
  )
  return { ...readStatus(bytes), helperBuild: install.helperBuild }
}

export async function acquireMacDevice(
  payload: MacPayload,
  owner: MacOwner,
  signal: AbortSignal,
  summary = false,
  desktopSocket?: string,
  catalog = false,
) {
  macArchitecture()
  const { homedir, uid } = userInfo()
  requireSafe(uid !== 0 && uid === process.getuid?.())
  const release = acquire(homedir, false)
  try {
    requireSafe(owner)
    const installer = macInstaller(payload, homedir, owner)
    const verified = installer.verify()
    function inspect() {
      // A paired session may outlive a file replacement. Reverify the entire
      // installed tree before spawning each short-lived permission probe.
      const current = installer.verify()
      requireSafe(current.manifestDigest === verified.manifestDigest)
      let status: ReturnType<typeof capabilityStatus>
      try {
        status = capabilityStatus(current)
      } catch (error) {
        throw Error(probeFailure(error))
      }
      // Unknown transport health has no representation in CapabilitiesResult.
      // Fail this query instead of publishing a fabricated permission change.
      let inputIsolated: boolean | null = null
      if (
        summary &&
        verified.capabilitySet === macCapabilities.capabilitySet &&
        !status.locked &&
        status.accessibility
      ) {
        const check = checkAvailability(join(current.app, executable), false)
        if (check !== 'available' && check !== 'INPUT_ISOLATED') throw Error(check)
        inputIsolated = check === 'INPUT_ISOLATED'
      }
      return { ...status, inputIsolated, capabilities: macLiveCapabilities(macCapabilities, status) }
    }
    signal.throwIfAborted()
    if (summary) return { verified, release, inspect }
    const desktopControl = macControlStamp(join(verified.app, executable))
    if (catalog && !desktopSocket) throw Error('DESKTOP_UNAVAILABLE')
    const status = await probeAccess(verified, desktopSocket, catalog)
    signal.throwIfAborted()
    if (status.desktopPeer === 'mismatch') throw new Error('DESKTOP_PEER_MISMATCH')
    if (status.locked) throw new Error('SESSION_LOCKED')
    if (status.permissions.accessibility === false) throw new Error('PERMISSION_REQUIRED')
    if (status.connection === 'timeout') throw new Error('TIMEOUT')
    if (status.connection === 'version') throw new Error('DESKTOP_UPDATE_REQUIRED')
    if (status.inputIsolated) throw new Error('INPUT_ISOLATED')
    if (!status.axReady) throw new Error('DESKTOP_UNAVAILABLE')
    return { verified: { ...verified, desktopControl }, release, inspect }
  } catch (error) {
    release()
    throw error
  }
}
