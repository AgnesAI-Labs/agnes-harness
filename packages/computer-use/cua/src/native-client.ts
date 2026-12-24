import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual as equal } from 'node:util'
import type { Connection, LaunchSpec, Lease, Method, StopResult, WireFrame } from '@agnes/cua-contract'
import { nativeProtocol } from '@agnes/cua-contract/manifest'
import { assertWireFrame, parseJson, records, requireWire } from '@agnes/cua-contract/wire'
import { type Channel, codec, handshake, type Lane } from './native-client/codec.js'
import { validateActionResult, validateOperation } from './tool/actions.js'

export type NativeDial = (spec: LaunchSpec, signal: AbortSignal) => Promise<Connection>
export type NativeEvent = Extract<WireFrame, { kind: 'event' }>

// Launcher owns OS peer verification (including login, signature and Host integrity).
// Pairing key is an exclusively owned copy delivered over the private channel.
export interface TrustedTransport {
  verifiedPeer: LaunchSpec
  role: 'execution'
  pairingKey: Uint8Array
  contractSha256: string
  work: Lane
  control: Lane
  grantCurrent(lease: Lease, revision: number): boolean
  onEvent?(event: NativeEvent): void
  requestSnapshot?(): void
  close(): void
}
export type TrustedConnect = (spec: LaunchSpec, signal: AbortSignal) => Promise<TrustedTransport>

function shutdown(t: TrustedTransport) {
  try {
    t.pairingKey.fill(0)
  } catch {}
  try {
    t.close()
  } catch {}
}
export function createNativeDial(connect: TrustedConnect): NativeDial {
  return async (input, signal) => {
    const spec = Object.freeze({ ...input })
    requireWire(
      spec.protocol === nativeProtocol &&
        ['darwin', 'linux', 'win32'].includes(spec.platform) &&
        ['x64', 'arm64'].includes(spec.arch) &&
        !!spec.device &&
        !!spec.desktop,
    )
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 5000)
    const limit = AbortSignal.any([signal, controller.signal])
    let transport: TrustedTransport | undefined
    let reject!: (error: Error) => void
    const promise = new Promise<never>((_, fail) => {
      reject = fail
    })
    const abort = () => reject(new Error('CONTROL_LOST'))
    limit.addEventListener('abort', abort, { once: true })
    try {
      limit.throwIfAborted()
      const t = await Promise.race([
        connect(spec, limit).then((value) => {
          if (limit.aborted) {
            shutdown(value)
            throw new Error('CANCELLED')
          }
          transport = value
          return value
        }),
        promise,
      ])
      requireWire(
        t.role === 'execution' &&
          equal(spec, t.verifiedPeer) &&
          t.work !== t.control &&
          t.pairingKey instanceof Uint8Array &&
          t.pairingKey.length === 32 &&
          t.pairingKey.some(Boolean),
      )
      const work = records(t.work.incoming)
      const { connection, transcript } = await Promise.race([
        handshake(spec, t.work, work, t.pairingKey, t.contractSha256, limit),
        promise,
      ])
      limit.throwIfAborted()
      return session(t, spec, connection, transcript, work)
    } catch {
      if (transport) shutdown(transport)
      throw new Error(signal.aborted ? 'CANCELLED' : 'CONTROL_LOST')
    } finally {
      clearTimeout(timeout)
      limit.removeEventListener('abort', abort)
      transport?.pairingKey.fill(0)
    }
  }
}

type Pending = {
  method: Method
  channel: Channel
  sequence: number
  leaseId?: string
  deadline: number
  deliver: (value: unknown) => void
  abandon: () => void
  fail: (error: Error) => void
}
function session(
  t: TrustedTransport,
  spec: LaunchSpec,
  connection: string,
  transcript: Buffer,
  work: AsyncGenerator<Buffer>,
): Connection {
  const keys = {
    work: codec(t.pairingKey, transcript, 'work', 'host'),
    control: codec(t.pairingKey, transcript, 'control', 'host'),
  }
  const pending = new Map<string, Pending>()
  const leases = new Map<
    string,
    { lease: Lease; until: number; epoch: number; owner: string; busy: boolean; stopped: boolean }
  >()
  const closing = new Map<string, Promise<StopResult>>()
  const lifetime = new AbortController()
  const inputIsolation = new AbortController()
  const seq = { work: 0, control: 0 }
  const received = { work: 0, control: 0 }
  let disposed = false
  let streamSeq = 0,
    epoch = -1
  let pinging = false
  const timer = setInterval(() => {
    if (pinging || disposed) return
    const sent = performance.now()
    pinging = true
    void rpc('ping', {}, AbortSignal.timeout(10000), undefined, 10000).then(() => {
      const now = performance.now()
      for (const state of leases.values()) {
        if (state.until <= now) return dispose()
        state.until = Math.max(state.until, sent + state.lease.ttlMs)
      }
      pinging = false
    }, dispose)
  }, 5000)
  timer.unref()
  function dispose() {
    if (disposed) return
    disposed = true
    lifetime.abort()
    clearInterval(timer)
    keys.work.destroy()
    keys.control.destroy()
    for (const p of pending.values()) p.fail(new Error('CONTROL_LOST'))
    leases.clear()
    closing.clear()
    shutdown(t)
  }

  async function pump(channel: Channel, source: AsyncGenerator<Buffer>) {
    try {
      for await (const packet of source) {
        const x = keys[channel].open(packet)
        requireWire(x && typeof x === 'object' && 'kind' in x)
        if (x.kind === 'event') {
          assertWireFrame(x, 'ping')
          requireWire(channel === 'work' && x.kind === 'event' && x.epoch >= epoch)
          if (x.streamSeq !== streamSeq + 1 || (epoch !== -1 && x.epoch !== epoch)) {
            t.requestSnapshot?.()
            throw new Error('CONTROL_LOST')
          }
          if (x.topic === 'activity' || x.topic === 'cue') {
            const id = (x.payload as { leaseId: string }).leaseId
            requireWire(leases.has(id) && !closing.has(id))
          }
          epoch = x.epoch
          streamSeq = x.streamSeq
          t.onEvent?.(x)
          continue
        }
        requireWire('requestId' in x && typeof x.requestId === 'string')
        const p = pending.get(x.requestId)
        requireWire(p && p.channel === channel && performance.now() < p.deadline)
        assertWireFrame(x, p.method)
        requireWire(
          (x.kind === 'response' || x.kind === 'cancelAck') &&
            x.seq === p.sequence &&
            x.seq === ++received[channel],
        )
        if (x.kind === 'response' && !x.ok) {
          if (x.code === 'CLEANUP_FAILED') inputIsolation.abort()
          p.fail(new Error(x.code))
        } else {
          const value = x.kind === 'cancelAck' ? x.result : x.payload
          if (x.kind === 'cancelAck' || p.method === 'close') {
            const result = value as StopResult
            if (result.cleanup !== 'clear' || result.inFlight.length) inputIsolation.abort()
          }
          p.deliver(value)
        }
      }
    } catch {
      // Treat EOF, authentication, framing and semantic failures identically.
    } finally {
      dispose()
    }
  }
  void pump('work', work)
  void pump('control', records(t.control.incoming))

  async function rpc<T = unknown>(
    method: Method,
    payload: unknown,
    signal: AbortSignal,
    leaseId?: string,
    timeoutMs = 5000,
    actionId?: string,
    decode?: (data: unknown) => T,
  ): Promise<T> {
    const deadline = performance.now() + timeoutMs
    requireWire(!disposed && !signal.aborted && timeoutMs > 0)
    const channel = method === 'open' || method === 'operate' ? 'work' : 'control'
    requireWire(pending.size < (channel === 'work' ? 128 : 160))
    const requestId = randomUUID()
    const header = {
      v: nativeProtocol,
      method,
      connection,
      requestId,
      seq: seq[channel] + 1,
      timeoutMs,
      ...(leaseId !== undefined ? { leaseId } : {}),
      ...(actionId !== undefined ? { actionId } : {}),
    }
    const request = { kind: 'request', header, payload }
    assertWireFrame(request, method)
    // Check the serialized representation too (including non-finite values and toJSON).
    const clean = parseJson(Buffer.from(JSON.stringify(request)))
    requireWire(equal(request, clean))
    requireWire(performance.now() < deadline && !signal.aborted)
    const bytes = keys[channel].seal(clean as WireFrame)
    seq[channel]++
    return new Promise<T>((resolve, reject) => {
      const timeout = setTimeout(dispose, Math.max(0, deadline - performance.now()))
      let abandoned = false
      const abort = () => {
        if (abandoned) return
        abandoned = true
        reject(new Error('CANCELLED'))
        // The work lane can be blocked in a device call. Only a local abort needs
        // a new control exchange. Explicit interrupt/close already stop the lease.
        if (method === 'operate' && leaseId && signal.aborted) {
          const state = leases.get(leaseId)
          if (state && !state.stopped) {
            state.stopped = true
            const epoch = ++state.epoch
            invalidate(leaseId)
            void rpc<StopResult>('cancel', { leaseId, epoch }, AbortSignal.timeout(3000), leaseId, 3000).then(
              (result) => {
                if (result.epoch < epoch || result.cleanup !== 'clear' || result.inFlight.length) dispose()
              },
              dispose,
            )
          }
        }
        if (method === 'open' || channel === 'control') dispose()
      }
      const clear = () => {
        clearTimeout(timeout)
        pending.delete(requestId)
        signal.removeEventListener('abort', abort)
      }
      pending.set(requestId, {
        method,
        channel,
        sequence: header.seq,
        deadline,
        ...(leaseId !== undefined ? { leaseId } : {}),
        abandon: abort,
        fail(error) {
          clear()
          reject(error)
        },
        deliver(data) {
          if (abandoned) return clear()
          const value = decode ? decode(data) : (data as T)
          clear()
          resolve(value)
        },
      })
      signal.addEventListener('abort', abort, { once: true })
      try {
        t[channel].send(bytes)
      } catch {
        dispose()
      }
    })
  }

  function active(lease: Lease) {
    const state = leases.get(lease.id)
    requireWire(
      state &&
        !state.stopped &&
        equal(state.lease, lease) &&
        state.until > performance.now() &&
        !closing.has(lease.id),
    )
    return state
  }
  function invalidate(id: string) {
    for (const p of pending.values()) if (p.leaseId === id && p.channel === 'work') p.abandon()
  }
  return {
    peer: Object.freeze({ spec, connection, closed: lifetime.signal, inputIsolation: inputIsolation.signal }),
    async feedback(lease, control) {
      requireWire(spec.platform === 'darwin')
      active(lease)
      const { method, ...payload } = control
      requireWire(['turn.begin', 'turn.end', 'feedback.keepAlive', 'feedback.preference'].includes(method))
      await rpc(method, payload, AbortSignal.timeout(5000), lease.id)
    },
    async open(ctx, signal) {
      requireWire(ctx.device === spec.device && ctx.desktop === spec.desktop)
      ctx = structuredClone(ctx)
      const owner = JSON.stringify([ctx.profile, ctx.session, ctx.lane])
      const start = performance.now()
      return rpc<Lease>('open', ctx, signal, undefined, 5000, undefined, (value) => {
        const lease = Object.freeze(value as Lease)
        requireWire(
          lease.connection === connection &&
            lease.epoch === ctx.cancelEpoch &&
            !leases.has(lease.id) &&
            !closing.has(lease.id) &&
            ![...leases.values()].some((s) => s.owner === owner) &&
            start + lease.ttlMs > performance.now(),
        )
        leases.set(lease.id, {
          lease,
          until: start + lease.ttlMs,
          epoch: ctx.cancelEpoch,
          owner,
          busy: false,
          stopped: false,
        })
        return lease
      })
    },
    async operate(lease, input, signal) {
      const op = structuredClone(input)
      const state = active(lease)
      requireWire(
        state.epoch === op.cancelEpoch &&
          !state.busy &&
          typeof op.request === 'string' &&
          t.grantCurrent(state.lease, op.grantRevision) === true,
      )
      const operation = validateOperation(parseJson(Buffer.from(op.request)))
      if (op.destination === 'history') requireWire(operation.method === 'screenshot')
      if (op.destination === 'sample')
        requireWire(['getState', 'invoke', 'performAction', 'click'].includes(operation.method))
      state.busy = true
      try {
        const reply = await rpc<{ result: unknown }>('operate', op, signal, lease.id, 10000)
        requireWire(
          active(lease) === state &&
            state.epoch === op.cancelEpoch &&
            !signal.aborted &&
            t.grantCurrent(state.lease, op.grantRevision) === true,
        )
        return validateActionResult(operation, reply.result)
      } finally {
        state.busy = false
      }
    },
    async interrupt(scope, reason, signal) {
      scope = structuredClone(scope)
      const state = leases.get(scope.leaseId)
      requireWire(state && scope.epoch >= state.epoch && (reason === 'cancel' || reason === 'revoke'))
      state.stopped = true
      state.epoch = scope.epoch
      invalidate(scope.leaseId)
      return rpc<StopResult>(reason, scope, signal, scope.leaseId, 5000, scope.actionId, (value) => {
        const result = value as StopResult
        requireWire(result.epoch >= scope.epoch)
        state.epoch = Math.max(state.epoch, result.epoch)
        return result
      })
    },
    async close(lease, signal) {
      requireWire(lease.connection === connection)
      const existing = closing.get(lease.id)
      if (existing) return existing
      requireWire(equal(leases.get(lease.id)?.lease, lease))
      invalidate(lease.id)
      const done = rpc<StopResult>('close', {}, signal, lease.id).finally(() => leases.delete(lease.id))
      closing.set(lease.id, done)
      return done
    },
    async dispose() {
      dispose()
    },
  }
}
