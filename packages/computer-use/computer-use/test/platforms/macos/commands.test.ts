import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { withLease } from '@agnes/cua-macos/device'
import { executable } from '@agnes/cua-macos/files'
import type { MacPayload } from '@agnes/cua-macos/install'
import { expect, it, onTestFinished, vi } from 'vitest'
import { runMacCommand } from '../../../src/platforms/macos/commands.js'

const local = vi.hoisted(() => ({ home: '', execute: vi.fn(), verify: vi.fn() }))
vi.mock('node:os', async (load) => ({
  ...(await load<typeof import('node:os')>()),
  userInfo: () => ({ homedir: local.home, uid: process.getuid?.() }),
}))
vi.mock('node:child_process', () => ({
  execFile() {
    throw Error('Unexpected native command')
  },
  execFileSync: local.execute,
}))
vi.mock('@agnes/cua-macos/install', () => ({
  macArchitecture: () => 'arm64',
  macInstaller: (_payload: MacPayload, home: string, owner: { home: string; profile: string }) => ({
    verify: () => local.verify(home, owner),
  }),
}))

const payload: MacPayload = { manifest: '', signature: '', archive: '', publicKey: '', contractSha256: '' }
const release: MacPayload = {
  ...payload,
  channel: 'release',
  keyId: 'release-1',
  helperBuild: '1.0.0+release',
  teamId: 'ABCDE12345',
  releaseSequence: 1,
  manifestSha256: 'a'.repeat(64),
}

it('never starts a local application pairing without an interactive user or in release builds', async () => {
  const io = { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() }
  for (const command of [
    { method: 'list', params: {} },
    { method: 'find', params: { query: 'Example' } },
    { method: 'quit', params: { query: 'Example' } },
  ] as const) {
    await expect(runMacCommand(command, payload, io, true)).rejects.toThrow('TTY_REQUIRED')
    await expect(runMacCommand(command, release, io, true)).rejects.toThrow('DESKTOP_REQUIRED')
  }
  expect(io.stdout.read()).toBeNull()
  expect(io.stderr.read()).toBeNull()
  expect(local.execute).not.toHaveBeenCalled()
})

const mac = it.skipIf(process.platform !== 'darwin')

mac('stops through a verified local helper under an existing installation lease without a page', async () => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'agh-mac-command-'))
  local.home = home
  onTestFinished(() => {
    local.home = ''
    local.execute.mockReset()
    local.verify.mockReset()
    rmSync(home, { recursive: true, force: true })
  })
  const app = join(home, 'Applications', 'verified.app')
  local.verify.mockImplementation((root, owner) => {
    if (root !== home || owner.home !== home || owner.profile !== 'fixture') throw Error('DENIED')
    return { app }
  })
  const stdout = new PassThrough()
  const run = () =>
    runMacCommand(
      'stop-all',
      payload,
      {
        env: { AGH_HOME: home, AGNES_PROFILE: 'fixture' },
        stdin: new PassThrough(),
        stdout,
      },
      true,
    )
  await withLease(home, false, async () => {
    for (const isolated of [false, true]) {
      const receipt = {
        stopped: true,
        controlEpoch: 7,
        inFlight: 'unknown',
        outcome: 'unknown',
        isolated,
        cleanup: isolated ? 'unknown' : 'clear',
      }
      local.execute.mockReturnValueOnce(Buffer.from(JSON.stringify(receipt)))
      expect(await run()).toBe(isolated ? 1 : 0)
      expect(JSON.parse(stdout.read().toString())).toEqual(receipt)
      expect(local.execute).toHaveBeenLastCalledWith(
        join(app, executable),
        ['--stop-all'],
        expect.objectContaining({ env: {}, timeout: 3000 }),
      )
    }
    for (const reply of ['', '{}', '{"stopped":true,"cleanup":"clear"}']) {
      local.execute.mockReturnValueOnce(Buffer.from(reply))
      await expect(run()).rejects.toThrow('STOP_UNCONFIRMED')
      expect(stdout.read()).toBeNull()
    }
    local.execute.mockClear()
    local.verify.mockImplementationOnce(() => {
      throw Error('UNVERIFIED_HELPER')
    })
    await expect(run()).rejects.toThrow('STOP_UNCONFIRMED')
    expect(stdout.read()).toBeNull()
    expect(local.execute).not.toHaveBeenCalled()
  })
})
