import { execFileSync } from 'node:child_process'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { macControlStamp } from '@agnes/cua-macos'
import { executable, requireSafe } from './mac-files.js'
import { type MacPayload, macArchitecture, macInstaller } from './mac-install.js'
import { acquire } from './mac-lock.js'
import type { MacOwner } from './mac-registry.js'
import type { VerifiedMac } from './mac-session.js'

function permissions(bytes: Buffer) {
  requireSafe(bytes.length <= 1024)
  const { accessibility, screen } = JSON.parse(bytes.toString())
  requireSafe(typeof accessibility === 'boolean' && typeof screen === 'boolean')
  return { accessibility, screen }
}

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
    return { available: result === expected, inputIsolated: !catalog && result === 'input-isolated' }
  } catch {
    return { available: false, inputIsolated: false }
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
    const failure = error as { status?: number; code?: string }
    if (failure.status === 75 || failure.code === 'ETIMEDOUT') connection = 'timeout'
    if (failure.status === 78) connection = 'version'
  }
  // A failed handshake cannot tell us whether macOS granted access. Preserve
  // the connection error and never launch a second, unchecked permission probe.
  const accessibility = worker?.accessibility ?? null
  const screen = worker?.screen ?? null
  const { available, inputIsolated } = worker
    ? checkAvailability(bin, catalog)
    : { available: false, inputIsolated: false }
  const desktopPeer = socket === undefined ? undefined : probeDesktopPeer(bin, worker ? socket : null)
  return {
    ...(desktopPeer && { desktopPeer }),
    ...(inputIsolated && { inputIsolated }),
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

// Bind the Host's resolved profile to a private payload copy, keeping owner
// selection outside plugin arguments and independent across concurrent rows.
const scopes = new WeakMap<MacPayload, MacOwner>()
export function scopedPayload(payload: MacPayload, scope: MacOwner) {
  const copy = { ...payload }
  scopes.set(copy, scope)
  return copy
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
  const { locked, inputMonitoring } = JSON.parse(bytes.toString())
  requireSafe(typeof locked === 'boolean' && typeof inputMonitoring === 'boolean')
  return {
    ...permissions(bytes),
    locked: Boolean(locked),
    inputMonitoring: Boolean(inputMonitoring),
    helperBuild: install.helperBuild,
  }
}

export async function acquireMacDevice(
  payload: MacPayload,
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
    const owner = scopes.get(payload)
    requireSafe(owner)
    const installer = macInstaller(payload, homedir, owner)
    const verified = installer.verify()
    function inspect() {
      // A paired session may outlive a file replacement. Reverify the entire
      // installed tree before spawning each short-lived permission probe.
      const current = installer.verify()
      requireSafe(current.manifestDigest === verified.manifestDigest)
      const status = capabilityStatus(current)
      // Only an unpaired summary probes the guide. A failed check cannot
      // establish isolation or readiness. Paired input uses its own fence.
      let inputReady: boolean | null = null
      if (summary && !status.locked && status.accessibility) {
        const { available, inputIsolated } = checkAvailability(join(current.app, executable), false)
        if (available || inputIsolated) inputReady = available
      }
      return { ...status, inputReady }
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
    if (status.connection === 'version') throw new Error('DESKTOP_UPDATE_REQUIRED')
    if (status.inputIsolated) throw new Error('INPUT_ISOLATED')
    if (!status.axReady) throw new Error('DESKTOP_UNAVAILABLE')
    return { verified: { ...verified, desktopControl }, release, inspect }
  } catch (error) {
    release()
    throw error
  }
}
