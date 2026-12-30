import { isDeepStrictEqual as equal } from 'node:util'
import type { Call, Connection, Lease, Overlay, StopResult } from '@agnes/cua-contract'
import { isRetiring } from './channel.js'
import { dispatch, failure } from './dispatch.js'
import { bindDevice } from './provider.js'
import {
  type Commit,
  check,
  createReviewer,
  digest,
  type Profile,
  type Ready,
  type Review,
  type Reviewed,
  type RuntimePorts,
  type SchemaPorts,
} from './review.js'
import { createObservations } from './targets.js'
import { actionRoute, snapshotCandidate } from './tool/actions.js'

export { desktopVerified, readsPixels, summarizeCapabilities } from './capabilities.js'
export { type NativeAuthority, type NativeChannel, openNativeChannel } from './channel.js'
export { MethodError } from './dispatch.js'
export {
  type InteractionConstraints,
  interactionLevel,
  interactionPlan,
  isInputRelease,
} from './interaction.js'
export { createCuaApi } from './operations/api.js'
export * from './policy.js'
export {
  type ActionCatalog,
  type CuaProvider,
  createNativeProvider,
  type DeviceMethod,
  declareCapabilities,
  localMethods,
  type ProviderCapabilities,
  type ProviderProbe,
  type SystemInputMethod,
} from './provider.js'
export type {
  Commit,
  Profile,
  Ready,
  Review,
  RuntimePorts,
  SendEvidence,
  Subject,
  TargetFacts,
} from './review.js'
export { digest, macScreenshotReviewMs } from './review.js'
export { createWindowTargets } from './targets.js'

export interface ComputerUseService {
  prepare(call: Call, input: unknown, signal: AbortSignal): Promise<Review>
  recheck(call: Call, id: string, signal: AbortSignal): Promise<Ready>
  invokeOnce(call: Call, commit: Commit, signal: AbortSignal): ReturnType<typeof dispatch>
  control(session: string, command: 'pause' | 'resume' | 'stop', signal: AbortSignal): Promise<StopResult>
  close(): Promise<void>
}

type DeviceConnection = Connection | (() => Promise<Connection>)
export type RuntimeFactory = {
  (ports: RuntimePorts, connection: DeviceConnection, overlay?: Overlay): ComputerUseService
  (ports: SchemaPorts): ComputerUseService
}

interface Session {
  epoch: number
  state: 'active' | 'paused' | 'stopped'
  abort: AbortController
  leases: Map<string, Promise<Lease>>
  cleaning?: Promise<StopResult>
}

export function createRuntimeFor(adapter: Profile): RuntimeFactory {
  const supported = { darwin: ['macos'], win32: ['windows'], linux: ['x11', 'wayland', 'xwayland'] }
  if (!adapter.backends.length || !adapter.backends.every((b) => supported[adapter.platform]?.includes(b)))
    throw Error('UNSUPPORTED_PLATFORM')
  return (ports: SchemaPorts | RuntimePorts, conn?: DeviceConnection, overlay?: Overlay) =>
    createRuntime(ports, conn, overlay, undefined, adapter)
}

export function createRuntime(
  ports: SchemaPorts | RuntimePorts,
  source?: DeviceConnection,
  overlay?: Overlay,
  now = () => performance.now(),
  adapter: Profile = { platform: 'darwin', backends: ['macos'] },
): ComputerUseService {
  function bind(connection: Connection) {
    const binding = 'binding' in ports ? ports.binding : undefined
    return !connection.peer && !connection.device && binding?.transport === connection
      ? bindDevice(connection, binding.peer, binding.device)
      : connection
  }
  let conn = source && typeof source !== 'function' ? bind(source) : undefined
  const sessions = new Map<string, Session>()
  const observations = createObservations(now)
  const pending = new Map<string, Reviewed>()
  let reviewer = createReviewer(ports, now, adapter, conn)
  let connecting: Promise<void> | undefined
  async function connect(start: () => Promise<Connection>) {
    const connection = await start()
    conn = bind(connection)
    reviewer = createReviewer(ports, now, adapter, conn)
  }
  let closing: Promise<void> | undefined
  let isolated = false
  function active(call: Call, signal: AbortSignal) {
    check(
      !closing &&
        !isolated &&
        !signal.aborted &&
        call.session &&
        call.toolUseId &&
        call.definitionFingerprint,
    )
    let s = sessions.get(call.session)
    if (!s) {
      s = { epoch: call.cancelEpoch, state: 'active', leases: new Map(), abort: new AbortController() }
      sessions.set(call.session, s)
    }
    check(s.state === 'active' && call.cancelEpoch === s.epoch)
    return { s, combined: AbortSignal.any([signal, s.abort.signal]) }
  }
  function open(s: Session, call: Call, key: string) {
    let lease = s.leases.get(key)
    if (!lease) {
      check(conn, 'UNSUPPORTED')
      lease = conn.open(call, s.abort.signal)
      s.leases.set(key, lease)
      void lease.catch(() => {
        if (s.leases.get(key) === lease) s.leases.delete(key)
      })
    }
    return lease
  }
  function get(call: Call, id: string) {
    const p = pending.get(id)
    check(p && equal(p.call, call))
    return p
  }
  async function drain(s: Session, controlSignal: AbortSignal): Promise<StopResult> {
    const epoch = s.epoch
    const leases = [...s.leases.values()]
    s.leases.clear()
    const inFlight = new Set<string>()
    let cleanup: StopResult['cleanup'] = 'clear'
    const record = (res: StopResult, expected: number) => {
      if (res.epoch !== expected || !Array.isArray(res.inFlight)) cleanup = 'unknown'
      if (res.cleanup !== 'clear') cleanup = res.cleanup
      for (const id of res.inFlight) inFlight.add(id)
    }
    await Promise.all(
      leases.map(async (opening) => {
        try {
          const lease = await opening
          check(conn)
          try {
            if (!isRetiring(conn))
              record(await conn.interrupt({ leaseId: lease.id, epoch }, 'cancel', controlSignal), epoch)
          } finally {
            const closed = await conn.close(lease, AbortSignal.timeout(3000))
            // Some providers echo the original lease on close, others the cancellation epoch.
            record(closed, closed.epoch === lease.epoch ? lease.epoch : epoch)
          }
        } catch {
          cleanup = 'unknown'
        }
      }),
    )
    if (cleanup !== 'clear' || inFlight.size) isolated = true
    return { epoch, inFlight: [...inFlight], cleanup }
  }
  async function control(
    session: string,
    command: 'stop' | 'pause' | 'resume',
    signal: AbortSignal,
  ): Promise<StopResult> {
    let s = sessions.get(session)
    if (!s) {
      check(command !== 'resume')
      s = { epoch: 0, state: 'active', leases: new Map(), abort: new AbortController() }
      sessions.set(session, s)
    }
    if (command === 'resume') {
      check(!closing && !isolated && s.state === 'paused' && !signal.aborted)
      await s.cleaning
      check(!closing && !isolated && s.state === 'paused' && !signal.aborted)
      s.abort = new AbortController()
      s.state = 'active'
      delete s.cleaning
      return { epoch: s.epoch, inFlight: [], cleanup: 'clear' }
    }
    if (s.state !== 'stopped') s.state = command === 'stop' ? 'stopped' : 'paused'
    if (s.cleaning) return s.cleaning
    s.epoch++
    s.abort.abort()
    for (const [id, p] of pending) if (p.call.session === session) pending.delete(id)
    s.cleaning = drain(s, AbortSignal.timeout(3000))
    return s.cleaning
  }
  // One split-phase template for both modes. Core may suspend between
  // prepare and commit for approval. No lease is opened by that suspension.
  const execution: Pick<ComputerUseService, 'prepare' | 'recheck' | 'invokeOnce'> = {
    async prepare(ctx, input, signal) {
      let current = signal
      try {
        const call = structuredClone(ctx)
        const request = snapshotCandidate(input)
        const { combined } = active(call, signal)
        current = combined
        // The same runtime owns the review map before and after a cold dial.
        if (actionRoute(request.method) !== 'schema' && !conn && typeof source === 'function') {
          connecting ??= connect(source).finally(() => {
            connecting = undefined
          })
          await connecting
          combined.throwIfAborted()
          check(!closing && !isolated)
        }
        for (const [id, p] of pending) if (p.deadline <= now()) pending.delete(id)
        const p = await reviewer.review(call, request, combined)
        combined.throwIfAborted()
        if ('kind' in p) return p
        check(!closing && !isolated && pending.size < 1024)
        pending.set(p.ready.reviewId, p)
        return structuredClone(p.ready)
      } catch (error) {
        return { kind: 'deny', code: failure(error, current).code }
      }
    },
    async recheck(call, id, signal) {
      const p = get(call, id)
      let current = signal
      try {
        current = active(call, signal).combined
        await reviewer.recheck(p, current)
        check(pending.get(id) === p)
        return structuredClone(p.ready)
      } catch (error) {
        pending.delete(id)
        throw new Error(failure(error, current).code)
      }
    },
    async invokeOnce(call, proof, signal) {
      const p = get(call, proof.reviewId)
      pending.delete(proof.reviewId)
      const { s, combined } = active(call, signal)
      try {
        const key = digest({ ...p.call, toolUseId: null })
        return await dispatch(p, structuredClone(proof), conn, ports, combined, {
          open: () => open(s, p.call, key),
          async recheck(stage) {
            await reviewer.recheck(p, combined, stage)
            check(!isolated && !closing)
          },
          hot: s.leases.has(key),
          observations,
        })
      } catch (error) {
        const reason = failure(error, combined)
        if (reason.code === 'CLEANUP_FAILED') isolated = true
        throw reason
      }
    },
  }
  return {
    ...execution,
    control,
    close() {
      closing ??= Promise.resolve().then(async () => {
        const results = await Promise.all(
          [...sessions.keys()].map((id) => control(id, 'stop', AbortSignal.timeout(3000))),
        )
        try {
          overlay?.dispose()
        } finally {
          await connecting?.catch(() => undefined)
          await conn?.dispose()
        }
        if (isolated || results.some((r) => r.cleanup !== 'clear')) throw new Error('CLEANUP_FAILED')
      })
      return closing
    },
  }
}
