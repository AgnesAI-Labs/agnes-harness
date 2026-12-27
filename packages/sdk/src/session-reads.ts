import {
  type AppServerParams,
  type AppServerResult,
  type MethodName,
  type SessionProjectUIHistoryParams,
  type SessionProjectUIOpeningParams,
  type SessionProjectUIPatchParams,
  type SessionWorkspaceChangeSummaryParams,
  type SessionWorkspaceChangeSummaryResult,
  type SessionWorkspaceChangesParams,
  type SessionWorkspaceChangesResult,
  type SessionWorkspaceListResult,
  type SessionWorkspaceReadIfChangedResult,
  type SessionWorkspaceReadResult,
  type UIHistoryPage,
  type UIOpeningResult,
  type UIProjectionUpdate,
  validateMethod,
} from '@agnes/protocol'
import type { Client } from './client.js'
import type { InitializeInfo } from './client-types.js'
import { ProtocolViolation, TransportClosed } from './errors.js'
import type { Session } from './session.js'
import type { PendingInitialAttachment } from './session-event-stream.js'
import {
  callCancellableSessionRead,
  conditionalWorkspaceReadMethod,
  dispatchProjectionRead,
  type ProjectionReadMethod,
  retireReadOffer,
  type SessionReadBinding,
  supportsConditionalWorkspaceRead,
  supportsSessionReadCancellation,
  supportsWorkspaceChangeSummary,
  uiHistoryMethod,
  uiOpeningMethod,
  uiPatchMethod,
  workspaceChangeSummaryMethod,
  workspaceChangesMethod,
  workspaceReadMethod,
} from './session-read-cancellation.js'
import {
  type ChangeReadKind,
  checkChangeSummary,
  compatibleChangeReads,
  isUnfilteredChanges,
  projectChangeSummary,
} from './session-workspace-change-summary.js'
import type { WorkspaceReadScope } from './workspace-read-scope-state.js'

type ReadFlight = {
  lastSeq: number
  watermark: number
  promise: Promise<unknown>
  controller: AbortController | undefined
  consumers: number
  workspaceBinding?: symbol
}

type BoundRead<T> = {
  signal: AbortSignal | undefined
  call: (info: InitializeInfo, binding: SessionReadBinding, signal?: AbortSignal) => Promise<unknown>
  changeKind?: ChangeReadKind
  unshared?: boolean
  project?: (value: unknown) => T
}

// A legacy opening can still publish a baseline after the client stops waiting. Its slot is
// shared across handles for the same session on that connection, regardless of opening options.
const legacyOpenings = new WeakMap<InitializeInfo, Map<string, Promise<void>>>()
const projectionDrains = new WeakMap<Promise<unknown>, Promise<void>>()
const readsBySession = new WeakMap<object, SessionReads>()

/** A projection opening starts a fresh workspace observation for this attachment. */
export function installWorkspaceChangesOpening(session: object): void {
  readsBySession.get(session)?.advanceWorkspaceChangesOpening()
}

/** A permission facade uses the attachment's fences without borrowing its in-flight results. */
export function scopedWorkspaceChanges(
  subscription: Session,
): Pick<Session, 'workspaceChanges' | 'workspaceChangeSummary'> {
  const reads = readsBySession.get(subscription)
  if (!reads) throw new TransportClosed({ reason: 'closed' })
  return {
    workspaceChanges: (input = {}, options = {}) =>
      reads.workspaceChanges({ ...input, sessionId: subscription.id }, options.signal, false),
    workspaceChangeSummary: (mode, { signal } = {}) => reads.workspaceChangeSummary(mode, signal, false),
  }
}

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
  private changesOpening = 0
  private pending = new WeakMap<InitializeInfo, Map<string, ReadFlight>>()

  advanceWorkspaceChangesOpening(): void {
    this.changesOpening += 1
  }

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
    private readonly position: () => Session,
    private readonly workspaceScope: WorkspaceReadScope,
  ) {
    readsBySession.set(position(), this)
  }

  projectUIOpening(
    params: SessionProjectUIOpeningParams,
    signal: AbortSignal | undefined,
    check: (result: UIOpeningResult) => void,
    attachment?: PendingInitialAttachment,
  ): Promise<UIOpeningResult> {
    return this.projectionRead(uiOpeningMethod, params, signal, check, attachment)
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
    attachment?: PendingInitialAttachment,
  ): Promise<AppServerResult<M>> {
    const readSignal = signal && AbortSignal.any([signal])
    const pending =
      method !== uiOpeningMethod && !readSignal
        ? this.client.request(method, params)
        : this.dispatchProjection(method, params, readSignal, attachment)
    const observedSignal =
      attachment && readSignal
        ? AbortSignal.any([attachment.signal, readSignal])
        : (attachment?.signal ?? readSignal)
    const observed = observedSignal ? waitForRead(pending, observedSignal) : pending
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
    attachment?: PendingInitialAttachment,
  ): Promise<AppServerResult<M>> {
    return this.withReadBinding(
      signal,
      async (info, binding) => {
        const supported = supportsSessionReadCancellation(info, method, binding)
        if (signal && supported) {
          try {
            const result = await dispatchProjectionRead(this.client, method, params, binding, signal, true)
            if (supportsSessionReadCancellation(info, method, binding)) return result
          } catch (error) {
            if (!retireReadOffer(info, binding, method, error, signal)) throw error
          }
        }
        const dispatch = () => dispatchProjectionRead(this.client, method, params, binding, signal, false)
        if (method !== uiOpeningMethod || (supported && !signal)) return dispatch()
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
      },
      undefined,
      attachment,
    )
  }

  private async withReadBinding<T>(
    signal: AbortSignal | undefined,
    read: (info: InitializeInfo, binding: SessionReadBinding) => Promise<T>,
    workspaceCurrent?: () => boolean,
    attachment?: PendingInitialAttachment,
  ): Promise<T> {
    signal?.throwIfAborted()
    const scope = this.scope
    const session = this.position()
    const { id } = session
    let { generation, attached } = session
    const sessionCurrent = this.workspaceScope.readLifetime()
    const allowFallback = this.workspaceScope.allowsReadFallback()
    let disconnected = false
    const connectionLost = attachment && new AbortController()
    const off = this.client.on('reconnecting', () => {
      disconnected = true
      connectionLost?.abort(new TransportClosed({ reason: 'closed' }))
    })
    const isCurrent = () => {
      const current = this.position()
      return (
        !disconnected &&
        !this.client.isClosed &&
        scope === this.scope &&
        !current.closed &&
        current === session &&
        current.id === id &&
        sessionCurrent() &&
        current.generation === generation &&
        (workspaceCurrent?.() ?? true) &&
        (attachment?.isCurrent() ?? true) &&
        (!attached || current.attached)
      )
    }
    try {
      if (attachment && connectionLost) {
        if (this.client.connectionState === 'reconnecting' || this.client.isClosed)
          throw new TransportClosed({ reason: 'closed' })
        const signals = [attachment.signal, connectionLost.signal]
        if (signal) signals.push(signal)
        const waiting = AbortSignal.any(signals)
        await waitForRead(attachment.ready, waiting)
        waiting.throwIfAborted()
        // Bind to the generation confirmed by this exact initial subscription.
        if (
          session !== this.position() ||
          !attachment.isCurrent() ||
          this.client.connectionState !== 'connected'
        )
          throw new TransportClosed({ reason: 'closed' })
        generation = session.generation
        attached = session.attached
        if (!isCurrent()) throw new TransportClosed({ reason: 'closed' })
      }
      const initializing = this.client.initialize()
      const info = await waitForRead(initializing, signal)
      if (generation === 0 && session.generation === 1) {
        generation = session.generation
        attached = session.attached
      }
      const result = await read(info, { sessionId: id, initializing, isCurrent, allowFallback })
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

  private workspaceFileRead<
    M extends
      | typeof workspaceReadMethod
      | '_agnes/v1/session.workspace.list'
      | '_agnes/v1/session.workspace.browse',
  >(method: M, params: AppServerParams<M>, signal?: AbortSignal): Promise<AppServerResult<M>> {
    const attachment =
      method === '_agnes/v1/session.workspace.browse' ? undefined : this.workspaceScope.attachment()
    if (!signal && !attachment) return this.client.request(method, params)
    if (!attachment) {
      const session = this.position()
      const sessionCurrent = this.workspaceScope.readLifetime()
      const allowFallback = this.workspaceScope.allowsReadFallback()
      return callCancellableSessionRead(this.client, method, params, signal, () => {
        const { generation } = session
        return {
          sessionId: session.id,
          initializing: this.client.initialize(),
          allowFallback,
          isCurrent: () => !session.closed && sessionCurrent() && session.generation === generation,
        }
      })
    }
    return this.withReadBinding(
      signal,
      (_info, binding) =>
        callCancellableSessionRead(this.client, method, params, signal, { ...attachment, ...binding }),
      attachment?.isCurrent,
    )
  }

  workspaceRead(path: string, signal?: AbortSignal): Promise<SessionWorkspaceReadResult> {
    return this.workspaceFileRead(workspaceReadMethod, { sessionId: this.position().id, path }, signal)
  }

  /** Browse opts into strict ignore checks and skips Git status on a single directory. */
  workspaceList(path: string, browse: boolean, signal?: AbortSignal): Promise<SessionWorkspaceListResult> {
    return this.workspaceFileRead(
      browse ? '_agnes/v1/session.workspace.browse' : '_agnes/v1/session.workspace.list',
      { sessionId: this.position().id, ...(path ? { path } : {}) },
      signal,
    )
  }

  workspaceReadIfChanged(path: string, revision: string, signal?: AbortSignal) {
    const params = { sessionId: this.position().id, path }
    const scope = this.workspaceScope.snapshot()
    const attachment = this.workspaceScope.attachment()
    return this.withReadBinding<SessionWorkspaceReadIfChangedResult>(
      signal,
      async (info, position) => {
        const binding = { ...attachment, ...position }
        const conditional = supportsConditionalWorkspaceRead(info, binding)
        if (conditional) {
          try {
            const result = await callCancellableSessionRead(
              this.client,
              conditionalWorkspaceReadMethod,
              { ...params, revision },
              signal,
              binding,
            )
            if (!result.unchanged)
              checkWorkspaceFilePath(conditionalWorkspaceReadMethod, result.file.path, path)
            else if (result.path !== path || result.revision !== revision)
              throw new ProtocolViolation(
                `${conditionalWorkspaceReadMethod} result does not match the requested file`,
              )
            if (supportsConditionalWorkspaceRead(info, binding)) return result
          } catch (error) {
            if (!retireReadOffer(info, binding, conditionalWorkspaceReadMethod, error, signal)) throw error
          }
        }
        const file = await callCancellableSessionRead(
          this.client,
          workspaceReadMethod,
          params,
          signal,
          binding,
          conditional,
        )
        if (conditional) signal?.throwIfAborted()
        checkWorkspaceFilePath(workspaceReadMethod, file.path, path)
        return { unchanged: false, file }
      },
      () => scope === undefined || scope === this.workspaceScope.snapshot(),
    )
  }

  workspaceChanges(params: SessionWorkspaceChangesParams, signal?: AbortSignal, share = true) {
    return this.read<SessionWorkspaceChangesResult>(workspaceChangesMethod, params, {
      signal,
      ...(isUnfilteredChanges(params) ? { changeKind: 'full', unshared: !share } : {}),
      call: (_info, binding, readSignal) =>
        callCancellableSessionRead(this.client, workspaceChangesMethod, params, readSignal, binding),
    })
  }

  async workspaceChangeSummary(
    mode: SessionWorkspaceChangeSummaryParams['mode'],
    signal?: AbortSignal,
    share = true,
  ): Promise<SessionWorkspaceChangeSummaryResult> {
    signal?.throwIfAborted()
    const params = { sessionId: this.position().id, mode }
    if (!validateMethod(workspaceChangeSummaryMethod, 'params', params).ok)
      throw new ProtocolViolation(`${workspaceChangeSummaryMethod} params are invalid`)
    const call = async (info: InitializeInfo, binding: SessionReadBinding, readSignal?: AbortSignal) => {
      const summary = supportsWorkspaceChangeSummary(info, binding)
      if (summary) {
        try {
          const result = await callCancellableSessionRead(
            this.client,
            workspaceChangeSummaryMethod,
            params,
            readSignal,
            binding,
          )
          checkChangeSummary(result, mode)
          if (supportsWorkspaceChangeSummary(info, binding)) return result
        } catch (error) {
          if (!retireReadOffer(info, binding, workspaceChangeSummaryMethod, error, readSignal)) throw error
        }
      }
      const result = await callCancellableSessionRead(
        this.client,
        workspaceChangesMethod,
        { sessionId: params.sessionId, scope: 'session' },
        readSignal,
        binding,
        summary,
      )
      if (summary) readSignal?.throwIfAborted()
      return result
    }
    return this.read(workspaceChangeSummaryMethod, params, {
      signal,
      changeKind: mode,
      unshared: !share,
      project: (value) =>
        projectChangeSummary(
          value as SessionWorkspaceChangesResult | SessionWorkspaceChangeSummaryResult,
          mode,
        ),
      call,
    })
  }

  async read<T>(method: MethodName, params: Record<string, unknown>, bound?: BoundRead<T>): Promise<T> {
    const scope = this.scope
    const session = this.position()
    const generationAtStart = session.generation
    const sessionCurrent = this.workspaceScope.readLifetime()
    const allowFallback = this.workspaceScope.allowsReadFallback()
    const signal = bound?.signal
    signal?.throwIfAborted()
    const workspaceBinding = bound?.changeKind ? this.workspaceScope.snapshot() : undefined
    // Keep earlier consumers in their original sharing group, including through initialization.
    const isWorkspaceChanges = method === workspaceChangesMethod || method === workspaceChangeSummaryMethod
    const changesOpening = isWorkspaceChanges ? this.changesOpening : undefined
    const attachment = isWorkspaceChanges ? this.workspaceScope.attachment() : undefined
    const initializing = this.client.initialize()
    // Both kinds of workspace changes caller enter the same queue in call order.
    const info = await (bound ? waitForRead(initializing, signal) : initializing)
    signal?.throwIfAborted()
    const { id, generation, lastSeq, closed, attached } = this.position()
    if (closed || scope !== this.scope || (bound && (session !== this.position() || !sessionCurrent())))
      throw new TransportClosed({ reason: 'closed' })
    // The first replay can establish generation one while initialization is pending. No read
    // has gone to the server yet. Once dispatched, the generation fence below stays fixed.
    if (bound && generationAtStart !== generation && !(generationAtStart === 0 && generation === 1))
      throw new ProtocolViolation('stale session read generation')
    const epoch = this.epoch
    const watermark = this.watermark
    let disconnected = false
    const inScope = () =>
      !disconnected &&
      !this.client.isClosed &&
      scope === this.scope &&
      epoch === this.epoch &&
      (!bound || sessionCurrent())
    const workspaceCurrent = () =>
      (attachment?.isCurrent() ?? true) &&
      (workspaceBinding === undefined || this.workspaceScope.snapshot() === workspaceBinding)
    const current = () => {
      const value = this.position()
      if (!inScope() || value.closed || (bound && (value.id !== id || (attached && !value.attached))))
        throw new TransportClosed({ reason: 'closed' })
      if (generation !== value.generation) throw new ProtocolViolation('stale session read generation')
      if (!workspaceCurrent()) throw new TransportClosed({ reason: 'closed' })
      return value
    }
    const binding: SessionReadBinding = {
      ...attachment,
      sessionId: id,
      initializing,
      allowFallback,
      isCurrent: () => {
        const value = this.position()
        return (
          inScope() &&
          !value.closed &&
          value.id === id &&
          value.generation === generation &&
          (!attached || value.attached) &&
          workspaceCurrent()
        )
      },
    }
    const call = (readSignal?: AbortSignal) =>
      bound ? bound.call(info, binding, readSignal) : this.client.call<T>(method, params)
    const independent = async () => {
      const off = bound
        ? this.client.on('reconnecting', () => {
            disconnected = true
          })
        : undefined
      try {
        const result = await call(signal)
        if (bound) current()
        return bound?.project ? bound.project(result) : (result as T)
      } finally {
        off?.()
      }
    }
    // Until reconnect recovery completes, attached only records the intent to re-subscribe.
    if (
      !attached ||
      params.sessionId !== id ||
      bound?.unshared ||
      (bound && this.client.connectionState !== 'connected') ||
      (bound?.changeKind && workspaceBinding === undefined)
    )
      return independent()
    const requestedKind = bound?.changeKind
    const changeKind =
      requestedKind && (supportsWorkspaceChangeSummary(info, binding) ? requestedKind : 'full')
    if (bound && !changeKind && !validateMethod(method, 'params', params).ok) return independent()
    const changeKey = (kind: ChangeReadKind) => `workspace-change:${generation}:${changesOpening}:${kind}`
    let key: string
    try {
      key = changeKind
        ? changeKey(changeKind)
        : JSON.stringify([generation, method, Object.entries(params).sort(), changesOpening])
    } catch {
      return independent()
    }
    let pending = this.pending.get(info)
    if (!pending) {
      pending = new Map()
      this.pending.set(info, pending)
    }
    const keys = changeKind ? compatibleChangeReads[changeKind].map(changeKey) : [key]
    const findFlight = (flightKey: string) => {
      const candidate = pending.get(flightKey)
      return candidate?.workspaceBinding === workspaceBinding ? candidate : undefined
    }
    const isFresh = (flight: ReadFlight) => flight.lastSeq >= lastSeq && flight.watermark >= watermark
    let giveMarksPriority = changeKind === 'count'
    for (;;) {
      signal?.throwIfAborted()
      const position = current()
      if (!position.attached) return independent()
      let flight: ReadFlight | undefined
      let flightKey = key
      let older: ReadFlight | undefined
      for (const candidateKey of keys) {
        const candidate = findFlight(candidateKey)
        if (!candidate) continue
        if (isFresh(candidate)) {
          flight = candidate
          flightKey = candidateKey
          break
        }
        older ??= candidate
      }
      if (!flight && !older && changeKind === 'marks') {
        // A newer marks caller can queue behind an obsolete count so the modes
        // start one catch-up request. A count result can never supply marks.
        const count = findFlight(changeKey('count'))
        if (count && !isFresh(count)) older = count
      }
      // Unbound callers with exact keys still need validation before joining.
      if (!bound && (flight || older) && !validateMethod(method, 'params', params).ok) return independent()
      if (!flight && older) {
        // A later event needs a read started after it. Wait for the old flight, then let all
        // waiting callers share one fresh read at the newest cut. Older callers can still finish
        // from that flight; they do not chase every subsequent event and starve during a stream.
        const settled = settleRead(older.promise)
        await (signal ? waitForRead(settled, signal) : settled)
        giveMarksPriority = changeKind === 'count'
        continue
      }
      // Let a marks request from the same batch claim the slot before dispatching a count.
      if (!flight && giveMarksPriority) {
        giveMarksPriority = false
        await Promise.resolve()
        continue
      }
      if (!flight) {
        const off = this.client.on('connectionStateChanged', () => this.discard())
        const controller =
          signal &&
          supportsSessionReadCancellation(info, isWorkspaceChanges ? workspaceChangesMethod : method, binding)
            ? new AbortController()
            : undefined
        const started: ReadFlight = {
          lastSeq: position.lastSeq,
          watermark: this.watermark,
          controller,
          consumers: 0,
          ...(workspaceBinding === undefined ? {} : { workspaceBinding }),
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
      const value = await this.consume(pending, flightKey, flight, signal)
      current()
      return bound?.project ? bound.project(value) : (structuredClone(value) as T)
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
