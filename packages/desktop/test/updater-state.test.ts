import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readDesktopRuntimeInfo } from '../src/runtime.mjs'
import { createUpdaterController } from '../src/updater/controller.mjs'
import { launchWindowsInstaller, WINDOWS_INSTALLER_ARGS } from '../src/updater/installer-win.mjs'
import { DEFAULT_KEY_ID } from '../src/updater/keys.mjs'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    if (fn) await fn()
  }
})

async function createTempUserData() {
  const dir = await mkdtemp(join(tmpdir(), 'agh-desktop-updater-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function startFeedServer({
  version = '0.1.2',
  platformKey = 'darwin-arm64',
  filename = 'Agnes-Harness-macos-arm64.dmg',
  format = 'dmg',
  assetBytes = Buffer.from('agnes-desktop-installer-payload-bytes'.repeat(256)),
  serveCorruptAsset = false,
  slowAssetDelayMs = 0,
}: {
  version?: string
  platformKey?: string
  filename?: string
  format?: 'dmg' | 'inno-setup'
  assetBytes?: Buffer
  serveCorruptAsset?: boolean
  slowAssetDelayMs?: number
} = {}) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const sha256 = createHash('sha256').update(assetBytes).digest('hex')
  let corrupt = serveCorruptAsset
  let delayMs = slowAssetDelayMs

  const server = createServer((req, res) => {
    const address = server.address()
    const port = typeof address === 'object' && address ? address.port : 0
    const origin = `http://127.0.0.1:${port}`
    if (req.url === '/desktop-update.json') {
      const payload = JSON.stringify({
        schemaVersion: 1,
        channel: 'latest',
        version,
        tag: `desktop-v${version}`,
        commit: 'd'.repeat(40),
        publishedAt: '2026-12-24T12:00:00.000Z',
        minSupportedVersion: '0.1.1',
        releaseUrl: `${origin}/releases/desktop-v${version}`,
        notes: {
          en: ['Auto-update flow works end to end'],
          'zh-CN': ['自动更新流程端到端可用'],
        },
        assets: {
          [platformKey]: {
            filename,
            url: `${origin}/assets/${filename}`,
            sha256,
            size: assetBytes.length,
            format,
          },
        },
      })
      const signature = sign(null, Buffer.from(payload, 'utf8'), privateKey).toString('base64')
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ schemaVersion: 1, keyId: DEFAULT_KEY_ID, payload, signature }))
      return
    }
    if (req.url === `/assets/${filename}`) {
      const firstByte = assetBytes[0] ?? 0
      const body = corrupt ? Buffer.from([firstByte ^ 0xff, ...assetBytes.subarray(1)]) : assetBytes
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(body.length),
      })
      if (delayMs > 0) {
        const half = Math.floor(body.length / 2)
        res.write(body.subarray(0, half))
        const timer = setTimeout(() => {
          if (!res.destroyed) res.end(body.subarray(half))
        }, delayMs)
        res.on('close', () => clearTimeout(timer))
        return
      }
      res.end(body)
      return
    }
    res.writeHead(404)
    res.end()
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
      }),
  )
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Expected TCP port')
  const origin = `http://127.0.0.1:${address.port}`
  return {
    origin,
    feedUrl: `${origin}/desktop-update.json`,
    publicPem,
    sha256,
    assetBytes,
    setCorrupt(value: boolean) {
      corrupt = value
    },
    setDelay(value: number) {
      delayMs = value
    },
  }
}

describe('desktop updater controller state machine', () => {
  it('checks, auto-downloads, blocks while busy (Option A), then installs when idle', async () => {
    const userData = await createTempUserData()
    const feed = await startFeedServer()
    const observedKinds: string[] = []
    let activeResult:
      | { ok: true; activeCount: number; runningCount: number; waitingCount: number }
      | { ok: false; reason: string } = {
      ok: true,
      activeCount: 2,
      runningCount: 1,
      waitingCount: 1,
    }
    const stopWorkbenchAndDaemon = vi.fn(async () => ({ ok: true as const }))
    const stageMacApp = vi.fn(async () => ({
      stageDir: join(userData, 'stage'),
      stagedAppPath: join(userData, 'stage', 'Agnes Harness.app'),
      backupAppPath: join(userData, '.Agnes Harness.app.bak.1'),
    }))
    const launchMacSwap = vi.fn(async () => ({ scriptPath: '/tmp/swap.sh', child: {} }))
    const quitApp = vi.fn()

    const controller = createUpdaterController({
      runtimeInfo: { version: '0.1.1', commit: 'a'.repeat(40), platform: 'darwin', arch: 'arm64' },
      userData,
      env: {
        AGH_DESKTOP_UPDATE_FEED_URL: feed.feedUrl,
        AGH_DESKTOP_UPDATE_PUBLIC_KEY: feed.publicPem,
      },
      scheduleTimers: false,
      checkActiveTasks: async () => activeResult,
      checkDaemonStatus: async () => ({ ok: true, running: true }),
      stopWorkbenchAndDaemon,
      quitApp,
      openPath: vi.fn(async () => undefined),
      openExternal: vi.fn(),
      macAppBundlePath: () => '/Applications/Agnes Harness.app',
      inspectMacTarget: async () => ({ writable: true, targetAppPath: '/Applications/Agnes Harness.app' }),
      stageMacApp,
      launchMacSwap,
    })
    controller.subscribe((snap) => observedKinds.push(snap.state.kind))

    await controller.start()
    const readySnap = await controller.checkForUpdates()
    expect(readySnap.state).toMatchObject({
      kind: 'ready',
      targetVersion: '0.1.2',
      sha256: feed.sha256,
      size: feed.assetBytes.length,
    })

    const blockedSnap = await controller.installAndRestart()
    expect(blockedSnap.state).toMatchObject({
      kind: 'blocked-busy',
      targetVersion: '0.1.2',
      activeCount: 2,
      runningCount: 1,
      waitingCount: 1,
    })
    expect(stopWorkbenchAndDaemon).not.toHaveBeenCalled()
    expect(launchMacSwap).not.toHaveBeenCalled()
    expect(quitApp).not.toHaveBeenCalled()

    activeResult = { ok: true, activeCount: 0, runningCount: 0, waitingCount: 0 }
    const installingSnap = await controller.installAndRestart()
    expect(installingSnap.state).toMatchObject({ kind: 'installing', targetVersion: '0.1.2' })
    expect(stageMacApp).toHaveBeenCalledOnce()
    expect(stopWorkbenchAndDaemon).toHaveBeenCalledOnce()
    expect(launchMacSwap).toHaveBeenCalledOnce()
    expect(quitApp).toHaveBeenCalledOnce()
    expect(observedKinds).toContain('checking')
    expect(observedKinds).toContain('downloading')
    expect(observedKinds).toContain('ready')
    expect(observedKinds).toContain('checking-busy')
    expect(observedKinds).toContain('blocked-busy')
    expect(observedKinds).toContain('installing')
    controller.dispose()
  })

  it('cancels an active download cleanly and removes .part staging files', async () => {
    const userData = await createTempUserData()
    const feed = await startFeedServer({ slowAssetDelayMs: 500 })

    const controller = createUpdaterController({
      runtimeInfo: { version: '0.1.1', commit: null, platform: 'darwin', arch: 'arm64' },
      userData,
      env: {
        AGH_DESKTOP_UPDATE_FEED_URL: feed.feedUrl,
        AGH_DESKTOP_UPDATE_PUBLIC_KEY: feed.publicPem,
      },
      scheduleTimers: false,
      checkActiveTasks: async () => ({ ok: true, activeCount: 0, runningCount: 0, waitingCount: 0 }),
      checkDaemonStatus: async () => ({ ok: true, running: false }),
      stopWorkbenchAndDaemon: async () => ({ ok: true }),
      quitApp: vi.fn(),
    })

    const downloadingSeen = new Promise<void>((resolve) => {
      controller.subscribe((snap) => {
        if (snap.state.kind === 'downloading') resolve()
      })
    })
    const checkPromise = controller.checkForUpdates()
    await downloadingSeen
    const cancelledSnap = await controller.cancelDownload()
    await checkPromise

    expect(cancelledSnap.state.kind).toBe('idle')
    const stagingDir = join(userData, 'updates', 'staging')
    const remaining = existsSync(stagingDir) ? await readdir(stagingDir) : []
    expect(remaining).toEqual([])
    controller.dispose()
  })

  it('rejects a tampered installer and recovers on retry', async () => {
    const userData = await createTempUserData()
    const feed = await startFeedServer({ serveCorruptAsset: true })

    const controller = createUpdaterController({
      runtimeInfo: { version: '0.1.1', commit: null, platform: 'darwin', arch: 'arm64' },
      userData,
      env: {
        AGH_DESKTOP_UPDATE_FEED_URL: feed.feedUrl,
        AGH_DESKTOP_UPDATE_PUBLIC_KEY: feed.publicPem,
      },
      scheduleTimers: false,
      checkActiveTasks: async () => ({ ok: true, activeCount: 0, runningCount: 0, waitingCount: 0 }),
      checkDaemonStatus: async () => ({ ok: true, running: false }),
      stopWorkbenchAndDaemon: async () => ({ ok: true }),
      quitApp: vi.fn(),
    })

    const failed = await controller.checkForUpdates()
    expect(failed.state).toMatchObject({ kind: 'error', code: 'sha256-mismatch', retryable: true })

    feed.setCorrupt(false)
    const retried = await controller.checkForUpdates()
    expect(retried.state).toMatchObject({ kind: 'ready', targetVersion: '0.1.2' })
    controller.dispose()
  })

  it('fails closed when daemon status is unknown or daemon stop times out', async () => {
    const userData = await createTempUserData()
    const feed = await startFeedServer({
      platformKey: 'win32-x64',
      filename: 'Agnes-Harness-windows-x64-setup.exe',
      format: 'inno-setup',
    })
    let daemonStatus: { ok: true; running: boolean } | { ok: false; reason: string } = {
      ok: true,
      running: true,
    }
    const stopWorkbenchAndDaemon = vi.fn(async () => ({
      ok: false as const,
      reason: 'daemon-stop-timeout',
    }))
    const launchWinInstaller = vi.fn()
    const quitApp = vi.fn()

    const controller = createUpdaterController({
      runtimeInfo: { version: '0.1.1', commit: null, platform: 'win32', arch: 'x64' },
      userData,
      env: {
        AGH_DESKTOP_UPDATE_FEED_URL: feed.feedUrl,
        AGH_DESKTOP_UPDATE_PUBLIC_KEY: feed.publicPem,
      },
      scheduleTimers: false,
      checkActiveTasks: async () => ({ ok: false, reason: 'ipc-unavailable' }),
      checkDaemonStatus: async () => daemonStatus,
      stopWorkbenchAndDaemon,
      launchWinInstaller,
      quitApp,
    })

    await controller.checkForUpdates()

    const blocked = await controller.installAndRestart()
    expect(blocked.state).toMatchObject({ kind: 'blocked-busy', reason: 'ipc-unavailable' })
    expect(stopWorkbenchAndDaemon).not.toHaveBeenCalled()

    daemonStatus = { ok: true, running: false }
    const stopFailed = await controller.installAndRestart()
    expect(stopFailed.state).toMatchObject({
      kind: 'error',
      code: 'daemon-stop-failed',
      message: 'daemon-stop-timeout',
      retryable: true,
    })
    expect(launchWinInstaller).not.toHaveBeenCalled()
    expect(quitApp).not.toHaveBeenCalled()
    controller.dispose()
  })

  it('cleans stale staging/verified dirs on startup and restores verified newer cache', async () => {
    const userData = await createTempUserData()
    const stagingDir = join(userData, 'updates', 'staging')
    const staleDir = join(userData, 'updates', 'verified', '0.1.1')
    const corruptNewerDir = join(userData, 'updates', 'verified', '0.1.3')
    const validNewerDir = join(userData, 'updates', 'verified', '0.1.2')
    await mkdir(stagingDir, { recursive: true })
    await mkdir(staleDir, { recursive: true })
    await mkdir(corruptNewerDir, { recursive: true })
    await mkdir(validNewerDir, { recursive: true })

    await writeFile(join(stagingDir, 'leftover.part'), 'partial')
    await writeFile(join(staleDir, 'old.dmg'), 'old')
    await writeFile(join(corruptNewerDir, 'bad.dmg'), 'corrupt')
    await writeFile(
      join(corruptNewerDir, 'metadata.json'),
      JSON.stringify({
        version: '0.1.3',
        filename: 'bad.dmg',
        sha256: 'f'.repeat(64),
        size: 7,
        releaseUrl: 'https://github.com/AgnesAI-Labs/agnes-harness/releases/tag/desktop-v0.1.3',
        notes: { en: [], 'zh-CN': [] },
      }),
    )

    const bytes = Buffer.from('verified-installer-0.1.2')
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    await writeFile(join(validNewerDir, 'Agnes-Harness-macos-arm64.dmg'), bytes)
    await writeFile(
      join(validNewerDir, 'metadata.json'),
      JSON.stringify({
        version: '0.1.2',
        filename: 'Agnes-Harness-macos-arm64.dmg',
        sha256,
        size: bytes.length,
        releaseUrl: 'https://github.com/AgnesAI-Labs/agnes-harness/releases/tag/desktop-v0.1.2',
        notes: { en: ['Restored from cache'], 'zh-CN': ['已从缓存恢复'] },
      }),
    )

    const controller = createUpdaterController({
      runtimeInfo: { version: '0.1.1', commit: null, platform: 'darwin', arch: 'arm64' },
      userData,
      env: {},
      scheduleTimers: false,
      checkActiveTasks: async () => ({ ok: true, activeCount: 0, runningCount: 0, waitingCount: 0 }),
      stopWorkbenchAndDaemon: async () => ({ ok: true }),
      quitApp: vi.fn(),
    })

    await controller.start()
    expect(existsSync(stagingDir)).toBe(false)
    expect(existsSync(staleDir)).toBe(false)
    expect(existsSync(corruptNewerDir)).toBe(false)
    expect(controller.getState().state).toMatchObject({
      kind: 'ready',
      targetVersion: '0.1.2',
      sha256,
      size: bytes.length,
    })
    controller.dispose()
  })

  it('spawns Windows Inno Setup installer detached with expected silent flags', () => {
    const unref = vi.fn()
    const spawnImpl = vi.fn(() => ({ unref }))
    launchWindowsInstaller('C:\\Users\\demo\\AppData\\Agnes-Harness-windows-x64-setup.exe', {
      spawnImpl,
    })
    expect(spawnImpl).toHaveBeenCalledWith(
      'C:\\Users\\demo\\AppData\\Agnes-Harness-windows-x64-setup.exe',
      [...WINDOWS_INSTALLER_ARGS],
      { detached: true, stdio: 'ignore', shell: false, windowsHide: true },
    )
    expect(unref).toHaveBeenCalledOnce()
    expect(() => launchWindowsInstaller('relative.exe', { spawnImpl })).toThrow()
  })

  it('opens the verified DMG in manual-required mode on read-only macOS targets without stopping daemon', async () => {
    const userData = await createTempUserData()
    const feed = await startFeedServer()
    const stopWorkbenchAndDaemon = vi.fn(async () => ({ ok: true as const }))
    const openPath = vi.fn(async () => undefined)
    const quitApp = vi.fn()

    const controller = createUpdaterController({
      runtimeInfo: { version: '0.1.1', commit: null, platform: 'darwin', arch: 'arm64' },
      userData,
      env: {
        AGH_DESKTOP_UPDATE_FEED_URL: feed.feedUrl,
        AGH_DESKTOP_UPDATE_PUBLIC_KEY: feed.publicPem,
      },
      scheduleTimers: false,
      checkActiveTasks: async () => ({ ok: true, activeCount: 0, runningCount: 0, waitingCount: 0 }),
      stopWorkbenchAndDaemon,
      openPath,
      quitApp,
      macAppBundlePath: () => '/Volumes/Agnes Harness/Agnes Harness.app',
    })

    const ready = await controller.checkForUpdates()
    expect(ready.state.kind).toBe('ready')
    const manual = await controller.installAndRestart()
    expect(manual.state).toMatchObject({
      kind: 'manual-required',
      targetVersion: '0.1.2',
      reason: 'read-only-volume',
    })
    expect(openPath).toHaveBeenCalledOnce()
    expect(stopWorkbenchAndDaemon).not.toHaveBeenCalled()
    expect(quitApp).not.toHaveBeenCalled()
    controller.dispose()
  })

  it('prevents an in-flight background check from clobbering installAndRestart and recovers workbench on post-stop launch failure', async () => {
    const userData = await createTempUserData()
    const feed = await startFeedServer()
    let releaseManifestFetch: (() => void) | undefined
    let markManifestFetchEntered: (() => void) | undefined
    const manifestFetchEntered = new Promise<void>((resolve) => {
      markManifestFetchEntered = resolve
    })
    let manifestGateActive = false
    const gatedFetch: typeof fetch = async (input, init) => {
      if (manifestGateActive && String(input).includes('desktop-update.json')) {
        markManifestFetchEntered?.()
        await new Promise<void>((resolve) => {
          releaseManifestFetch = resolve
        })
      }
      return fetch(input, init)
    }

    const recoverWorkbench = vi.fn(async () => undefined)
    const launchMacSwap = vi.fn(async () => {
      throw new Error('simulated swap launch failure')
    })
    const stageMacApp = vi.fn(async () => ({
      stageDir: join(userData, 'mac-stage-fail'),
      stagedAppPath: join(userData, 'mac-stage-fail', 'Agnes Harness.app'),
      backupAppPath: join(userData, '.Agnes Harness.app.bak.1'),
    }))

    const controller = createUpdaterController({
      runtimeInfo: { version: '0.1.1', commit: null, platform: 'darwin', arch: 'arm64' },
      userData,
      env: {
        AGH_DESKTOP_UPDATE_FEED_URL: feed.feedUrl,
        AGH_DESKTOP_UPDATE_PUBLIC_KEY: feed.publicPem,
      },
      fetchImpl: gatedFetch,
      scheduleTimers: false,
      checkActiveTasks: async () => ({ ok: true, activeCount: 0, runningCount: 0, waitingCount: 0 }),
      stopWorkbenchAndDaemon: async () => ({ ok: true }),
      recoverWorkbench,
      quitApp: vi.fn(),
      macAppBundlePath: () => '/Applications/Agnes Harness.app',
      inspectMacTarget: async (targetAppPath: string) => ({ writable: true, targetAppPath }),
      stageMacApp,
      launchMacSwap,
    })

    const ready = await controller.checkForUpdates()
    expect(ready.state.kind).toBe('ready')

    manifestGateActive = true
    const bgCheck = controller.checkForUpdates({ background: true })
    await manifestFetchEntered
    const installPromise = controller.installAndRestart()
    releaseManifestFetch?.()
    const [installSnap] = await Promise.all([installPromise, bgCheck])

    expect(recoverWorkbench).toHaveBeenCalledOnce()
    expect(installSnap.state).toMatchObject({
      kind: 'error',
      code: 'install-failed',
      retryable: true,
    })
    controller.dispose()
  })

  it('reads version and commit metadata from desktop-runtime.json', async () => {
    const dir = await createTempUserData()
    const entry = join(dir, 'agnes.mjs')
    const commit = '0123456789abcdef0123456789abcdef01234567'
    const runtimeId = 'f'.repeat(64)
    await writeFile(entry, '// entry\n')
    await writeFile(
      join(dir, 'desktop-runtime.json'),
      JSON.stringify({
        version: '0.1.1',
        commit,
        nodeVersion: 'v24.20.0',
        platform: 'darwin',
        arch: 'arm64',
        runtimeId,
      }),
    )
    expect(readDesktopRuntimeInfo({ entry })).toEqual({
      version: '0.1.1',
      commit,
      platform: 'darwin',
      arch: 'arm64',
      runtimeId,
    })
  })
})
