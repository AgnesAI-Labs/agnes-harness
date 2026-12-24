import { expect, it, vi } from 'vitest'
import { probe } from '../src/runtime/mac-device.js'

const state = vi.hoisted(() => ({ app: [false, false], worker: 'denied', calls: [] as string[] }))
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFileSync(file: string, args: string[]) {
    if (file === '/usr/bin/open') throw new Error('unexpected fallback probe')
    state.calls.push(args.join(' '))
    if (args[0] === '--desktop-peer-status') {
      if (state.worker === 'mismatch') return Buffer.from('mismatch')
      if (state.worker === 'spoof') return Buffer.from('ready')
      if (state.worker === 'offline') throw new Error('not running')
      return Buffer.from('verified\n')
    }
    if (args[0] === '--catalog-check') return Buffer.from('agh-cu-catalog-v2')
    if (args[0] === '--guide-check' && state.worker === 'isolated') return Buffer.from('input-isolated')
    if (args[0] === '--guide-check' && state.worker === 'paired') throw Error('busy')
    if (args[0] === '--guide-check') return Buffer.from('agh-cu-guide-v1')
    // Build 17: Electron's child lacks both permissions even when the app has them.
    if (args[0] === '--probe') return Buffer.from('{"accessibility":false,"screen":false}')
    if (args.join(' ') !== '--launch --capability-status test' || state.worker === 'unreachable')
      throw new Error('unavailable')
    if (state.worker === 'timeout') throw Object.assign(new Error(), { status: 75 })
    if (state.worker === 'version') throw Object.assign(new Error(), { status: 78 })
    if (state.worker === 'invalid') return Buffer.from('{}')
    return Buffer.from(
      JSON.stringify({
        accessibility: state.app[0],
        screen: state.app[1],
        locked: state.worker === 'locked',
        inputMonitoring: false,
      }),
    )
  },
}))

it.each([
  [false, false, 'ready', false],
  [true, false, 'ready', false],
  [false, true, 'ready', false],
  [true, true, 'unreachable', false],
  [true, true, 'invalid', false],
  [true, true, 'locked', false],
  [true, true, 'isolated', false],
  [true, true, 'timeout', false],
  [true, true, 'version', false],
  [true, true, 'ready', true],
] as const)(
  'app AX %s, screen %s, authenticated worker %s gives ready %s',
  async (ax, screen, worker, ready) => {
    for (const release of [true, false]) {
      state.app = [ax, screen]
      state.worker = worker
      state.calls = []
      const status = await probe({
        app: '/Applications/AGH Computer Use.app',
        helperBuild: release ? '1.2.0+release' : '1.2.0+debug',
        ...(release ? { channel: 'release' as const, teamId: 'ABCDE12345' } : {}),
        manifestDigest: 'test',
        executableSha256: 'test',
        contractSha256: 'test',
      })
      const connected = ['ready', 'locked', 'isolated'].includes(worker)
      expect(status.inputIsolated === true).toBe(worker === 'isolated')
      expect(status.permissions).toEqual({
        accessibility: connected ? ax : null,
        screenRecording: connected ? screen : null,
      })
      expect(status).toMatchObject({
        channel: release ? 'release' : 'debug',
        available: connected && worker !== 'isolated',
        ready,
      })
      expect(status.connection).toBe(
        connected ? 'verified' : ['invalid', 'unreachable'].includes(worker) ? 'unavailable' : worker,
      )
      expect(state.calls).toEqual([
        '--launch --capability-status test',
        ...(connected ? ['--guide-check'] : []),
      ])
    }
  },
)

it.each([
  ['paired', 'verified', true],
  ['ready', 'verified', true],
  ['mismatch', 'mismatch', false],
  ['spoof', 'unavailable', false],
  ['offline', 'unavailable', false],
] as const)('checks Desktop peer independently of TCC: %s', async (worker, desktopPeer, ready) => {
  state.app = [true, true]
  state.worker = worker
  state.calls = []
  const result = await probe(
    {
      app: '/Applications/AGH Computer Use.app',
      helperBuild: '1.2.0+debug',
      manifestDigest: 'test',
      executableSha256: 'test',
      contractSha256: 'test',
    },
    '/tmp/agh-control-abcdef/owner.sock',
    worker === 'paired',
  )
  expect(result).toMatchObject({
    desktopPeer,
    ready,
    connection: 'verified',
    permissions: { accessibility: true, screenRecording: true },
  })
  expect(state.calls.some((call) => call.includes('--desktop-session'))).toBe(false)
})
