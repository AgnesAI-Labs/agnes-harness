import { randomUUID } from 'node:crypto'
import {
  closeSync,
  fchmodSync,
  constants as fsConstants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
  createPrivateFileSync,
  hasPrivateDaclSync,
  renameWriteThroughSync,
  windowsHasStableAncestorDaclSync,
} from '@agnes/system-node'
import { isValidConfigurationLockFileSync, withConfigurationLock } from './configuration-lock.js'
import { HOME_LAYOUT_VERSION, homeVersionFault, inspectHome } from './home-layout.js'
import { createHomeDirectory, prepareHomeLock, prepareWindowsHomeDirectories } from './home-private.js'
import {
  ensureLlmsgKey,
  hasLlmsgKey,
  LLMSG_KEY_FILE,
  type LlmsgKeyEnvironment,
  llmsgFallbackKey,
  validateLlmsgKeyReadOnly,
} from './llmsg-home-key.js'

const MARKER = 'home-layout.json'
const LLMSG_PENDING_MARKER = '.llmsg-home-layout.pending'
const LLMSG_MARKER_PREFIX = `{"version":${HOME_LAYOUT_VERSION},"instanceId":"`
const windows = process.platform === 'win32' // guards-allow-platform: private Windows home initialization uses native ACLs.
const linux = process.platform === 'linux' // guards-allow-platform: LLMSG image bootstrap is Linux-only.
/** Windows daemon startup also validates its explicitly resolved data directory before any writes. */
type InitializeOptions = { dataDir?: string }
type LlmsgBootstrap = { env: LlmsgKeyEnvironment; phase: 'layout' | 'persist-key' }
const homeFault = (code: string) => Object.assign(new Error(code), { code })
const present = (path: string): boolean => {
  try {
    lstatSync(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

/** Create only missing directories; never silently repairs permissions on an existing home. */
function directory(path: string, boundary?: string): void {
  if (boundary && path !== boundary) directory(dirname(path), boundary)
  if (present(path)) {
    const stat = lstatSync(path)
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw homeFault('E_HOME_UNSAFE')
    return
  }
  if (!present(dirname(path))) directory(dirname(path))
  mkdirSync(path, { mode: 0o700 })
}

function isInterruptedLlmsgMarkerText(bytes: string): boolean {
  // A crash during the write can leave a prefix of the marker. Leave other content untouched.
  return (
    LLMSG_MARKER_PREFIX.startsWith(bytes) ||
    (bytes.startsWith(LLMSG_MARKER_PREFIX) &&
      /^[0-9a-f-]{0,36}(?:"(?:\}\n?)?)?$/u.test(bytes.slice(LLMSG_MARKER_PREFIX.length)))
  )
}

function validatePendingLlmsgMarkerReadOnly(path: string): void {
  let fd: number
  try {
    fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw homeFault('E_HOME_UNSAFE')
  }
  try {
    const stat = fstatSync(fd)
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size > 128 ||
      (typeof process.getuid === 'function' && stat.uid !== process.getuid()) ||
      (!windows && (stat.mode & 0o077) !== 0) ||
      !hasPrivateDaclSync(path)
    )
      throw homeFault('E_HOME_UNSAFE')
    const buf = Buffer.alloc(129)
    let size = 0
    while (size < buf.length) {
      const chunk = readSync(fd, buf, size, buf.length - size, null)
      if (chunk === 0) break
      size += chunk
    }
    if (size > 128 || !isInterruptedLlmsgMarkerText(buf.subarray(0, size).toString('utf8')))
      throw homeFault('E_HOME_UNSAFE')
  } finally {
    closeSync(fd)
  }
}

function discardInterruptedLlmsgMarker(path: string): void {
  if (!present(path)) return
  validatePendingLlmsgMarkerReadOnly(path)
  unlinkSync(path)
}

function publishMarker(home: string, llmsg = false): void {
  const temporary = join(home, llmsg ? LLMSG_PENDING_MARKER : `.home-layout-${randomUUID()}.tmp`)
  const bytes = `${JSON.stringify({ version: HOME_LAYOUT_VERSION, instanceId: randomUUID() })}\n`
  if (llmsg) {
    discardInterruptedLlmsgMarker(temporary)
    writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o600, flush: true })
    renameWriteThroughSync(temporary, join(home, MARKER))
    return
  }
  if (!windows) {
    writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o600 })
    renameSync(temporary, join(home, MARKER))
    return
  }
  const fd = createPrivateFileSync(temporary)
  try {
    try {
      writeFileSync(fd, bytes)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameWriteThroughSync(temporary, join(home, MARKER))
  } catch (error) {
    try {
      unlinkSync(temporary)
    } catch {
      /* Preserve the publication failure. */
    }
    throw error
  }
}
export function initializeHome(home: string, profile = 'local-dev', options: InitializeOptions = {}) {
  const info = inspectHome(home, profile)
  if (info.state === 'unsupported') throw homeVersionFault(home, 'unversioned')
  // PackageManager remains the only writer of the live package store.
  const paths = Object.values(info.paths).filter((path) => path !== info.paths.packages)
  if (windows) {
    prepareWindowsHomeDirectories(
      home,
      [...paths, ...(options.dataDir ? [resolve(options.dataDir)] : [])],
      info.version !== null ? join(home, MARKER) : undefined,
    )
  } else {
    directory(home)
    for (const path of paths) directory(path, resolve(home))
  }
  if (info.version === null) publishMarker(home)
  return inspectHome(home, profile)
}

/** Serialize process startup before the marker and private directories are published. */
export async function initializeHomeLocked(
  home: string,
  profile = 'local-dev',
  options: InitializeOptions = {},
) {
  return initializeWithLock(home, profile, options)
}

/** LLMSG's Linux entrypoint prepares the layout before installation and persists the fallback after it. */
export async function initializeLlmsgHomeLocked(
  home: string,
  profile: string,
  env: LlmsgKeyEnvironment,
  phase: LlmsgBootstrap['phase'] = 'layout',
) {
  if (!linux) throw homeFault('E_HOME_UNSAFE')
  const deadline = performance.now() + 1_000
  for (;;) {
    try {
      return await initializeWithLock(home, profile, {}, { env, phase })
    } catch (error) {
      if (
        phase !== 'layout' ||
        performance.now() >= deadline ||
        !(
          error instanceof Error &&
          'code' in error &&
          error.code === 'E_HOME_VERSION' &&
          'reason' in error &&
          error.reason === 'unversioned'
        ) ||
        !lstatSync(join(home, LLMSG_KEY_FILE), { throwIfNoEntry: false })?.isFile()
      )
        throw error
      // A provider rotation may have a second directory entry until its atomic rename completes.
      // Reinspect under the lock on each attempt; the layout's accepted contents stay the same.
      await delay(100)
    }
  }
}

function tightenAcceptedLlmsgHome(home: string): void {
  if (!present(home)) {
    directory(home)
    return
  }
  const flags = fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0) | (fsConstants.O_NOFOLLOW ?? 0)
  let fd: number
  try {
    fd = openSync(home, flags)
  } catch {
    throw homeFault('E_HOME_UNSAFE')
  }
  try {
    const stat = fstatSync(fd)
    if (!stat.isDirectory()) throw homeFault('E_HOME_UNSAFE')
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid())
      throw homeFault('E_HOME_UNSAFE')
    if ((stat.mode & 0o777) !== 0o700) fchmodSync(fd, 0o700)
  } finally {
    closeSync(fd)
  }
}

function validateAcceptedLlmsgHomeReadOnly(home: string): void {
  if (!present(home)) return
  const stat = lstatSync(home)
  if (
    stat.isSymbolicLink() ||
    !stat.isDirectory() ||
    (typeof process.getuid === 'function' && stat.uid !== process.getuid())
  )
    throw homeFault('E_HOME_UNSAFE')
}

function llmsgBootstrapContents(home: string): boolean {
  const names = readdirSync(home)
  if (!names.every((name) => name === LLMSG_KEY_FILE || name === LLMSG_PENDING_MARKER)) return false
  if (names.includes(LLMSG_PENDING_MARKER))
    validatePendingLlmsgMarkerReadOnly(join(home, LLMSG_PENDING_MARKER))
  return true
}

async function initializeWithLock(
  home: string,
  profile: string,
  options: InitializeOptions,
  llmsg?: LlmsgBootstrap,
) {
  const initial = inspectHome(home, profile)
  const canonicalHome = resolve(home)
  if (llmsg) validateAcceptedLlmsgHomeReadOnly(canonicalHome)
  const lock = join(dirname(canonicalHome), `.${basename(canonicalHome)}.initialize.sqlite`)
  const validLock = isValidConfigurationLockFileSync(lock)
  if (llmsg && llmsg.phase === 'persist-key' && initial.state !== 'current' && !validLock)
    throw homeVersionFault(home, 'unversioned')
  // An existing initializer may have created directories without publishing its marker yet.
  // Wait for that lock and inspect again; unknown homes without a lock remain untouched.
  if (initial.state === 'unsupported' && !validLock && !(llmsg && llmsgBootstrapContents(canonicalHome)))
    throw homeVersionFault(home, 'unversioned')
  if (llmsg && llmsg.phase === 'layout' && !validLock && initial.state !== 'current') {
    if (!validateLlmsgKeyReadOnly(canonicalHome)) llmsgFallbackKey(llmsg.env)
  }
  // Keep the lock outside a fresh home so inspection cannot mistake it for unknown user data.
  if (windows) createHomeDirectory(dirname(canonicalHome))
  else directory(dirname(canonicalHome))
  if (windows) prepareHomeLock(lock)
  return withConfigurationLock(lock, async () => {
    if (!llmsg) return initializeHome(canonicalHome, profile, options)
    validateAcceptedLlmsgHomeReadOnly(canonicalHome)
    const info = inspectHome(canonicalHome, profile)
    if (llmsg.phase === 'persist-key' && info.state !== 'current')
      throw homeVersionFault(canonicalHome, 'unversioned')
    if (info.state === 'unsupported' && !llmsgBootstrapContents(canonicalHome))
      throw homeVersionFault(canonicalHome, 'unversioned')
    if (llmsg.phase === 'layout' && !validateLlmsgKeyReadOnly(canonicalHome)) llmsgFallbackKey(llmsg.env)
    tightenAcceptedLlmsgHome(canonicalHome)
    if (llmsg.phase === 'layout') hasLlmsgKey(canonicalHome)
    if (!hasPrivateDaclSync(canonicalHome)) throw homeFault('E_HOME_UNSAFE')
    if (info.state !== 'current') {
      // Publish before creating Core directories: a killed initializer can retry either side of the rename.
      if (!llmsgBootstrapContents(canonicalHome)) throw homeVersionFault(canonicalHome, 'unversioned')
      publishMarker(canonicalHome, true)
    }
    const initialized = initializeHome(canonicalHome, profile)
    if (llmsg.phase === 'persist-key') ensureLlmsgKey(canonicalHome, initialized.paths.credentials, llmsg.env)
    return initialized
  })
}

export function prepareWindowsPrivateDatabase(file: string): void {
  const dir = dirname(file)
  const ancestors: string[] = []
  for (let path = dirname(dir); ; path = dirname(path)) {
    ancestors.unshift(path)
    if (dirname(path) === path) break
  }
  const verify = () => {
    for (const path of ancestors) {
      if (lstatSync(path, { throwIfNoEntry: false }) && !windowsHasStableAncestorDaclSync(path))
        throw homeFault('E_HOME_UNSAFE')
    }
  }
  verify()
  prepareWindowsHomeDirectories(dir, [dir])
  verify()
  prepareHomeLock(file)
  for (const suffix of ['-journal', '-wal', '-shm']) {
    const sidecar = file + suffix
    if (lstatSync(sidecar, { throwIfNoEntry: false })) prepareHomeLock(sidecar)
  }
}
