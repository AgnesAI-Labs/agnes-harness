import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { createNativeDial } from '@agnes/cua/native-client'
import { packet } from '@agnes/cua-contract/wire'
import { expect, it, onTestFinished } from 'vitest'
import { createProvider } from '../src/index.js'

const root = new URL(`../dist/native/darwin-${process.arch}/`, import.meta.url)
// The diagnostic process has no AX or app selection. Exercise it directly
// from swift build as well as from an already packaged debug artifact.
const debugWorker = process.env.AGH_CUA_DIAGNOSTIC_BIN
const bin = fileURLToPath(new URL('raw/AGH Computer Use', root))
const staged = new URL('staged/manifest.json', root)
it.skipIf(process.platform !== 'darwin' || (!debugWorker && (!existsSync(bin) || !existsSync(staged))))(
  'negotiates private lanes with the debug Swift process and revokes its diagnostic lease',
  () => exercise(debugWorker ?? bin, ['--diagnostic-ipc']),
  10000,
)

it.skipIf(process.env.AGH_CUA_DENIED_LAB !== '1')(
  'pairs and revokes diagnostic lanes through an independent signed app without desktop authority',
  async () => {
    const directory = mkdtempSync(join(realpathSync(tmpdir()), 'agh-private-lanes-'))
    onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
    execFileSync('/usr/bin/unzip', ['-q', fileURLToPath(new URL('staged/helper.zip', root)), '-d', directory])
    const worker = join(directory, 'AGH Computer Use.app/Contents/MacOS/AGH Computer Use')
    await exercise(worker, [
      '--launch',
      '--diagnostic-ipc',
      createHash('sha256').update(readFileSync(worker)).digest('hex'),
    ])
  },
  15000,
)

async function exercise(executable: string, args: string[]) {
  const manifest =
    executable === debugWorker
      ? Buffer.from(
          JSON.stringify({
            channel: 'debug',
            helperBuild: 'test+debug',
            contractSha256: 'b'.repeat(64),
            capabilitySet: 'diagnostics-v1',
          }),
        )
      : readFileSync(staged)
  const { channel, helperBuild, contractSha256, capabilitySet, identity } = JSON.parse(manifest.toString())
  expect(channel).toBe('debug')
  // --diagnostic-ipc must deny actions even inside an execution-capable app.
  const fixed = executable !== debugWorker && /^[A-F0-9]{40}$/.test(identity?.publisher)
  expect(capabilitySet).toBe(fixed ? 'macos-ax-v1' : 'diagnostics-v1')
  const spec = {
    platform: 'darwin',
    arch: process.arch as 'x64' | 'arm64',
    protocol: 2,
    device: 'fixture',
    desktop: 'seat',
    helperBuild,
    manifestDigest: createHash('sha256').update(manifest).digest('hex'),
  } as const
  const signal = AbortSignal.timeout(9000)
  const processHandle = spawn(executable, args, {
    stdio: ['pipe', 'pipe', 'ignore', 'pipe', 'pipe'],
    env: {},
  })
  const exit = once(processHandle, 'exit')
  try {
    const { stdin, stdout } = processHandle
    if (!stdin || !stdout) throw new Error('Missing work pipe')
    const control = processHandle.stdio[3] as Duplex
    const secretPipe = processHandle.stdio[4] as Duplex
    // The diagnostic process authenticates transport lanes but provides no
    // execution inspection. Exercise its diagnostic lease at that boundary.
    const dial = createNativeDial(async () => {
      const key = randomBytes(32)
      secretPipe.end(
        packet(Buffer.from(JSON.stringify({ ...spec, contractSha256, secret: key.toString('base64') }))),
      )
      return {
        verifiedPeer: spec,
        role: 'execution',
        pairingKey: key,
        contractSha256,
        work: { incoming: stdout, send: (bytes) => stdin.write(bytes) },
        control: { incoming: control, send: (bytes) => control.write(bytes) },
        grantCurrent: (_, revision) => revision === 1,
        close() {
          stdin.end()
          control.end()
        },
      }
    })
    const conn = await dial(spec, signal)
    const owner = {
      actor: 'user',
      profile: 'test',
      generation: 'v1',
      device: 'fixture',
      desktop: 'seat',
      rootId: 'root',
      session: 'session',
      lane: 'main',
      toolUseId: 'tool',
      cancelEpoch: 0,
      definitionFingerprint: 'tool',
      permissionMode: 'app',
    } as const
    const lease = await conn.open(owner, signal)
    for (const other of [{ session: 'second' }, { lane: 'review' }, { actor: 'other' }]) {
      await expect(conn.open({ ...owner, ...other }, signal)).rejects.toThrow('RESOURCE_BUSY')
    }
    // A paired diagnostic pipe has no selected process or desktop grant.
    const select = (active: typeof lease) =>
      conn.operate(
        active,
        {
          toolUseId: owner.toolUseId,
          operationId: randomUUID(),
          request: JSON.stringify({ method: 'getApp', params: { selector: 'selected' } }),
          grantRevision: 1,
          cancelEpoch: active.epoch,
          permit: randomBytes(32).toString('base64'),
        },
        signal,
      )
    await expect(select(lease)).rejects.toThrow('DENIED')
    const stopped = { epoch: 1, cleanup: 'clear', inFlight: [] }
    expect(await conn.interrupt({ leaseId: lease.id, epoch: 1 }, 'revoke', signal)).toEqual(stopped)
    await expect(select(lease)).rejects.toThrow()
    expect(await conn.close(lease, signal)).toEqual(stopped)
    await expect(conn.open({ ...owner, session: 'second' }, signal)).rejects.toThrow('RESOURCE_BUSY')
    await expect(conn.open(owner, signal)).rejects.toThrow('STALE_TARGET')
    const fresh = await conn.open({ ...owner, cancelEpoch: 1 }, signal)
    expect(fresh.id).not.toBe(lease.id)
    if (args[0] === '--launch') {
      // Neither Host lane has been closed. Losing only the broker must
      // terminate the independent instance and invalidate its active lease.
      const lost = once(stdout, 'end', { signal: AbortSignal.timeout(3000) })
      expect(processHandle.kill()).toBe(true)
      await lost
      await expect(select(fresh)).rejects.toThrow()
    } else {
      await conn.close(fresh, signal)
      // Even a live, authenticated channel cannot become an execution device.
      await expect(createProvider(async () => conn).connect(spec, signal)).rejects.toThrow(
        'UNVERIFIED_HELPER',
      )
    }
    await conn.dispose()
  } finally {
    processHandle.kill()
    await exit
  }
}
