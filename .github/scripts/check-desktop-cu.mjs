import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { computerUseController } from '../../packages/desktop/src/computer-use.mjs'
import { workbenchPaths } from '../../packages/desktop/src/runtime.mjs'

// Installation uses the account's Applications folder on macOS. Only run on disposable hosts.
assert.equal(process.env.CU_RUNNER, 'github-hosted')
const temp = process.env.RUNNER_TEMP
const windows = process.platform === 'win32'
const root = join(temp, windows ? 'Installed AGH' : 'Agnes Harness.app/Contents')
const executable = join(root, windows ? 'Agnes Harness.exe' : 'MacOS/Agnes Harness')
const userData = mkdtempSync(join(temp, 'agh-smoke-'))
const paths = workbenchPaths({
  resourcesPath: join(root, windows ? 'resources' : 'Resources'),
  userData,
  packaged: true,
})
assert.equal(windows ? paths.windowsRelease : paths.macRelease, true)
const triple = process.platform + '-' + process.arch
const animator = join(paths.entry, '..', 'native/bin', triple, 'agh-cua-animator' + (windows ? '.exe' : ''))
assert(existsSync(animator), 'Missing native animator')
const controller = computerUseController(paths, null, false, { snapshot: () => ({}) })
const child = spawn(executable, [], {
  env: { ...process.env, AGH_DESKTOP_USER_DATA: userData, AGH_DESKTOP_PORT: '16487' },
  stdio: 'inherit',
})
try {
  const deadline = Date.now() + 180000
  let status
  while (Date.now() < deadline) {
    assert.equal(child.exitCode, null, 'Desktop exited before initialization')
    await delay(2000)
    if (!existsSync(join(paths.home, 'desktop-access.json'))) continue
    status = await controller.status()
    if (status.enabled && status.helper && status.desktopPeer === 'verified') break
  }
  assert(status?.enabled && status.helper && !status.update, 'Plugin or helper failed to install')
  assert.equal(status.connection, 'verified')
  assert.equal(status.desktopPeer, 'verified')
  assert.equal(status.probeFailed, false)
  assert.equal(status.inputIsolated, false)
  console.log('Computer Use verified', { triple, ready: status.ready, permissions: status.permissions })
} finally {
  child.kill()
}
