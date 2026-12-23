import {
  type AppServerParams,
  type AppServerResult,
  type MethodName,
  type SessionProjectUIHistoryParams,
  type SessionProjectUIOpeningParams,
  type SessionProjectUIPatchParams,
  type SessionWorkspaceChangesParams,
  type SessionWorkspaceChangesResult,
  type SessionWorkspaceReadIfChangedResult,
  type UIHistoryPage,
  type UIOpeningResult,
  type UIProjectionUpdate,
  validateMethod,
} from '@agnes/protocol'
import type { Client } from './client.js'
import type { InitializeInfo } from './client-types.js'
import { ProtocolViolation, TransportClosed } from './errors.js'
import {
  callCancellableSessionRead,
  conditionalWorkspaceReadMethod,
  dispatchProjectionRead,
  type ProjectionReadMethod,
  type SessionReadBinding,
  supportsConditionalWorkspaceRead,
  supportsSessionReadCancellation,
  uiHistoryMethod,
  uiOpeningMethod,
  uiPatchMethod,
  workspaceReadMethod,
} from './session-read-cancellation.js'
import type { WorkspaceReadScope } from './workspace-read-scope-state.js'

type ReadFlight = {
  lastSeq: number
  watermark: number
  promise: Promise<unknown>
  controller: AbortController | undefined
  consumers: number
}

type BoundRead<T> = {
  signal: AbortSignal | undefined
  call: (binding: SessionReadBinding, signal?: AbortSignal) => Promise<T>
}

const changesMethod = '_agnes/v1/session.workspace.changes'
// A legacy opening can still publish a baseline after the client stops waiting. Its slot is
// shared across handles for the same session on that connection, regardless of opening options.
const legacyOpenings = new WeakMap<InitializeInfo, Map<string, Promise<void>>>()
const projectionDrains = new WeakMap<Promise<unknown>, Promise<void>>()

function checkWorkspaceFilePath(method: string, received: string, requested: string): void {
  if (received !== requested)
    throw new ProtocolViolation(`${method} result does not match the requested file`)
}

/** Keep the projection queue occupied until the original opening RPC settles. */
export function waitForUIOpeningDrain(opening: Promise<UIOpeningResult>): Promise<void> | undefined {
  return projectionDrains.get(opening)
}

/** Keep the projection queue occupied until the original history RPC settles. */
export function waitForUIHistoryDrain(history: Promise<UIHistoryPage>): Promise<void> | undefined {
  return projectionDrains.get(history)
}

/** Keep the projection queue occupied until the original patch RPC settles. */
export function waitForUIPatchDrain(patch: Promise<UIProjectionUpdate>): Promise<void> | undefined {
  return projectionDrains.get(patch)
}

/** Observe an already-started promise, leaving its settlement independent of this caller. */
function waitForRead<T>(pending: Promise<T>, signal?: AbortSignal, onAbort?: () => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const cleanup = () => signal?.removeEventListener('abort', abort)
    const abort = () => {
      cleanup()
      onAbort?.()
      reject(signal?.reason)
    }
    void pending.then(
      (value) => {
        cleanup()
        resolve(value)
      },
      (error: unknown) => {
        cleanup()
        reject(error)
      },
    )
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
  })
}

function settleRead(pending: Promise<unknown>): Promise<void> {
  return pending.then(
    () => undefined,
    () => undefined,
  )
}

/** Only concurrent reads share work. Completed values and authorization decisions are never cached. */
export class SessionReads {
  private scope = 0
  private epoch = 0
  private watermark = 0
  private pending = new WeakMap<InitializeInfo, Map<string, ReadFlight>>()

  changed(): void {
    this.watermark += 1
  }

  invalidate(): void {
    this.scope += 1
    this.discard()
    this.workspaceScope.invalidateAttachment()
  }

  private discard(): void {
    this.epoch += 1
    this.pending = new WeakMap()
  }

  constructor(
    private readonly client: Client,
    private readonly position: () => {
      id: string
      generation: number
      lastSeq: number
      closed: boolean
      attached: boolean
    },
    private readonly workspaceScope: WorkspaceReadScope,
  ) {}

  projectUIOpening(
    params: SessionProjectUIOpeningParams,
    signal: AbortSignal | undefined,
    check: (result: UIOpeningResult) => void,
  ): Promise<UIOpeningResult> {
    return this.projectionRead(uiOpeningMethod, params, signal, check)
  }

  projectUIHistory(
    params: SessionProjectUIHistoryParams,
    signal: AbortSignal | undefined,
    check: (page: UIHistoryPage) => void,
  ): Promise<UIHistoryPage> {
    return this.projectionRead(uiHistoryMethod, params, signal, check)
  }

  projectUIPatch(
    after: number,
    upto: number | undefined,
    opts: Pick<SessionProjectUIPatchParams, 'surface'>,
    signal?: AbortSignal,
  ): Promise<UIProjectionUpdate> {
    const params = {
      sessionId: this.position().id,
      after,
      ...(upto !== undefined ? { upto } : {}),
      ...(opts.surface !== undefined ? { surface: opts.surface } : {}),
    }
    return this.projectionRead(uiPatchMethod, params, signal)
  }

  private projectionRead<M extends ProjectionReadMethod>(
    method: M,
    params: AppServerParams<M>,
    signal: AbortSignal | undefined,
    check?: (result: AppServerResult<M>) => void,
  ): Promise<AppServerResult<M>> {
    const readSignal = signal && AbortSignal.any([signal])
    const pending =
      method !== uiOpeningMethod && !readSignal
        ? this.client.request(method, params)
        : this.dispatchProjection(method, params, readSignal)
    const observed = readSignal ? waitForRead(pending, readSignal) : pending
    const result = check
      ? observed.then((value) => {
          check(value)
          return value
        })
      : observed
    projectionDrains.set(result, settleRead(pending))
    return result
  }

  private dispatchProjection<M extends ProjectionReadMethod>(
    method: M,
    params: AppServerParams<M>,
    signal?: AbortSignal,
  ): Promise<AppServerResult<M>> {
    return this.withReadBinding(signal, async (info, binding) => {
      const supported = supportsSessionReadCancellation(info, method)
      const dispatch = () => dispatchProjectionRead(this.client, method, params, binding, signal, supported)
      if (method !== uiOpeningMethod || supported) return dispatch()
      const openings = legacyOpenings.get(info) ?? new Map<string, Promise<void>>()
      legacyOpenings.set(info, openings)
      const id = params.sessionId
      for (let previous = openings.get(id); previous; previous = openings.get(id))
        await waitForRead(previous, signal)
      signal?.throwIfAborted()
      const pending = dispatch()
      openings.set(
        id,
        settleRead(pending).finally(() => {
          openings.delete(id)
        }),
      )
      return pending
    })
  }

  private async withReadBinding<T>(
    signal: AbortSignal | undefined,
    read: (info: InitializeInfo, binding: SessionReadBinding) => Promise<T>,
    workspaceCurrent?: () => boolean,
  ): Promise<T> {
    signal?.throwIfAborted()
    const scope = this.scope
    const { id, generation, attached } = this.position()
    let disconnected = false
    const off = this.client.on('reconnecting', () => {
      disconnected = true
    })
    const isCurrent = () => {
      const current = this.position()
      return (
        !disconnected &&
        !this.client.isClosed &&
        scope === this.scope &&
        !current.closed &&
        current.id === id &&
        current.generation === generation &&
        (workspaceCurrent?.() ?? true) &&
        (!attached || current.attached)
      )
    }
    try {
      const initializing = this.client.initialize()
      const info = await waitForRead(initializing, signal)
      const result = await read(info, { initializing, isCurrent })
      if (!isCurrent()) throw new TransportClosed({ reason: 'closed' })
      return result
    } catch (error) {
      if (workspaceCurrent && !(error instanceof TransportClosed) && !signal?.aborted && !isCurrent())
        throw new TransportClosed({ reason: 'closed' })
      throw error
    } finally {
      off()
    }
  }

  workspaceReadIfChanged(path: string, revision: string, signal?: AbortSignal) {
    const params = { sessionId: this.position().id, path }
    const scope = this.workspaceScope.snapshot()
    return this.withReadBinding<SessionWorkspaceReadIfChangedResult>(
      signal,
      async (info, binding) => {
        if (!supportsConditionalWorkspaceRead(info)) {
          const file = await callCancellableSessionRead(
            this.client,
            workspaceReadMethod,
            params,
            signal,
            binding,
          )
          checkWorkspaceFilePath(workspaceReadMethod, file.path, path)
          return { unchanged: false, file }
        }
        const result = await callCancellableSessionRead(
          this.client,
          conditionalWorkspaceReadMethod,
          { ...params, revision },
          signal,
          binding,
        )
        if (!result.unchanged) checkWorkspaceFilePath(conditionalWorkspaceReadMethod, result.file.path, path)
        else if (result.path !== path || result.revision !== revision)
          throw new ProtocolViolation(
            `${conditionalWorkspaceReadMethod} result does not match the requested file`,
          )
        return result
      },
      () => scope === undefined || scope === this.workspaceScope.snapshot(),
    )
  }

  workspaceChanges(params: SessionWorkspaceChangesParams, signal?: AbortSignal) {
    return this.read<SessionWorkspaceChangesResult>(changesMethod, params, {
      signal,
      call: (binding, readSignal) =>
        callCancellableSessionRead(this.client, changesMethod, params, readSignal, binding),
    })
  }

  async read<T>(method: MethodName, params: Record<string, unknown>, bound?: BoundRead<T>): Promise<T> {
    const scope = this.scope
    const generationAtStart = this.position().generation
    const signal = bound?.signal
    signal?.throwIfAborted()
    const initializing = this.client.initialize()
    // Both kinds of workspace changes caller enter the same queue in call order.
    const info = await (bound ? waitForRead(initializing, signal) : initializing)
    signal?.throwIfAborted()
    const { id, generation, lastSeq, closed, attached } = this.position()
    if (closed || scope !== this.scope) throw new TransportClosed({ reason: 'closed' })
    if (bound && generationAtStart !== generation)
      throw new ProtocolViolation('stale session read generation')
    const epoch = this.epoch
    const watermark = this.watermark
    const inScope = () => scope === this.scope && epoch === this.epoch
    const current = () => {
      const value = this.position()
      if (!inScope() || value.closed || (bound && attached && !value.attached))
        throw new TransportClosed({ reason: 'closed' })
      if (generation !== value.generation) throw new ProtocolViolation('stale session read generation')
      return value
    }
    const binding: SessionReadBinding = {
      initializing,
      isCurrent: () => {
        const value = this.position()
        return inScope() && !value.closed && value.generation === generation && (!attached || value.attached)
      },
    }
    const call = (readSignal?: AbortSignal) =>
      bound ? bound.call(binding, readSignal) : this.client.call<T>(method, params)
    const independent = async () => {
      const result = await call(signal)
      if (bound) current()
      return result
    }
    // Until reconnect recovery completes, attached only records the intent to re-subscribe.
    if (!attached || params.sessionId !== id || (bound && this.client.connectionState !== 'connected'))
      return independent()
    let key: string
    try {
      key = JSON.stringify([generation, method, Object.entries(params).sort()])
    } catch {
      return independent()
    }
    let pending = this.pending.get(info)
    if (!pending) {
      pending = new Map()
      this.pending.set(info, pending)
    }
    for (;;) {
      signal?.throwIfAborted()
      const position = current()
      if (!position.attached) return independent()
      let flight = pending.get(key)
      // A new RPC takes the client's normal validation path. A joining caller must pass it
      // too: serialization can collapse malformed values onto an existing request's key.
      if (flight && !validateMethod(method, 'params', params).ok) return independent()
      if (flight && (flight.lastSeq < lastSeq || flight.watermark < watermark)) {
        // A later event needs a read started after it. Wait for the old flight, then let all
        // waiting callers share one fresh read at the newest cut. Older callers can still finish
        // from that flight; they do not chase every subsequent event and starve during a stream.
        const older = flight.promise.catch(() => undefined)
        await (signal ? waitForRead(older, signal) : older)
        continue
      }
      if (!flight) {
        const off = this.client.on('connectionStateChanged', () => this.discard())
        const controller =
          signal && supportsSessionReadCancellation(info, method) ? new AbortController() : undefined
        const started: ReadFlight = {
          lastSeq: position.lastSeq,
          watermark: this.watermark,
          controller,
          consumers: 0,
          promise: call(controller?.signal)
            .then((value) => {
              current()
              return value
            })
            .finally(() => {
              off()
              if (pending.get(key) === started) pending.delete(key)
            }),
        }
        pending.set(key, started)
        flight = started
      }
      const value = await this.consume(pending, key, flight, signal)
      current()
      return structuredClone(value) as T
    }
  }

  private consume(
    pending: Map<string, ReadFlight>,
    key: string,
    flight: ReadFlight,
    signal?: AbortSignal,
  ): Promise<unknown> {
    flight.consumers++
    if (!signal) return flight.promise
    return waitForRead(flight.promise, signal, () => {
      flight.consumers--
      // A legacy or originally ordinary read still occupies its slot until the RPC settles.
      if (flight.consumers !== 0 || !flight.controller || pending.get(key) !== flight) return
      pending.delete(key)
      flight.controller.abort(signal.reason)
    })
  }
}
