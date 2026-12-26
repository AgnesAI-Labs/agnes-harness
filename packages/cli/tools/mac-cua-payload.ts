import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, writeFileSync } from 'node:fs'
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

export const computerUsePayload = 'bundled-plugins/computer-use'

// Stage the exact verified snapshot before the bundled package digest is computed.
export function writeComputerUsePayload(out: string, input: ReturnType<typeof verifyRelease>['input']) {
  let directory = out
  for (const part of [...computerUsePayload.split('/'), 'native', 'agh-cu', triple]) {
    directory = join(directory, part)
    mkdirSync(directory, { recursive: true })
    if (!lstatSync(directory).isDirectory()) throw Error('Invalid Computer Use payload directory')
  }
  for (const [file, value] of [
    ['manifest.json', input.manifest],
    ['manifest.sig', input.signature],
    ['helper.zip', input.archive],
  ] as const)
    writeFileSync(join(directory, file), value, { flag: 'wx' })
  return {
    triple,
    manifestSha256: createHash('sha256').update(input.manifest).digest('hex'),
    signature: input.signature.toString('base64'),
  }
}

export function stageComputerUse(out: string, channel: 'local' | 'release' = 'release') {
  const { input, trust, metadata } = verifyRelease(target(channel).staged, channel)
  return {
    native: writeComputerUsePayload(out, input),
    trust: {
      ...metadata,
      publicKey: Buffer.from(trust.publicKey.export({ type: 'spki', format: 'pem' })).toString('base64'),
      contractSha256: releaseContract,
    },
  }
}

export function releaseMetadata(out: string, channel: 'local' | 'release' = 'release') {
  return packagedRelease(out, channel).metadata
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
  const { archive, manifest, signature, ...trust } = verifyDebug()
  const pin = writeComputerUsePayload(out, {
    archive: Buffer.from(archive, 'base64'),
    manifest: Buffer.from(manifest, 'base64'),
    signature: Buffer.from(signature, 'base64'),
  })
  return { trust, native: pin }
}
