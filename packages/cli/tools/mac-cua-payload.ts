import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  packagedRelease,
  contractSha256 as releaseContract,
  target,
  triple,
  verifyDebug,
  verifyRelease,
} from '../../computer-use/cua-macos/scripts/artifact.mjs'

export { runtimeDigest } from '../../computer-use/cua-macos/scripts/artifact.mjs'

export function stageComputerUse(out: string) {
  // Use the verified snapshot for both destinations. Never reopen a staged
  // path after verification or import debug.pub into a release.
  const { input, trust, metadata } = verifyRelease(target('release').staged)
  const directory = join(out, 'native', 'agh-cu', triple)
  mkdirSync(directory, { recursive: true })
  for (const [file, value] of [
    ['manifest.json', input.manifest],
    ['manifest.sig', input.signature],
    ['helper.zip', input.archive],
  ] as const)
    writeFileSync(join(directory, file), value, { flag: 'wx' })
  return JSON.stringify({
    ...metadata,
    manifest: input.manifest.toString('base64'),
    signature: input.signature.toString('base64'),
    publicKey: Buffer.from(trust.publicKey.export({ type: 'spki', format: 'pem' })).toString('base64'),
    contractSha256: releaseContract,
  })
}

export function releaseMetadata(out: string) {
  return packagedRelease(out).metadata
}

// Only the explicitly requested workspace build stages the debug helper.
// There is no runtime path, environment or network override for the pair.
export function buildMacPayload(packages: string, out: string) {
  const { platform } = process // guards-allow-platform: native helper build target
  if (platform !== 'darwin') throw new Error('The local Computer Use build requires macOS and Xcode')
  const root = join(packages, '..')
  for (const step of ['build:native', 'stage']) {
    execFileSync(
      process.execPath,
      ['tools/toolchain/run.mjs', '--filter', '@agnes/cua-macos', step, '--configuration', 'debug'],
      { cwd: root, stdio: 'inherit' },
    )
  }
  const { archive, ...pin } = verifyDebug()
  const directory = join(out, 'native', 'agh-cu', triple)
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'helper.zip'), Buffer.from(archive, 'base64'), { flag: 'wx' })
  return JSON.stringify(pin)
}
