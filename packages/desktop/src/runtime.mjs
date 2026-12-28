import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { access, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import { serveCompanionAttestations } from './companion.mjs'

const DEFAULT_PORT = 4182
// Chromium 156.0.8078.109 (Electron 45.5.0), net/base/port_util.cc, kRestrictedPorts >= 1024.
const BLOCKED_HTTP_PORTS = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6697, 10080,
])
// Allow the CLI's 120-second readiness deadline plus time for profile and listener setup.
const STARTUP_TIMEOUT_MS = 150_000
const SHUTDOWN_TIMEOUT_MS = 8_000
const ACTIVE_TASKS_IPC_TIMEOUT_MS = 6_000
const DAEMON_STOP_TIMEOUT_MS = 45_000
const DAEMON_STATUS_TIMEOUT_MS = 10_000
const MAX_CONTROL_OUTPUT_BYTES = 64 * 1024
const MANAGED_ENV = new Set([
  'AGH_HOME',
  'AGH_DESKTOP_CHILD',
  'AGH_DESKTOP_RUNTIME_KEY',
  'AGNES_HOME',
  'AGNES_LOCALE',
  'NODE_OPTIONS',
  'NODE_PATH',
  'ELECTRON_RUN_AS_NODE',
])

function savedPort(portFile) {
  try {
    return readFileSync(portFile, 'utf8').trim()
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return undefined
  }
}

export function workbenchPort(env = process.env, portFile) {
  const explicit = env.AGH_DESKTOP_PORT
  const value = explicit ?? (portFile ? savedPort(portFile) : undefined)
  if (value === undefined) return DEFAULT_PORT
  const port = Number(value)
  if (!/^[0-9]+$/.test(value) || port < 1024 || port > 65_535) {
    throw new Error('Set AGH_DESKTOP_PORT to an integer between 1024 and 65535')
  }
  if (BLOCKED_HTTP_PORTS.has(port)) {
    if (explicit === undefined) return DEFAULT_PORT
    throw new Error(`Chromium blocks HTTP on port ${port}. Set AGH_DESKTOP_PORT to a different free port.`)
  }
  return port
}

export function workbenchPaths({ appPath, resourcesPath, userData, packaged, env = process.env }) {
  const runtime = packaged ? join(resourcesPath, 'runtime') : join(appPath, '..', 'cli', 'dist', 'local')
  const manifest = join(runtime, 'desktop-runtime.json')
  const metadata = packaged && existsSync(manifest) ? JSON.parse(readFileSync(manifest, 'utf8')) : undefined
  const pair = metadata?.macCua
  const win = metadata?.windowsCua
  const windowsRelease =
    !pair &&
    metadata?.platform === 'win32' &&
    metadata.arch === 'x64' &&
    win?.channel === 'release' &&
    win.keyId === 'release-1' &&
    /^[A-F0-9]{40}$/.test(win.publisher) &&
    /^[a-f0-9]{64}$/.test(win.manifestSha256) &&
    Number.isSafeInteger(win.releaseSequence) &&
    win.releaseSequence > 0 &&
    win.helperBuild?.endsWith('+release')
  const macRelease =
    ((pair?.channel === 'release' && pair.keyId === 'release-1' && /^[A-Z0-9]{10}$/.test(pair.teamId)) ||
      (pair?.channel === 'local' && pair.keyId === 'local-1' && /^[A-F0-9]{40}$/.test(pair.certificate))) &&
    /^[a-f0-9]{64}$/.test(pair.manifestSha256) &&
    Number.isSafeInteger(pair.releaseSequence) &&
    pair.releaseSequence > 0 &&
    pair.helperBuild?.endsWith('+' + pair.channel)
  return {
    macRelease,
    windowsRelease,
    entry: join(runtime, 'agnes.mjs'),
    macDevelopment: !packaged && existsSync(join(runtime, 'mac-development-runtime.json')),
    windowsDevelopment: !packaged && existsSync(join(runtime, 'windows-development-runtime.json')),
    icon: join(runtime, 'web', 'favicon.png'),
    node: packaged
      ? join(resourcesPath, 'node', process.platform === 'win32' ? 'node.exe' : 'node') // guards-allow-platform: bundled Node executable name.
      : env.AGH_DESKTOP_NODE,
    home: join(userData, 'harness'),
    workspace: join(userData, 'workspace'),
    portFile: join(userData, 'workbench-port'),
  }
}

function readRuntimeManifest(entryPath) {
  const manifestPath = join(dirname(entryPath), 'desktop-runtime.json')
  return JSON.parse(readFileSync(manifestPath, 'utf8'))
}

export function readDesktopRuntimeInfo(paths) {
  const fallbackPlatform = process.platform // guards-allow-platform: record host platform when manifest is unavailable.
  const fallbackArch = process.arch // guards-allow-platform: record host arch when manifest is unavailable.
  let entryPath = paths.entry
  try {
    entryPath = realpathSync(paths.entry)
  } catch {}
  try {
    const manifest = readRuntimeManifest(entryPath)
    return {
      version: typeof manifest?.version === 'string' ? manifest.version : '0.0.0',
      commit:
        typeof manifest?.commit === 'string' && /^[a-f0-9]{40}$/u.test(manifest.commit)
          ? manifest.commit
          : null,
      platform: typeof manifest?.platform === 'string' ? manifest.platform : fallbackPlatform,
      arch: typeof manifest?.arch === 'string' ? manifest.arch : fallbackArch,
      runtimeId:
        typeof manifest?.runtimeId === 'string' && /^[a-f0-9]{64}$/u.test(manifest.runtimeId)
          ? manifest.runtimeId
          : null,
    }
  } catch {
    return {
      version: '0.0.0',
      commit: null,
      platform: fallbackPlatform,
      arch: fallbackArch,
      runtimeId: null,
    }
  }
}

function runtimeKey(paths) {
  const entry = realpathSync(paths.entry)
  const node = realpathSync(paths.node)
  const manifestPath = join(
    dirname(entry),
    paths.macDevelopment
      ? 'mac-development-runtime.json'
      : paths.windowsDevelopment
        ? 'windows-development-runtime.json'
        : 'desktop-runtime.json',
  )
  let manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch {
    throw new Error('Desktop runtime metadata is unavailable. Rebuild with --distribution desktop.')
  }
  if (typeof manifest?.runtimeId !== 'string' || !/^[a-f0-9]{64}$/.test(manifest.runtimeId)) {
    throw new Error('Desktop runtime metadata is invalid. Rebuild with --distribution desktop.')
  }
  return createHash('sha256')
    .update(JSON.stringify([node, entry, manifest.runtimeId]))
    .digest('hex')
}

function sanitizedDesktopEnv(paths, extra = {}) {
  // Windows resolves environment names case-insensitively, even if the inherited spelling differs.
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !MANAGED_ENV.has(name.toUpperCase())),
  )
  return {
    ...inherited,
    AGH_HOME: paths.home,
    ...extra,
  }
}

function runDaemonControlCommand(paths, subcommand, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(
      paths.node,
      [paths.entry, 'daemon', subcommand, '--home', paths.home, '--profile', 'local-dev'],
      {
        cwd: paths.workspace,
        env: sanitizedDesktopEnv(paths),
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const append = (current, chunk) =>
      current.length < MAX_CONTROL_OUTPUT_BYTES
        ? (current + chunk.toString('utf8')).slice(0, MAX_CONTROL_OUTPUT_BYTES)
        : current

    child.stdout?.on('data', (chunk) => {
      stdout = append(stdout, chunk)
    })
    child.stderr?.on('data', (chunk) => {
      stderr = append(stderr, chunk)
    })
    child.once('error', (error) => {
      finish({ ok: false, code: null, stdout, stderr, reason: error.message || 'spawn-failed' })
    })
    child.once('close', (code, signal) => {
      finish({
        ok: true,
        code,
        signal,
        stdout: stdout.trim(),
        stderr: stderr.trim(),
      })
    })
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM')
      } catch {}
      finish({ ok: false, code: null, stdout: stdout.trim(), stderr: stderr.trim(), reason: 'timeout' })
    }, timeoutMs)
    timer.unref?.()
  })
}

export async function stopDesktopDaemon(paths, { timeoutMs = DAEMON_STOP_TIMEOUT_MS } = {}) {
  const result = await runDaemonControlCommand(paths, 'stop', timeoutMs)
  if (!result.ok) {
    return { ok: false, reason: result.reason === 'timeout' ? 'daemon-stop-timeout' : result.reason }
  }
  if (result.code === 0 && (result.stdout === 'stopped' || result.stdout === 'not-running')) {
    return { ok: true, outcome: result.stdout }
  }
  return {
    ok: false,
    reason: result.stdout || result.stderr || `daemon-stop-exit-${result.code ?? result.signal ?? 'unknown'}`,
  }
}

export async function checkDesktopDaemonStatus(paths, { timeoutMs = DAEMON_STATUS_TIMEOUT_MS } = {}) {
  const result = await runDaemonControlCommand(paths, 'status', timeoutMs)
  if (!result.ok) {
    return { ok: false, reason: result.reason === 'timeout' ? 'daemon-status-timeout' : result.reason }
  }
  if (result.code === 0 || result.code === 1) {
    try {
      const parsed = JSON.parse(result.stdout)
      if (typeof parsed?.running === 'boolean') {
        return { ok: true, running: parsed.running }
      }
    } catch {}
  }
  return {
    ok: false,
    reason: result.stderr || `daemon-status-exit-${result.code ?? result.signal ?? 'unknown'}`,
  }
}

export async function rememberPort(portFile, port) {
  if (!portFile || savedPort(portFile) === String(port)) return
  const temporary = `${portFile}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, `${port}\n`, { mode: 0o600, flag: 'wx' })
    await rename(temporary, portFile)
  } finally {
    await rm(temporary, { force: true })
  }
}

// Fail before starting the daemon if a different process already owns the selected origin.
async function checkPort(port) {
  const probe = createServer()
  await new Promise((resolve, reject) => {
    probe.once('error', reject)
    probe.listen(port, '127.0.0.1', () => {
      probe.close((error) => (error ? reject(error) : resolve()))
    })
  }).catch((error) => {
    if (error.code === 'EADDRINUSE') {
      throw new Error(
        `Workbench port ${port} is in use. Stop its listener or select a free AGH_DESKTOP_PORT.`,
      )
    }
    throw error
  })
}

export async function prepareWorkbench(paths, port) {
  if (!paths.node) throw new Error('Start the development app with the desktop start command')
  try {
    await Promise.all([access(paths.node), access(paths.entry)])
  } catch {
    throw new Error('The local Harness runtime is missing. Build the CLI runtime before starting Desktop.')
  }
  await checkPort(port)
  await mkdir(paths.workspace, { recursive: true })
}

// Windows resolves environment names case-insensitively.
export function inheritedEnvironment() {
  return Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !MANAGED_ENV.has(name.toUpperCase())),
  )
}

export function startWorkbench(paths, port, locale) {
  const url = `http://127.0.0.1:${port}/`
  const args = [
    'serve',
    '--home',
    paths.home,
    '--cwd',
    paths.workspace,
    '--profile',
    'local-dev',
    '--port',
    String(port),
  ]
  const env = sanitizedDesktopEnv(paths, {
    AGH_DESKTOP_CHILD: '1',
    AGH_DESKTOP_RUNTIME_KEY: runtimeKey(paths),
    AGNES_LOCALE: process.env.AGNES_LOCALE ?? locale,
  })

  const child = spawn(paths.node, [paths.entry, ...args], {
    cwd: paths.workspace,
    env,
    shell: false,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  })
  if (process.platform === 'darwin') serveCompanionAttestations(child) // guards-allow-platform: macOS signed peer.

  const pendingActiveTasks = new Map()
  const failPendingActiveTasks = (reason) => {
    for (const [requestId, pending] of pendingActiveTasks) {
      pendingActiveTasks.delete(requestId)
      clearTimeout(pending.timer)
      pending.resolve({ ok: false, reason })
    }
  }

  child.on('message', (message) => {
    if (message?.type !== 'active-tasks-result' || typeof message.requestId !== 'string') return
    const pending = pendingActiveTasks.get(message.requestId)
    if (!pending) return
    pendingActiveTasks.delete(message.requestId)
    clearTimeout(pending.timer)
    if (
      message.ok === true &&
      typeof message.activeCount === 'number' &&
      typeof message.runningCount === 'number' &&
      typeof message.waitingCount === 'number'
    ) {
      pending.resolve({
        ok: true,
        activeCount: message.activeCount,
        runningCount: message.runningCount,
        waitingCount: message.waitingCount,
      })
      return
    }
    pending.resolve({
      ok: false,
      reason:
        typeof message.reason === 'string' && message.reason ? message.reason : 'active-tasks-check-failed',
    })
  })
  child.once('disconnect', () => failPendingActiveTasks('workbench-ipc-disconnected'))

  const startup = Promise.withResolvers()
  const { promise: ended, resolve: resolveEnded } = Promise.withResolvers()
  let hasEnded = false
  const startupTimer = setTimeout(
    () => startup.reject(new Error('Timed out waiting for the local Harness workbench')),
    STARTUP_TIMEOUT_MS,
  )
  const ready = startup.promise.finally(() => {
    clearTimeout(startupTimer)
    child.off('message', onMessage)
  })

  function onMessage(message) {
    if (message?.type === 'workbench-ready') {
      if (message.url !== url) {
        startup.reject(new Error('The local Harness workbench reported an unexpected address'))
        return
      }
      const cloudFrameOrigin =
        typeof message.cloudFrameOrigin === 'string' ? message.cloudFrameOrigin : undefined
      startup.resolve({ url, cloudFrameOrigin })
    } else if (message?.type === 'workbench-failed' && typeof message.message === 'string') {
      const error = new Error(message.message)
      if (typeof message.code === 'string' && message.code.length > 0) error.code = message.code
      startup.reject(error)
    }
  }

  function onEnd(code, signal) {
    if (hasEnded) return
    hasEnded = true
    failPendingActiveTasks('workbench-exited')
    startup.reject(
      new Error(`The local Harness runtime exited before startup (${code ?? signal ?? 'unknown'})`),
    )
    resolveEnded({ code, signal })
  }

  child.on('message', onMessage)
  // Disconnecting IPC from the parent can leave 'close' undelivered after 'exit'.
  child.once('exit', onEnd)
  child.once('close', onEnd)
  child.on('error', () => {
    startup.reject(new Error('Could not start the local Harness runtime'))
    // Only a failed spawn has no child to wait for. IPC and kill errors can leave it alive.
    if (child.pid === undefined) onEnd(child.exitCode, child.signalCode)
  })

  let stopping
  function stop() {
    if (stopping) return stopping
    // Callers awaiting shutdown first can still observe the rejection from ready later.
    void ready.catch(() => {})
    startup.reject(new Error('The local Harness workbench startup was cancelled'))
    if (hasEnded) {
      stopping = Promise.resolve()
      return stopping
    }

    const stopped = Promise.withResolvers()
    stopping = stopped.promise
    let forcedTimeout
    const gracePeriod = setTimeout(() => {
      forcedTimeout = setTimeout(stopped.resolve, 1_000)
      child.kill('SIGKILL')
    }, SHUTDOWN_TIMEOUT_MS)
    void ended.then(() => {
      clearTimeout(gracePeriod)
      clearTimeout(forcedTimeout)
      stopped.resolve()
    })
    if (child.connected) child.disconnect()
    return stopping
  }

  function checkActiveTasks(timeoutMs = ACTIVE_TASKS_IPC_TIMEOUT_MS) {
    if (!child.connected) {
      return Promise.resolve({ ok: false, reason: 'workbench-ipc-disconnected' })
    }
    const requestId = randomUUID()
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingActiveTasks.delete(requestId)
        resolve({ ok: false, reason: 'active-tasks-ipc-timeout' })
      }, timeoutMs)
      timer.unref?.()
      pendingActiveTasks.set(requestId, { resolve, timer })
      try {
        child.send({ type: 'check-active-tasks', requestId }, (error) => {
          if (!error) return
          const pending = pendingActiveTasks.get(requestId)
          if (!pending) return
          pendingActiveTasks.delete(requestId)
          clearTimeout(pending.timer)
          resolve({ ok: false, reason: error.message || 'active-tasks-ipc-send-failed' })
        })
      } catch (error) {
        pendingActiveTasks.delete(requestId)
        clearTimeout(timer)
        resolve({
          ok: false,
          reason: error instanceof Error && error.message ? error.message : 'active-tasks-ipc-send-failed',
        })
      }
    })
  }

  return { ready, ended, stop, checkActiveTasks }
}
