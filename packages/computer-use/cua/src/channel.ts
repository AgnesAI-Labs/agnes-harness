import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual as equal } from 'node:util'
import type { Call, Connection, LaunchSpec, Lease, MethodCall, StopResult } from '@agnes/cua-contract'
import { dispatchMethod } from './dispatch.js'
import { type CuaOperation, snapshotOperation } from './protocol.js'
import type { CuaProvider, ProviderCapabilities } from './provider.js'

export interface NativeAuthority {
  grantCurrent(lease: Lease, revision: number): boolean
  consumeMethod(lease: Lease, method: MethodCall): boolean
}

// A handoff can retire its lease before the owning runtime is stopped.
// Drain the original close receipt instead of inventing a new cancellation ack.
const retiring = new WeakSet<Connection>()
export function isRetiring(connection: Connection) {
  return retiring.has(connection)
}

export type NativeChannel = Awaited<ReturnType<typeof openNativeChannel>>

interface ChannelOptions {
  owner: Call
  current(): boolean
  revision(): number
  sampleReview?: boolean
  manualTerminal?: boolean
  target: LaunchSpec
  capabilities: ProviderCapabilities
  provider(authority: NativeAuthority): CuaProvider
}

// One authenticated lease per paired target. A provider can share the native
// worker, but never the signing state, in-flight method or authority of a lane.
export async function openNativeChannel(options: ChannelOptions, signal: AbortSignal) {
  signal.throwIfAborted()
  const { current, revision } = options
  const owner = structuredClone(options.owner)
  const lifetime = new AbortController()
  let active: Lease | undefined
  let pending: MethodCall | undefined
  let inFlight = false
  function grantCurrent(lease: Lease, rev: number) {
    return !!active && equal(lease, active) && current() && rev > 0 && rev === revision()
  }
  const target = Object.freeze({ ...options.target })
  if (target.device !== owner.device || target.desktop !== owner.desktop) throw Error('STALE_TARGET')
  const provider = options.provider({
    grantCurrent,
    consumeMethod(lease, call) {
      if (!pending || !equal(pending, call) || !grantCurrent(lease, call.grantRevision)) return false
      pending = undefined
      return true
    },
  })
  if (
    provider.platform !== target.platform ||
    provider.capabilities.capabilitySet === 'diagnostics-v1' ||
    !equal(provider.capabilities, options.capabilities)
  )
    throw Error('UNVERIFIED_HELPER')
  const conn = await provider.connect(target, signal)
  let closing: Promise<StopResult | undefined> | undefined
  let adopted: Connection | undefined
  let epoch = owner.cancelEpoch
  function retire() {
    if (adopted) retiring.add(adopted)
    const lease = active
    active = undefined
    pending = undefined
    closing ??= Promise.resolve().then(() => release(conn, lease, inFlight, epoch))
    lifetime.abort()
    return closing
  }
  async function close() {
    await retire()
  }
  try {
    signal.throwIfAborted()
    if (!conn.peer || !conn.device || conn.peer.closed.aborted || !equal(conn.peer.spec, target))
      throw Error('UNVERIFIED_HELPER')
    if (!current()) throw Error('STALE_TARGET')
    const start = performance.now()
    const lease = await conn.open(owner, signal)
    active = lease
    signal.throwIfAborted()
    if (
      !(start + lease.ttlMs > performance.now()) ||
      conn.peer.closed.aborted ||
      lease.connection !== conn.peer.connection ||
      lease.epoch !== owner.cancelEpoch ||
      !grantCurrent(lease, revision())
    )
      throw Error('STALE_TARGET')
    const bound = lease
    // The picker has already authenticated and opened this lease. Adopting it
    // must not open another application or allow a different principal.
    const connection: Connection = {
      peer: conn.peer,
      device: conn.device,
      async open(call, abort) {
        abort.throwIfAborted()
        if (!active || !equal({ ...call, toolUseId: owner.toolUseId }, owner)) throw Error('STALE_TARGET')
        return bound
      },
      async operate(candidate, method, abort, view) {
        abort.throwIfAborted()
        if (method.destination === 'sample' && !options.sampleReview) throw Error('UNVERIFIED')
        if (inFlight || !grantCurrent(candidate, method.grantRevision)) throw Error('STALE_REVIEW')
        inFlight = true
        pending = Object.freeze({ ...method })
        try {
          const result = await conn.operate(
            candidate,
            method,
            AbortSignal.any([abort, lifetime.signal]),
            view,
          )
          if (pending || !grantCurrent(candidate, method.grantRevision)) throw Error('STALE_REVIEW')
          return result
        } finally {
          pending = undefined
          inFlight = false
        }
      },
      async interrupt(scope, reason, abort) {
        if (scope.leaseId !== bound.id || scope.epoch < epoch) throw Error('CONTROL_LOST')
        if (closing) throw Error('CONTROL_LOST')
        epoch = scope.epoch
        return conn.interrupt(scope, reason, abort)
      },
      async close(candidate) {
        if (!equal(candidate, bound)) throw Error('CONTROL_LOST')
        const stopped = await retire()
        if (!stopped) throw Error('CLEANUP_FAILED')
        return stopped
      },
      dispose: close,
    }
    adopted = connection
    return {
      owner,
      connection,
      lease: active,
      ...(conn.feedback ? { feedback: conn.feedback.bind(conn) } : {}),
      close,
      async operate(
        input: CuaOperation,
        toolUseId: string,
        operationId: string,
        abort: AbortSignal,
        destination?: MethodCall['destination'],
      ) {
        abort.throwIfAborted()
        const op = snapshotOperation(input)
        // Only the separate attended diagnostic has its own confirmation UI.
        // A plugin row may bind a picker, enumerate scope or capture consented history.
        // Its ordinary method calls must consume a runtime review via connection.
        if (destination === 'sample') throw Error('UNVERIFIED')
        if (
          destination === 'history'
            ? op.method !== 'screenshot'
            : !options.manualTerminal && op.method !== 'getApp' && op.method !== 'listWindows'
        )
          throw Error('INVALID_REQUEST')
        const grantRevision = revision()
        return dispatchMethod(
          connection,
          lease,
          op,
          {
            ...(destination ? { destination } : {}),
            toolUseId,
            grantRevision,
            cancelEpoch: lease.epoch,
            operationId,
            permit: randomUUID(),
          },
          abort,
        )
      },
    }
  } catch (error) {
    await close()
    throw error
  }
}

async function release(conn: Connection, lease: Lease | undefined, interrupt: boolean, epoch: number) {
  try {
    if (lease) {
      let result: StopResult
      try {
        if (interrupt) {
          const ack = await conn.interrupt({ leaseId: lease.id, epoch }, 'cancel', AbortSignal.timeout(3000))
          if (ack.epoch !== epoch || ack.cleanup !== 'clear' || ack.inFlight.length)
            throw Error('CLEANUP_FAILED')
        }
      } finally {
        result = await closeLease(conn, lease, epoch)
      }
      return result
    }
  } catch (error) {
    throw Error('CLEANUP_FAILED', { cause: error })
  } finally {
    await conn.dispose()
  }
}

async function closeLease(conn: Connection, lease: Lease, epoch: number) {
  const result = await conn.close(lease, AbortSignal.timeout(3000))
  if (
    result.cleanup !== 'clear' ||
    (result.epoch !== lease.epoch && result.epoch !== epoch) ||
    !Array.isArray(result.inFlight) ||
    result.inFlight.length
  )
    throw Error('CLEANUP_FAILED')
  return result
}
