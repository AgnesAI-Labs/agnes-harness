import type { Call, LaunchSpec } from '@agnes/cua-contract'
import { describe, expect, it, vi } from 'vitest'
import { codec } from '../src/native-client/codec.js'
import { nativePeer, stop } from './native-peer.js'

const spec: LaunchSpec = {
  platform: 'linux',
  arch: 'x64',
  device: 'd',
  desktop: 'desk',
  helperBuild: '1',
  manifestDigest: 'a'.repeat(64),
  protocol: 2,
}
const ctx: Call = {
  device: 'd',
  desktop: 'desk',
  actor: 'a',
  profile: 'p',
  generation: 'g',
  rootId: 'r',
  session: 's',
  lane: 'l',
  toolUseId: 't',
  cancelEpoch: 0,
  definitionFingerprint: 'f',
  permissionMode: 'app',
}
const signal = new AbortController().signal
const key = Buffer.alloc(32, 42)
const op = {
  request: JSON.stringify({ method: 'listWindows', params: { appHandle: 'a' } }),
  toolUseId: 't',
  operationId: 'op',
  permit: 'signed',
  grantRevision: 2,
  cancelEpoch: 0,
}
function fixture(fault = '') {
  return nativePeer(
    spec,
    (_, reply) => {
      if (fault !== 'hang') reply({ result: fault === 'bad' ? { injected: true } : [] })
    },
    fault,
  )
}

describe('private native client', () => {
  it('fails before open on bad peer identity or key proof', async () => {
    for (const fault of ['auth', 'identity']) {
      const f = fixture(fault)
      if (fault === 'identity') f.transport.verifiedPeer = { ...spec, desktop: 'other' }
      await expect(f.dial(spec, signal)).rejects.toThrow('CONTROL_LOST')
      expect(f.closed).toHaveBeenCalled()
      expect(f.transport.pairingKey.every((v) => v === 0)).toBe(true)
    }
  })
  it('authenticates bytes with independent lane, direction, session and replay counters', () => {
    const salt = Buffer.alloc(32, 7)
    const host = codec(key, salt, 'work', 'host')
    const frame = host
      .seal({ kind: 'response', ok: true, seq: 1, requestId: 'req', payload: 'confidential' })
      .subarray(4)
    expect(frame.includes('confidential')).toBe(false)
    const peer = codec(key, salt, 'work', 'helper')
    expect(peer.open(frame)).toMatchObject({ payload: 'confidential' })
    for (const bad of [
      peer,
      host,
      codec(key, salt, 'control', 'helper'),
      codec(key, Buffer.alloc(32), 'work', 'helper'),
    ]) {
      expect(() => bad.open(frame)).toThrow()
    }
    const changed = JSON.parse(frame.toString())
    changed.body = (changed.body[0] === 'A' ? 'B' : 'A') + changed.body.slice(1)
    expect(() => codec(key, salt, 'work', 'helper').open(Buffer.from(JSON.stringify(changed)))).toThrow()
  })
  it('carries method parameters and bare results on a live Mac lease', async () => {
    const mac = { ...spec, platform: 'darwin' } as const
    const request = JSON.stringify({ method: 'listWindows', params: { appHandle: 'a' } })
    const call = {
      request,
      toolUseId: 'read-1',
      operationId: 'op',
      grantRevision: 1,
      cancelEpoch: 0,
      permit: 'signed',
    }
    const peer = nativePeer(mac, ({ header, payload }, reply) => {
      expect(header.method).toBe('operate')
      expect(payload).toEqual(call)
      reply({ result: [] })
    })
    const conn = await peer.dial(mac, signal)
    try {
      const lease = await conn.open(ctx, signal)
      await expect(conn.operate(lease, { ...call, cancelEpoch: 1 }, signal)).rejects.toThrow()
      await expect(conn.operate(lease, call, signal)).resolves.toEqual([])
      await conn.close(lease, signal)
      await expect(conn.operate(lease, call, signal)).rejects.toThrow()
    } finally {
      await conn.dispose()
    }
  })

  it('limits feedback controls to live Mac leases on the authenticated control lane', async () => {
    const mac = { ...spec, platform: 'darwin' } as const
    const peer = nativePeer(mac, () => {
      throw Error('unexpected work')
    })
    const conn = await peer.dial(mac, signal)
    const lease = await conn.open(ctx, signal)
    try {
      if (!conn.feedback) throw Error('missing feedback control')
      const begin = { method: 'turn.begin', turn: 'turn', animation: false } as const
      await expect(conn.feedback({ ...lease, id: 'other' }, begin)).rejects.toThrow()
      await conn.feedback(lease, begin)
      await conn.feedback(lease, { method: 'feedback.preference', turn: 'turn', animation: true })
      await conn.feedback(lease, { method: 'feedback.keepAlive', turn: 'turn' })
      await conn.feedback(lease, { method: 'turn.end', turn: 'turn' })
      await conn.close(lease, signal)
      await expect(conn.feedback(lease, begin)).rejects.toThrow()
    } finally {
      await conn.dispose()
    }
  })

  it('binds leases, rejects old requests and validates method results', async () => {
    for (const fault of ['', 'bad', 'revoked']) {
      const f = fixture(fault)
      const c = await f.dial(spec, signal)
      try {
        const lease = await c.open(ctx, signal)
        await expect(c.operate({ ...lease, connection: 'elsewhere' }, op, signal)).rejects.toThrow()
        await expect(
          c.operate(lease, { ...op, request: JSON.stringify({ action: 'list_windows' }) }, signal),
        ).rejects.toThrow()
        expect(f.seen).toEqual(['open'])
        if (fault) await expect(c.operate(lease, op, signal)).rejects.toThrow()
        else await expect(c.operate(lease, op, signal)).resolves.toEqual([])
        await c.close(lease, signal)
        await expect(c.operate(lease, op, signal)).rejects.toThrow()
      } finally {
        await c.dispose()
      }
    }
  })
  it('uses independent cancellation while work is stalled and treats partial EOF as failure', async () => {
    for (const fault of ['hang', 'eof', 'gap']) {
      const f = fixture(fault)
      const snapshot = vi.fn()
      f.transport.requestSnapshot = snapshot
      const c = await f.dial(spec, signal)
      const lease = await c.open(ctx, signal)
      const read = expect(c.operate(lease, op, signal)).rejects.toThrow()
      if (fault === 'hang')
        expect(await c.interrupt({ leaseId: lease.id, epoch: 1 }, 'cancel', signal)).toEqual(stop)
      await read
      if (fault === 'gap') expect(snapshot).toHaveBeenCalled()
      await c.dispose()
    }
  })
})
