import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { packagedRelease, runtimeDigest } from '../../computer-use/cua-macos/scripts/artifact.mjs'
import { notarize, signingInputs } from '../../computer-use/cua-macos/scripts/release.mjs'

export const desktopId = 'com.agnesai.harness.desktop'

export function verifyRuntime(directory, runtime, mode = process.env.AGH_CU_BUILD ?? 'off') {
  assert(!existsSync(join(directory, 'mac-development-runtime.json')), 'Debug helper cannot ship')
  assert(!existsSync(join(directory, 'native/agh-cu')), 'Unexpected Computer Use payload')
  if (mode === 'off') {
    assert(
      !Object.hasOwn(runtime, 'macCua') &&
        !existsSync(join(directory, 'bundled-plugins/computer-use/native/agh-cu')),
      'Unexpected Computer Use payload',
    )
    return
  }
  assert.equal(mode, 'release', 'Invalid Desktop AGH_CU_BUILD')
  assert.equal(runtime.macCua?.channel, 'release', 'Missing release metadata')
  assert.equal(runtime.runtimeId, runtimeDigest(directory), 'CLI runtime changed')
  assert.deepEqual(runtime.macCua, packagedRelease(directory).metadata, 'Release pairing changed')
}

export function signDesktop(app, work, runtime) {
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
