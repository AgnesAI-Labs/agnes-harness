import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createReadStream, existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createUpdaterController } from '../src/updater/controller.mjs'
import { launchMacSwapHelper, parseInfoPlistShortVersion } from '../src/updater/installer-macos.mjs'
import { DEFAULT_KEY_ID } from '../src/updater/keys.mjs'
import { createMacDmg } from './installer-macos.mjs'
import { buildSignedManifestAndChecksums, generateSigningKeypair } from './release-manifest.mjs'

const execFileAsync = promisify(execFile)
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))
const desktopRoot = fileURLToPath(new URL('../', import.meta.url))
const toolchainRunner = join(repoRoot, 'tools', 'toolchain', 'run.mjs')

function parseArgs(argv) {
  const options = {
    keep: false,
    skipBuild: false,
    v1App: null,
    v2Dmg: null,
    v1Version: '0.1.1',
    v2Version: '0.1.2',
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const next = () => {
      index += 1
      if (index >= argv.length) throw new Error(`Missing value for ${arg}`)
      return argv[index]
    }
    if (arg === '--keep') options.keep = true
    else if (arg === '--skip-build') options.skipBuild = true
    else if (arg === '--v1-app') options.v1App = resolve(next())
    else if (arg === '--v2-dmg') options.v2Dmg = resolve(next())
    else if (arg === '--v1-version') options.v1Version = next()
    else if (arg === '--v2-version') options.v2Version = next()
    else throw new Error(`Unknown argument: ${arg}`)
  }
  return options
}

async function runToolchain(args) {
  await execFileAsync(process.execPath, [toolchainRunner, ...args], {
    cwd: repoRoot,
    env: process.env,
    maxBuffer: 16 * 1024 * 1024,
  })
}

async function readAppShortVersion(appPath) {
  const plistPath = join(appPath, 'Contents', 'Info.plist')
  const raw = await readFile(plistPath)
  if (raw.subarray(0, 6).toString('ascii') === 'bplist') {
    const { stdout } = await execFileAsync('plutil', ['-convert', 'xml1', '-o', '-', plistPath], {
      encoding: 'utf8',
    })
    return parseInfoPlistShortVersion(stdout)
  }
  return parseInfoPlistShortVersion(raw.toString('utf8'))
}

async function waitFor(predicate, { timeoutMs = 20_000, intervalMs = 150, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs
  let lastError
  while (Date.now() < deadline) {
    try {
      const value = await predicate()
      if (value) return value
    } catch (error) {
      lastError = error
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, intervalMs))
  }
  throw new Error(
    `Timed out waiting for ${label}${lastError instanceof Error ? `: ${lastError.message}` : ''}`,
  )
}

async function main() {
  if (process.platform !== 'darwin') {
    throw new Error('test-update-e2e.mjs currently automates the macOS DMG/swap end-to-end flow.')
  }
  const options = parseArgs(process.argv.slice(2))
  const arch = process.arch
  const platformKey = `darwin-${arch}`
  const dmgFilename = `Agnes-Harness-macos-${arch}.dmg`
  const workRoot = await mkdtemp(join(tmpdir(), 'agh-desktop-update-e2e-'))
  const appsDir = join(workRoot, 'Applications')
  const targetAppPath = join(appsDir, 'Agnes Harness.app')
  const assetsDir = join(workRoot, 'assets')
  const outDir = join(workRoot, 'feed')
  const userDataDir = join(workRoot, 'user-data')
  const harnessDir = join(userDataDir, 'harness')
  const sentinelPath = join(harnessDir, 'sentinel.txt')
  const sentinelContent = `preserve-me-${Date.now()}\n`

  let server
  try {
    await mkdir(appsDir, { recursive: true })
    await mkdir(assetsDir, { recursive: true })
    await mkdir(outDir, { recursive: true })
    await mkdir(harnessDir, { recursive: true })
    await writeFile(sentinelPath, sentinelContent, 'utf8')

    let dmgPath
    if (options.skipBuild) {
      if (!options.v1App || !options.v2Dmg) {
        throw new Error('--skip-build requires both --v1-app <path> and --v2-dmg <path>.')
      }
      await execFileAsync('ditto', [options.v1App, targetAppPath], { maxBuffer: 8 * 1024 * 1024 })
      dmgPath = join(assetsDir, dmgFilename)
      await execFileAsync('ditto', [options.v2Dmg, dmgPath], { maxBuffer: 8 * 1024 * 1024 })
    } else {
      const bundleAppPath = join(
        desktopRoot,
        'dist',
        'bundles',
        `Agnes Harness-darwin-${arch}`,
        'Agnes Harness.app',
      )
      process.stdout.write(`[e2e] Building real v${options.v1Version} desktop bundle...\n`)
      await runToolchain([
        '--filter',
        '@agnes/cli',
        'build:local',
        '--distribution',
        'desktop',
        '--version',
        options.v1Version,
      ])
      await runToolchain(['--filter', '@agnes/desktop', 'package'])
      await execFileAsync('ditto', [bundleAppPath, targetAppPath], { maxBuffer: 8 * 1024 * 1024 })

      process.stdout.write(`[e2e] Building real v${options.v2Version} desktop bundle + DMG...\n`)
      await runToolchain([
        '--filter',
        '@agnes/cli',
        'build:local',
        '--distribution',
        'desktop',
        '--version',
        options.v2Version,
      ])
      await runToolchain(['--filter', '@agnes/desktop', 'package'])
      dmgPath = join(assetsDir, dmgFilename)
      await createMacDmg({ arch, appPath: bundleAppPath, out: dmgPath })
    }

    assert.equal(
      await readAppShortVersion(targetAppPath),
      options.v1Version,
      `Expected initial app bundle version ${options.v1Version}`,
    )

    const { stdout: commitStdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
    })
    const commit = commitStdout.trim()
    const keypair = generateSigningKeypair(DEFAULT_KEY_ID)

    let tamperAsset = false
    let manifestBody = ''
    server = createServer(async (req, res) => {
      try {
        if (req.url === '/desktop-update.json') {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(manifestBody)
          return
        }
        if (req.url === `/${dmgFilename}`) {
          const fileInfo = await stat(dmgPath)
          res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(fileInfo.size),
          })
          let flipped = false
          const stream = createReadStream(dmgPath)
          stream.on('data', (chunk) => {
            if (tamperAsset && !flipped && chunk.length > 0) {
              const copy = Buffer.from(chunk)
              copy[0] ^= 0xff
              flipped = true
              res.write(copy)
            } else {
              res.write(chunk)
            }
          })
          stream.on('end', () => res.end())
          stream.on('error', () => res.destroy())
          return
        }
        res.writeHead(404)
        res.end('Not found')
      } catch {
        res.writeHead(500)
        res.end('Internal error')
      }
    })

    await new Promise((resolveListen, rejectListen) => {
      server.once('error', rejectListen)
      server.listen(0, '127.0.0.1', resolveListen)
    })
    const address = server.address()
    const port = typeof address === 'object' && address ? address.port : 0
    const baseUrl = `http://127.0.0.1:${port}`

    const generated = await buildSignedManifestAndChecksums({
      version: options.v2Version,
      commit,
      assetsDir,
      outDir,
      keyId: DEFAULT_KEY_ID,
      privateKeyPem: keypair.privatePem,
      baseDownloadUrl: baseUrl,
      noteEn: [`Upgrade test to v${options.v2Version}`],
      noteZh: [`升级测试至 v${options.v2Version}`],
    })
    manifestBody = generated.envelopeText
    const env = {
      AGH_DESKTOP_UPDATE_FEED_URL: `${baseUrl}/desktop-update.json`,
      AGH_DESKTOP_UPDATE_PUBLIC_KEY: keypair.publicPem,
    }
    const runtimeInfo = {
      version: options.v1Version,
      commit,
      platform: 'darwin',
      arch,
    }

    // 1. Tampered 1-byte installer rejection
    process.stdout.write('[e2e] 1/5 Verifying 1-byte tampered DMG rejection...\n')
    tamperAsset = true
    const tamperUserData = join(workRoot, 'user-data-tamper')
    const tamperController = createUpdaterController({
      runtimeInfo,
      userData: tamperUserData,
      env,
      checkActiveTasks: async () => ({ ok: true, activeCount: 0, runningCount: 0, waitingCount: 0 }),
      stopWorkbenchAndDaemon: async () => ({ ok: true }),
      scheduleTimers: false,
    })
    const tamperSnap = await tamperController.checkForUpdates()
    assert.equal(tamperSnap.state.kind, 'error')
    assert.equal(tamperSnap.state.code, 'sha256-mismatch')
    const stagingLeftovers = existsSync(join(tamperUserData, 'updates', 'staging'))
      ? await readdir(join(tamperUserData, 'updates', 'staging'))
      : []
    assert.equal(stagingLeftovers.length, 0, 'Tampered .part file must be deleted')
    tamperController.dispose()

    // 2. Clean manifest verify + download + SHA-256 verification to ready
    process.stdout.write('[e2e] 2/5 Verifying Ed25519 manifest + DMG download + SHA-256 -> ready...\n')
    tamperAsset = false
    let activeTasks = { ok: true, activeCount: 1, runningCount: 1, waitingCount: 0 }
    let appBundleOverride = targetAppPath
    const openedPaths = []
    let stopCalled = 0
    let fakeOldProcess = null

    const controller = createUpdaterController({
      runtimeInfo,
      userData: userDataDir,
      env,
      checkActiveTasks: async () => activeTasks,
      stopWorkbenchAndDaemon: async () => {
        stopCalled += 1
        return { ok: true }
      },
      macAppBundlePath: () => appBundleOverride,
      openPath: async (filePath) => {
        openedPaths.push(filePath)
      },
      launchMacSwap: async (params) =>
        launchMacSwapHelper({
          ...params,
          pid: fakeOldProcess.pid,
          openApp: false,
        }),
      quitApp: () => {
        fakeOldProcess?.kill('SIGTERM')
      },
      scheduleTimers: false,
    })
    await controller.start()
    const readySnap = await controller.checkForUpdates()
    assert.equal(readySnap.state.kind, 'ready')
    assert.equal(readySnap.state.targetVersion, options.v2Version)

    // 3. Option A busy-task block
    process.stdout.write('[e2e] 3/5 Verifying Option A busy-task block...\n')
    const blockedSnap = await controller.installAndRestart()
    assert.equal(blockedSnap.state.kind, 'blocked-busy')
    assert.equal(blockedSnap.state.activeCount, 1)
    assert.equal(stopCalled, 0, 'Daemon must not stop when active tasks block update')
    assert.equal(await readAppShortVersion(targetAppPath), options.v1Version)

    // 4. AppTranslocation manual fallback (separate controller reusing verified cache)
    process.stdout.write('[e2e] 4/5 Verifying macOS AppTranslocation manual-required fallback...\n')
    const manualOpened = []
    const manualController = createUpdaterController({
      runtimeInfo,
      userData: userDataDir,
      env,
      checkActiveTasks: async () => ({ ok: true, activeCount: 0, runningCount: 0, waitingCount: 0 }),
      stopWorkbenchAndDaemon: async () => {
        throw new Error('Must not stop daemon on manual-required fallback')
      },
      macAppBundlePath: () => '/private/var/folders/xx/AppTranslocation/12345/d/Agnes Harness.app',
      openPath: async (filePath) => {
        manualOpened.push(filePath)
      },
      scheduleTimers: false,
    })
    await manualController.start()
    assert.equal(manualController.getState().state.kind, 'ready')
    const manualSnap = await manualController.installAndRestart()
    assert.equal(manualSnap.state.kind, 'manual-required')
    assert.equal(manualOpened.length, 1)
    assert.ok(manualOpened[0].endsWith(dmgFilename))
    manualController.dispose()

    // 5. Real atomic 0.1.1 -> 0.1.2 DMG mount + ditto + detached swap + userData preservation
    process.stdout.write(
      '[e2e] 5/5 Verifying real atomic 0.1.1 -> 0.1.2 swap and user data preservation...\n',
    )
    activeTasks = { ok: true, activeCount: 0, runningCount: 0, waitingCount: 0 }
    appBundleOverride = targetAppPath
    fakeOldProcess = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
      stdio: 'ignore',
    })
    const installSnap = await controller.installAndRestart()
    assert.equal(installSnap.state.kind, 'installing')
    assert.equal(stopCalled, 1)

    await waitFor(async () => (await readAppShortVersion(targetAppPath)) === options.v2Version, {
      timeoutMs: 25_000,
      label: `replaced .app version ${options.v2Version}`,
    })
    const runtimeManifest = JSON.parse(
      await readFile(join(targetAppPath, 'Contents', 'Resources', 'runtime', 'desktop-runtime.json'), 'utf8'),
    )
    assert.equal(runtimeManifest.version, options.v2Version)
    const { stdout: bundledNodeVersion } = await execFileAsync(
      join(targetAppPath, 'Contents', 'Resources', 'node', 'node'),
      ['-v'],
      { encoding: 'utf8' },
    )
    assert.equal(bundledNodeVersion.trim(), process.version)
    assert.equal(await readFile(sentinelPath, 'utf8'), sentinelContent)
    assert.equal(openedPaths.length, 0)
    controller.dispose()

    process.stdout.write(
      `${JSON.stringify(
        {
          ok: true,
          platformKey,
          nodeVersion: process.version,
          fromVersion: options.v1Version,
          toVersion: options.v2Version,
          checks: [
            'tampered-dmg-rejected',
            'ed25519-and-sha256-ready',
            'option-a-busy-block',
            'macos-translocation-manual-fallback',
            'atomic-app-swap-and-userdata-preserved',
          ],
          workRoot: options.keep ? workRoot : 'cleaned',
        },
        null,
        2,
      )}\n`,
    )
  } finally {
    if (server) {
      await new Promise((resolveClose) => server.close(() => resolveClose()))
    }
    if (!options.keep) {
      await rm(workRoot, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}

await main()
