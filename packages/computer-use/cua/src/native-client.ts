import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual as equal } from 'node:util'
import type {
  Connection,
  LaunchSpec,
  Lease,
  Method,
  StopResult,
  VisualFeedbackAction,
  WireFrame,
} from '@agnes/cua-contract'
import { nativeProtocol } from '@agnes/cua-contract/manifest'
import { assertWireFrame, parseJson, records, requireWire } from '@agnes/cua-contract/wire'
import { createHeldInputs } from './inputs.js'
import { type Channel, codec, handshake, type Lane } from './native-client/codec.js'
import { type NativeDetail, nativeRefusal, nativeWrites, refusalFor } from './receipts.js'
import { operationKind, validateActionResult, validateOperation } from './tool/actions.js'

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

// A 160 KiB Base64 slice leaves room for the authenticated 256 KiB envelope.
const partSize = 160 * 1024
const maxImageChars = Math.ceil((2 * 1024 * 1024) / 3) * 4

function screenshotTimeout() {
  const ms = Number(process.env.AGH_CUA_SCREENSHOT_TIMEOUT_MS ?? 8000)
  requireWire(Number.isInteger(ms) && ms >= 5000 && ms <= 8000)
  return ms
}

class ScreenshotParts {
  private readonly parts: string[] = []

  append(result: unknown) {
    requireWire(result && typeof result === 'object')
    if ('screenshotPart' in result) {
      const part = result.screenshotPart
      requireWire(
        Object.keys(result).length === 2 &&
          'index' in result &&
          result.index === this.parts.length &&
          typeof part === 'string' &&
          part.length === partSize &&
          /^[a-zA-Z0-9+/]+$/.test(part) &&
          (this.parts.length + 1) * partSize < maxImageChars,
      )
      this.parts.push(part)
      return true
    }
    if (this.parts.length) {
      requireWire(
        'data' in result &&
          typeof result.data === 'string' &&
          result.data.length > 0 &&
          result.data.length <= partSize &&
          this.parts.length * partSize + result.data.length <= maxImageChars,
      )
      const data = this.parts.join('') + result.data
      requireWire(Buffer.byteLength(data, 'base64') <= 2 * 1024 * 1024)
      result.data = data
    }
    return false
  }
}

type Pending = {
  screenshot?: ScreenshotParts
  writeId?: string
  refusalFor?: 'semanticHover' | 'selectText' | 'explicitShow'
  onAX?: (code: number, ok: boolean) => void
  method: Method
  channel: Channel
  sequence: number
  leaseId?: string
  deadline: number
  deliver: (value: unknown) => void
  abandon: () => void
  fail: (error: Error) => void
}
type Scope = Parameters<Connection['interrupt']>[0]
type LeaseState = {
  lease: Lease
  until: number
  epoch: number
  owner: string
  busy: boolean
  stopped: boolean
  cancellation?: { scope: Scope; done: Promise<StopResult> }
}

// A caller can stop waiting for a control receipt without cancelling the cleanup itself.
function observe<T>(pending: Promise<T>, signal: AbortSignal, late?: (value: T) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new Error('CANCELLED'))
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    pending.then(
      (value) => {
        signal.removeEventListener('abort', abort)
        if (signal.aborted) late?.(value)
        else resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', abort)
        reject(error)
      },
    )
  })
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
  const leases = new Map<string, LeaseState>()
  const owners = new Set<string>()
  const closing = new Map<string, { lease: Lease; done: Promise<StopResult> }>()
  const writes = new Set<string>()
  const visualListeners = new Set<(event: VisualFeedbackAction) => void>()
  const draining = new Set<Lease>()
  const lifetime = new AbortController()
  const inputIsolation = new AbortController()
  const inputs = createHeldInputs()
  const seq = { work: 0, control: 0 }
  let disposed = false
  let streamSeq = 0,
    epoch = -1
  let pinging = false
  const timer = setInterval(() => {
    if (pinging || disposed) return
    const sent = performance.now()
    pinging = true
    void rpc('ping', {}, { timeoutMs: 10000 }).then(() => {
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
    if (inputs.pending || draining.size) inputIsolation.abort()
    visualListeners.clear()
    lifetime.abort()
    clearInterval(timer)
    keys.work.destroy()
    keys.control.destroy()
    for (const p of pending.values()) p.fail(new Error('CONTROL_LOST'))
    leases.clear()
    owners.clear()
    closing.clear()
    writes.clear()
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
          if (x.topic === 'visual') {
            const action = structuredClone(x.payload) as VisualFeedbackAction
            for (const listener of visualListeners) {
              try {
                listener(action)
              } catch {
                // Presentation failures never affect the execution connection.
              }
            }
          }
          t.onEvent?.(x)
          continue
        }
        requireWire('requestId' in x && typeof x.requestId === 'string')
        const p = pending.get(x.requestId)
        requireWire(p && p.channel === channel && performance.now() < p.deadline)
        assertWireFrame(x, p.method)
        // The codec enforces packet order. RPC sequences echo requests, which can finish out of order.
        requireWire((x.kind === 'response' || x.kind === 'cancelAck') && x.seq === p.sequence)
        if (x.kind === 'response' && p.method === 'operate') {
          // Wire validates the envelope and AXError domain. Only this pending
          // request knows which operation the authenticated peer answered.
          if (x.ok && p.screenshot) {
            const payload = x.payload
            requireWire(
              payload && typeof payload === 'object' && 'result' in payload && !('axCode' in payload),
            )
            if (p.screenshot.append(payload.result)) continue
          }
          const body = x.ok ? x.payload : x
          if (body && typeof body === 'object' && 'axCode' in body && Object.hasOwn(body, 'axCode')) {
            requireWire(p.onAX && typeof body.axCode === 'number')
            p.onAX(body.axCode, x.ok)
          }
        }
        if (x.kind === 'response' && !x.ok) {
          if (x.code === 'CLEANUP_FAILED') inputIsolation.abort()
          const lease = p.leaseId && leases.get(p.leaseId)?.lease
          // A delivery classification can only come from the operation itself.
          if (p.writeId && ['DESKTOP_QUEUE_TIMEOUT', 'READBACK_FAILED', 'PARTIAL'].includes(x.code))
            requireWire(x.phase === p.method)
          let detail: NativeDetail | undefined
          if ('detail' in x && Object.hasOwn(x, 'detail')) {
            requireWire(
              p.writeId &&
                ((p.refusalFor === 'semanticHover' && x.detail === 'HOVER_UNAVAILABLE') ||
                  (p.refusalFor === 'explicitShow' && x.detail === 'SHOW_PREFLIGHT_STALE') ||
                  (p.refusalFor === 'selectText' &&
                    (x.detail === 'TEXT_NOT_FOUND' || x.detail === 'AMBIGUOUS_TEXT'))),
            )
            detail = x.detail
          }
          // A late reply may drain a closed lease's pending RPC. It cannot
          // attest to any other operation or invalidate a sibling lease.
          p.fail(p.writeId && lease ? nativeRefusal(x.code, p.writeId, lease, detail) : new Error(x.code))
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
    options: {
      signal?: AbortSignal
      leaseId?: string
      timeoutMs?: number
      actionId?: string
      writeId?: string
      refusalFor?: Pending['refusalFor']
      screenshot?: boolean
      onAX?: Pending['onAX']
      onSend?: () => void
      decode?: (data: unknown) => T
    },
  ): Promise<T> {
    const { signal, leaseId, timeoutMs = 5000, actionId, writeId, decode } = options
    const deadline = performance.now() + timeoutMs
    requireWire(!disposed && !signal?.aborted && timeoutMs > 0)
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
    requireWire(performance.now() < deadline && !signal?.aborted)
    if (writeId !== undefined) {
      if (inputIsolation.signal.aborted) throw new Error('CLEANUP_FAILED')
      if (draining.size) throw new Error('RESOURCE_BUSY')
      requireWire(!writes.has(writeId))
    }
    const bytes = keys[channel].seal(clean as WireFrame)
    seq[channel]++
    return new Promise<T>((resolve, reject) => {
      let abandoned = false
      const timeout = setTimeout(
        () => {
          // A stopped lease may never produce a work reply. Its independent stop receipt owns cleanup.
          if (abandoned) clear()
          else if (method === 'cancel' || method === 'revoke' || method === 'close') {
            inputIsolation.abort()
            clear()
            reject(new Error('CLEANUP_FAILED'))
          } else dispose()
        },
        Math.max(0, deadline - performance.now()),
      )
      const abandon = () => {
        if (abandoned) return
        abandoned = true
        reject(new Error('CANCELLED'))
      }
      const abort = () => {
        abandon()
        const state = leaseId && leases.get(leaseId)
        if (state && !state.stopped) {
          const epoch = ++state.epoch
          void cancel(state, { leaseId: state.lease.id, epoch }, 3000).catch(() => inputIsolation.abort())
        }
      }
      const clear = () => {
        clearTimeout(timeout)
        pending.delete(requestId)
        signal?.removeEventListener('abort', abort)
      }
      pending.set(requestId, {
        method,
        channel,
        ...(writeId !== undefined ? { writeId } : {}),
        ...(options.refusalFor && { refusalFor: options.refusalFor }),
        ...(options.screenshot && { screenshot: new ScreenshotParts() }),
        ...(options.onAX && { onAX: options.onAX }),
        sequence: header.seq,
        deadline,
        ...(leaseId !== undefined ? { leaseId } : {}),
        abandon,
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
      signal?.addEventListener('abort', abort, { once: true })
      try {
        // A throwing send can already have delivered bytes. Never reuse the ID.
        if (writeId !== undefined) writes.add(writeId)
        options.onSend?.()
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
  async function stop(
    state: LeaseState,
    method: 'cancel' | 'revoke' | 'close',
    scope?: Scope,
    timeoutMs = 5000,
  ) {
    const leaseId = state.lease.id
    const epoch = state.epoch
    // The first stop owns the interrupted write. A late work reply or a
    // concurrent close cannot release its fence ahead of that stop's receipt.
    let interrupted = false
    for (const p of pending.values()) {
      if (p.leaseId !== leaseId || p.channel !== 'work') continue
      if (!state.stopped && p.writeId) interrupted = true
      p.abandon()
    }
    state.stopped = true
    if (interrupted) draining.add(state.lease)
    try {
      const result = await rpc<StopResult>(method, scope ?? {}, {
        leaseId,
        timeoutMs,
        ...(scope?.actionId !== undefined ? { actionId: scope.actionId } : {}),
      })
      if (result.epoch !== epoch) throw new Error('CLEANUP_FAILED')
      if (result.cleanup === 'clear' && !result.inFlight.length) inputs.cleared(state.lease)
      // Cancel and close can have multiple observers. Preserve the authenticated receipt for all of them.
      return Object.freeze({ ...result, inFlight: Object.freeze(result.inFlight) })
    } catch (error) {
      inputIsolation.abort()
      throw error
    } finally {
      if (interrupted) draining.delete(state.lease)
    }
  }
  // Aborting operate and draining its session can request the same stop on two different signals.
  function cancel(state: LeaseState, scope: Scope, timeoutMs?: number) {
    if (state.cancellation && equal(state.cancellation.scope, scope)) return state.cancellation.done
    const done = stop(state, 'cancel', scope, timeoutMs)
    state.cancellation = { scope, done }
    return done
  }
  function close(lease: Lease) {
    const existing = closing.get(lease.id)
    if (existing) {
      requireWire(equal(existing.lease, lease))
      return existing.done
    }
    const state = leases.get(lease.id)
    requireWire(state && equal(state.lease, lease))
    const done = stop(state, 'close')
      .then((result) => {
        if (result.cleanup === 'clear' && !result.inFlight.length) owners.delete(state.owner)
        return result
      })
      .finally(() => leases.delete(state.lease.id))
    closing.set(lease.id, { lease: state.lease, done })
    return done
  }
  return {
    peer: Object.freeze({ spec, connection, closed: lifetime.signal, inputIsolation: inputIsolation.signal }),
    async feedback(lease, control) {
      requireWire(spec.platform === 'darwin' || spec.platform === 'win32')
      active(lease)
      const { method, ...payload } = control
      requireWire(['turn.begin', 'turn.end', 'feedback.keepAlive', 'feedback.preference'].includes(method))
      await rpc(method, payload, { leaseId: lease.id })
    },
    async open(ctx, signal) {
      requireWire(!signal.aborted && ctx.device === spec.device && ctx.desktop === spec.desktop)
      ctx = structuredClone(ctx)
      const owner = JSON.stringify([ctx.profile, ctx.session, ctx.lane])
      if (owners.has(owner)) throw new Error('RESOURCE_BUSY')
      owners.add(owner)
      const start = performance.now()
      const opening = rpc<Lease>('open', ctx, {
        decode(value) {
          const lease = Object.freeze(value as Lease)
          requireWire(
            lease.connection === connection &&
              lease.epoch === ctx.cancelEpoch &&
              !leases.has(lease.id) &&
              !closing.has(lease.id) &&
              start + lease.ttlMs > performance.now(),
          )
          nativeWrites.set(lease, { check: inputs.check })
          leases.set(lease.id, {
            lease,
            until: start + lease.ttlMs,
            epoch: ctx.cancelEpoch,
            owner,
            busy: false,
            stopped: false,
          })
          return lease
        },
      }).catch((error) => {
        owners.delete(owner)
        throw error
      })
      return observe(opening, signal, (lease) => {
        if (!disposed) void close(lease).catch(() => inputIsolation.abort())
      })
    },
    async operate(lease, input, signal, view) {
      const op = structuredClone(input)
      const state = active(lease)
      requireWire(
        state.epoch === op.cancelEpoch &&
          !state.busy &&
          typeof op.request === 'string' &&
          t.grantCurrent(state.lease, op.grantRevision) === true,
      )
      if (view && view.platform !== spec.platform) throw new Error('INVALID_REQUEST')
      const scope = structuredClone(view)
      const operation = validateOperation(parseJson(Buffer.from(op.request)), 'vision', scope)
      const pendingWrite = nativeWrites.get(state.lease)?.active
      // The launcher replaces only the one-use permit with its signature.
      // Do not let a wrapper substitute the reviewed target, action or binding.
      if (pendingWrite) {
        // A duplicate attempt must not reset the evidence for a request already sent.
        requireWire(!writes.has(pendingWrite.call.operationId))
        pendingWrite.dispatched = false
        requireWire(
          lease === state.lease && equal({ ...op, permit: pendingWrite.call.permit }, pendingWrite.call),
        )
      }
      if (op.menuPaste !== undefined)
        requireWire(
          op.menuPaste === true &&
            spec.platform === 'darwin' &&
            operation.method === 'paste' &&
            (operation.params.format ?? 'text') === 'text' &&
            !op.destination,
        )
      let axAction: string | undefined
      // Unlike performAction, invoke has no signed action name. Accept AX
      // evidence only in the matching platform view, never for a generic call.
      const defaultAX = scope?.platform === 'darwin' && operation.method === 'invoke' && !op.destination
      if (spec.platform === 'darwin' && operation.method === 'performAction' && !op.destination) {
        requireWire(
          typeof op.actionRef === 'string' &&
            /^[a-f0-9]{64}$/.test(op.actionRef) &&
            typeof op.schemaRevision === 'string' &&
            !!op.schemaRevision.trim(),
        )
        if (!Object.hasOwn(operation.params, 'argument')) axAction = operation.params.action
      } else requireWire(op.actionRef === undefined && op.schemaRevision === undefined)
      if (op.semanticHover !== undefined)
        requireWire(
          op.semanticHover === true &&
            spec.platform === 'darwin' &&
            operation.method === 'mouseMove' &&
            !operation.params.useSystemInput &&
            !op.destination,
        )
      if (op.allowReopen !== undefined)
        requireWire(
          op.allowReopen === true &&
            spec.platform === 'darwin' &&
            operation.method === 'show' &&
            !('windowId' in operation.params) &&
            !op.destination,
        )
      if (op.stateBytes !== undefined)
        requireWire(spec.platform === 'darwin' && operation.method === 'getState' && !op.destination)
      if (op.destination === 'history') requireWire(operation.method === 'screenshot')
      if (op.destination === 'sample')
        requireWire(['getState', 'invoke', 'performAction', 'click'].includes(operation.method))
      const write = operationKind(operation.method) === 'write'
      if (write) requireWire(!writes.has(op.operationId))
      const finishInput = write ? inputs.begin(state.lease, operation, op.grantRevision) : undefined
      state.busy = true
      let sent = false
      let received = false
      let axCode: number | undefined
      const current = () =>
        active(lease) === state &&
        state.epoch === op.cancelEpoch &&
        !signal.aborted &&
        t.grantCurrent(state.lease, op.grantRevision) === true
      try {
        // Keep the local signature scope through the reviewed-call comparison.
        // Only the permit carries it across the frozen wire boundary.
        const { reopenFocus, fieldWrite, ...payload } = op as typeof op & {
          reopenFocus?: true
          fieldWrite?: string
        }
        if (fieldWrite !== undefined)
          requireWire(
            !!pendingWrite &&
              spec.platform === 'darwin' &&
              !op.destination &&
              typeof fieldWrite === 'string' &&
              /^[a-zA-Z0-9-]{1,128}$/.test(fieldWrite) &&
              operation.method === 'pressKey' &&
              operation.params.key === 'Enter' &&
              !!operation.params.windowId &&
              !operation.params.modifiers?.length &&
              !operation.params.useSystemInput,
          )
        if (reopenFocus !== undefined)
          requireWire(reopenFocus === true && op.allowReopen === true && !!pendingWrite)
        const screenshot = spec.platform === 'darwin' && operation.method === 'screenshot' && !op.destination
        const reply = await rpc<{ result: unknown }>('operate', payload, {
          signal,
          leaseId: lease.id,
          screenshot,
          // Mac installation verification precedes the bounded 10 s workspace launch.
          timeoutMs: screenshot
            ? screenshotTimeout() + 2000
            : spec.platform === 'darwin' &&
                (operation.method === 'getApp' || operation.method === 'launchApp')
              ? 20000
              : 10000,
          ...(write ? { writeId: op.operationId } : {}),
          ...((defaultAX || axAction) && {
            onAX(code: number, ok: boolean) {
              requireWire(!ok || code === 0 || axAction === 'AXZoomWindow')
              axCode = code
            },
          }),
          ...(op.semanticHover && { refusalFor: 'semanticHover' as const }),
          ...(spec.platform === 'darwin' &&
            operation.method === 'show' &&
            operation.params.windowId &&
            !op.allowReopen && { refusalFor: 'explicitShow' as const }),
          ...(spec.platform === 'darwin' &&
            operation.method === 'selectText' &&
            !op.destination && { refusalFor: 'selectText' as const }),
          onSend() {
            sent = true
            if (pendingWrite) pendingWrite.dispatched = undefined
          },
        })
        received = true
        requireWire(current())
        const result = validateActionResult(operation, reply.result, scope)
        if (op.stateBytes !== undefined)
          requireWire(Buffer.byteLength(JSON.stringify(result)) <= op.stateBytes)
        if (finishInput) {
          requireWire('dispatched' in result)
          finishInput(result.dispatched)
        }
        if (pendingWrite && axCode !== undefined) pendingWrite.axCode = axCode
        if (pendingWrite && 'dispatched' in result) pendingWrite.dispatched = result.dispatched
        return result
      } catch (error) {
        const refusal = refusalFor(error, state.lease, op.operationId)
        let stale = false
        if (!received && refusal) {
          // A cancelled or superseded request can still drain a valid frame.
          // Discard its evidence, but still drain any uncertain held input.
          try {
            requireWire(current() && error instanceof Error)
            if (pendingWrite) {
              pendingWrite.failure = error
              if (axCode !== undefined) pendingWrite.axCode = axCode
              if (axCode !== undefined || refusal.code === 'PARTIAL' || refusal.code === 'READBACK_FAILED')
                pendingWrite.dispatched = true
              else if (
                refusal.code === 'DESKTOP_QUEUE_TIMEOUT' ||
                refusal.code === 'BACKGROUND_RESTORE_UNAVAILABLE' ||
                refusal.code === 'WINDOW_UNAVAILABLE' ||
                refusal.code === 'WINDOW_CHANGED' ||
                refusal.code === 'STALE_SNAPSHOT' ||
                refusal.detail
              )
                pendingWrite.dispatched = false
            }
          } catch {
            stale = true
          }
        }
        if (finishInput) {
          if (!sent || (!stale && refusal?.code === 'DESKTOP_QUEUE_TIMEOUT')) finishInput(false)
          else if (!disposed && !state.stopped) {
            // Never construct an up from the new focus. Ask the independent
            // control lane to drain only the lease that owns the original down.
            const epoch = ++state.epoch
            await cancel(state, { leaseId: lease.id, epoch }, 3000).catch(() => inputIsolation.abort())
          }
        }
        const lost =
          error instanceof Error &&
          ['CONTROL_LOST', 'TIMEOUT', 'UNAVAILABLE', 'CANCELLED'].includes(error.message)
        if (write && (received || stale || (sent && lost))) throw new Error('UNKNOWN_OUTCOME')
        throw error
      } finally {
        state.busy = false
      }
    },
    async interrupt(scope, reason, signal) {
      scope = structuredClone(scope)
      const state = leases.get(scope.leaseId)
      requireWire(
        !signal.aborted &&
          state &&
          !closing.has(scope.leaseId) &&
          scope.epoch >= state.epoch &&
          (reason === 'cancel' || reason === 'revoke'),
      )
      state.epoch = scope.epoch
      return observe(reason === 'cancel' ? cancel(state, scope) : stop(state, reason, scope), signal)
    },
    async close(lease, signal) {
      requireWire(!signal.aborted && lease.connection === connection)
      return observe(close(lease), signal)
    },
    onVisual(listener) {
      visualListeners.add(listener)
      return () => {
        visualListeners.delete(listener)
      }
    },
    async dispose() {
      dispose()
    },
  }
}
