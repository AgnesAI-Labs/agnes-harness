import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { generateKeyPairSync, sign } from 'node:crypto'
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  contractSha256,
  entry,
  hash,
  manifestBytes,
  product,
  root,
  target,
  triple,
  verifyDebug,
  verifyRelease,
} from './artifact.mjs'
import { debugInputs, helperEntitlements, signDebug } from './debug.mjs'
import { localId, localTrust, signLocalCode, signLocalManifest } from './local-signing.mjs'
import { notarize, releaseId, signingInputs, signManifest } from './release.mjs'

const native = join(root, 'native')
const [flag, channel, ...extra] = process.argv.slice(2)
assert(
  flag === '--configuration' && ['debug', 'local', 'release'].includes(channel) && !extra.length,
  'Expected --configuration debug|local|release',
)
const { raw, staged, helperBuild, out } = target(channel)
const local = channel === 'local'
const release = channel !== 'debug'
const configuration = release ? 'release' : 'debug'
const debug = release ? undefined : debugInputs()
const run = (cmd, args, cwd = native) => execFileSync(cmd, args, { cwd, stdio: 'inherit' })
function compile(temp) {
  run(process.execPath, [join(root, 'scripts/generate-methods.mjs'), '--check'], root)
  const scratch = mkdtempSync(join(tmpdir(), 'agh-swift-'))
  const lock = join(native, 'Package.resolved')
  const lockDigest = () => (existsSync(lock) ? hash(readFileSync(lock)) : null)
  const before = lockDigest()
  try {
    const args = ['--scratch-path', scratch]
    const flags = release ? ['-Xswiftc', '-DAGH_RELEASE'] : []
    if (local) flags.push('-Xswiftc', '-DAGH_LOCAL_SIGNED')
    run('/usr/bin/swift', ['package', ...args, 'resolve'])
    assert.equal(lockDigest(), before, 'Swift package lock drift')
    run('/usr/bin/swift', ['test', ...args, '-c', configuration, ...flags])
    run('/usr/bin/swift', ['build', ...args, '-c', configuration, ...flags, '--product', 'AGHComputerUse'])
    assert.equal(lockDigest(), before, 'Swift package lock drift')
    const bin = execFileSync(
      '/usr/bin/swift',
      ['build', ...args, '-c', configuration, ...flags, '--show-bin-path'],
      {
        cwd: native,
        encoding: 'utf8',
      },
    ).trim()
    cpSync(join(bin, 'AGHComputerUse'), join(temp, product))
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}
function assemble(payload, signing, work) {
  const app = join(payload, entry)
  const contents = join(app, 'Contents')
  mkdirSync(join(contents, 'MacOS'), { recursive: true })
  const resources = join(contents, 'Resources')
  mkdirSync(resources)
  const icons = join(payload, 'Control.iconset')
  mkdirSync(icons)
  run('/usr/bin/swift', [
    join(root, 'scripts', 'icon.swift'),
    icons,
    join(root, '../../web/public/favicon.png'),
  ])
  run('/usr/bin/iconutil', ['-c', 'icns', '-o', join(resources, 'Control.icns'), icons])
  rmSync(icons, { recursive: true })
  cpSync(join(raw, product), join(contents, 'MacOS', product))
  cpSync(join(native, 'Info.plist'), join(contents, 'Info.plist'))
  const plist = join(contents, 'Info.plist')
  if (!signing) {
    for (const key of ['CFBundleName', 'CFBundleDisplayName'])
      run('/usr/bin/plutil', ['-replace', key, '-string', 'AGH Computer Use Dev', plist])
    if (debug.identity !== 'adhoc')
      run('/usr/bin/plutil', ['-replace', 'CFBundleVersion', '-string', String(debug.sequence), plist])
    return signDebug(app, debug)
  }
  run('/usr/bin/plutil', ['-replace', 'CFBundleIdentifier', '-string', local ? localId : releaseId, plist])
  run('/usr/bin/plutil', [
    '-replace',
    'CFBundleVersion',
    '-string',
    String(signing.trust.releaseSequence),
    plist,
  ])
  if (local) return signLocalCode(app, ['--options', 'runtime', '--entitlements', helperEntitlements])
  run('/usr/bin/codesign', [
    '--force',
    '--sign',
    signing.identity,
    '--timestamp',
    '--options',
    'runtime',
    '--entitlements',
    helperEntitlements,
    app,
  ])
  notarize(app, work, releaseId, signing)
}

function expanded(folder) {
  const stat = lstatSync(folder)
  if (stat.isFile()) return stat.size
  assert(stat.isDirectory(), 'unexpected archive member')
  return readdirSync(folder).reduce((n, name) => n + expanded(join(folder, name)), 0)
}

export function build() {
  mkdirSync(out, { recursive: true })
  const temp = mkdtempSync(join(out, 'build-'))
  try {
    compile(temp)
    writeFileSync(join(temp, 'build.json'), JSON.stringify(buildRecord(temp)))
    rmSync(raw, { recursive: true, force: true })
    renameSync(temp, raw)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

function buildRecord(directory) {
  return {
    helperBuild,
    contractSha256,
    triple,
    ...(debug && debug.identity !== 'adhoc'
      ? { debugIdentity: debug.identity, debugSequence: debug.sequence }
      : {}),
    executableSha256: hash(readFileSync(join(directory, product))),
  }
}

export function stage() {
  const signing = local ? { trust: localTrust() } : release ? signingInputs() : undefined
  assert.deepEqual(
    JSON.parse(readFileSync(join(raw, 'build.json'))),
    buildRecord(raw),
    'Build or signing inputs changed. Rebuild using the same configuration.',
  )
  const work = mkdtempSync(join(out, 'stage-'))
  try {
    const payload = join(work, 'payload')
    const result = join(work, 'result')
    mkdirSync(result)
    assemble(payload, signing, work)
    const path = join(result, 'helper.zip')
    run('/usr/bin/zip', ['-q', '-X', '-r', path, entry], payload)
    const bytes = manifestBytes(readFileSync(path), expanded(payload), signing?.trust, debug)
    writeFileSync(join(result, 'manifest.json'), bytes)
    if (signing) {
      writeFileSync(
        join(result, 'manifest.sig'),
        local ? signLocalManifest(bytes) : signManifest(bytes, signing),
      )
      verifyRelease(result, channel)
    } else {
      const { privateKey, publicKey } = generateKeyPairSync('ed25519')
      writeFileSync(join(result, 'manifest.sig'), sign(null, bytes, privateKey))
      writeFileSync(join(raw, 'debug.pub'), publicKey.export({ format: 'pem', type: 'spki' }))
    }
    rmSync(staged, { recursive: true, force: true })
    renameSync(result, staged)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

export function verifyStage() {
  if (release) return verifyRelease(staged, channel)
  return verifyDebug()
}
