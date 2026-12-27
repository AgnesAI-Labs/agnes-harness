import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateRawSync } from 'node:zlib'
import type {
  InstallationStatus,
  Manifest,
  PermissionSnapshot,
  PlatformInstallation,
} from '@agnes/cua-contract'
import { describe, expect, it } from 'vitest'
import {
  createHelperInstaller,
  createPermissionGuide,
  type InstallationRecord,
  type InstallerOptions,
  type LockedStore,
  validateDistribution,
} from '../src/installer/index.js'

import { readNativeArchive, readNativeManifest } from '../src/packaged.js'

it('reads only the pinned native archive and rejects absent, redirected or modified payloads', () => {
  const root = mkdtempSync(join(tmpdir(), 'agh-cu-pair-'))
  try {
    const archive = Buffer.from('signed fixture')
    const dir = join(root, 'native', 'agh-cu', 'darwin-arm64')
    mkdirSync(dir, { recursive: true })
    const path = join(dir, 'helper.zip')
    const manifest = {
      triple: 'darwin-arm64',
      bundle: 'helper.zip',
      sizeBytes: archive.length,
      sha256: hash(archive),
    }
    const read = (patch: object = {}) => readNativeArchive(root, { ...manifest, ...patch } as Manifest)
    expect(() => read()).toThrow('UNVERIFIED_HELPER')
    writeFileSync(path, archive)
    expect(read()).toBe(archive.toString('base64'))
    for (const patch of [
      { sizeBytes: -1 },
      { triple: '../darwin-arm64' },
      { bundle: 'other.zip' },
      { sha256: '0'.repeat(64) },
    ])
      expect(() => read(patch)).toThrow('UNVERIFIED_HELPER')
    writeFileSync(path, Buffer.alloc(archive.length))
    expect(() => read()).toThrow('UNVERIFIED_HELPER')
    rmSync(path)
    writeFileSync(join(root, 'copy'), archive)
    symlinkSync(join(root, 'copy'), path)
    expect(() => read()).toThrow('UNVERIFIED_HELPER')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const entry = 'agh-computer-use'
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const signal = new AbortController().signal

function zip(names: string[], mode = 0o100755) {
  const locals: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const name of names) {
    const bytes = Buffer.from('test')
    const data = deflateRawSync(bytes)
    const file = Buffer.from(name)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(8, 8)
    local.writeUInt32LE(crc32(bytes), 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(bytes.length, 22)
    local.writeUInt16LE(file.length, 26)
    locals.push(local, file, data)
    const header = Buffer.alloc(46)
    header.writeUInt32LE(0x02014b50)
    local.copy(header, 6, 4, 30)
    header.writeUInt32LE(mode * 65536, 38)
    header.writeUInt32LE(offset, 42)
    central.push(header, file)
    offset += local.length + file.length + data.length
  }
  const directory = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(names.length, 8)
  end.writeUInt16LE(names.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, directory, end])
}

function bundle(patch: Partial<Manifest> = {}, archive = zip([entry])) {
  const identity = { kind: 'linux', id: 'agnes', publisher: 'test' } as const
  const contractSha256 = 'a'.repeat(64)
  const manifest = Buffer.from(
    JSON.stringify({
      schema: 1,
      product: 'AGH Computer Use',
      provider: '@agnes/cua-linux',
      channel: 'release',
      triple: 'linux-x64',
      helperBuild: 'one',
      releaseSequence: 1,
      protocol: { min: 1, max: 1 },
      contractSha256,
      bundle: 'helper.zip',
      entry,
      sha256: hash(archive),
      sizeBytes: archive.length,
      expandedBytes: 4,
      identity,
      capabilitySet: 'semantic',
      keyId: 'test',
      ...patch,
    } satisfies Manifest),
  )
  return {
    input: { manifest, signature: sign(null, manifest, privateKey), archive },
    trust: {
      channel: 'release',
      triple: 'linux-x64',
      identity,
      protocol: { min: 1, max: 2 },
      contractSha256,
      pairedManifestSha256: hash(manifest),
      minimumSequence: 1,
      keys: new Map([['test', { publicKey, channel: 'release' as const, revoked: false }]]),
    } as const,
  }
}

describe('bundled release', () => {
  it('requires a coherent plugin, manifest, signature and archive across replacement and rollback', () => {
    const root = mkdtempSync(join(tmpdir(), 'agh-cu-package-'))
    const triple = 'darwin-arm64'
    const dir = join(root, 'native', 'agh-cu', triple)
    const version = (releaseSequence: number) => {
      const { input } = bundle({ triple, releaseSequence }, Buffer.from('inert fixture ' + releaseSequence))
      const pin = {
        triple,
        manifestSha256: hash(input.manifest),
        signature: input.signature.toString('base64'),
      }
      return { input, pin }
    }
    const first = version(1)
    const second = version(2)
    const put = ({ input }: typeof first) => {
      writeFileSync(join(dir, 'manifest.json'), input.manifest)
      writeFileSync(join(dir, 'manifest.sig'), input.signature)
      writeFileSync(join(dir, 'helper.zip'), input.archive)
    }
    function read({ pin }: typeof first) {
      const { manifest } = readNativeManifest(root, pin)
      return readNativeArchive(root, manifest)
    }
    try {
      mkdirSync(dir, { recursive: true })
      put(first)
      expect(read(first)).toBe(first.input.archive.toString('base64'))
      writeFileSync(join(dir, 'manifest.json'), second.input.manifest)
      for (const pair of [first, second]) expect(() => read(pair)).toThrow('UNVERIFIED_HELPER')
      writeFileSync(join(dir, 'manifest.sig'), second.input.signature)
      expect(() => read(second)).toThrow('UNVERIFIED_HELPER')
      put(second)
      expect(read(second)).toBe(second.input.archive.toString('base64'))
      expect(() => read(first)).toThrow('UNVERIFIED_HELPER')
      put(first)
      expect(() => read(second)).toThrow('UNVERIFIED_HELPER')
      rmSync(join(dir, 'manifest.json'))
      writeFileSync(join(root, 'outside'), first.input.manifest)
      symlinkSync(join(root, 'outside'), join(dir, 'manifest.json'))
      expect(() => read(first)).toThrow('UNVERIFIED_HELPER')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('binds the original bytes to the release key, package pairing and archive', () => {
    const { input, trust } = bundle()
    expect(validateDistribution(input, trust).manifest.helperBuild).toBe('one')
    const manifest = Buffer.concat([input.manifest, Buffer.from(' ')])
    expect(() =>
      validateDistribution({ ...input, manifest }, { ...trust, pairedManifestSha256: hash(manifest) }),
    ).toThrow()
    expect(() => validateDistribution(input, { ...trust, pairedManifestSha256: 'b'.repeat(64) })).toThrow()
    expect(() => validateDistribution(input, { ...trust, minimumSequence: 2 })).toThrow()
    expect(() => validateDistribution(input, { ...trust, channel: 'debug' })).toThrow()
    expect(() =>
      validateDistribution({ ...input, archive: Buffer.alloc(input.archive.length) }, trust),
    ).toThrow()
    const duplicate = Buffer.from(input.manifest.toString().replace('{', '{"schema":2,'))
    expect(() =>
      validateDistribution(
        { ...input, manifest: duplicate, signature: sign(null, duplicate, privateKey) },
        { ...trust, pairedManifestSha256: hash(duplicate) },
      ),
    ).toThrow()
    trust.keys.set('test', { publicKey, channel: 'release', revoked: true })
    expect(() => validateDistribution(input, trust)).toThrow()
  })
  it('checks platform-specific root entries and signing identities', () => {
    const targets = [
      {
        triple: 'darwin-arm64',
        provider: '@agnes/cua-macos',
        entry: 'AGH Computer Use.app',
        identity: { kind: 'apple', id: 'app', publisher: 'team' },
      },
      {
        triple: 'win32-x64',
        provider: '@agnes/cua-windows',
        entry: 'AGH Computer Use.exe',
        identity: { kind: 'authenticode', id: 'product', publisher: 'publisher' },
      },
    ] as const
    for (const target of targets) {
      const executable =
        target.identity.kind === 'apple' ? 'AGH Computer Use.app/Contents/MacOS/Helper' : target.entry
      const { input, trust } = bundle(target, zip([executable]))
      expect(
        validateDistribution(input, { ...trust, triple: target.triple, identity: target.identity }).manifest,
      ).toMatchObject(target)
    }
  })
  it.each<Partial<Manifest>>([
    { helperBuild: '../release' },
    { provider: '@agnes/cua-macos' },
    { triple: 'linux-arm64' },
    { channel: 'debug' },
    { identity: { kind: 'linux', id: 'wrong', publisher: 'test' } },
    { protocol: { min: 3, max: 5 } },
    { contractSha256: 'A'.repeat(64) },
    { expandedBytes: 3 },
    { entry: 'run.sh' },
    { releaseSequence: 1.5 },
  ])('rejects incompatible signed metadata %j', (patch) => {
    const { input, trust } = bundle(patch)
    expect(() => validateDistribution(input, trust)).toThrow()
  })
  it.each([
    '../escape',
    'dir/../escape',
    'C:/x',
    'dir\\name',
    'name:stream',
    'con.txt',
    entry.toUpperCase(),
    `${entry}/child`,
  ])('rejects ambiguous ZIP path %s', (path) => {
    const { input, trust } = bundle({ expandedBytes: 8 }, zip([entry, path]))
    expect(() => validateDistribution(input, trust)).toThrow()
  })
  it('rejects links, missing executables and conflicting central and local names', () => {
    const mismatch = zip([entry])
    mismatch[30] = 0x78
    for (const bytes of [zip([entry], 0o120777), zip(['other']), mismatch]) {
      const { input, trust } = bundle({}, bytes)
      expect(() => validateDistribution(input, trust)).toThrow()
    }
  })
})

function fixture() {
  const record: InstallationRecord = {
    installationId: 'product',
    revision: 0,
    current: null,
    highWater: null,
    owners: [],
    journal: null,
    last: null,
  }
  const disk: Partial<InstallationStatus> = {}
  const builds = new Map<string, string>()
  const state = {
    source: bundle() as Awaited<ReturnType<InstallerOptions['distribution']>>,
    current: '',
    previous: '',
    damaged: '',
    health: true,
    remove: true,
    restore: true,
    ticket: true,
    cleanup: true,
    fenced: true,
    locked: false,
    afterActivate: () => {},
    beforeSwitch: () => {},
  }
  let counter = 0
  const ctx = () => ({
    owner: 'local',
    requestId: `req-${++counter}`,
    expectedRevision: record.revision,
    signal,
  })
  const tx: LockedStore = {
    async read() {
      return structuredClone(record)
    },
    async save(revision, next) {
      if (!state.locked || record.revision !== revision) throw new Error('conflict')
      Object.assign(record, structuredClone(next))
    },
  }
  const platform: PlatformInstallation = {
    async inspect() {
      const build = builds.get(state.current)
      return {
        revision: record.revision,
        activeLeases: 0,
        otherOwners: record.owners.filter((x) => x !== 'local').length,
        cleanup: 'clear',
        inFlightWrites: 0,
        ...(build ? { state: 'verified' as const, installedBuild: build } : { state: 'absent' as const }),
        ...disk,
      }
    },
    async stage(m) {
      if (state.locked) throw new Error('stage under lock')
      const candidate = `file-${++counter}`
      builds.set(candidate, m.helperBuild)
      return candidate
    },
    async verify(ref) {
      if (!builds.has(ref) || ref === state.damaged) throw new Error('damaged')
    },
    async activate(ref) {
      if (record.journal?.phase !== 'switching') throw new Error('missing undo record')
      state.previous = state.current || 'absent'
      state.current = ref
      state.afterActivate()
      return state.previous
    },
    async healthCheck(ref) {
      if (!state.health || state.current !== ref) throw new Error('private path must not escape')
    },
    async restore(previous, cleanupSignal) {
      cleanupSignal.throwIfAborted()
      if (!state.restore) throw new Error('unable to recover')
      state.current = previous === 'absent' ? '' : previous
    },
    async removeOwned(ref) {
      if (!state.remove || ref !== state.current) throw new Error('busy')
      state.current = ''
    },
  }
  const options: InstallerOptions = {
    owner: 'local',
    store: {
      async locked(fn) {
        if (state.locked) throw new Error('busy')
        state.locked = true
        try {
          return await fn(tx)
        } finally {
          state.locked = false
        }
      },
      async fenceAbandoned() {
        return state.fenced
      },
    },
    async distribution() {
      return state.source
    },
    createInstallation: () => platform,
    async authorize(op, proof) {
      if (op.change === 'uninstall') return proof === 'confirm'
      if (op.change === 'rollback') return proof === 'signed' && op.release?.build === 'one'
      return true
    },
    async drain() {
      if (state.locked) throw new Error('drain under lock')
      state.beforeSwitch()
      return 'ticket'
    },
    async maintenanceValid() {
      return state.ticket
    },
    async resolveRestore() {
      return state.previous || null
    },
    async cleanup(journal) {
      if (!state.cleanup) throw new Error('busy')
      if (journal.candidate && journal.phase !== 'committed') builds.delete(journal.candidate)
      state.previous = ''
    },
    audit() {},
  }
  return { installer: createHelperInstaller(options), record, disk, state, ctx, builds }
}

describe('per-user helper installation', () => {
  it('coalesces a request, checks revision and reuses a verified shared build', async () => {
    const { installer, record, state, ctx, disk: fixtureDisk } = fixture()
    const cancelled = new AbortController()
    cancelled.abort()
    expect(await installer.install({ ...ctx(), signal: cancelled.signal })).toMatchObject({
      code: 'CANCELLED',
    })
    const request = ctx()
    const first = installer.install(request)
    const duplicate = installer.install(request)
    expect(await first).toMatchObject({ ok: true, changed: true, status: { revision: 1, state: 'verified' } })
    expect(await duplicate).toEqual(await first)
    expect(await installer.install(request)).toMatchObject({ ok: true, changed: false })
    expect(await installer.install({ ...ctx(), expectedRevision: 0 })).toMatchObject({
      code: 'STALE_REVISION',
    })
    expect(await installer.install({ ...ctx(), owner: 'other' })).toMatchObject({ code: 'DENIED' })
    const installed = state.current
    Object.assign(fixtureDisk, { revision: 0 })
    expect(await installer.verify(signal)).toMatchObject({ state: 'unknown' })
    delete fixtureDisk.revision
    record.owners = ['other']
    expect(await installer.install(ctx())).toMatchObject({
      ok: true,
      changed: true,
      status: { otherOwners: 1 },
    })
    expect(record.owners).toEqual(['other', 'local'])
    expect(state.current).toBe(installed)
  })
  it('refuses missing or untrusted releases, uncertain ownership and outstanding work before staging', async () => {
    const { installer, state, ctx, builds, disk } = fixture()
    state.source = null
    expect(await installer.install(ctx())).toMatchObject({ code: 'NOT_BUNDLED' })
    state.source = bundle({ channel: 'debug' })
    expect(await installer.install(ctx())).toMatchObject({ code: 'UNTRUSTED_DISTRIBUTION' })
    state.source = bundle()
    for (const patch of [
      { state: 'foreign' },
      { state: 'unknown' },
      { state: 'absent', cleanup: 'unknown' },
      { cleanup: 'clear', activeLeases: 1 },
    ]) {
      Object.assign(disk, patch)
      expect(await installer.install(ctx())).toMatchObject({ ok: false })
    }
    expect(builds.size).toBe(0)
  })
  it('restores absence after a failed handshake and the prior installation after cancellation during switch', async () => {
    const { installer, state, ctx, record, builds } = fixture()
    state.health = false
    expect(await installer.install(ctx())).toMatchObject({
      ok: false,
      code: 'INSTALL_FAILED',
      status: { state: 'absent' },
    })
    expect(builds.size).toBe(0)
    expect(record.owners).toEqual([])
    state.health = true
    await installer.install(ctx())
    const previous = record.current
    state.source = bundle({ helperBuild: 'two', releaseSequence: 2 })
    const cancel = new AbortController()
    state.afterActivate = () => cancel.abort()
    expect(await installer.upgrade({ ...ctx(), signal: cancel.signal })).toMatchObject({ code: 'CANCELLED' })
    expect(state.current).toBe(previous)
    expect(record.highWater?.sequence).toBe(1)
  })
  it('quarantines ambiguous switches until fenced recovery and never restores a committed change', async () => {
    const { installer, state, ctx, record } = fixture()
    state.afterActivate = () => {
      throw new Error('lost return value')
    }
    state.restore = false
    expect(await installer.install(ctx())).toMatchObject({
      code: 'RECOVERY_REQUIRED',
      status: { state: 'unknown' },
    })
    expect(record.journal?.phase).toBe('switching')
    state.fenced = false
    await expect(installer.recover()).rejects.toThrow('UPDATE_DEFERRED')
    state.fenced = true
    state.restore = true
    state.cleanup = false
    await expect(installer.recover()).rejects.toThrow()
    expect(record.journal?.phase).toBe('restored')
    state.restore = false
    state.cleanup = true
    await installer.recover()
    expect(state.current).toBe('')
    state.afterActivate = () => {}
    state.cleanup = false
    expect(await installer.install(ctx())).toMatchObject({ code: 'RECOVERY_REQUIRED' })
    expect(record.journal?.phase).toBe('committed')
    state.cleanup = true
    await installer.recover()
    expect(await installer.verify(signal)).toMatchObject({ state: 'verified', installedBuild: 'one' })
  })
  it('requires explicit repair of a damaged installation with the identical signed release', async () => {
    const { installer, state, ctx } = fixture()
    await installer.install(ctx())
    state.damaged = state.current
    expect(await installer.verify(signal)).toMatchObject({ state: 'damaged' })
    expect(await installer.inspect(signal)).toMatchObject({ state: 'damaged' })
    expect(await installer.install(ctx())).toMatchObject({ code: 'REPAIR_REQUIRED' })
    state.source = bundle({ helperBuild: 'other' })
    expect(await installer.repair(ctx())).toMatchObject({ code: 'RELEASE_CONFLICT' })
    state.source = bundle()
    expect(await installer.repair(ctx())).toMatchObject({ ok: true, changed: true })
    expect(state.current).not.toBe(state.damaged)
  })
  it('rechecks coordination and writes after drain, and accepts rollback only under fresh signed authority', async () => {
    const { installer, disk, state, record, ctx } = fixture()
    await installer.install(ctx())
    state.source = bundle({ helperBuild: 'two', releaseSequence: 2 })
    state.source = { ...state.source, trust: { ...state.source.trust, minimumSequence: 2 } }
    expect(await installer.install(ctx())).toMatchObject({ code: 'INCOMPATIBLE' })
    state.ticket = false
    expect(await installer.upgrade(ctx())).toMatchObject({ code: 'UPDATE_DEFERRED' })
    state.ticket = true
    state.beforeSwitch = () => Object.assign(disk, { inFlightWrites: 1 })
    expect(await installer.upgrade(ctx())).toMatchObject({ code: 'UPDATE_DEFERRED' })
    state.beforeSwitch = () => Object.assign(disk, { inFlightWrites: 0 })
    expect(await installer.upgrade(ctx())).toMatchObject({ ok: true, status: { installedBuild: 'two' } })
    state.source = bundle()
    expect(await installer.install(ctx())).toMatchObject({
      changed: false,
      status: { installedBuild: 'two' },
    })
    expect(await installer.rollback(ctx(), 'signed')).toMatchObject({ code: 'DOWNGRADE_REFUSED' })
    state.source = bundle({ releaseSequence: 3 })
    expect(await installer.rollback(ctx(), 'invented')).toMatchObject({ code: 'DENIED' })
    expect(await installer.rollback(ctx(), 'signed')).toMatchObject({
      ok: true,
      status: { installedBuild: 'one' },
    })
    expect(record.highWater?.sequence).toBe(3)
  })
  it('detaches a shared owner and requires renewed confirmation for pending last-owner removal', async () => {
    const { installer, state, ctx, record, disk } = fixture()
    await installer.install(ctx())
    record.owners = ['local', 'other']
    Object.assign(disk, { activeLeases: 1 })
    expect(await installer.uninstall(ctx(), 'expired')).toMatchObject({ code: 'DENIED' })
    expect(await installer.uninstall(ctx(), 'confirm')).toMatchObject({
      ok: true,
      status: { state: 'verified' },
    })
    expect(record.owners).toEqual(['other'])
    record.owners = ['local']
    expect(await installer.uninstall(ctx(), 'confirm')).toMatchObject({ code: 'REMOVAL_PENDING' })
    Object.assign(disk, { activeLeases: 0 })
    state.remove = false
    expect(await installer.uninstall(ctx(), 'confirm')).toMatchObject({ code: 'REMOVAL_PENDING' })
    expect(record.journal?.phase).toBe('removing')
    state.remove = true
    state.fenced = false
    expect(await installer.uninstall(ctx(), 'confirm')).toMatchObject({ code: 'REMOVAL_PENDING' })
    state.fenced = true
    expect(await installer.uninstall(ctx(), 'expired')).toMatchObject({ code: 'DENIED' })
    expect(await installer.uninstall(ctx(), 'confirm')).toMatchObject({
      ok: true,
      status: { state: 'absent' },
    })
    expect(record.owners).toEqual([])
    expect(record.highWater?.sequence).toBe(1)
  })
})

describe('local permission guide', () => {
  function guideFixture(disconnectDuringOpen = false) {
    const lifetime = new AbortController()
    const snapshot: PermissionSnapshot = {
      kind: 'accessibility',
      helperBuild: 'one',
      processEpoch: 2,
      revision: 3,
      state: 'not_granted',
      checkedAt: '2026-12-18T00:00:00Z',
    }
    const state = { interactive: true, paused: false, visible: false, used: false, snapshot }
    const guide = createPermissionGuide({
      binding: {
        owner: 'local',
        helperBuild: 'one',
        processEpoch: 2,
        minRevision: 3,
        lifetime: lifetime.signal,
      },
      current: () => state.interactive,
      async begin(_binding, _kind, gesture) {
        if (state.used || gesture !== 'gesture') throw new Error('DENIED')
        state.used = true
        state.paused = true
        return () => {
          state.paused = false
        }
      },
      platform: {
        async probe() {
          return state.snapshot
        },
        async present() {
          state.visible = true
          if (disconnectDuringOpen) lifetime.abort()
          return { guideId: 'window' }
        },
        async dismiss() {
          state.visible = false
        },
      },
    })
    return { state, guide, lifetime }
  }
  it('never infers a grant from presentation or stale callbacks and releases only the matching guide', async () => {
    const { state, guide } = guideFixture()
    state.interactive = false
    await expect(guide.present('accessibility', 'gesture', signal)).rejects.toThrow('DENIED')
    state.interactive = true
    await expect(guide.present('accessibility', 'forged', signal)).rejects.toThrow('DENIED')
    expect(state.visible).toBe(false)
    await guide.present('accessibility', 'gesture', signal)
    await expect(guide.dismiss('other')).rejects.toThrow('STALE_GUIDE')
    const granted: PermissionSnapshot = { ...state.snapshot, revision: 4, state: 'granted' }
    for (const patch of [
      { processEpoch: 1 },
      { helperBuild: 'old' },
      { revision: 2 },
      { kind: 'input_monitoring' as const },
    ]) {
      state.snapshot = { ...granted, ...patch }
      await expect(guide.probe('accessibility', signal)).rejects.toThrow('STALE_PERMISSION')
      expect(state.paused).toBe(true)
    }
    state.snapshot = granted
    expect(await guide.probe('accessibility', signal)).toEqual(granted)
    expect(state).toMatchObject({ visible: false, paused: false })
    await expect(guide.present('accessibility', 'gesture', signal)).rejects.toThrow('GUIDE_UNAVAILABLE')
  })
  it('dismisses on lifetime revocation and refuses callbacks after disconnect', async () => {
    const { state, guide, lifetime } = guideFixture()
    await guide.present('accessibility', 'gesture', signal)
    lifetime.abort()
    await guide.dispose()
    expect(state).toMatchObject({ visible: false, paused: false })
    await expect(guide.probe('accessibility', signal)).rejects.toThrow()
    const late = guideFixture(true)
    await expect(late.guide.present('accessibility', 'gesture', signal)).rejects.toThrow()
    await late.guide.dispose()
    expect(late.state).toMatchObject({ visible: false, paused: false })
  })
})
