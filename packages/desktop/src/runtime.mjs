import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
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
  return {
    entry: join(runtime, 'agnes.mjs'),
    icon: join(runtime, 'web', 'favicon.png'),
    node: packaged
      ? join(resourcesPath, 'node', process.platform === 'win32' ? 'node.exe' : 'node') // guards-allow-platform: bundled Node executable name.
      : env.AGH_DESKTOP_NODE,
    home: join(userData, 'harness'),
    workspace: join(userData, 'workspace'),
    portFile: join(userData, 'workbench-port'),
  }
}

function runtimeKey(paths) {
  const entry = realpathSync(paths.entry)
  const node = realpathSync(paths.node)
  const manifestPath = join(dirname(entry), 'desktop-runtime.json')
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
  // Windows resolves environment names case-insensitively, even if the inherited spelling differs.
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !MANAGED_ENV.has(name.toUpperCase())),
  )
  const env = {
    ...inherited,
    AGH_DESKTOP_CHILD: '1',
    AGH_DESKTOP_RUNTIME_KEY: runtimeKey(paths),
    AGH_HOME: paths.home,
    AGNES_LOCALE: process.env.AGNES_LOCALE ?? locale,
  }

  const child = spawn(paths.node, [paths.entry, ...args], {
    cwd: paths.workspace,
    env,
    shell: false,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  })
  if (process.platform === 'darwin') serveCompanionAttestations(child) // guards-allow-platform: macOS signed peer.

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
      startup.reject(new Error(message.message))
    }
  }

  function onEnd(code, signal) {
    if (hasEnded) return
    hasEnded = true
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

  return { ready, ended, stop }
}
