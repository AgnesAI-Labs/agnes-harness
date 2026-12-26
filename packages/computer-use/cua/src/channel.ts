import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual as equal } from 'node:util'
import type { Call, Connection, LaunchSpec, Lease, MethodCall, StopResult } from '@agnes/cua-contract'
import { dispatchMethod } from './dispatch.js'
import { type CuaOperation, snapshotOperation } from './protocol.js'
import { type CuaProvider, type ProviderCapabilities, trustedRules } from './provider.js'
import { actionSchema, digest, type Subject } from './review.js'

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

// Resolve a write against its own target. No public listing or previous
// element is a source of authority. The paired helper recomputes the same
// reference inside the signed lease immediately before the AX call.
async function bindAction(
  op: CuaOperation<'performAction'>,
  provider: CuaProvider,
  target: LaunchSpec,
  connection: Connection,
  lease: Lease,
  grantRevision: number,
  signal: AbortSignal,
): Promise<NonNullable<Subject['actionBinding']>> {
  const { appHandle, windowId, snapshotId, elementId, action } = op.params
  const rules = provider.actionCatalog?.(target.helperBuild)
  if (
    target.platform !== 'darwin' ||
    !trustedRules(rules, target.platform) ||
    rules.providerBuild !== target.helperBuild ||
    !provider.capabilities.methods.includes('listActions')
  )
    throw Error('UNSUPPORTED')
  const schema = actionSchema(rules, action)
  if (!!schema.required.length !== Object.hasOwn(op.params, 'argument')) throw Error('INVALID_REQUEST')
  if (schema.required.length && rules.acceptsArgument?.(action, op.params.argument) !== true)
    throw Error('INVALID_REQUEST')
  // A live name alone cannot establish a bounded effect or a human decision.
  const route = rules.route?.(action)
  const effect = rules.effect?.(action, op.params.argument)
  const schemaRevision = rules.ruleVersion
  const names: unknown = await dispatchMethod(
    connection,
    lease,
    { method: 'listActions', params: { appHandle, ...(windowId && { windowId }), snapshotId, elementId } },
    {
      toolUseId: randomUUID(),
      operationId: randomUUID(),
      permit: randomUUID(),
      grantRevision,
      cancelEpoch: lease.epoch,
    },
    signal,
  )
  if (
    !Array.isArray(names) ||
    !names.every(
      (v): v is string => typeof v === 'string' && v.length > 0 && Buffer.byteLength(v) === v.length,
    ) ||
    new Set(names).size !== names.length ||
    !names.includes(action)
  )
    throw Error('STALE_TARGET')
  if (!route) throw Error('UNVERIFIED')
  const current = provider.actionCatalog?.(target.helperBuild)
  if (
    !trustedRules(current, target.platform) ||
    current.providerBuild !== target.helperBuild ||
    current.ruleVersion !== schemaRevision ||
    current.route?.(action) !== route ||
    current.effect?.(action, op.params.argument) !== effect ||
    (schema.required.length && current.acceptsArgument?.(action, op.params.argument) !== true) ||
    !equal(current.lookup(action), schema)
  )
    throw Error('STALE_TARGET')
  const binding = {
    actionRef: digest([
      lease.id,
      appHandle,
      windowId ?? '',
      snapshotId,
      elementId,
      action,
      ...names.toSorted(),
    ]),
    schemaRevision,
  }
  if (route === 'known' || route === 'attribute') return binding
  if (route !== 'native' || schema.required.length || effect !== undefined) throw Error('UNVERIFIED')
  const native = provider.nativeActionScope?.(
    Object.freeze(binding),
    lease,
    grantRevision,
    Object.freeze({ ...op.params }),
  )
  if (!native) throw Error('UNVERIFIED')
  return { ...binding, native: structuredClone(native) }
}

interface ChannelOptions {
  owner: Call
  current(): boolean
  // Desktop checks the live device around each native round trip. Lease
  // and permit checks inside that round trip only need the current grant.
  deviceReady?(): boolean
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
  const { current, deviceReady, revision } = options
  const owner = structuredClone(options.owner)
  const lifetime = new AbortController()
  let active: Lease | undefined
  let pending: MethodCall | undefined
  let inFlight = false
  function grantCurrent(lease: Lease, rev: number) {
    return !!active && equal(lease, active) && current() && rev > 0 && rev === revision()
  }
  function ready(lease: Lease, rev: number) {
    return grantCurrent(lease, rev) && (!deviceReady || deviceReady())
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
    if (!current() || (deviceReady && !deviceReady())) throw Error('STALE_TARGET')
    const start = performance.now()
    const lease = await conn.open(owner, signal)
    active = lease
    signal.throwIfAborted()
    if (
      !(start + lease.ttlMs > performance.now()) ||
      conn.peer.closed.aborted ||
      lease.connection !== conn.peer.connection ||
      lease.epoch !== owner.cancelEpoch ||
      !ready(lease, revision())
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
        if (inFlight || !ready(candidate, method.grantRevision)) throw Error('STALE_REVIEW')
        inFlight = true
        pending = Object.freeze({ ...method })
        try {
          const result = await conn.operate(
            candidate,
            method,
            AbortSignal.any([abort, lifetime.signal]),
            view,
          )
          if (pending || !ready(candidate, method.grantRevision)) throw Error('STALE_REVIEW')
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
    const resolveAction = (op: CuaOperation<'performAction'>, abort: AbortSignal) =>
      bindAction(op, provider, target, connection, bound, revision(), abort)
    return {
      owner,
      connection,
      resolveAction,
      lease: active,
      ...(conn.feedback ? { feedback: conn.feedback.bind(conn) } : {}),
      ...(conn.onVisual ? { onVisual: conn.onVisual.bind(conn) } : {}),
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
        const binding =
          op.method === 'performAction' && target.platform === 'darwin'
            ? await resolveAction(op, abort)
            : undefined
        // Manual diagnostics have no runtime human-once decision.
        if (binding?.native) throw Error('UNVERIFIED')
        return dispatchMethod(
          connection,
          lease,
          op,
          {
            ...(destination ? { destination } : {}),
            ...binding,
            toolUseId,
            grantRevision,
            cancelEpoch: lease.epoch,
            operationId,
            permit: randomUUID(),
          },
          abort,
          op.method === 'invoke' && target.platform === 'darwin' ? { platform: target.platform } : undefined,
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
