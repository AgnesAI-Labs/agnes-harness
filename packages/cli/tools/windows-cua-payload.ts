import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { windowsMetadata } from '../../computer-use/cua-windows/scripts/release.mjs'

export const computerUsePayload = 'bundled-plugins/computer-use'

function writeWindowsComputerUsePayload(
  out: string,
  input: { manifest: Buffer; signature: Buffer; archive: Buffer },
) {
  const triple = 'win32-x64'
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

export function buildWindowsPayload(packages: string, out: string, release = false) {
  const root = join(packages, '..')
  for (const step of ['build:native', 'stage', 'verify']) {
    execFileSync(
      process.execPath,
      [
        'tools/toolchain/run.mjs',
        '--filter',
        '@agnes/cua-windows',
        step,
        '--configuration',
        release ? 'release' : 'debug',
      ],
      { cwd: root, stdio: 'inherit' },
    )
  }
  const cuaRoot = join(packages, 'computer-use', 'cua-windows')
  const raw = join(cuaRoot, 'dist', 'native', 'win32-x64', 'raw')
  const staged = join(cuaRoot, 'dist', 'native', 'win32-x64', 'staged')
  const build = JSON.parse(readFileSync(join(raw, 'build.json'), 'utf8')) as {
    helperBuild: string
    contractSha256: string
  }
  const manifest = readFileSync(join(staged, 'manifest.json'))
  const signature = readFileSync(join(staged, 'manifest.sig'))
  const archive = readFileSync(join(staged, 'helper.zip'))
  const publicKey = release ? process.env.AGH_CU_PUBLIC_KEY : join(raw, 'debug.pub')
  if (!publicKey || !existsSync(publicKey)) throw new Error('Missing Windows signing key')
  const native = writeWindowsComputerUsePayload(out, { manifest, signature, archive })
  if (release) {
    const metadata = windowsMetadata(out)
    if (metadata.helperBuild !== build.helperBuild) throw Error('Unexpected Windows helper build')
    return {
      trust: {
        ...metadata,
        publicKey: readFileSync(publicKey).toString('base64'),
        contractSha256: build.contractSha256,
      },
      native,
    }
  }
  const parsed = JSON.parse(manifest.toString('utf8')) as {
    channel: string
    helperBuild: string
    releaseSequence: number
    identity: { publisher: string }
  }
  if (parsed.channel !== 'debug' || parsed.helperBuild !== build.helperBuild)
    throw new Error('Unexpected Windows Computer Use manifest')
  return {
    trust: {
      channel: 'debug' as const,
      debugIdentity: parsed.identity.publisher,
      debugSequence: parsed.releaseSequence,
      publicKey: Buffer.from(readFileSync(publicKey, 'utf8')).toString('base64'),
      contractSha256: build.contractSha256,
    },
    native,
  }
}
