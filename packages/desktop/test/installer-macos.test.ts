import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMacDmg } from '../scripts/installer-macos.mjs'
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
  vi.restoreAllMocks()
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

    const waiter = await execFileAsync('/bin/sh', ['-c', 'echo $$'])
    const exitedPid = Number(waiter.stdout.trim())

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

describe('macOS DMG installer builder (installer-macos.mjs)', () => {
  const TEAM_ID = 'ABCDE12345'
  const IDENTITY = `Developer ID Application: Test Org (${TEAM_ID})`

  it('rejects partial or mismatched signing options fail-closed', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agh-dmg-validate-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const appPath = join(root, 'Agnes Harness.app')
    await mkdir(appPath, { recursive: true })

    await expect(
      createMacDmg({
        arch: 'arm64',
        appPath,
        out: join(root, 'out.dmg'),
        signIdentity: IDENTITY,
        platform: 'darwin',
      }),
    ).rejects.toThrow(/requires all three options/)

    await expect(
      createMacDmg({
        arch: 'arm64',
        appPath,
        out: join(root, 'out.dmg'),
        signIdentity: IDENTITY,
        notaryProfile: 'agh-notary',
        teamId: 'OTHER99999',
        platform: 'darwin',
      }),
    ).rejects.toThrow(/Invalid Developer ID Application identity/)

    await expect(
      createMacDmg({
        arch: 'arm64',
        appPath,
        out: join(root, 'out.dmg'),
        signIdentity: IDENTITY,
        notaryProfile: '--bad-profile',
        teamId: TEAM_ID,
        platform: 'darwin',
      }),
    ).rejects.toThrow(/Invalid notary keychain profile/)
  })

  it('signs, notarizes, staples, validates, and hashes post-staple DMG bytes in exact order', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agh-dmg-sign-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const appPath = join(root, 'Agnes Harness.app')
    const outDmg = join(root, 'Agnes-Harness-macos-arm64.dmg')
    await mkdir(appPath, { recursive: true })

    const preStapleBytes = Buffer.from('raw-dmg-bytes-before-staple')
    const postStapleBytes = Buffer.from('raw-dmg-bytes-after-apple-stapler-ticket-appended')
    const calls: Array<{ bin: string; args: string[] }> = []

    const mockExecFile = async (bin: string, args: string[]) => {
      calls.push({ bin, args })
      if (bin === 'hdiutil') {
        await writeFile(outDmg, preStapleBytes)
      } else if (bin === '/usr/bin/xcrun' && args[0] === 'notarytool') {
        return { stdout: JSON.stringify({ status: 'Accepted', id: 'req-123' }), stderr: '' }
      } else if (bin === '/usr/bin/xcrun' && args[0] === 'stapler' && args[1] === 'staple') {
        await writeFile(outDmg, postStapleBytes)
      }
      return { stdout: '', stderr: '' }
    }

    const result = await createMacDmg({
      arch: 'arm64',
      appPath,
      out: outDmg,
      signIdentity: IDENTITY,
      notaryProfile: 'agh-notary-1',
      teamId: TEAM_ID,
      platform: 'darwin',
      execFileImpl: mockExecFile,
    })

    expect(calls.map((c) => `${c.bin} ${c.args[0]}`)).toEqual([
      `ditto ${appPath}`,
      'hdiutil create',
      '/usr/bin/codesign --force',
      '/usr/bin/codesign --verify',
      '/usr/bin/xcrun notarytool',
      '/usr/bin/xcrun stapler',
      '/usr/bin/xcrun stapler',
      '/usr/sbin/spctl --assess',
    ])
    expect(calls[5]?.args.slice(0, 2)).toEqual(['stapler', 'staple'])
    expect(calls[6]?.args.slice(0, 2)).toEqual(['stapler', 'validate'])
    expect(calls[7]?.args).toEqual([
      '--assess',
      '--type',
      'open',
      '--context',
      'context:primary-signature',
      '-v',
      outDmg,
    ])

    const expectedPostHash = createHash('sha256').update(postStapleBytes).digest('hex')
    expect(result.sha256).toBe(expectedPostHash)
    expect(result.size).toBe(postStapleBytes.length)
  })

  it('rejects when notarytool returns a non-Accepted status', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agh-dmg-reject-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const appPath = join(root, 'Agnes Harness.app')
    const outDmg = join(root, 'Agnes-Harness-macos-arm64.dmg')
    await mkdir(appPath, { recursive: true })

    await expect(
      createMacDmg({
        arch: 'arm64',
        appPath,
        out: outDmg,
        signIdentity: IDENTITY,
        notaryProfile: 'agh-notary-1',
        teamId: TEAM_ID,
        platform: 'darwin',
        execFileImpl: async (bin: string, args: string[]) => {
          if (bin === 'hdiutil') await writeFile(outDmg, 'dmg')
          if (bin === '/usr/bin/xcrun' && args[0] === 'notarytool') {
            return { stdout: JSON.stringify({ status: 'Invalid', id: 'req-bad' }), stderr: '' }
          }
          return { stdout: '', stderr: '' }
        },
      }),
    ).rejects.toThrow(/DMG notarization was not accepted.*Invalid/)
    expect(existsSync(outDmg)).toBe(false)
  })

  it('retries transient hdiutil Resource busy errors with backoff, cleans partial DMG, and completes signing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agh-dmg-retry-recover-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const appPath = join(root, 'Agnes Harness.app')
    const outDmg = join(root, 'Agnes-Harness-macos-arm64.dmg')
    await mkdir(appPath, { recursive: true })

    const preStapleBytes = Buffer.from('valid-dmg-bytes-attempt-3')
    const postStapleBytes = Buffer.from('valid-dmg-bytes-after-staple')
    const sleepCalls: number[] = []
    const stderrChunks: string[] = []
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrChunks.push(String(chunk))
      return true
    })

    let hdiutilAttempts = 0
    const mockExecFile = async (bin: string, args: string[]) => {
      if (bin === 'hdiutil') {
        hdiutilAttempts += 1
        if (hdiutilAttempts === 1) {
          await writeFile(outDmg, 'corrupt-partial-dmg')
          throw Object.assign(new Error('Command failed: hdiutil create'), {
            code: 1,
            stdout: '',
            stderr: 'hdiutil: create failed - Resource busy\n',
          })
        }
        if (hdiutilAttempts === 2) {
          expect(existsSync(outDmg)).toBe(false)
          throw new Error('hdiutil: create failed - Resource busy')
        }
        expect(existsSync(outDmg)).toBe(false)
        await writeFile(outDmg, preStapleBytes)
        return { stdout: '', stderr: '' }
      }
      if (bin === '/usr/bin/xcrun' && args[0] === 'notarytool') {
        return { stdout: JSON.stringify({ status: 'Accepted', id: 'req-retry-ok' }), stderr: '' }
      }
      if (bin === '/usr/bin/xcrun' && args[0] === 'stapler' && args[1] === 'staple') {
        await writeFile(outDmg, postStapleBytes)
      }
      return { stdout: '', stderr: '' }
    }

    const result = await createMacDmg({
      arch: 'arm64',
      appPath,
      out: outDmg,
      signIdentity: IDENTITY,
      notaryProfile: 'agh-notary-1',
      teamId: TEAM_ID,
      platform: 'darwin',
      execFileImpl: mockExecFile,
      sleepImpl: async (ms: number) => {
        sleepCalls.push(ms)
      },
    })

    expect(hdiutilAttempts).toBe(3)
    expect(sleepCalls).toEqual([2000, 4000])
    expect(stderrChunks).toEqual([
      'hdiutil create failed with Resource busy (attempt 1/4); retrying in 2000ms...\n',
      'hdiutil create failed with Resource busy (attempt 2/4); retrying in 4000ms...\n',
    ])
    expect(stdoutSpy).not.toHaveBeenCalled()
    expect(result.sha256).toBe(createHash('sha256').update(postStapleBytes).digest('hex'))
    expect(result.size).toBe(postStapleBytes.length)
  })

  it('fails after exhausting all hdiutil Resource busy attempts and removes partial DMG', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agh-dmg-retry-exhaust-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const appPath = join(root, 'Agnes Harness.app')
    const outDmg = join(root, 'Agnes-Harness-macos-arm64.dmg')
    await mkdir(appPath, { recursive: true })

    const sleepCalls: number[] = []
    const stderrChunks: string[] = []
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrChunks.push(String(chunk))
      return true
    })

    let hdiutilAttempts = 0
    await expect(
      createMacDmg({
        arch: 'arm64',
        appPath,
        out: outDmg,
        platform: 'darwin',
        execFileImpl: async (bin: string) => {
          if (bin === 'hdiutil') {
            hdiutilAttempts += 1
            expect(existsSync(outDmg)).toBe(false)
            await writeFile(outDmg, `partial-attempt-${hdiutilAttempts}`)
            throw Object.assign(
              new Error('Command failed: hdiutil create\nhdiutil: create failed - Resource busy\n'),
              {
                code: 1,
                stdout: '',
                stderr: 'hdiutil: create failed - Resource busy\n',
              },
            )
          }
          return { stdout: '', stderr: '' }
        },
        sleepImpl: async (ms: number) => {
          sleepCalls.push(ms)
        },
      }),
    ).rejects.toThrow(/Resource busy/)

    expect(hdiutilAttempts).toBe(4)
    expect(sleepCalls).toEqual([2000, 4000, 8000])
    expect(stderrChunks).toEqual([
      'hdiutil create failed with Resource busy (attempt 1/4); retrying in 2000ms...\n',
      'hdiutil create failed with Resource busy (attempt 2/4); retrying in 4000ms...\n',
      'hdiutil create failed with Resource busy (attempt 3/4); retrying in 8000ms...\n',
    ])
    expect(stdoutSpy).not.toHaveBeenCalled()
    expect(existsSync(outDmg)).toBe(false)
  })

  it('fails immediately without retrying on non-busy hdiutil errors and removes partial DMG', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agh-dmg-nonbusy-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const appPath = join(root, 'Agnes Harness.app')
    const outDmg = join(root, 'Agnes-Harness-macos-arm64.dmg')
    await mkdir(appPath, { recursive: true })

    const sleepCalls: number[] = []
    let hdiutilAttempts = 0

    await expect(
      createMacDmg({
        arch: 'arm64',
        appPath,
        out: outDmg,
        platform: 'darwin',
        execFileImpl: async (bin: string) => {
          if (bin === 'hdiutil') {
            hdiutilAttempts += 1
            await writeFile(outDmg, 'partial-nonbusy')
            throw Object.assign(
              new Error('Command failed: hdiutil create\nhdiutil: create failed - No space left on device\n'),
              {
                code: 1,
                stdout: '',
                stderr: 'hdiutil: create failed - No space left on device\n',
              },
            )
          }
          return { stdout: '', stderr: '' }
        },
        sleepImpl: async (ms: number) => {
          sleepCalls.push(ms)
        },
      }),
    ).rejects.toThrow(/No space left on device/)

    expect(hdiutilAttempts).toBe(1)
    expect(sleepCalls).toEqual([])
    expect(existsSync(outDmg)).toBe(false)
  })

  it('rejects invalid retry options fail-closed before invoking ditto or hdiutil', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agh-dmg-bad-retry-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const appPath = join(root, 'Agnes Harness.app')
    const outDmg = join(root, 'Agnes-Harness-macos-arm64.dmg')
    await mkdir(appPath, { recursive: true })

    const invokedBins: string[] = []
    const execFileImpl = async (bin: string) => {
      invokedBins.push(bin)
      return { stdout: '', stderr: '' }
    }

    await expect(
      createMacDmg({
        arch: 'arm64',
        appPath,
        out: outDmg,
        platform: 'darwin',
        execFileImpl,
        maxHdiutilAttempts: 0,
      }),
    ).rejects.toThrow(/maxHdiutilAttempts/)

    await expect(
      createMacDmg({
        arch: 'arm64',
        appPath,
        out: outDmg,
        platform: 'darwin',
        execFileImpl,
        maxHdiutilAttempts: 1.5,
      }),
    ).rejects.toThrow(/maxHdiutilAttempts/)

    await expect(
      createMacDmg({
        arch: 'arm64',
        appPath,
        out: outDmg,
        platform: 'darwin',
        execFileImpl,
        hdiutilRetryBaseDelayMs: -1,
      }),
    ).rejects.toThrow(/hdiutilRetryBaseDelayMs/)

    expect(invokedBins).toEqual([])
  })
})
