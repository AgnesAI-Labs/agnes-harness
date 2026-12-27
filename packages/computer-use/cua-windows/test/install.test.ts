import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { executable } from '../src/files.js'
import { windowsInstaller } from '../src/install.js'

const fault = vi.hoisted(() => ({ registration: false }))
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  return {
    ...fs,
    renameSync(from: string, to: string) {
      if (fault.registration && to.endsWith('registry-release.json')) throw Error('registration failed')
      fs.renameSync(from, to)
    },
  }
})
vi.mock('node:child_process', () => ({
  spawnSync: () => ({ status: 0, stdout: Buffer.from('agh-cu-v2') }),
}))
vi.mock('../src/pair.js', async (original) => ({
  ...(await original<typeof import('../src/pair.js')>()),
  windowsArchitecture: () => 'x64',
  paired: ({ manifest }: { manifest: string }) => ({
    digest: (manifest || 'a').repeat(64),
    manifest: { releaseSequence: manifest === 'b' ? 2 : 1, helperBuild: 'test' },
    tree: new Map<string, Buffer | null>([
      ['', null],
      [executable, Buffer.from(manifest || 'test')],
    ]),
  }),
}))

const payload = { manifest: '', signature: '', archive: '', publicKey: '', contractSha256: '' }
const roots: string[] = []
afterEach(() => {
  fault.registration = false
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'agh-cu-'))
  roots.push(root)
  const home = join(root, 'profile')
  const local = join(root, 'Local Data')
  mkdirSync(local)
  return { home, local, scope: { home, profile: 'test' } }
}

it('shares the LocalAppData installation across owners and leaves legacy files untouched', () => {
  const { home, local, scope } = fixture()
  const old = join(home, 'Applications', 'AGH Computer Use')
  mkdirSync(old, { recursive: true })
  writeFileSync(join(old, executable), 'legacy')
  const env = { LOCALAPPDATA: local }
  const first = windowsInstaller(payload, scope, env)
  const app = join(local, 'Agnes Harness', 'Computer Use', 'a'.repeat(64))
  expect(first.verify).toThrow('NOT_INSTALLED')
  expect(existsSync(join(local, 'Agnes Harness'))).toBe(false)
  expect(first.firstInstall()).toBe(true)
  first.install()
  expect(first.firstInstall()).toBe(false)
  expect(first.verify().app).toBe(app)
  expect(readFileSync(join(app, executable), 'utf8')).toBe('test')
  const second = windowsInstaller(payload, { ...scope, home: join(home, 'other') }, env)
  second.install()
  expect(first.uninstall()).toBe('retained')
  expect(second.verify().app).toBe(app)
  expect(second.uninstall()).toBe('removed')
  expect(second.firstInstall()).toBe(false)
  expect(existsSync(app)).toBe(false)
  expect(readFileSync(join(old, executable), 'utf8')).toBe('legacy')
})

it('refuses missing or relative LocalAppData and preserves an unregistered folder', () => {
  const { local, scope } = fixture()
  for (const env of [{}, { LOCALAPPDATA: 'relative' }])
    expect(() => windowsInstaller(payload, scope, env)).toThrow('UNVERIFIED_HELPER')
  const installer = windowsInstaller(payload, scope, { LOCALAPPDATA: local })
  mkdirSync(installer.app, { recursive: true })
  const foreign = join(installer.app, 'keep.txt')
  writeFileSync(foreign, 'keep')
  expect(installer.install).toThrow('UNVERIFIED_HELPER')
  expect(readFileSync(foreign, 'utf8')).toBe('keep')
})

it('retries a failed first registration and keeps the previous generation usable until commit', () => {
  const { local, scope } = fixture()
  const env = { LOCALAPPDATA: local }
  const release = {
    ...payload,
    channel: 'release' as const,
    publisher: 'test',
    keyId: 'release-1' as const,
    helperBuild: 'test',
    releaseSequence: 1,
    manifestSha256: 'a'.repeat(64),
  }
  const first = windowsInstaller(release, scope, env)
  fault.registration = true
  expect(first.install).toThrow('INSTALL_FAILED')
  expect(first.verify).toThrow('NOT_INSTALLED')
  expect(first.firstInstall()).toBe(true)
  fault.registration = false
  const bin = join(first.app, executable)
  writeFileSync(bin, 'changed')
  expect(first.install).toThrow('UNVERIFIED_HELPER')
  writeFileSync(bin, 'test')
  windowsInstaller(release, scope, env).install()
  const previous = first.verify()
  const next = windowsInstaller(
    { ...release, manifest: 'b', manifestSha256: 'b'.repeat(64), releaseSequence: 2 },
    scope,
    env,
  )
  fault.registration = true
  expect(next.install).toThrow('INSTALL_FAILED')
  expect(first.verify()).toEqual(previous)
  fault.registration = false
  next.install()
  expect(next.verify().app).not.toBe(previous.app)
  expect(readFileSync(join(previous.app, executable), 'utf8')).toBe('test')
  expect(first.install).toThrow('DOWNGRADE_REFUSED')
  expect(first.uninstall).toThrow()
  expect(next.verify().app).toBe(next.app)
})
