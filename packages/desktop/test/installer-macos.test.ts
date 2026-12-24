import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildMacSwapScript,
  inspectMacInstallTarget,
  parseHdiutilMountPoint,
  parseInfoPlistShortVersion,
  resolveMacAppBundlePath,
} from '../src/updater/installer-macos.mjs'

const execFileAsync = promisify(execFile)
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    if (fn) await fn()
  }
})

describe('macOS desktop updater installer', () => {
  it('resolves .app bundle paths and detects read-only/translocation/volume targets', async () => {
    expect(resolveMacAppBundlePath('/Applications/Agnes Harness.app/Contents/MacOS/Agnes Harness')).toBe(
      '/Applications/Agnes Harness.app',
    )
    expect(resolveMacAppBundlePath('/usr/local/bin/node')).toBeNull()

    expect(await inspectMacInstallTarget('/usr/local/bin/node')).toEqual({
      writable: false,
      reason: 'not-app-bundle',
    })
    expect(await inspectMacInstallTarget('/Volumes/Agnes Harness/Agnes Harness.app')).toEqual({
      writable: false,
      reason: 'read-only-volume',
    })
    expect(
      await inspectMacInstallTarget('/private/var/folders/xx/AppTranslocation/ABC/d/Agnes Harness.app'),
    ).toEqual({
      writable: false,
      reason: 'app-translocation',
    })
    expect(
      await inspectMacInstallTarget('/Applications/Agnes Harness.app', {
        accessImpl: async () => {
          throw new Error('EACCES')
        },
      }),
    ).toEqual({
      writable: false,
      reason: 'not-writable',
    })
    expect(
      await inspectMacInstallTarget('/Applications/Agnes Harness.app', {
        accessImpl: async () => undefined,
      }),
    ).toEqual({
      writable: true,
      targetAppPath: '/Applications/Agnes Harness.app',
    })
  })

  it('parses hdiutil mount-point and Info.plist CFBundleShortVersionString XML', () => {
    const hdiutilXml = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>system-entities</key><array>
<dict><key>content-hint</key><string>Apple_HFS</string>
<key>mount-point</key><string>/Volumes/Agnes Harness &amp; Friends</string></dict>
</array></dict></plist>`
    expect(parseHdiutilMountPoint(hdiutilXml)).toBe('/Volumes/Agnes Harness & Friends')

    const infoPlistXml = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleShortVersionString</key>
<string>0.1.2</string>
</dict></plist>`
    expect(parseInfoPlistShortVersion(infoPlistXml)).toBe('0.1.2')
  })

  it('executes the real POSIX swap script atomically with spaces in paths and rolls back on failure', async () => {
    if (process.platform === 'win32') return

    const root = await mkdtemp(join(tmpdir(), 'agh-mac-swap test-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))

    // Spawn a short-lived dummy process so the script exercises the real PID wait loop.
    const waiter = await execFileAsync('/bin/sh', ['-c', 'echo $$'])
    const exitedPid = Number(waiter.stdout.trim())

    // 1. Happy-path swap
    const appsDir = join(root, 'My Apps')
    const targetApp = join(appsDir, 'Agnes Harness.app')
    const stageDir = join(appsDir, '.agh-update-stage-happy')
    const stagedApp = join(stageDir, 'Agnes Harness.app')
    const backupApp = join(appsDir, '.Agnes Harness.app.bak.happy')
    await mkdir(join(targetApp, 'Contents'), { recursive: true })
    await mkdir(join(stagedApp, 'Contents'), { recursive: true })
    await writeFile(join(targetApp, 'Contents', 'version.txt'), '0.1.1')
    await writeFile(join(stagedApp, 'Contents', 'version.txt'), '0.1.2')

    const happyScriptPath = join(root, 'swap-happy.sh')
    await writeFile(
      happyScriptPath,
      buildMacSwapScript({
        pid: exitedPid,
        targetAppPath: targetApp,
        stagedAppPath: stagedApp,
        backupAppPath: backupApp,
        stageDir,
        openApp: false,
      }),
      { mode: 0o700 },
    )
    await chmod(happyScriptPath, 0o700)
    await execFileAsync('/bin/sh', [happyScriptPath])

    expect(await readFile(join(targetApp, 'Contents', 'version.txt'), 'utf8')).toBe('0.1.2')
    expect(existsSync(backupApp)).toBe(false)
    expect(existsSync(stageDir)).toBe(false)
    expect(existsSync(happyScriptPath)).toBe(false)

    // 2. Rollback path when staged app is missing so second mv fails
    const rollbackAppsDir = join(root, 'Rollback Apps')
    const rollbackTarget = join(rollbackAppsDir, 'Agnes Harness.app')
    const missingStageDir = join(rollbackAppsDir, '.agh-update-stage-missing')
    const missingStagedApp = join(missingStageDir, 'Agnes Harness.app')
    const rollbackBackup = join(rollbackAppsDir, '.Agnes Harness.app.bak.rollback')
    await mkdir(join(rollbackTarget, 'Contents'), { recursive: true })
    await writeFile(join(rollbackTarget, 'Contents', 'version.txt'), '0.1.1-intact')

    const rollbackScriptPath = join(root, 'swap-rollback.sh')
    await writeFile(
      rollbackScriptPath,
      buildMacSwapScript({
        pid: exitedPid,
        targetAppPath: rollbackTarget,
        stagedAppPath: missingStagedApp,
        backupAppPath: rollbackBackup,
        stageDir: missingStageDir,
        openApp: false,
      }),
      { mode: 0o700 },
    )
    await chmod(rollbackScriptPath, 0o700)
    await expect(execFileAsync('/bin/sh', [rollbackScriptPath])).rejects.toThrow()

    expect(await readFile(join(rollbackTarget, 'Contents', 'version.txt'), 'utf8')).toBe('0.1.1-intact')
    expect(existsSync(rollbackBackup)).toBe(false)
  })
})
