import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { packagedRelease, runtimeDigest } from '../../computer-use/cua-macos/scripts/artifact.mjs'
import {
  localTrust,
  signLocalCode,
  verifyLocalCode,
} from '../../computer-use/cua-macos/scripts/local-signing.mjs'
import { notarize, signingInputs } from '../../computer-use/cua-macos/scripts/release.mjs'
import { windowsMetadata } from '../../computer-use/cua-windows/scripts/release.mjs'

export const desktopId = 'com.agnesai.harness.desktop'

export function verifyRuntime(directory, runtime, mode = process.env.AGH_CU_BUILD ?? 'off') {
  assert(!existsSync(join(directory, 'mac-development-runtime.json')), 'Debug helper cannot ship')
  assert(!existsSync(join(directory, 'native/agh-cu')), 'Unexpected Computer Use payload')
  assert(!existsSync(join(directory, 'windows-development-runtime.json')), 'Debug helper cannot ship')
  if (mode === 'windows-release') {
    assert(runtime.platform === 'win32' && runtime.arch === 'x64' && !Object.hasOwn(runtime, 'macCua'))
    assert.equal(runtime.runtimeId, runtimeDigest(directory), 'CLI runtime changed')
    assert.deepEqual(runtime.windowsCua, windowsMetadata(directory), 'Windows pairing changed')
    return
  }
  assert(!Object.hasOwn(runtime, 'windowsCua'), 'Unexpected Windows Computer Use payload')
  if (mode === 'off') {
    assert(
      !Object.hasOwn(runtime, 'macCua') &&
        !existsSync(join(directory, 'bundled-plugins/computer-use/native/agh-cu')),
      'Unexpected Computer Use payload',
    )
    return
  }
  assert(mode === 'release' || mode === 'local', 'Invalid Desktop AGH_CU_BUILD')
  assert.equal(runtime.macCua?.channel, mode, 'Missing release metadata')
  assert.equal(runtime.runtimeId, runtimeDigest(directory), 'CLI runtime changed')
  assert.deepEqual(runtime.macCua, packagedRelease(directory, mode).metadata, 'Release pairing changed')
}

export function signDesktop(app, work, runtime) {
  if (runtime.macCua.channel === 'local') {
    const directory = join(app, 'Contents/Resources/runtime')
    const { publisher } = localTrust().identity
    signLocalCode(join(directory, 'native/bin', runtime.platform + '-' + runtime.arch, 'agh-cua-animator'))
    signLocalCode(app, ['--deep'])
    verifyLocalCode(app, desktopId, publisher)
    const actual = JSON.parse(readFileSync(join(directory, 'desktop-runtime.json')))
    assert.deepEqual(actual, runtime)
    verifyRuntime(directory, actual, 'local')
    return
  }
  const signer = process.env.AGH_CU_DESKTOP_SIGNER
  assert(signer && isAbsolute(signer) && lstatSync(signer).isFile(), 'Expected AGH_CU_DESKTOP_SIGNER')
  const signing = signingInputs(process.env, false)
  // The runner owns nested signing order and the reviewed Electron/Node entitlements.
  execFileSync(signer, [app, signing.identity], { stdio: 'inherit' })
  const directory = join(app, 'Contents/Resources/runtime')
  const actual = JSON.parse(readFileSync(join(directory, 'desktop-runtime.json')))
  assert.deepEqual(actual, runtime)
  verifyRuntime(directory, actual, 'release')
  notarize(app, work, desktopId, signing)
}
