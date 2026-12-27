import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { crc32 } from 'node:zlib'
import { expect, it, onTestFinished, vi } from 'vitest'
import { withLease } from '../src/device.js'
import { executable, name } from '../src/files.js'
import { macDevelopmentDial, macLaunchSpec } from '../src/index.js'
import { type MacPayload, macInstaller } from '../src/install.js'
import { ownerRef } from '../src/registry.js'

const system = vi.hoisted(() => ({ leaf: '', busy: false, healthy: true, trusted: true, interrupt: false }))
vi.mock('node:child_process', () => ({
  execFile() {
    throw Error('Unexpected native command')
  },
  execFileSync(command: string, args: string[]) {
    if (
      command === '/usr/bin/codesign' &&
      args.includes(`=identifier "ai.agnes.computer-use.debug" and certificate leaf = H"${'B'.repeat(40)}"`)
    )
      throw Error('SIGNER_CHANGED')
    throw Error('Unexpected execution')
  },
  spawnSync(command: string, args: string[]) {
    const result = (status: number, stdout = '') => ({
      status,
      stdout: Buffer.from(stdout),
      stderr: Buffer.alloc(0),
    })
    if (command === '/usr/bin/codesign' && args.includes('--display'))
      return { ...result(0), stderr: Buffer.from(system.leaf ? 'Signature size=1234' : 'Signature=adhoc') }
    if (
      command === '/usr/bin/codesign' &&
      system.leaf &&
      !args.includes(`=identifier "ai.agnes.computer-use.debug" and certificate leaf = H"${system.leaf}"`)
    )
      return result(1)
    if (command === '/usr/bin/codesign' || command === '/usr/sbin/spctl')
      return result(system.trusted ? 0 : 1)
    if (command === '/usr/sbin/lsof') return result(system.busy ? 0 : 1)
    if (command.endsWith('/python3')) {
      const [from, to] = args.slice(-3, -1) as [string, string]
      if (args.at(-1) === '2') {
        renameSync(from, `${from}.swap`)
        renameSync(to, from)
        renameSync(`${from}.swap`, to)
        return result(0)
      }
      if (existsSync(to)) return result(1)
      renameSync(from, to)
      return result(0)
    }
    if (command.endsWith(executable) && args[0] === '--self-test') {
      if (system.interrupt) {
        system.busy = true
        return result(1)
      }
      return result(0, system.healthy ? 'agh-cu-v2' : 'wrong')
    }
    throw new Error('unexpected native command')
  },
}))

function temporaryHome() {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'agh-mac-owner-'))
  onTestFinished(() => {
    Object.assign(system, { leaf: '', busy: false, healthy: true, trusted: true, interrupt: false })
    rmSync(home, { recursive: true, force: true })
  })
  return home
}

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const key = generateKeyPairSync('ed25519')

// Stored ZIP with the same explicit directory entries as the native packager.
function fixture(
  sequence: number,
  build = sequence,
  channel: 'debug' | 'local' | 'release' = 'release',
  debugIdentity?: string,
  capabilitySet = channel !== 'debug' || debugIdentity ? 'macos-ax-v1' : 'diagnostics-v1',
  contractSha256 = 'a'.repeat(64),
): MacPayload {
  const locals: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  let expandedBytes = 0
  const paths = [
    '',
    'Contents/',
    'Contents/MacOS/',
    'Contents/Resources/',
    'Contents/_CodeSignature/',
    executable,
    'Contents/Info.plist',
    'Contents/Resources/Control.icns',
    'Contents/_CodeSignature/CodeResources',
  ]
  if (channel === 'release') paths.push('Contents/CodeResources')
  for (const path of paths) {
    const file = Buffer.from(`${name}/${path}`)
    const data = Buffer.from(!path || path.endsWith('/') ? '' : String(build))
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50)
    local.writeUInt16LE(20, 4)
    local.writeUInt32LE(crc32(data), 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(file.length, 26)
    locals.push(local, file, data)
    const header = Buffer.alloc(46)
    header.writeUInt32LE(0x02014b50)
    local.copy(header, 6, 4, 30)
    header.writeUInt32LE(offset, 42)
    central.push(header, file)
    offset += local.length + file.length + data.length
    expandedBytes += data.length
  }
  const directory = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(paths.length, 8)
  end.writeUInt16LE(paths.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  const archive = Buffer.concat([...locals, directory, end])
  const release = channel === 'release'
  const publisher = channel === 'local' ? 'A'.repeat(40) : release ? 'ABCDE12345' : (debugIdentity ?? 'adhoc')
  const keyId = channel === 'local' ? 'local-1' : release ? 'release-1' : 'debug-local'
  const manifest = Buffer.from(
    JSON.stringify({
      schema: 1,
      product: 'AGH Computer Use',
      provider: '@agnes/cua-macos',
      triple: `darwin-${process.arch}`,
      channel,
      helperBuild: `${build}.0.0+${channel}`,
      releaseSequence: sequence,
      protocol: { min: 2, max: 2 },
      contractSha256,
      bundle: 'helper.zip',
      entry: name,
      sha256: sha(archive),
      sizeBytes: archive.length,
      expandedBytes,
      identity: {
        kind: 'apple',
        id: `ai.agnes.computer-use${release ? '' : channel === 'local' ? '.local' : '.debug'}`,
        publisher,
      },
      capabilitySet,
      keyId,
    }),
  )
  const signingKey = debugIdentity || channel !== 'debug' ? generateKeyPairSync('ed25519') : key
  return {
    ...(debugIdentity ? { debugIdentity, debugSequence: sequence } : {}),
    manifest: manifest.toString('base64'),
    signature: sign(null, manifest, signingKey.privateKey).toString('base64'),
    archive: archive.toString('base64'),
    contractSha256,
    publicKey: Buffer.from(signingKey.publicKey.export({ type: 'spki', format: 'pem' })).toString('base64'),
    ...(channel === 'local'
      ? {
          channel: 'local' as const,
          keyId: 'local-1' as const,
          helperBuild: String(build) + '.0.0+local',
          certificate: publisher,
          releaseSequence: sequence,
          manifestSha256: sha(manifest),
        }
      : release
        ? {
            channel: 'release' as const,
            keyId: 'release-1' as const,
            helperBuild: `${build}.0.0+release`,
            teamId: publisher,
            releaseSequence: sequence,
            manifestSha256: sha(manifest),
          }
        : {}),
  }
}

const owner = { home: '/fixture/a', profile: 'local-dev' }

it('reports absence without creating a directory and refuses a redirected Application Support folder', () => {
  const empty: MacPayload = { manifest: '', signature: '', archive: '', publicKey: '', contractSha256: '' }
  const home = temporaryHome()
  const installer = macInstaller(empty, home, owner)
  expect(installer.app).toBe(
    join(home, 'Library/Application Support/Agnes Harness/Computer Use/AGH Computer Use Dev.app'),
  )
  // Without a POSIX uid the installer cannot establish ownership even of an empty home.
  const absent = typeof process.getuid === 'function' ? /^NOT_INSTALLED$/ : /^UNVERIFIED_HELPER$/
  expect(installer.verify).toThrow(absent)
  expect(installer.install).toThrow()
  expect(readdirSync(home)).toEqual([])
  const foreign = temporaryHome()
  mkdirSync(join(home, 'Library'))
  symlinkSync(foreign, join(home, 'Library/Application Support'), 'junction')
  expect(installer.verify).toThrow('UNVERIFIED_HELPER')
  expect(installer.uninstall).toThrow('UNVERIFIED_HELPER')
  expect(readdirSync(foreign)).toEqual([])
})

const mac = it.skipIf(process.platform !== 'darwin')

mac('retires only the verified history owner before releasing a shared app', () => {
  const home = temporaryHome()
  const payload = fixture(1, 1, 'debug')
  const a = { home, profile: 'one' }
  const b = { home, profile: 'two' }
  const first = macInstaller(payload, home, a)
  const second = macInstaller(payload, home, b)
  const epoch = (scope: typeof a) => join(home, `desktop-history-${ownerRef(scope)}.epoch`)
  for (const scope of [a, b]) writeFileSync(epoch(scope), Buffer.alloc(32), { mode: 0o600 })
  first.install()
  const stale = first.removal()
  mkdirSync(join(home, 'Applications'))
  const legacy = join(home, 'Applications/AGH Computer Use.app')
  renameSync(first.app, legacy)
  expect(() => second.install()).toThrow('UPDATE_DEFERRED')
  first.install()
  expect(existsSync(legacy)).toBe(false)
  const local = fixture(1, 1, 'local')
  const packaged = macInstaller(local, home, a)
  packaged.install()
  expect(packaged.verify()).toMatchObject({ channel: 'local', capabilitySet: 'macos-ax-v1' })
  expect(first.verify().app).toBe(
    join(home, 'Library/Application Support/Agnes Harness/Computer Use/AGH Computer Use Dev.app'),
  )
  expect(packaged.app).toBe(
    join(home, 'Library/Application Support/Agnes Harness/Computer Use', sha(Buffer.from('1')), name),
  )
  const root = lstatSync(packaged.app).ino
  renameSync(packaged.app, legacy)
  system.busy = true
  try {
    expect(packaged.install).toThrow('HELPER_RUNNING')
    expect(existsSync(legacy)).toBe(true)
  } finally {
    system.busy = false
  }
  packaged.install()
  expect(lstatSync(packaged.verify().app).ino).toBe(root)
  expect(existsSync(legacy)).toBe(false)
  for (const change of [{ certificate: 'B'.repeat(40) }, { channel: 'release' }, { keyId: 'debug-local' }])
    expect(macInstaller({ ...local, ...change } as MacPayload, home, a).verify).toThrow(
      'UNTRUSTED_DISTRIBUTION',
    )
  const independent = fixture(2, 2, 'local')
  expect(independent.publicKey).not.toBe(local.publicKey)
  const upgraded = macInstaller(independent, home, a)
  upgraded.install()
  expect(upgraded.verify().app).not.toBe(packaged.app)
  expect(lstatSync(packaged.app).ino).toBe(root)
  expect(upgraded.verify().helperBuild).toBe('2.0.0+local')
  expect(packaged.install).toThrow('DOWNGRADE_REFUSED')

  second.install()
  expect(() => first.uninstall(stale)).toThrow('STALE_REVISION')
  expect(existsSync(epoch(a))).toBe(true)
  expect(first.uninstall()).toBe('retained')
  expect(existsSync(epoch(a))).toBe(false)
  expect(existsSync(epoch(b))).toBe(true)
  expect(second.uninstall()).toBe('removed')
  expect(existsSync(epoch(b))).toBe(false)
})

mac('binds removal to one owner and revision and defers changes under a session lease', async () => {
  const home = temporaryHome()
  const payload = fixture(1, 1, 'debug')
  const a = macInstaller(payload, home, owner)
  const b = macInstaller(payload, home, { ...owner, home: '/fixture/b' })
  const c = macInstaller(payload, home, { ...owner, profile: 'other' })
  a.install()
  const proof = a.removal()
  const aborted = new AbortController()
  aborted.abort()
  expect(() => b.install(aborted.signal)).toThrow()
  expect(b.verify).toThrow('DENIED')
  const inode = lstatSync(a.app).ino
  b.install()
  b.install()
  expect(lstatSync(a.app).ino).toBe(inode)
  expect(() => a.uninstall(proof)).toThrow('STALE_REVISION')
  expect(c.uninstall).toThrow('DENIED')
  const moved = join(home, 'moved.app')
  renameSync(a.app, moved)
  expect(a.verify).toThrow('NOT_INSTALLED')
  expect(c.install).toThrow('DENIED')
  expect(macInstaller(fixture(2, 2, 'debug'), home, owner).install).toThrow('UPDATE_DEFERRED')
  system.interrupt = true
  expect(a.install).toThrow('HELPER_RUNNING')
  system.interrupt = false
  system.busy = false
  b.install()
  expect(a.verify().manifestDigest).toBe(b.verify().manifestDigest)
  expect(a.removal().otherOwners).toBe(1)
  expect(lstatSync(moved).ino).toBe(inode)
  expect(lstatSync(a.app).ino).not.toBe(inode)
  expect(a.uninstall()).toBe('retained')
  expect(a.verify).toThrow('DENIED')
  await withLease(home, false, async () => {
    expect(b.verify().app).toBe(b.app)
    system.trusted = false
    expect(b.verify).toThrow('UNVERIFIED_HELPER')
    system.trusted = true
    expect(b.uninstall).toThrow('HELPER_RUNNING')
    expect(a.install).toThrow('HELPER_RUNNING')
  })
  expect(() => b.uninstall({ ...b.removal(), expires: Date.now() - 1 })).toThrow('STALE_REVISION')
  expect(b.uninstall()).toBe('removed')
  expect(b.uninstall()).toBe('absent')
  expect(existsSync(a.app)).toBe(false)
})

mac(
  'pins each release independently and keeps the old generation intact until successful publication',
  () => {
    const home = temporaryHome()
    const one = fixture(1)
    const two = fixture(2, 2, 'release', undefined, 'macos-ax-v1', 'b'.repeat(64))
    const old = macInstaller(one, home, owner)
    const next = macInstaller(two, home, owner)
    for (const change of [
      { contractSha256: '0'.repeat(64) },
      { manifestSha256: '0'.repeat(64) },
      { teamId: 'ABCDEF1234' },
      { keyId: 'debug-local' },
      { helperBuild: 'wrong+release' },
      { releaseSequence: 2 },
      { channel: undefined },
      { channel: 'debug' },
      {
        publicKey: Buffer.from(
          generateKeyPairSync('ed25519').publicKey.export({ format: 'pem', type: 'spki' }),
        ).toString('base64'),
      },
    ]) {
      expect(macInstaller({ ...one, ...change } as MacPayload, home, owner).install).toThrow(
        'UNTRUSTED_DISTRIBUTION',
      )
    }
    system.healthy = false
    expect(old.install).toThrow('HEALTH_CHECK_FAILED')
    expect(existsSync(old.app)).toBe(false)
    system.healthy = true
    old.install()
    expect(old.verify()).toMatchObject({ channel: 'release', teamId: 'ABCDE12345' })
    const inode = lstatSync(old.app).ino
    const extra = join(old.app, 'mine')
    writeFileSync(extra, 'keep')
    expect(old.verify).toThrow('UNVERIFIED_HELPER')
    expect(readFileSync(extra, 'utf8')).toBe('keep')
    unlinkSync(extra)
    system.trusted = false
    expect(next.install).toThrow('UNVERIFIED_HELPER')
    system.trusted = true
    system.healthy = false
    expect(next.install).toThrow('HEALTH_CHECK_FAILED')
    expect(lstatSync(old.app).ino).toBe(inode)
    expect(old.verify().helperBuild).toBe('1.0.0+release')
    expect(existsSync(next.app)).toBe(false)
    system.healthy = true
    const other = macInstaller(one, home, { ...owner, profile: 'other' })
    other.install()
    expect(next.install).toThrow('UPDATE_DEFERRED')
    other.uninstall()
    const registry = join(home, 'Library/Application Support/AGH Computer Use/release.json')
    const previous = readFileSync(registry)
    system.busy = true
    next.install()
    system.busy = false
    // Simulate interruption after publishing the bundle, before replacing the registry.
    const published = lstatSync(next.app).ino
    writeFileSync(registry, previous)
    expect(old.verify().app).toBe(old.app)
    expect(next.verify).toThrow()
    macInstaller(two, home, owner).install()
    expect(lstatSync(next.app).ino).toBe(published)
    expect(lstatSync(old.app).ino).toBe(inode)
    expect(next.app).not.toBe(old.app)
    expect(old.uninstall).toThrow()
    expect(old.verify).toThrow()
    expect(next.verify().helperBuild).toBe('2.0.0+release')
    expect(old.install).toThrow('DOWNGRADE_REFUSED')
    expect(macInstaller(fixture(2, 1), home, owner).install).toThrow('RELEASE_CONFLICT')
    const rollback = macInstaller(fixture(3, 1), home, owner)
    rollback.install()
    expect(rollback.verify().helperBuild).toBe('1.0.0+release')
    rollback.uninstall()
    expect(next.install).toThrow('DOWNGRADE_REFUSED')
  },
)

mac.each([
  { channel: 'debug', leaf: undefined, allowed: true },
  { channel: 'debug', leaf: 'B'.repeat(40), allowed: false },
  { channel: 'release', leaf: undefined, allowed: false },
] as const)(
  'verifies only legacy ad hoc installs without a registry ($channel, allowed=$allowed)',
  ({ channel, leaf, allowed }) => {
    const home = temporaryHome()
    system.leaf = leaf ?? ''
    const installer = macInstaller(fixture(1, 1, channel, leaf), home, owner)
    installer.install()
    const verified = installer.verify()
    const record = join(home, 'Library/Application Support/AGH Computer Use', `${channel}.json`)
    unlinkSync(record)
    if (allowed) expect(installer.verify()).toEqual(verified)
    else expect(installer.verify).toThrow('UNVERIFIED_HELPER')
    expect(existsSync(record)).toBe(false)
  },
)

mac('never adopts a redirected registry or a changed debug build', () => {
  const home = temporaryHome()
  const old = macInstaller(fixture(1, 1, 'debug'), home, owner)
  old.install()
  expect(macInstaller(fixture(2, 2, 'debug'), home, owner).install).toThrow()
  const release = macInstaller(fixture(1), home, owner)
  // A pre-Dev debug app in the production slot must not be adopted.
  mkdirSync(dirname(release.app), { recursive: true })
  renameSync(old.app, release.app)
  expect(release.install).toThrow('UNVERIFIED_HELPER')
  renameSync(release.app, old.app)
  release.install()
  expect(release.verify().app).not.toBe(old.verify().app)
  const registry = join(home, 'Library/Application Support/AGH Computer Use')
  const record = join(registry, 'debug.json')
  const bytes = readFileSync(record)
  writeFileSync(record, '{}')
  expect(old.uninstall).toThrow()
  expect(old.verify).toThrow()
  writeFileSync(record, bytes)
  renameSync(registry, `${registry}-saved`)
  symlinkSync(`${registry}-saved`, registry)
  expect(old.uninstall).toThrow('UNVERIFIED_HELPER')
  expect(readFileSync(join(old.app, executable), 'utf8')).toBe('1')
})

mac('pins the debug leaf across independent builds and restores the last healthy app', async () => {
  const home = temporaryHome()
  const leaf = 'B'.repeat(40)
  for (const mismatched of [
    fixture(1, 1, 'debug', undefined, 'macos-ax-v1'),
    fixture(1, 1, 'debug', leaf, 'diagnostics-v1'),
    fixture(1, 1, 'debug', leaf, 'unknown'),
  ])
    expect(macInstaller(mismatched, home, owner).install).toThrow('UNTRUSTED_DISTRIBUTION')
  const one = fixture(1, 1, 'debug', leaf)
  const two = fixture(2, 2, 'debug', leaf)
  const old = macInstaller(one, home, owner)
  const next = macInstaller(two, home, owner)
  system.leaf = 'C'.repeat(40)
  expect(old.install).toThrow('UNVERIFIED_HELPER')
  system.leaf = leaf
  for (const change of [
    { debugIdentity: 'A'.repeat(40) },
    { debugIdentity: undefined },
    { debugSequence: 2 },
    { archive: two.archive },
    { signature: two.signature },
    { manifest: two.manifest },
  ])
    expect(macInstaller({ ...one, ...change } as MacPayload, home, owner).install).toThrow(
      'UNTRUSTED_DISTRIBUTION',
    )
  old.install()
  const before = old.verify()
  expect(before).toMatchObject({ capabilitySet: 'macos-ax-v1', debugIdentity: leaf })
  // A changed signature after verify() must fail before even starting the broker.
  const spec = macLaunchSpec(before, 'arm64', { device: 'fixture', desktop: 'seat' })
  const dial = (capabilitySet: string) =>
    macDevelopmentDial({
      ...before,
      capabilitySet,
      grantCurrent: () => false,
      consumeMethod: () => false,
    })(spec, AbortSignal.timeout(2000))
  await expect(dial('diagnostics-v1')).rejects.toThrow('UNVERIFIED_HELPER')
  await expect(dial(before.capabilitySet)).rejects.toThrow('SIGNER_CHANGED')
  const journal = join(home, 'Library/Application Support/AGH Computer Use/debug.json')
  const original = readFileSync(journal)
  const damaged = JSON.parse(original.toString())
  damaged.current.debug.files[executable].sha256 = 'a'.repeat(64)
  writeFileSync(journal, JSON.stringify(damaged))
  expect(old.verify).toThrow('UNVERIFIED_HELPER')
  expect(next.install).toThrow('UNVERIFIED_HELPER')
  writeFileSync(journal, original)
  const other = macInstaller(one, home, { ...owner, profile: 'second' })
  other.install()
  expect(next.install).toThrow('UPDATE_DEFERRED')
  other.uninstall()
  system.leaf = 'D'.repeat(40)
  expect(old.verify).toThrow('UNVERIFIED_HELPER')
  expect(next.install).toThrow('UNVERIFIED_HELPER')
  system.leaf = leaf
  const bin = join(old.app, executable)
  writeFileSync(bin, 'X')
  expect(next.install).toThrow('UNVERIFIED_HELPER')
  expect(readFileSync(bin, 'utf8')).toBe('X')
  writeFileSync(bin, '1')
  system.healthy = false
  expect(next.install).toThrow('HEALTH_CHECK_FAILED')
  expect(old.verify()).toEqual(before)
  system.healthy = true
  system.interrupt = true
  expect(next.install).toThrow('HELPER_RUNNING')
  system.interrupt = false
  system.busy = false
  old.install()
  expect(old.verify()).toEqual(before)
  next.install()
  expect(readFileSync(bin, 'utf8')).toBe('2')
  expect(old.install).toThrow('DOWNGRADE_REFUSED')
  expect(macInstaller(fixture(2, 3, 'debug', leaf), home, owner).install).toThrow('RELEASE_CONFLICT')
  expect(macInstaller(fixture(3, 3, 'debug'), home, owner).install).toThrow('SIGNING_IDENTITY_CHANGED')
  expect(macInstaller(fixture(3, 3, 'debug', 'D'.repeat(40)), home, owner).install).toThrow(
    'SIGNING_IDENTITY_CHANGED',
  )
  expect(next.verify().helperBuild).toBe('2.0.0+debug')
  const rollback = macInstaller(fixture(3, 1, 'debug', leaf), home, owner)
  rollback.install()
  expect(readFileSync(bin, 'utf8')).toBe('1')
  rollback.uninstall()
  expect(next.install).toThrow('DOWNGRADE_REFUSED')
})
