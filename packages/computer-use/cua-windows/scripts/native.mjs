import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync, sign, verify } from 'node:crypto'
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
const identity = { kind: 'authenticode', id: `${product}.debug`, publisher: 'unsigned-debug' }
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
function archive(payload, path) {
  execFileSync(
    powershell,
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "$ErrorActionPreference='Stop'; Compress-Archive -Path ./* -DestinationPath $env:OUTPUT_ZIP",
    ],
    { cwd: payload, env: { ...process.env, OUTPUT_ZIP: path } },
  )
}
function extract(temp) {
  run(
    powershell,
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "$ErrorActionPreference='Stop'; Expand-Archive -LiteralPath ./helper.zip -DestinationPath ./payload",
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
    'agh-cu-v1',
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
      schema: 1,
      product,
      provider,
      triple,
      channel,
      helperBuild,
      releaseSequence: 1,
      protocol: { min: 1, max: 1 },
      contractSha256,
      bundle: 'helper.zip',
      entry,
      sha256: hash(zip),
      sizeBytes: zip.length,
      expandedBytes,
      identity,
      capabilitySet: 'diagnostics-v1',
      keyId: 'debug-local',
    })}\n`,
  )
}

// Development builds get an ephemeral signing key. Keep only its public half
// outside the distribution. This is never a release trust anchor.
export function stage() {
  assert.equal(channel, 'debug', 'Release requires the isolated platform signing pipeline')
  assert.deepEqual(JSON.parse(readFileSync(join(raw, 'build.json'))), { helperBuild, contractSha256, triple })
  const temp = mkdtempSync(join(out, 'stage-'))
  const payload = mkdtempSync(join(out, 'payload-'))
  try {
    assemble(payload)
    const path = join(temp, 'helper.zip')
    archive(payload, path)
    const bytes = manifest(readFileSync(path), expanded(payload))
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    writeFileSync(join(temp, 'manifest.json'), bytes)
    writeFileSync(join(temp, 'manifest.sig'), sign(null, bytes, privateKey))
    writeFileSync(join(raw, 'debug.pub'), publicKey.export({ format: 'pem', type: 'spki' }))
    rmSync(staged, { recursive: true, force: true })
    renameSync(temp, staged)
  } finally {
    rmSync(payload, { recursive: true, force: true })
    rmSync(temp, { recursive: true, force: true })
  }
}

export function verifyStage() {
  assert.equal(channel, 'debug', 'Release verification requires pinned release trust')
  assert.deepEqual(readdirSync(staged).sort(), ['helper.zip', 'manifest.json', 'manifest.sig'])
  const read = (name) => {
    const file = join(staged, name)
    assert(lstatSync(file).isFile())
    return readFileSync(file)
  }
  const bytes = read('manifest.json')
  assert(verify(null, bytes, readFileSync(join(raw, 'debug.pub')), read('manifest.sig')), 'Invalid signature')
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
