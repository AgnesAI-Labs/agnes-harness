import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { executable } from '../src/files.js'
import { windowsInstaller } from '../src/install.js'

vi.mock('node:child_process', () => ({
  spawnSync: () => ({ status: 0, stdout: Buffer.from('agh-cu-v2') }),
}))
vi.mock('../src/pair.js', async (original) => ({
  ...(await original<typeof import('../src/pair.js')>()),
  windowsArchitecture: () => 'x64',
  paired: () => ({
    digest: 'a'.repeat(64),
    manifest: { releaseSequence: 1, helperBuild: 'test' },
    tree: new Map<string, Buffer | null>([
      ['', null],
      [executable, Buffer.from('test')],
    ]),
  }),
}))

const payload = { manifest: '', signature: '', archive: '', publicKey: '', contractSha256: '' }
const roots: string[] = []
afterEach(() => {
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
  const app = join(local, 'Agnes Harness', 'Computer Use')
  expect(first.verify).toThrow('NOT_INSTALLED')
  expect(existsSync(join(local, 'Agnes Harness'))).toBe(false)
  first.install()
  expect(first.verify().app).toBe(app)
  expect(readFileSync(join(app, executable), 'utf8')).toBe('test')
  const second = windowsInstaller(payload, { ...scope, home: join(home, 'other') }, env)
  second.install()
  expect(first.uninstall()).toBe('retained')
  expect(second.verify().app).toBe(app)
  expect(second.uninstall()).toBe('removed')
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
