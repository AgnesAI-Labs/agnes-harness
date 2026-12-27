import { basename, join, resolve } from 'node:path'
import { beforeEach, expect, it, vi } from 'vitest'
import { acceptance } from '../scripts/acceptance.mjs'

// Exercise argument and environment dispatch without any CLI, native tool,
// real registration, signing key, or permission probe.
const fake = vi.hoisted(() => ({
  report: vi.fn(),
  exec: vi.fn<(bin: string, argv: string[], options: { env: NodeJS.ProcessEnv; cwd: string }) => string>(),
  verify: vi.fn(() => ({ archive: 'YQ==', debugIdentity: 'signer' })),
  registry: vi.fn(),
  file: vi.fn(() => true),
  remove: vi.fn(),
}))
vi.mock('node:child_process', () => ({ execFileSync: fake.exec }))
vi.mock('node:os', () => ({ tmpdir: () => 'tmp', userInfo: () => ({ homedir: 'fixture' }) }))
vi.mock('node:fs', () => ({
  mkdtempSync: () => 'isolated',
  rmSync: fake.remove,
  lstatSync: () => ({ isFile: fake.file }),
  readFileSync: (file: string) =>
    file.endsWith('47c.json')
      ? JSON.stringify(fake.report())
      : file.endsWith('helper.zip')
        ? Buffer.from('a')
        : JSON.stringify({
            platform: 'darwin',
            arch: process.arch,
            nodeVersion: process.version,
            runtimeId: 'id',
          }),
}))
vi.mock('../scripts/artifact.mjs', () => ({
  verifyDebug: fake.verify,
  runtimeDigest: () => 'id',
  triple: 'darwin-arm64',
}))
vi.mock('tsx/cjs/api', () => ({
  require(path: string) {
    if (path === '../src/pair.ts')
      return {
        paired: () => ({ digest: 'hash', manifest: { helperBuild: 'build', releaseSequence: 1 } }),
        verifyApp: () => 'root',
      }
    if (path === '../src/registry.ts')
      return { readRegistry: fake.registry, ownerRef: ({ profile }: { profile: string }) => profile }
    if (path === '../src/files.ts') return { name: 'fixture.app' }
    throw Error('Unexpected native import')
  },
}))

const entry = {
  revision: 2,
  owners: ['local-dev'],
  current: { digest: 'hash', root: 'root', build: 'build', sequence: 1 },
}
const env = {
  AGH_HOME: resolve('registered'),
  AGH_CUA_MACOS_ACTIONS: '1',
  AGH_CUA_MACOS_CHAT: 'calibrate',
  AGH_CUA_MACOS_LIVE: '1',
  AGH_CUA_NOTES_WRITE: 'create-one',
  agh_cua_textedit: '1',
  AGH_CU_DEBUG_IDENTITY: 'signer',
}
beforeEach(() => {
  vi.clearAllMocks()
  fake.exec.mockReset()
  fake.registry.mockReturnValue(entry)
})

function lastCommand() {
  const command = fake.exec.mock.calls.at(-1)
  if (!command) throw Error('Expected a simulated command')
  return command
}

it('routes both portable flags only to the approved mock suites even with ambient action flags', async () => {
  for (const [flag, platform] of [
    ['--26m', 'darwin'],
    ['--26m-b', 'win32'],
  ] as const) {
    await acceptance([flag], env, platform)
    const [, argv, { cwd, env: child }] = lastCommand()
    expect(argv.slice(0, 4)).toEqual(['tools/toolchain/run.mjs', 'exec', 'vitest', 'run'])
    expect(argv.filter((arg) => arg.endsWith('.test.ts')).sort()).toEqual(
      [
        'computer-use/cua-contract/test/wire',
        'computer-use/cua/test/tool',
        'computer-use/computer-use/test/desktop',
        'computer-use/cua-macos/test/acceptance',
        'computer-use/cua/test/protocol',
        'computer-use/cua/test/action-matrix',
        'computer-use/cua/test/native-client',
        'computer-use/computer-use/test/connection',
        'computer-use/computer-use/test/method-review',
        'computer-use/computer-use/test/packaged',
        'computer-use/computer-use/test/boundaries',
        'desktop/test/computer-session.e2e',
        'computer-use/cua-windows/test/protocol',
      ]
        .map((file) => join(cwd, 'packages', `${file}.test.ts`))
        .sort(),
    )
    expect(argv).toEqual(expect.arrayContaining(['--root', 'packages', '--maxWorkers=1', '--retry=0']))
    expect(child.AGH_HOME).toBe('isolated')
    expect(Object.keys(child).filter((key) => /^AGH_CUA?_/i.test(key))).toEqual([])
  }
  expect(fake.exec).toHaveBeenCalledTimes(2)
  expect(fake.verify).not.toHaveBeenCalled()
  fake.file.mockReturnValueOnce(false)
  await expect(acceptance(['--26m-b'], env, 'darwin')).rejects.toThrow('Missing 26M-B test')
  expect(fake.exec).toHaveBeenCalledTimes(2)
})

it('runs 47C only with offline fixtures and rejects skipped, missing or empty results', async () => {
  const run = () => acceptance(['--47c'], env, 'darwin')
  const rows = () =>
    lastCommand()[1]
      .filter((file) => file.endsWith('.test.ts'))
      .map((name) => ({ name, status: 'passed', assertionResults: [{ status: 'passed' }] }))
  fake.report.mockImplementation(() => ({ testResults: rows() }))
  await run()
  const [, args, { env: child }] = lastCommand()
  expect(args).toContain('--retry=0')
  expect(args).toContain('--reporter=json')
  for (const suite of [
    'connection',
    'launch',
    'targets',
    'state-page-delivery',
    'receipt-chain',
    'receipts',
    'native-client',
    'action-matrix',
  ])
    expect(args.some((file) => basename(file) === `${suite}.test.ts`)).toBe(true)
  expect(Object.keys(child).filter((key) => /^AGH_CUA?_/i.test(key))).toEqual([])
  expect(fake.verify).not.toHaveBeenCalled()
  for (const fault of ['missing', 'empty', 'skipped', 'failed']) {
    const testResults = rows()
    const first = testResults[0]
    if (!first) throw new Error('missing fixture')
    if (fault === 'missing') testResults.pop()
    else if (fault === 'empty') first.assertionResults = []
    else first.assertionResults = [{ status: fault }]
    fake.report.mockReturnValueOnce({ testResults })
    await expect(run()).rejects.toThrow('47C')
  }
})

it('blocks implicit native actions and ambiguous flags before any subprocess or verification', async () => {
  for (const args of [[], ['--document'], ['--actions'], ['--26m-c']]) {
    for (const value of [undefined, '0', 'true'])
      await expect(acceptance(args, { ...env, AGH_CUA_MACOS_ACTIONS: value }, 'darwin')).rejects.toThrow(
        'AGH_CUA_MACOS_ACTIONS=1',
      )
  }
  await expect(acceptance(['--26m-b', '--actions'], env, 'darwin')).rejects.toThrow('Unknown')
  await expect(acceptance(['--26m-c'], env, 'win32')).rejects.toThrow('requires a Mac')
  expect(fake.exec).not.toHaveBeenCalled()
  expect(fake.verify).not.toHaveBeenCalled()
})

it('limits signed preflight to an existing owner and a ready status with an unchanged registry', async () => {
  const check = () => acceptance(['--26m-a'], env, 'darwin')
  await expect(acceptance(['--26m-a'], {}, 'darwin')).rejects.toThrow('AGH_HOME')
  expect(fake.verify).not.toHaveBeenCalled()
  fake.registry.mockReturnValueOnce(undefined)
  await expect(check()).rejects.toThrow('managed debug installation')
  fake.registry.mockReturnValueOnce({ ...entry, owners: ['other'] })
  await expect(check()).rejects.toThrow('registered profile')
  expect(fake.exec).not.toHaveBeenCalled()
  const ready = {
    installed: true,
    channel: 'debug',
    app: join('fixture', 'Applications', 'fixture.app'),
    helperBuild: 'build',
    connection: 'verified',
    available: true,
    locked: false,
    ready: true,
    permissions: { accessibility: true, screenRecording: true },
  }
  fake.exec.mockReturnValue(JSON.stringify(ready))
  await check()
  for (const change of [
    { permissions: { accessibility: false, screenRecording: true } },
    { permissions: { accessibility: true, screenRecording: false } },
    { installed: false },
    { helperBuild: 'other' },
    { locked: true },
    { connection: 'timeout' },
    { inputIsolated: true },
    { ready: false },
  ]) {
    fake.exec.mockReturnValueOnce(JSON.stringify({ ...ready, ...change }))
    await expect(check()).rejects.toThrow('26M-A requires')
  }
  fake.registry.mockReturnValueOnce(entry).mockReturnValueOnce({ ...entry, revision: 4 })
  await expect(check()).rejects.toThrow('26M-A registration changed')
  for (const [, args, options] of fake.exec.mock.calls) {
    expect(args).toEqual([expect.stringMatching(/agnes\.mjs$/), 'computer-use', 'status', '--json'])
    expect(options.cwd).toBe('isolated')
    expect(options.env).toMatchObject({
      HOME: 'isolated',
      AGH_HOME: env.AGH_HOME,
      AGNES_PROFILE: 'local-dev',
    })
    expect(options.env).not.toHaveProperty('AGH_CUA_MACOS_LIVE')
  }
})

it('isolates the signed sample document and keeps attended Notes out of native suites', async () => {
  const file = 'packages/computer-use/cua-macos/test/install.e2e.test.ts'
  await acceptance(['--document'], env, 'darwin')
  expect(lastCommand()[1].slice(4)).toEqual([
    file,
    '-t',
    '^creates one isolated document and verifies its text through the signed helper$',
    '--retry=0',
    '--maxWorkers=1',
  ])
  expect(lastCommand()[2].env).not.toHaveProperty('AGH_CUA_NOTES_WRITE')
  await acceptance(['--actions'], env, 'darwin')
  expect(lastCommand()[1].slice(4)).toEqual([
    'packages/computer-use/cua/test/action-matrix.test.ts',
    'packages/computer-use/cua/test/native-client.test.ts',
    file,
    'packages/computer-use/cua-macos/test/desktop.e2e.test.ts',
    'packages/computer-use/computer-use/test/platforms/macos/desktop.e2e.test.ts',
    '--retry=0',
    '--maxWorkers=1',
  ])
  expect(lastCommand()[2].env).not.toHaveProperty('AGH_CUA_NOTES_WRITE')
  await acceptance([], env, 'darwin')
  expect(lastCommand()[1].slice(4)).toEqual([
    'packages/computer-use/cua-macos/test/',
    'packages/computer-use/cua/test/action-matrix.test.ts',
    'packages/computer-use/cua/test/native-client.test.ts',
    'packages/computer-use/computer-use/test/',
    '--retry=0',
    '--maxWorkers=1',
  ])
  expect(lastCommand()[2].env).not.toHaveProperty('AGH_CUA_NOTES_WRITE')
  expect(fake.verify).not.toHaveBeenCalled()
})

it('keeps the signed action suite serial and checks temporary owner cleanup even after failure', async () => {
  const check = () => acceptance(['--26m-c'], env, 'darwin')
  fake.registry.mockReturnValueOnce(entry).mockReturnValueOnce({ ...entry, revision: 4 })
  await check()
  const [, argv, options] = lastCommand()
  expect(argv.slice(4)).toEqual([
    'packages/cli/test/mac-native-chat.e2e.test.ts',
    'packages/computer-use/computer-use/test/platforms/macos/desktop.e2e.test.ts',
    'packages/computer-use/computer-use/test/platforms/macos/summary.e2e.test.ts',
    '--retry=0',
    '--maxWorkers=1',
  ])
  expect(options.env).toMatchObject({ AGH_CUA_MACOS_LIVE: '1', AGH_CUA_MACOS_CHAT: '1' })
  expect(options.env).not.toHaveProperty('AGH_CUA_NOTES_WRITE')
  fake.exec.mockImplementation((_bin, args) => {
    if (args.includes('vitest')) throw Error('fixture failure')
    return ''
  })
  await expect(check()).rejects.toThrow('temporary CLI registration')
  expect(fake.remove).toHaveBeenLastCalledWith('isolated', { recursive: true, force: true })
})
