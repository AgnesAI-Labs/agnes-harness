import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, open, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { arch, homedir, platform, release } from 'node:os' // guards-allow-platform: native browser payload selection
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { installed, linuxCacheDirectory } from './cache.mjs'
import { failure, isBrowserRefusal } from './policy.mjs'

const VERSION = '1.63.0'
const packaged = new URL('../dist/runtime/playwright/package.json', import.meta.url)
const require = createRequire(existsSync(packaged) ? packaged : new URL('../package.json', import.meta.url))
const packagedLock = new URL('../dist/runtime/owner-lock.mjs', import.meta.url)
let engine
function load() {
  if (!engine) {
    const root = dirname(require.resolve('playwright-core/package.json'))
    const metadata = require(join(root, 'package.json'))
    if (metadata.version !== VERSION) throw failure('VERSION_MISMATCH', 'Browser engine version mismatch.')
    const chromium = require(join(root, 'index.js')).chromium
    const bundle = require(join(root, 'lib/coreBundle.js'))
    engine = { chromium, extractZip: bundle.utils.extractZip }
  }
  return engine
}
function owned(parent, target) {
  const part = relative(resolve(parent), resolve(target))
  if (!part || part === '..' || part.startsWith('..' + sep) || isAbsolute(part))
    throw failure('CACHE_PATH', 'Browser cache path escaped its owner.')
  return target
}
export function browserHostKey(os = platform(), cpu = arch(), kernel = release()) {
  // The pinned Chrome 153 needs macOS 13 (Darwin 22) on both Mac architectures.
  if (os === 'darwin' && Number.parseInt(kernel, 10) < 22)
    throw failure('UNSUPPORTED_MACOS', 'Built-in browser requires macOS 13 Ventura or later.')
  return `${os}-${cpu}`
}
export function requireBrowserSandboxUser(os = platform(), uid = process.getuid?.()) {
  if (os === 'linux' && uid === 0)
    throw failure('LAUNCH_FAILED', 'Sandboxed Chromium requires an unprivileged Linux user.')
}
async function artifact(cacheRoot) {
  const key = browserHostKey()
  const values = JSON.parse(await readFile(new URL('./browser-artifacts.json', import.meta.url), 'utf8'))
  const value = values[key]
  if (!value || !/^[a-f0-9]{64}$/.test(value.sha256))
    throw failure('UNSUPPORTED_PLATFORM', 'This platform has no reviewed browser runtime.')
  const os = platform()
  const xdgCache = process.env.XDG_CACHE_HOME
  const location =
    cacheRoot ??
    (os === 'win32'
      ? join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Agnes', 'browser')
      : os === 'linux'
        ? join(xdgCache && isAbsolute(xdgCache) ? xdgCache : join(homedir(), '.cache'), 'Agnes', 'browser')
        : join(homedir(), 'Library', 'Caches', 'Agnes', 'browser'))
  const base = os === 'linux' ? resolve(location) : location
  const cache = owned(base, join(base, value.revision + '-' + key))
  return {
    ...value,
    relativeExecutable: value.executable,
    os,
    base,
    cache,
    executable: owned(cache, join(cache, value.executable)),
  }
}
/** Fixed payloads are downloaded in process: no global Node or SEA-as-Node child is required. */
export function createLauncher({ cacheRoot, fetchArchive = fetch } = {}) {
  let installing, controller, retryFor
  const launcher = {
    async check(runtime, { forLaunch = false } = {}) {
      if (!runtime.enabled) return
      try {
        if (forLaunch) requireBrowserSandboxUser()
        runtime.state = (await installed(await artifact(cacheRoot))) ? 'ready' : 'stopped'
        runtime.error = undefined
        runtime.errorCode = undefined
      } catch (error) {
        runtime.state = 'failed'
        runtime.error = String(error.message).slice(0, 500)
        runtime.errorCode = isBrowserRefusal(error) ? error.code : undefined
      }
    },
    prepare(runtime) {
      if (installing) {
        if (controller?.signal.aborted) retryFor = runtime
        return
      }
      const epoch = runtime.epoch
      controller = new AbortController()
      const signal = controller.signal
      runtime.state = 'preparing'
      runtime.error = undefined
      runtime.errorCode = undefined
      runtime.notify()
      installing = (async () => {
        const info = await artifact(cacheRoot)
        if (!(await installed(info))) {
          // Missing installer dependencies fail this managed service, not plugin/worker admission.
          const {
            acquireOwnerFileLock,
            pidExists,
            readLockOwner,
            releaseOwnerFileLock,
            takeOverOwnerFileLock,
          } = await import(
            existsSync(packagedLock)
              ? packagedLock.href
              : pathToFileURL(require.resolve('@agnes/system-node/owner-lock')).href
          )
          if (info.os === 'linux') await linuxCacheDirectory(info.base, true)
          else await mkdir(info.base, { recursive: true })
          const lock = owned(info.base, info.cache + '.lock')
          const owner = { pid: process.pid, token: randomUUID() }
          while (!acquireOwnerFileLock(lock, owner)) {
            const held = readLockOwner(lock)
            if (held && !pidExists(held.pid)) {
              takeOverOwnerFileLock(lock, held.token)
              continue
            }
            throw failure(
              'INSTALL_BUSY',
              held
                ? `Browser install lock ${lock} is held by process ${held.pid} (live or unknown). Retry after installation finishes; remove this lock manually only after confirming no installer is running.`
                : `Browser install lock ${lock} has no readable owner (possibly an old directory lock). Confirm no installer is running, then remove this lock manually and retry.`,
            )
          }
          let staging
          try {
            if (!(await installed(info))) {
              staging = owned(info.base, await mkdtemp(info.cache + '.tmp-'))
              const zip = owned(staging, join(staging, 'browser.zip'))
              const download = await fetchArchive(info.url, {
                signal: AbortSignal.any([signal, AbortSignal.timeout(300_000)]),
              })
              if (!download.ok || !download.body)
                throw failure('DOWNLOAD_FAILED', 'Browser download failed: ' + download.status)
              const output = await open(zip, 'wx')
              const hash = createHash('sha256')
              let bytes = 0
              try {
                for await (const chunk of download.body) {
                  signal.throwIfAborted()
                  bytes += chunk.length
                  if (bytes > info.size)
                    throw failure('INTEGRITY', 'Browser archive exceeded its reviewed size.')
                  hash.update(chunk)
                  await output.write(chunk)
                }
              } finally {
                await output.close()
              }
              if (bytes !== info.size || hash.digest('hex') !== info.sha256)
                throw failure('INTEGRITY', 'Browser archive checksum did not match the reviewed manifest.')
              signal.throwIfAborted()
              const unpacked = owned(staging, join(staging, 'unpacked'))
              await mkdir(unpacked, { mode: info.os === 'linux' ? 0o700 : 0o777 })
              await load().extractZip(zip, { dir: unpacked })
              signal.throwIfAborted()
              const executable = owned(unpacked, join(unpacked, info.relativeExecutable))
              owned(await realpath(unpacked), await realpath(executable))
              await chmod(executable, 0o755)
              await writeFile(
                join(unpacked, 'agnes-install.json'),
                JSON.stringify({ sha256: info.sha256, revision: info.revision }),
                { mode: info.os === 'linux' ? 0o600 : 0o666 },
              )
              await installed({ ...info, base: staging, cache: unpacked, executable })
              // An existing cache is not overwritten or deleted underneath another profile.
              if (!(await installed(info))) {
                signal.throwIfAborted()
                await rename(unpacked, info.cache)
              }
            }
          } finally {
            try {
              if (staging) await rm(owned(info.base, staging), { recursive: true, force: true })
            } finally {
              releaseOwnerFileLock(lock, owner.token)
            }
          }
        }
        runtime.guard(epoch)
        runtime.state = 'ready'
        runtime.error = undefined
        runtime.notify()
      })()
        .catch((error) => {
          if (runtime.enabled && epoch === runtime.epoch) {
            runtime.state = 'failed'
            runtime.error =
              error.code === 'INSTALL_BUSY' ? error.message : String(error.message).slice(0, 500)
            runtime.errorCode = isBrowserRefusal(error) ? error.code : undefined
            runtime.notify()
          }
        })
        .finally(() => {
          installing = undefined
          const next = retryFor
          retryFor = undefined
          if (next?.enabled && !next.closed) launcher.prepare(next)
        })
    },
    async launch() {
      requireBrowserSandboxUser()
      const info = await artifact(cacheRoot)
      if (!(await installed(info)))
        throw failure(
          'PREPARING',
          'The browser plugin is preparing its runtime. Wait for the browser panel to become ready.',
        )
      const env = {}
      for (const name of [
        'SystemRoot',
        'WINDIR',
        'TEMP',
        'TMP',
        'USERPROFILE',
        'LOCALAPPDATA',
        'HOME',
        'TMPDIR',
        'PATH',
        'LANG',
      ])
        if (process.env[name]) env[name] = process.env[name]
      return load().chromium.launch({
        executablePath: info.executable,
        headless: true,
        chromiumSandbox: true,
        // Headless screencasts use the native display density, not only context emulation.
        // Sound is played by the workbench. Use Chromium's internal output
        // clock instead of requiring a working backend speaker/driver. Unlike
        // AudioContext.sinkId, this also covers ordinary HTTP documents.
        args: [
          '--force-device-scale-factor=2',
          '--disable-audio-output',
          // In pinned Chromium, Windows shared-mode parameter discovery can
          // block before the fake output stream is selected. Use its fixed
          // 48 kHz/256-frame parameter path instead. Keep this paired with
          // disable-audio-output: no exclusive hardware stream is opened.
          ...(platform() === 'win32' ? ['--enable-exclusive-audio'] : []),
        ],
        env,
        timeout: 30_000,
        handleSIGINT: false,
        handleSIGTERM: false,
        handleSIGHUP: false,
      })
    },
    cancel() {
      retryFor = undefined
      controller?.abort()
      return installing
    },
  }
  return launcher
}
