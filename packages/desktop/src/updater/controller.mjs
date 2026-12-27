import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { downloadVerifiedAsset, verifyFileIntegrity } from './downloader.mjs'
import { inspectMacInstallTarget, launchMacSwapHelper, stageMacAppFromDmg } from './installer-macos.mjs'
import { launchWindowsInstaller } from './installer-win.mjs'
import { resolveUpdateConfig } from './keys.mjs'
import { fetchManifest } from './manifest.mjs'
import { compareSemver, isNewerVersion, isStrictSemver } from './semver.mjs'
import { createInitialUpdaterSnapshot, reduceUpdaterSnapshot } from './state.mjs'

export const INITIAL_CHECK_DELAY_MS = 15_000
export const PERIODIC_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000
const FALLBACK_RELEASES_URL = 'https://github.com/AgnesAI-Labs/agnes-harness/releases'
const METADATA_FILENAME = 'metadata.json'
const SAFE_CACHE_FILENAME = /^[A-Za-z0-9._-]+$/u

function isSafeReleaseUrl(value) {
  if (typeof value !== 'string' || value.length === 0) return false
  try {
    const parsed = new URL(value)
    return (
      (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
      parsed.username === '' &&
      parsed.password === ''
    )
  } catch {
    return false
  }
}

function normalizeNotes(notes) {
  if (!notes || typeof notes !== 'object') return { en: [], 'zh-CN': [] }
  const en = Array.isArray(notes.en) ? notes.en.filter((item) => typeof item === 'string') : []
  const zhCn = Array.isArray(notes['zh-CN']) ? notes['zh-CN'].filter((item) => typeof item === 'string') : []
  return { en, 'zh-CN': zhCn }
}

export function createUpdaterController({
  runtimeInfo,
  userData,
  env = process.env,
  checkActiveTasks,
  checkDaemonStatus,
  stopWorkbenchAndDaemon,
  recoverWorkbench,
  quitApp,
  openPath,
  openExternal,
  macAppBundlePath = () => null,
  fetchImpl = fetch,
  downloadAsset = downloadVerifiedAsset,
  verifyFile = verifyFileIntegrity,
  inspectMacTarget = inspectMacInstallTarget,
  stageMacApp = stageMacAppFromDmg,
  launchMacSwap = launchMacSwapHelper,
  launchWinInstaller = launchWindowsInstaller,
  now = () => new Date().toISOString(),
  initialCheckDelayMs = INITIAL_CHECK_DELAY_MS,
  periodicCheckIntervalMs = PERIODIC_CHECK_INTERVAL_MS,
  scheduleTimers = true,
}) {
  const updatesRoot = join(userData, 'updates')
  const stagingDir = join(updatesRoot, 'staging')
  const verifiedRoot = join(updatesRoot, 'verified')

  let snapshot = createInitialUpdaterSnapshot({
    currentVersion: runtimeInfo.version,
    currentCommit: runtimeInfo.commit ?? null,
    platform: runtimeInfo.platform,
    arch: runtimeInfo.arch,
  })
  let readyArtifact = null
  let disposed = false
  let startupPromise = null
  let activeCheckPromise = null
  let activeDownloadController = null
  let installing = false
  let checkGeneration = 0
  let initialTimer
  let periodicTimer
  const listeners = new Set()

  const emit = () => {
    for (const listener of listeners) {
      try {
        listener(snapshot)
      } catch {}
    }
  }

  const transition = (event) => {
    snapshot = reduceUpdaterSnapshot(snapshot, event)
    emit()
    return snapshot
  }

  async function writeVerifiedMetadata(versionDir, metadata) {
    await mkdir(versionDir, { recursive: true })
    await writeFile(join(versionDir, METADATA_FILENAME), `${JSON.stringify(metadata, null, 2)}\n`)
  }

  async function removeOtherVerifiedVersions(keepVersion) {
    let entries
    try {
      entries = await readdir(verifiedRoot, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === keepVersion) continue
      await rm(join(verifiedRoot, entry.name), { recursive: true, force: true }).catch(() => undefined)
    }
  }

  async function reconcileStartupCache() {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined)
    let entries
    try {
      entries = await readdir(verifiedRoot, { withFileTypes: true })
    } catch {
      return
    }
    const candidates = []
    for (const entry of entries) {
      const fullDir = join(verifiedRoot, entry.name)
      if (!entry.isDirectory() || !isStrictSemver(entry.name)) {
        await rm(fullDir, { recursive: true, force: true }).catch(() => undefined)
        continue
      }
      if (isStrictSemver(runtimeInfo.version) && compareSemver(entry.name, runtimeInfo.version) <= 0) {
        await rm(fullDir, { recursive: true, force: true }).catch(() => undefined)
        continue
      }
      candidates.push(entry.name)
    }
    candidates.sort((left, right) => compareSemver(right, left))

    let restored = null
    for (const version of candidates) {
      const versionDir = join(verifiedRoot, version)
      if (restored) {
        await rm(versionDir, { recursive: true, force: true }).catch(() => undefined)
        continue
      }
      try {
        const meta = JSON.parse(await readFile(join(versionDir, METADATA_FILENAME), 'utf8'))
        if (
          meta?.version !== version ||
          typeof meta.filename !== 'string' ||
          !SAFE_CACHE_FILENAME.test(meta.filename) ||
          meta.filename === '.' ||
          meta.filename === '..' ||
          typeof meta.sha256 !== 'string' ||
          typeof meta.size !== 'number' ||
          !isSafeReleaseUrl(meta.releaseUrl)
        ) {
          throw new Error('Invalid verified update metadata')
        }
        const assetPath = join(versionDir, meta.filename)
        const verified = await verifyFile(assetPath, meta.size, meta.sha256)
        if (!verified.ok) throw new Error(verified.message)
        restored = {
          version,
          filename: meta.filename,
          assetPath,
          sha256: meta.sha256,
          size: meta.size,
          notes: normalizeNotes(meta.notes),
          releaseUrl: meta.releaseUrl,
        }
      } catch {
        await rm(versionDir, { recursive: true, force: true }).catch(() => undefined)
      }
    }

    if (restored) {
      readyArtifact = restored
      transition({
        type: 'ready',
        targetVersion: restored.version,
        notes: restored.notes,
        releaseUrl: restored.releaseUrl,
        assetPath: restored.assetPath,
        sha256: restored.sha256,
        size: restored.size,
      })
    }
  }

  async function runCheck({ background = false } = {}) {
    await startupPromise
    if (disposed) return snapshot
    if (installing || snapshot.state.kind === 'checking-busy' || snapshot.state.kind === 'installing') {
      return snapshot
    }
    const myGeneration = checkGeneration
    const isStale = () => disposed || installing || myGeneration !== checkGeneration
    const previousReady = readyArtifact
    const checkedAt = now()

    const config = resolveUpdateConfig(env)
    if (!config.ok) {
      if (background && previousReady) return snapshot
      return transition({
        type: 'error',
        checkedAt,
        code: config.code,
        message: config.message,
        retryable: false,
        releaseUrl: FALLBACK_RELEASES_URL,
      })
    }

    if (!isStrictSemver(runtimeInfo.version)) {
      if (background && previousReady) return snapshot
      return transition({
        type: 'error',
        checkedAt,
        code: 'invalid-current-version',
        message: `Current desktop version "${runtimeInfo.version}" is not strict SemVer.`,
        retryable: false,
        releaseUrl: FALLBACK_RELEASES_URL,
      })
    }

    if (!background) {
      transition({ type: 'check-started' })
    }

    const fetched = await fetchManifest({
      feedUrl: config.feedUrl,
      publicKeys: config.publicKeys,
      mode: config.mode,
      loopbackOrigin: config.loopbackOrigin,
      fetchImpl,
    })
    if (isStale()) return snapshot

    if (!fetched.ok) {
      if (background && previousReady) return snapshot
      return transition({
        type: 'error',
        checkedAt,
        code: fetched.code,
        message: fetched.message,
        retryable: fetched.code !== 'signing-key-unconfigured' && fetched.code !== 'invalid-feed-override',
        releaseUrl: FALLBACK_RELEASES_URL,
      })
    }

    const { payload } = fetched
    if (!isNewerVersion(payload.version, runtimeInfo.version)) {
      readyArtifact = null
      return transition({
        type: 'up-to-date',
        checkedAt,
        latestVersion: payload.version,
        releaseUrl: payload.releaseUrl,
      })
    }

    if (compareSemver(runtimeInfo.version, payload.minSupportedVersion) < 0) {
      return transition({
        type: 'error',
        checkedAt,
        code: 'manual-upgrade-required',
        message: `Version ${runtimeInfo.version} requires manual upgrade to ${payload.version}.`,
        retryable: false,
        releaseUrl: payload.releaseUrl,
        targetVersion: payload.version,
      })
    }

    const platformKey = `${runtimeInfo.platform}-${runtimeInfo.arch}`
    const asset = payload.assets[platformKey]
    if (!asset) {
      return transition({
        type: 'error',
        checkedAt,
        code: 'unsupported-platform',
        message: `No installer asset is published for ${platformKey}.`,
        retryable: false,
        releaseUrl: payload.releaseUrl,
        targetVersion: payload.version,
      })
    }

    const versionDir = join(verifiedRoot, payload.version)
    const cachedPath = join(versionDir, asset.filename)
    const alreadyVerified = await verifyFile(cachedPath, asset.size, asset.sha256)
    if (isStale()) return snapshot
    if (alreadyVerified.ok) {
      const artifact = {
        version: payload.version,
        filename: asset.filename,
        assetPath: cachedPath,
        sha256: asset.sha256,
        size: asset.size,
        notes: payload.notes,
        releaseUrl: payload.releaseUrl,
      }
      await writeVerifiedMetadata(versionDir, artifact)
      if (isStale()) return snapshot
      await removeOtherVerifiedVersions(payload.version)
      if (isStale()) return snapshot
      readyArtifact = artifact
      return transition({
        type: 'ready',
        checkedAt,
        targetVersion: artifact.version,
        notes: artifact.notes,
        releaseUrl: artifact.releaseUrl,
        assetPath: artifact.assetPath,
        sha256: artifact.sha256,
        size: artifact.size,
      })
    }

    transition({
      type: 'download-started',
      checkedAt,
      targetVersion: payload.version,
      totalBytes: asset.size,
      notes: payload.notes,
      releaseUrl: payload.releaseUrl,
    })

    const downloadController = new AbortController()
    activeDownloadController = downloadController
    try {
      const result = await downloadAsset({
        url: asset.url,
        expectedSize: asset.size,
        expectedSha256: asset.sha256,
        stagingDir,
        verifiedDir: versionDir,
        filename: asset.filename,
        mode: config.mode,
        loopbackOrigin: config.loopbackOrigin,
        signal: downloadController.signal,
        fetchImpl,
        onProgress: ({ receivedBytes, totalBytes }) => {
          if (isStale() || downloadController.signal.aborted) return
          transition({ type: 'download-progress', receivedBytes, totalBytes })
        },
      })
      if (isStale()) return snapshot
      if (!result.ok) {
        if (result.code === 'aborted') {
          if (previousReady) {
            return transition({
              type: 'ready',
              targetVersion: previousReady.version,
              notes: previousReady.notes,
              releaseUrl: previousReady.releaseUrl,
              assetPath: previousReady.assetPath,
              sha256: previousReady.sha256,
              size: previousReady.size,
            })
          }
          return transition({ type: 'reset-idle' })
        }
        return transition({
          type: 'error',
          checkedAt,
          code: result.code,
          message: result.message,
          retryable: true,
          releaseUrl: payload.releaseUrl,
          targetVersion: payload.version,
        })
      }

      const artifact = {
        version: payload.version,
        filename: asset.filename,
        assetPath: result.assetPath,
        sha256: result.sha256,
        size: result.size,
        notes: payload.notes,
        releaseUrl: payload.releaseUrl,
      }
      await writeVerifiedMetadata(versionDir, artifact)
      if (isStale()) return snapshot
      await removeOtherVerifiedVersions(payload.version)
      if (isStale()) return snapshot
      readyArtifact = artifact
      return transition({
        type: 'ready',
        checkedAt,
        targetVersion: artifact.version,
        notes: artifact.notes,
        releaseUrl: artifact.releaseUrl,
        assetPath: artifact.assetPath,
        sha256: artifact.sha256,
        size: artifact.size,
      })
    } finally {
      if (activeDownloadController === downloadController) {
        activeDownloadController = null
      }
    }
  }

  function checkForUpdates(options = {}) {
    if (activeCheckPromise) return activeCheckPromise
    activeCheckPromise = runCheck(options).finally(() => {
      activeCheckPromise = null
    })
    return activeCheckPromise
  }

  async function cancelDownload() {
    if (activeDownloadController) {
      activeDownloadController.abort()
      await activeCheckPromise?.catch(() => undefined)
    }
    return snapshot
  }

  async function installAndRestart() {
    await startupPromise
    if (disposed || installing || !readyArtifact) return snapshot
    if (snapshot.state.kind !== 'ready' && snapshot.state.kind !== 'blocked-busy') {
      return snapshot
    }
    const artifact = readyArtifact
    installing = true
    checkGeneration += 1
    activeDownloadController?.abort()
    let stagedMac = null
    let stoppedForInstall = false
    try {
      transition({
        type: 'checking-busy',
        targetVersion: artifact.version,
        notes: artifact.notes,
        releaseUrl: artifact.releaseUrl,
      })

      const activity = await checkActiveTasks()
      if (activity.ok) {
        if (activity.activeCount > 0) {
          return transition({
            type: 'blocked-busy',
            targetVersion: artifact.version,
            activeCount: activity.activeCount,
            runningCount: activity.runningCount,
            waitingCount: activity.waitingCount,
            reason: 'active-tasks',
            notes: artifact.notes,
            releaseUrl: artifact.releaseUrl,
          })
        }
      } else {
        const daemon = checkDaemonStatus ? await checkDaemonStatus() : { ok: false, reason: activity.reason }
        if (!(daemon.ok && daemon.running === false)) {
          return transition({
            type: 'blocked-busy',
            targetVersion: artifact.version,
            activeCount: 0,
            runningCount: 0,
            waitingCount: 0,
            reason: activity.reason || 'daemon-status-unknown',
            notes: artifact.notes,
            releaseUrl: artifact.releaseUrl,
          })
        }
      }

      const verified = await verifyFile(artifact.assetPath, artifact.size, artifact.sha256)
      if (!verified.ok) {
        readyArtifact = null
        await rm(join(verifiedRoot, artifact.version), { recursive: true, force: true }).catch(
          () => undefined,
        )
        return transition({
          type: 'error',
          code: 'asset-verification-failed',
          message: verified.message,
          retryable: true,
          releaseUrl: artifact.releaseUrl,
          targetVersion: artifact.version,
        })
      }

      let macTarget = null
      if (runtimeInfo.platform === 'darwin') {
        const inspection = await inspectMacTarget(macAppBundlePath())
        if (!inspection.writable) {
          transition({
            type: 'manual-required',
            targetVersion: artifact.version,
            reason: inspection.reason,
            assetPath: artifact.assetPath,
            notes: artifact.notes,
            releaseUrl: artifact.releaseUrl,
          })
          await openPath?.(artifact.assetPath)
          return snapshot
        }
        macTarget = inspection.targetAppPath
      } else if (runtimeInfo.platform !== 'win32') {
        return transition({
          type: 'error',
          code: 'unsupported-platform',
          message: `Automatic installation is not supported on ${runtimeInfo.platform}.`,
          retryable: false,
          releaseUrl: artifact.releaseUrl,
          targetVersion: artifact.version,
        })
      }

      transition({
        type: 'installing',
        targetVersion: artifact.version,
        notes: artifact.notes,
        releaseUrl: artifact.releaseUrl,
      })

      if (runtimeInfo.platform === 'darwin') {
        stagedMac = await stageMacApp({
          dmgPath: artifact.assetPath,
          expectedVersion: artifact.version,
          targetAppPath: macTarget,
        })
      }

      const stopOutcome = await stopWorkbenchAndDaemon()
      if (!stopOutcome?.ok) {
        if (stagedMac?.stageDir) {
          await rm(stagedMac.stageDir, { recursive: true, force: true }).catch(() => undefined)
          stagedMac = null
        }
        return transition({
          type: 'error',
          code: 'daemon-stop-failed',
          message: stopOutcome?.reason || 'Could not gracefully stop the local daemon.',
          retryable: true,
          releaseUrl: artifact.releaseUrl,
          targetVersion: artifact.version,
        })
      }
      stoppedForInstall = true

      if (runtimeInfo.platform === 'darwin') {
        await launchMacSwap({
          pid: process.pid,
          targetAppPath: macTarget,
          stagedAppPath: stagedMac.stagedAppPath,
          backupAppPath: stagedMac.backupAppPath,
          stageDir: stagedMac.stageDir,
        })
        stagedMac = null
      } else {
        launchWinInstaller(artifact.assetPath)
      }

      quitApp?.()
      return snapshot
    } catch (error) {
      if (stagedMac?.stageDir) {
        await rm(stagedMac.stageDir, { recursive: true, force: true }).catch(() => undefined)
      }
      if (stoppedForInstall) {
        await recoverWorkbench?.()
      }
      return transition({
        type: 'error',
        code: 'install-failed',
        message: error instanceof Error && error.message ? error.message : 'Failed to install update.',
        retryable: true,
        releaseUrl: artifact.releaseUrl,
        targetVersion: artifact.version,
      })
    } finally {
      installing = false
    }
  }

  async function openManualInstaller() {
    const assetPath =
      snapshot.state.kind === 'manual-required' || snapshot.state.kind === 'ready'
        ? snapshot.state.assetPath
        : readyArtifact?.assetPath
    if (assetPath) {
      await openPath?.(assetPath)
    }
  }

  async function openReleasePage() {
    const url =
      ('releaseUrl' in snapshot.state && snapshot.state.releaseUrl) ||
      readyArtifact?.releaseUrl ||
      FALLBACK_RELEASES_URL
    openExternal?.(url)
  }

  function start() {
    startupPromise ??= reconcileStartupCache().then(() => {
      if (disposed || !scheduleTimers) return
      initialTimer = setTimeout(() => {
        void checkForUpdates({ background: true })
      }, initialCheckDelayMs)
      initialTimer.unref?.()
      periodicTimer = setInterval(() => {
        void checkForUpdates({ background: true })
      }, periodicCheckIntervalMs)
      periodicTimer.unref?.()
    })
    return startupPromise
  }

  function dispose() {
    disposed = true
    if (initialTimer !== undefined) clearTimeout(initialTimer)
    if (periodicTimer !== undefined) clearInterval(periodicTimer)
    activeDownloadController?.abort()
    listeners.clear()
  }

  function subscribe(listener) {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  return {
    getState: () => snapshot,
    start,
    dispose,
    subscribe,
    checkForUpdates,
    cancelDownload,
    installAndRestart,
    openManualInstaller,
    openReleasePage,
  }
}
