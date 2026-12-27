import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, createPublicKey } from 'node:crypto'
import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { require as requireTs } from 'tsx/cjs/api'
import { debugId, debugInputs, verifyDebugApp } from './debug.mjs'
import { localTrust, verifyLocalCode } from './local-signing.mjs'
import { releaseTrust, verifyDeveloperId } from './release.mjs'

export { debugInputs }

const { nativeProtocol } = requireTs('@agnes/cua-contract/manifest', import.meta.url)

export const root = dirname(import.meta.dirname)
export const triple = `${process.platform}-${process.arch}` // guards-allow-platform: native build target
export const product = 'AGH Computer Use'
export const entry = `${product}.app`
const { name: provider, version } = JSON.parse(readFileSync(join(root, 'package.json')))
export const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
const sources = dirname(createRequire(import.meta.url).resolve('@agnes/cua-contract'))
export const contractSha256 = hash(
  Buffer.concat([
    ...['tool/protocol.ts', 'tool/actions.ts'].flatMap((name) => [
      Buffer.from(name + '\0'),
      readFileSync(join(root, '../cua/src', name)),
      Buffer.of(0),
    ]),
    ...readdirSync(sources)
      .filter((x) => x.endsWith('.ts'))
      .sort()
      .flatMap((name) => [Buffer.from(`${name}\0`), readFileSync(join(sources, name)), Buffer.of(0)]),
  ]),
)

export function target(channel) {
  assert(['darwin-arm64', 'darwin-x64'].includes(triple), 'Unsupported target')
  assert(['debug', 'local', 'release'].includes(channel), 'Invalid configuration')
  const out = join(root, 'dist', 'native', triple, channel === 'debug' ? '' : channel)
  return {
    out,
    raw: join(out, 'raw'),
    staged: join(out, 'staged'),
    helperBuild: `${version}+${channel}`,
  }
}

export function manifestBytes(zip, expandedBytes, trust, debug) {
  if (!trust) debug ??= debugInputs()
  const channel = trust?.keyId === 'local-1' ? 'local' : trust ? 'release' : 'debug'
  return Buffer.from(
    `${JSON.stringify({
      schema: 1,
      product,
      provider,
      triple,
      channel,
      helperBuild: target(channel).helperBuild,
      releaseSequence: trust?.releaseSequence ?? debug.sequence,
      protocol: { min: nativeProtocol, max: nativeProtocol },
      contractSha256,
      bundle: 'helper.zip',
      entry,
      sha256: hash(zip),
      sizeBytes: zip.length,
      expandedBytes,
      identity: trust?.identity ?? { kind: 'apple', id: debugId, publisher: debug.identity },
      capabilitySet: trust || debug.identity !== 'adhoc' ? 'macos-ax-v1' : 'diagnostics-v1',
      keyId: trust?.keyId ?? 'debug-local',
    })}\n`,
  )
}

export function readArtifact(directory) {
  assert(lstatSync(directory).isDirectory())
  assert.deepEqual(readdirSync(directory).sort(), ['helper.zip', 'manifest.json', 'manifest.sig'])
  const read = (name, limit) => {
    const path = join(directory, name)
    const stat = lstatSync(path)
    assert(stat.isFile() && stat.nlink === 1 && stat.size <= limit, 'Unexpected artifact')
    return readFileSync(path)
  }
  return {
    manifest: read('manifest.json', 65536),
    signature: read('manifest.sig', 64),
    archive: read('helper.zip', 512 * 1024 ** 2),
  }
}

export function checkApp(app, trust, debug) {
  const executable = join(app, 'Contents', 'MacOS', product)
  const run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', timeout: 10000 }).trim()
  if (trust) {
    if (trust.keyId === 'local-1') verifyLocalCode(app, trust.identity.id, trust.identity.publisher)
    else verifyDeveloperId(app, trust.identity.id, trust.identity.publisher)
    const plist = join(app, 'Contents', 'Info.plist')
    for (const [key, value] of Object.entries({
      CFBundleIdentifier: trust.identity.id,
      CFBundleVersion: String(trust.releaseSequence),
      CFBundleShortVersionString: version,
      CFBundleExecutable: product,
      CFBundleName: product,
      CFBundleDisplayName: product,
    }))
      assert.equal(run('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', plist]), value)
  } else {
    verifyDebugApp(app, debug)
    const plist = join(app, 'Contents', 'Info.plist')
    assert.equal(run('/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', plist]), debugId)
    for (const key of ['CFBundleName', 'CFBundleDisplayName'])
      assert.equal(run('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', plist]), 'AGH Computer Use Dev')
    if (debug.identity !== 'adhoc')
      assert.equal(
        run('/usr/bin/plutil', ['-extract', 'CFBundleVersion', 'raw', '-o', '-', plist]),
        String(debug.sequence),
      )
  }
  assert.equal(run('/usr/bin/lipo', ['-archs', executable]), process.arch === 'x64' ? 'x86_64' : 'arm64')
  assert.equal(run(executable, ['--self-test']), 'agh-cu-v2')
}

export function verifyArtifact(input, publicKey, trust, debug) {
  if (!trust) debug ??= debugInputs()
  // Use the same installer validation as the plugin. Check both ZIP
  // views, file types, expanded size and CRC before invoking any system extractor.
  const { validateDistribution } = requireTs('@agnes/cua/distribution', import.meta.url)
  const { manifest, archive, signature } = input
  const expected = manifestBytes(archive, JSON.parse(manifest).expandedBytes, trust, debug)
  assert(manifest.equals(expected), 'Archive or contract mismatch')
  const { identity, channel, protocol, keyId, releaseSequence, helperBuild } = JSON.parse(expected)
  const manifestSha256 = hash(manifest)
  validateDistribution(
    { manifest, archive, signature },
    {
      triple,
      channel,
      identity,
      protocol,
      contractSha256,
      minimumSequence: releaseSequence,
      pairedManifestSha256: manifestSha256,
      keys: new Map([[keyId, { publicKey, channel, revoked: false }]]),
    },
  )
  const temp = mkdtempSync(join(tmpdir(), 'agh-verify-'))
  try {
    writeFileSync(join(temp, 'helper.zip'), archive)
    execFileSync('/usr/bin/unzip', ['-q', 'helper.zip', '-d', 'payload'], { cwd: temp, env: {} })
    const app = join(temp, 'payload', entry)
    const layout = [
      'Contents',
      'Contents/Info.plist',
      'Contents/MacOS',
      `Contents/MacOS/${product}`,
      'Contents/Resources',
      'Contents/Resources/Control.icns',
      'Contents/_CodeSignature',
      'Contents/_CodeSignature/CodeResources',
    ]
    if (channel === 'release') layout.push('Contents/CodeResources')
    assert.deepEqual(readdirSync(app, { recursive: true }).sort(), layout.sort())
    checkApp(app, trust, debug)
    const signer = channel === 'local' ? { certificate: identity.publisher } : { teamId: identity.publisher }
    return { channel, helperBuild, releaseSequence, ...signer, keyId, manifestSha256 }
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

export function verifyDebug() {
  const debug = debugInputs()
  const { staged, raw } = target('debug')
  const input = readArtifact(staged)
  const publicKey = createPublicKey(readFileSync(join(raw, 'debug.pub')))
  verifyArtifact(input, publicKey, undefined, debug)
  return {
    manifest: input.manifest.toString('base64'),
    signature: input.signature.toString('base64'),
    archive: input.archive.toString('base64'),
    publicKey: Buffer.from(publicKey.export({ type: 'spki', format: 'pem' })).toString('base64'),
    contractSha256,
    ...(debug.identity === 'adhoc' ? {} : { debugIdentity: debug.identity, debugSequence: debug.sequence }),
  }
}

export function verifyRelease(directory, channel = 'release') {
  assert(channel === 'release' || channel === 'local')
  const trust = channel === 'local' ? localTrust() : releaseTrust()
  const input = readArtifact(directory)
  const metadata = verifyArtifact(input, trust.publicKey, trust)
  return { input, metadata, trust }
}

export function runtimeDigest(directory) {
  const digest = createHash('sha256')
  for (const name of ['agnes', 'daemon', 'worker', 'agnes-main', 'daemon-main', 'worker-main']) {
    const file = join(directory, `${name}.mjs`)
    assert(lstatSync(file).isFile(), 'Expected a regular runtime entry')
    digest.update(createHash('sha256').update(readFileSync(file)).digest())
  }
  return digest.digest('hex')
}

export function packagedRelease(directory, channel = 'release') {
  let base = directory
  for (const part of ['bundled-plugins', 'computer-use', 'native', 'agh-cu']) {
    base = join(base, part)
    assert(lstatSync(base).isDirectory())
  }
  assert.deepEqual(readdirSync(base), [triple])
  return verifyRelease(join(base, triple), channel)
}
