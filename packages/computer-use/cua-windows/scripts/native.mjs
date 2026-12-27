import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto'
import {
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { crc32, deflateRawSync } from 'node:zlib'
import diagnostics from './diagnostics.json' with { type: 'json' }
import { windowsTrust } from './release.mjs'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const native = join(root, 'native')
const triple = `${process.platform}-${process.arch}`
const out = join(root, 'dist', 'native', triple)
const raw = join(out, 'raw')
const staged = join(out, 'staged')
const [flag, channel, ...extra] = process.argv.slice(2)
assert(
  flag === '--configuration' && ['debug', 'release'].includes(channel) && !extra.length,
  'Expected --configuration debug|release',
)
const product = 'AGH Computer Use'
const { name: provider, version } = JSON.parse(readFileSync(join(root, 'package.json')))
const helperBuild = `${version}+${channel}`
const run = (cmd, args, cwd = native) => execFileSync(cmd, args, { cwd, stdio: 'inherit' })
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
const sources = dirname(fileURLToPath(import.meta.resolve('@agnes/cua-contract')))
const contractSha256 = hash(
  Buffer.concat(
    readdirSync(sources)
      .filter((x) => x.endsWith('.ts'))
      .sort()
      .flatMap((name) => [Buffer.from(`${name}\0`), readFileSync(join(sources, name)), Buffer.of(0)]),
  ),
)

assert.equal(triple, 'win32-x64', 'Unsupported target')
const entry = `${product}.exe`
const release = channel === 'release' ? windowsTrust() : undefined
const identity = {
  kind: 'authenticode',
  id: release ? product : product + '.debug',
  publisher: release?.publisher ?? 'unsigned-debug',
}
function signHelper(folder) {
  for (const ext of ['.exe', '.dll']) {
    run('signtool.exe', ['sign', '/sha1', release.publisher, '/fd', 'SHA256', join(folder, product + ext)])
  }
}
function compile(temp) {
  const project = 'AGHComputerUse/AGHComputerUse.csproj'
  const target = ['-r', 'win-x64']
  run('dotnet', ['restore', project, '--locked-mode', ...target])
  run('dotnet', [
    'publish',
    project,
    '--no-restore',
    ...target,
    '-c',
    channel === 'debug' ? 'Debug' : 'Release',
    '--self-contained',
    'true',
    '-o',
    join(temp, 'publish'),
  ])
  run(join(temp, 'publish', entry), ['--self-test'])
}
function assemble(payload) {
  cpSync(join(raw, 'publish'), payload, { recursive: true, filter: (name) => !name.endsWith('.pdb') })
}
const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
function zipEntries(directory, prefix = '') {
  const entries = []
  for (const name of readdirSync(directory).sort()) {
    const path = join(directory, name)
    const stat = lstatSync(path)
    const relative = prefix ? `${prefix}/${name}` : name
    if (stat.isDirectory()) entries.push(...zipEntries(path, relative))
    else if (stat.isFile()) entries.push({ name: relative, bytes: readFileSync(path) })
  }
  return entries
}
function archive(payload, path) {
  const entries = zipEntries(payload)
  const locals = []
  const centrals = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8')
    const crc = crc32(entry.bytes)
    const compressed = deflateRawSync(entry.bytes)
    const stored = compressed.length >= entry.bytes.length
    const body = stored ? entry.bytes : compressed
    const method = stored ? 0 : 8
    const local = Buffer.alloc(30 + name.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(entry.bytes.length, 22)
    local.writeUInt16LE(name.length, 26)
    name.copy(local, 30)
    const central = Buffer.alloc(46 + name.length)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(body.length, 20)
    central.writeUInt32LE(entry.bytes.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(offset, 42)
    name.copy(central, 46)
    locals.push(local, body)
    centrals.push(central)
    offset += local.length + body.length
  }
  const directory = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  writeFileSync(path, Buffer.concat([...locals, directory, end]))
}
function extract(temp) {
  run(
    powershell,
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      [
        "$ErrorActionPreference='Stop'",
        'Add-Type -AssemblyName System.IO.Compression.FileSystem',
        "[IO.Compression.ZipFile]::ExtractToDirectory((Join-Path $PWD 'helper.zip'), (Join-Path $PWD 'payload'))",
      ].join('; '),
    ],
    temp,
  )
}
function check(payload) {
  assert.equal(
    execFileSync(join(payload, entry), ['--self-test'], {
      cwd: payload,
      timeout: 5000,
      encoding: 'utf8',
    }).trim(),
    'agh-cu-v2',
  )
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
    writeFileSync(join(temp, 'build.json'), JSON.stringify({ helperBuild, contractSha256, triple }))
    rmSync(raw, { recursive: true, force: true })
    renameSync(temp, raw)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

function manifest(zip, expandedBytes) {
  return Buffer.from(
    `${JSON.stringify({
      ...diagnostics,
      product,
      provider,
      triple,
      channel,
      helperBuild,
      releaseSequence: release?.releaseSequence ?? 1,
      contractSha256,
      bundle: 'helper.zip',
      entry,
      sha256: hash(zip),
      sizeBytes: zip.length,
      expandedBytes,
      identity,
      keyId: release ? 'release-1' : 'debug-local',
    })}\n`,
  )
}

// Development builds get an ephemeral signing key. Keep only its public half
// outside the distribution. This is never a release trust anchor.
export function stage() {
  assert.deepEqual(JSON.parse(readFileSync(join(raw, 'build.json'))), { helperBuild, contractSha256, triple })
  const temp = mkdtempSync(join(out, 'stage-'))
  const payload = mkdtempSync(join(out, 'payload-'))
  try {
    assemble(payload)
    if (release) signHelper(payload)
    const path = join(temp, 'helper.zip')
    archive(payload, path)
    const bytes = manifest(readFileSync(path), expanded(payload))
    const { privateKey, publicKey } = release
      ? {
          privateKey: createPrivateKey(readFileSync(process.env.AGH_CU_MANIFEST_KEY)),
          publicKey: release.publicKey,
        }
      : generateKeyPairSync('ed25519')
    assert(createPublicKey(privateKey).equals(publicKey))
    writeFileSync(join(temp, 'manifest.json'), bytes)
    writeFileSync(join(temp, 'manifest.sig'), sign(null, bytes, privateKey))
    if (!release) writeFileSync(join(raw, 'debug.pub'), publicKey.export({ format: 'pem', type: 'spki' }))
    rmSync(staged, { recursive: true, force: true })
    renameSync(temp, staged)
  } finally {
    rmSync(payload, { recursive: true, force: true })
    rmSync(temp, { recursive: true, force: true })
  }
}

export function verifyStage() {
  assert.deepEqual(readdirSync(staged).sort(), ['helper.zip', 'manifest.json', 'manifest.sig'])
  const read = (name) => {
    const file = join(staged, name)
    assert(lstatSync(file).isFile())
    return readFileSync(file)
  }
  const bytes = read('manifest.json')
  assert(
    verify(null, bytes, release?.publicKey ?? readFileSync(join(raw, 'debug.pub')), read('manifest.sig')),
    'Invalid signature',
  )
  const zip = read('helper.zip')
  assert(bytes.equals(manifest(zip, JSON.parse(bytes).expandedBytes)), 'Archive or contract mismatch')
  const temp = mkdtempSync(join(out, 'verify-'))
  try {
    writeFileSync(join(temp, 'helper.zip'), zip)
    const payload = join(temp, 'payload')
    mkdirSync(payload)
    extract(temp)
    assert.equal(expanded(payload), JSON.parse(bytes).expandedBytes)
    check(payload)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}
