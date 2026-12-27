import type {
  SessionPreviewParams,
  UIHistoryCursor,
  UIHistoryPage,
  UINode,
  UIOpeningResult,
  UITimeline,
  UITimelinePatch,
  UITurn,
} from '@agnes/protocol'
import { AGNES_ERRORS, JSONRPC_ERRORS } from '@agnes/protocol'
import type { Client } from './client.js'
import type { Disposer } from './events.js'
import type { LedgerEvent, Session, UIOpeningOptions } from './session.js'
import {
  installWorkspaceChangesOpening,
  waitForUIHistoryDrain,
  waitForUIOpeningDrain,
  waitForUIPatchDrain,
} from './session-reads.js'

export const REPROJECT_DEBOUNCE_MS = 50
export const OPENING_RETRY_MS = 500
const MAX_PROJECTION_RETRY_DELAY_MS = 8000
const MAX_PROJECTION_RETRIES = 4
const MAX_WORKER_ADMISSION_RETRIES = 16
export const MAX_DEFERRED_UI_OVERLAYS = 512

export type UIProjectionWindow = {
  startIndex: number
  totalNodes: number
  hasEarlier: boolean
  reason: 'opening' | 'live' | 'history'
}

type WindowCoordinates = Pick<UIProjectionWindow, 'startIndex' | 'totalNodes'>

const applyTurnChanges = (current: readonly UITurn[], changes: UITimelinePatch['turnChanges']): UITurn[] => {
  const turns = [...current]
  if (new Set(turns.map((turn) => turn.id)).size !== turns.length)
    throw new Error('UI_PROJECTION_DUPLICATE_TURN')
  const changedIds = new Set<string>()
  for (const change of changes) {
    const id = change.op === 'remove' ? change.id : change.turn.id
    if (changedIds.has(id)) throw new Error('UI_PROJECTION_DUPLICATE_TURN_CHANGE')
    changedIds.add(id)
    if (change.op !== 'remove') continue
    const index = turns.findIndex((turn) => turn.id === id)
    if (index < 0) throw new Error('UI_PROJECTION_UNKNOWN_TURN_REMOVE')
    turns.splice(index, 1)
  }
  for (const change of changes) {
    if (change.op !== 'upsert') continue
    const previous = turns.findIndex((turn) => turn.id === change.turn.id)
    if (previous >= 0) turns.splice(previous, 1)
    if (change.index > turns.length) throw new Error('UI_PROJECTION_TURN_INDEX_OUT_OF_RANGE')
    turns.splice(change.index, 0, change.turn)
  }
  return turns
}

const applyWindowedTurnChanges = (
  current: readonly UITurn[],
  changes: UITimelinePatch['turnChanges'],
  nodes: readonly UINode[],
): UITurn[] => {
  const turns = new Map(current.map((turn) => [turn.id, turn]))
  if (turns.size !== current.length) throw new Error('UI_PROJECTION_DUPLICATE_TURN')
  const changedIds = new Set<string>()
  for (const change of changes) {
    const id = change.op === 'remove' ? change.id : change.turn.id
    if (changedIds.has(id)) throw new Error('UI_PROJECTION_DUPLICATE_TURN_CHANGE')
    changedIds.add(id)
    if (change.op === 'remove') turns.delete(id)
    else turns.set(id, change.turn)
  }
  const retainedNodeIds = new Set(nodes.map((node) => node.id))
  return [...turns.values()]
    .filter(
      (turn) =>
        turn.nodeIds.some((id) => retainedNodeIds.has(id)) ||
        turn.status === 'running' ||
        turn.status === 'waiting',
    )
    .sort((a, b) => a.startSeq - b.startSeq)
}

const isNodeCoordinate = (value: number): boolean => Number.isSafeInteger(value) && value >= 0

/** Applies a daemon patch to the last authoritative Core projection held by this client. */
export function applyUITimelinePatch(current: UITimeline, patch: UITimelinePatch): UITimeline {
  if (
    patch.sessionId !== current.sessionId ||
    patch.generation !== current.generation ||
    patch.from !== current.upto ||
    patch.upto < patch.from
  )
    throw new Error('UI_PROJECTION_CURSOR_MISMATCH')

  const nodes = [...current.nodes]
  if (new Set(nodes.map((node) => node.id)).size !== nodes.length)
    throw new Error('UI_PROJECTION_DUPLICATE_NODE')
  const changedIds = new Set<string>()
  for (const change of patch.changes) {
    const id = change.op === 'remove' ? change.id : change.node.id
    if (changedIds.has(id)) throw new Error('UI_PROJECTION_DUPLICATE_CHANGE')
    changedIds.add(id)
    if (change.op === 'remove') {
      const index = nodes.findIndex((node) => node.id === change.id)
      if (index < 0) throw new Error('UI_PROJECTION_UNKNOWN_REMOVE')
      nodes.splice(index, 1)
    }
  }
  for (const change of patch.changes) {
    if (change.op !== 'upsert') continue
    const previous = nodes.findIndex((node) => node.id === change.node.id)
    if (previous >= 0) nodes.splice(previous, 1)
    if (!isNodeCoordinate(change.index) || change.index > nodes.length)
      throw new Error('UI_PROJECTION_INDEX_OUT_OF_RANGE')
    nodes.splice(change.index, 0, change.node)
  }
  if (new Set(nodes.map((node) => node.id)).size !== nodes.length)
    throw new Error('UI_PROJECTION_DUPLICATE_NODE')

  return {
    sessionId: patch.sessionId,
    generation: patch.generation,
    upto: patch.upto,
    opState: patch.opState,
    nodes,
    turns: applyTurnChanges(current.turns, patch.turnChanges),
    ...((patch.pendingInputs ?? current.pendingInputs) === undefined
      ? {}
      : { pendingInputs: patch.pendingInputs ?? current.pendingInputs }),
    ...((patch.slots ?? current.slots) === undefined ? {} : { slots: patch.slots ?? current.slots }),
    ...((patch.yolo ?? current.yolo) === undefined ? {} : { yolo: patch.yolo ?? current.yolo }),
    ...(patch.budget === undefined ? {} : { budget: patch.budget }),
    ...(patch.usage === undefined ? {} : { usage: patch.usage }),
  }
}

/** Maps Core's full-timeline patch coordinates onto a locally retained suffix window. */
export function applyWindowedUITimelinePatch(
  current: UITimeline,
  coordinates: WindowCoordinates,
  patch: UITimelinePatch,
): {
  timeline: UITimeline
  coordinates: WindowCoordinates
  unseen: Array<{ id: string; node?: UINode; index?: number }>
} {
  if (
    patch.sessionId !== current.sessionId ||
    patch.generation !== current.generation ||
    patch.from !== current.upto ||
    patch.upto < patch.from ||
    patch.totalNodes === undefined ||
    !isNodeCoordinate(patch.totalNodes) ||
    !isNodeCoordinate(coordinates.startIndex) ||
    !isNodeCoordinate(coordinates.totalNodes) ||
    coordinates.startIndex + current.nodes.length !== coordinates.totalNodes
  )
    throw new Error('UI_PROJECTION_CURSOR_MISMATCH')

  const ids = new Set(current.nodes.map((node) => node.id))
  if (ids.size !== current.nodes.length) throw new Error('UI_PROJECTION_DUPLICATE_NODE')
  const changed = new Set<string>()
  const upserts: Extract<(typeof patch.changes)[number], { op: 'upsert' }>[] = []
  const unseen: Array<{ id: string; node?: UINode; index?: number }> = []
  for (const change of patch.changes) {
    const id = change.op === 'remove' ? change.id : change.node.id
    if (changed.has(id)) throw new Error('UI_PROJECTION_DUPLICATE_CHANGE')
    changed.add(id)
    if (change.op === 'upsert') {
      if (!isNodeCoordinate(change.index) || change.index >= patch.totalNodes)
        throw new Error('UI_PROJECTION_INDEX_OUT_OF_RANGE')
      upserts.push(change)
    }
    if (!ids.has(id))
      unseen.push(change.op === 'remove' ? { id } : { id, index: change.index, node: change.node })
  }

  const survivors = current.nodes.filter((node) => !changed.has(node.id))
  upserts.sort((a, b) => a.index - b.index)
  let startIndex = Math.min(coordinates.startIndex, patch.totalNodes)
  let first = 0
  let previousIndex = -1
  for (const { index } of upserts) {
    if (index === previousIndex) throw new Error('UI_PROJECTION_INDEX_OUT_OF_RANGE')
    previousIndex = index
    if (index < startIndex) first++
  }

  // A later start can only exclude more upserts, so next is monotone and first never reverses.
  for (let pass = 0; pass <= upserts.length + 1; pass++) {
    const next = patch.totalNodes - survivors.length - (upserts.length - first)
    if (next < 0) throw new Error('UI_PROJECTION_WINDOW_OVERFLOW')
    if (next === startIndex) break
    if (next > startIndex) {
      while ((upserts[first]?.index ?? patch.totalNodes) < next) first++
    } else {
      while ((upserts[first - 1]?.index ?? -1) >= next) first--
    }
    startIndex = next
    if (pass === upserts.length + 1) throw new Error('UI_PROJECTION_WINDOW_UNSTABLE')
  }

  const slots: Array<UINode | undefined> = Array.from({ length: patch.totalNodes - startIndex })
  for (let i = first; ; i++) {
    const change = upserts[i]
    if (!change) break
    const local = change.index - startIndex
    if (local < 0 || local >= slots.length || slots[local])
      throw new Error('UI_PROJECTION_INDEX_OUT_OF_RANGE')
    slots[local] = change.node
  }
  let survivor = 0
  for (let index = 0; index < slots.length; index++) {
    if (slots[index]) continue
    const node = survivors[survivor++]
    if (!node) throw new Error('UI_PROJECTION_WINDOW_GAP')
    slots[index] = node
  }
  if (survivor !== survivors.length || slots.some((node) => node === undefined))
    throw new Error('UI_PROJECTION_WINDOW_GAP')
  const nodes = slots as UINode[]
  if (new Set(nodes.map((node) => node.id)).size !== nodes.length)
    throw new Error('UI_PROJECTION_DUPLICATE_NODE')

  return {
    timeline: {
      sessionId: patch.sessionId,
      generation: patch.generation,
      upto: patch.upto,
      opState: patch.opState,
      nodes,
      turns: applyWindowedTurnChanges(current.turns, patch.turnChanges, nodes),
      ...((patch.pendingInputs ?? current.pendingInputs) === undefined
        ? {}
        : { pendingInputs: patch.pendingInputs ?? current.pendingInputs }),
      ...((patch.slots ?? current.slots) === undefined ? {} : { slots: patch.slots ?? current.slots }),
      ...((patch.yolo ?? current.yolo) === undefined ? {} : { yolo: patch.yolo ?? current.yolo }),
      ...(patch.budget === undefined
        ? current.budget === undefined
          ? {}
          : { budget: current.budget }
        : { budget: patch.budget }),
      ...(patch.usage === undefined
        ? current.usage === undefined
          ? {}
          : { usage: current.usage }
        : { usage: patch.usage }),
    },
    coordinates: { startIndex, totalNodes: patch.totalNodes },
    unseen,
  }
}

export type UIProjectionSyncSink = {
  timeline(value: UITimeline, window: UIProjectionWindow): void
  /**
   * Streamed text, never a ledger row. Streaming nodes in the timeline stay empty; merge previews
   * with `PreviewMerger` and lay them over every installed timeline.
   */
  preview?(p: SessionPreviewParams): void
  /** Every later ledger event, once, for consumers that react to events themselves. */
  event?(event: LedgerEvent): void
  error(error: unknown): void
}

export type UIProjectionSyncOptions = {
  surface?: NonNullable<UIOpeningOptions['surface']>
  opening?: Pick<UIOpeningOptions, 'maxNodes' | 'maxBytes'>
  historyLimit?: number
  /**
   * `clone` keeps a private copy of every installed timeline. `share` hands out the engine's own
   * objects, keeping unchanged nodes and turns by identity across patches; consumers must not write.
   */
  isolate?: 'clone' | 'share'
  /** `reject` makes a failed first opening reject start() instead of retrying in the background. */
  openingFailure?: 'retry' | 'reject'
  /** While the connection is not `connected`, nothing is requested; reconnecting reopens once. */
  connection?: Pick<Client, 'connectionState' | 'on'>
}

type OpenResult = { ok: true } | { ok: false; error?: unknown }
type HistoryWindow = {
  generation: number
  cut: number
  totalNodes: number
  beforeIndex: number
  cursor?: UIHistoryCursor
}

/** Owns one gap-free subscription. Timeline semantics still come exclusively from Core RPCs. */
export class UIProjectionSync {
  private stopped = false
  private started = false
  private iterator?: AsyncIterator<LedgerEvent>
  private timer: ReturnType<typeof setTimeout> | undefined
  private openingRetry: ReturnType<typeof setTimeout> | undefined
  private projectionController: AbortController | undefined
  private projectionDrain: Promise<void> | undefined
  private pendingUpto: number | undefined
  private forced = false
  private urgent = false
  // Patch, history and opening requests run one at a time, in order; this counts queued and running ones.
  private jobs = 0
  private tail: Promise<unknown> = Promise.resolve()
  private lastProjectAt = 0
  private appliedUpto = 0
  private lastEventSeq = 0
  private baselineValid = false
  private current: UITimeline | undefined
  private window: WindowCoordinates | undefined
  private history: HistoryWindow | undefined
  private historyLoading: { history: HistoryWindow; promise: Promise<boolean> } | undefined
  private readonly deferred = new Map<string, UINode | null>()
  private gated = false
  private connectionEpoch = 0
  private readonly connectionWaiters: Array<() => void> = []
  private readonly disposers: Disposer[] = []
  private previewOff: Disposer | undefined
  private starting = false
  private patchRetry: ReturnType<typeof setTimeout> | undefined
  private projectionRetries = 0

  constructor(
    private readonly session: Pick<
      Session,
      'events' | 'projectUIOpening' | 'projectUIHistory' | 'projectUIPatch'
    > &
      Partial<Pick<Session, 'onPreview'>>,
    private readonly sink: UIProjectionSyncSink,
    private readonly options: UIProjectionSyncOptions = {},
  ) {}

  private get surface(): NonNullable<UIProjectionSyncOptions['surface']> {
    return this.options.surface ?? 'tui'
  }

  async start(): Promise<void> {
    if (this.started || this.stopped) throw new Error('projection already started or stopped')
    this.started = true
    this.watchConnection()
    this.starting = true
    try {
      for (;;) {
        if (this.gated) await new Promise<void>((resolve) => this.connectionWaiters.push(resolve))
        if (this.stopped) return
        const epoch = this.connectionEpoch
        const opened = await this.exclusive(() => this.open(epoch))
        if (this.stopped) return
        if (epoch !== this.connectionEpoch) continue
        if (opened.ok) {
          this.subscribe()
          return
        }
        // A superseded opening leaves start() waiting for a window or a real refusal.
        if (!('error' in opened)) continue
        // Attaching without an opening cut would resume from the journal/zero and recreate the full
        // history replay this class exists to avoid. Keep the shell usable after a transient
        // failure, but retry the snapshot and do not subscribe until an authoritative cut exists.
        if (this.options.openingFailure === 'reject') throw opened.error
        this.sink.error(opened.error)
        this.scheduleOpeningRetry(opened.error)
        return
      }
    } finally {
      this.starting = false
    }
  }

  /** Asks for one patch; requests made while one is in flight fold into at most one more. */
  refresh(): void {
    if (this.stopped) return
    this.projectionRetries = 0
    this.forced = true
    this.schedule()
  }

  private watchConnection(): void {
    const connection = this.options.connection
    if (!connection) return
    this.gated = connection.connectionState !== 'connected'
    const follow = () => {
      if (connection.connectionState === 'connected') this.ungate()
      else this.gate()
    }
    for (const event of ['connectionStateChanged', 'reconnecting', 'reconnected'] as const)
      this.disposers.push(connection.on(event, follow))
  }

  private gate(): void {
    if (this.gated || this.stopped) return
    this.gated = true
    // Results of requests made on the lost connection are dropped, and the new connection has no
    // window baseline yet: until a fresh opening registers one, a patch could only come back as an
    // unbounded replacement.
    this.connectionEpoch += 1
    this.clearTimers()
    this.invalidateBaseline()
    this.forced = true
    this.projectionController?.abort()
  }

  private ungate(): void {
    if (!this.gated || this.stopped) return
    this.gated = false
    for (const resolve of this.connectionWaiters.splice(0)) resolve()
    // A start() still in progress opens by itself.
    if (this.starting) return
    void this.resync()
  }

  private exclusive<T>(job: () => Promise<T>): Promise<T> {
    // An idle queue runs the job right away, so a request goes out in the same tick as its trigger.
    const idle = this.jobs === 0
    this.jobs += 1
    const previous = this.tail
    let release!: () => void
    this.tail = new Promise<void>((resolve) => {
      release = resolve
    })
    const run = idle ? job() : previous.then(job)
    const finish = async () => {
      // The caller can stop waiting while the RPC still holds the projection slot.
      const drain = this.projectionDrain
      this.projectionDrain = undefined
      if (drain) await drain
      this.jobs -= 1
      release()
      this.schedule()
    }
    void run.then(finish, finish)
    return run
  }

  private subscribe(): void {
    if (this.stopped || this.iterator || !this.current || !this.baselineValid) return
    if (this.openingRetry) clearTimeout(this.openingRetry)
    this.openingRetry = undefined
    this.lastEventSeq = Math.max(this.lastEventSeq, this.current.upto)
    if (!this.previewOff && this.sink.preview && this.session.onPreview) {
      const sink = this.sink.preview.bind(this.sink)
      this.previewOff = this.session.onPreview((p) => {
        if (!this.stopped) sink(p)
      })
      this.disposers.push(this.previewOff)
    }
    this.iterator = this.session
      .events({
        ...(this.previewOff ? { preview: true } : {}),
        cursor: { fromSeq: this.current.upto, generation: this.current.generation },
      })
      [Symbol.asyncIterator]()
    void this.consume()
  }

  private nextRetryDelay(error?: unknown): number {
    const failure = error as { code?: unknown; data?: { code?: unknown } } | undefined
    if (
      failure?.code === AGNES_ERRORS.CAPABILITY_DENIED ||
      failure?.code === AGNES_ERRORS.AUTH_INVALID ||
      failure?.code === AGNES_ERRORS.SESSION_NOT_FOUND ||
      failure?.code === JSONRPC_ERRORS.METHOD_NOT_FOUND ||
      failure?.code === JSONRPC_ERRORS.INVALID_PARAMS ||
      failure?.data?.code === 'SESSION_READ_CANCELLED' ||
      failure?.data?.code === 'UI_PROJECTION_NODE_TOO_LARGE'
    ) {
      this.projectionRetries = MAX_WORKER_ADMISSION_RETRIES
      return 0
    }
    // An authenticated session may wait for the next Worker admission. Give that explicit
    // server signal a longer budget than an unclassified failure or an expired wire offer.
    const limit =
      failure?.code === AGNES_ERRORS.OVERLOADED ? MAX_WORKER_ADMISSION_RETRIES : MAX_PROJECTION_RETRIES
    if (this.projectionRetries >= limit) return 0
    const delay = Math.min(MAX_PROJECTION_RETRY_DELAY_MS, OPENING_RETRY_MS * 2 ** this.projectionRetries)
    this.projectionRetries += 1
    return delay
  }

  private scheduleOpeningRetry(error?: unknown): void {
    if (this.stopped || this.gated || this.baselineValid || this.openingRetry) return
    const delay = this.nextRetryDelay(error)
    if (!delay) return
    const epoch = this.connectionEpoch
    this.openingRetry = setTimeout(() => {
      this.openingRetry = undefined
      void this.exclusive(() => this.open(epoch)).then((opened) => {
        if (epoch !== this.connectionEpoch) return
        if (opened.ok) this.subscribe()
        else if ('error' in opened) this.scheduleOpeningRetry(opened.error)
      })
    }, delay)
  }

  private handle(event: LedgerEvent): void {
    if (event.seq > this.lastEventSeq) {
      this.lastEventSeq = event.seq
      this.projectionRetries = 0
      this.sink.event?.(event)
    }
    if (event.seq <= this.appliedUpto) return
    this.pendingUpto = Math.max(this.pendingUpto ?? 0, event.seq)
    // The first preview needs its streaming node, and a terminal turn must not wait behind
    // the ordinary update cadence. In-flight projection/history work still runs in order.
    this.urgent ||=
      event.type === 'user/message' ||
      event.type === 'turn/end' ||
      (event.type === 'assistant/output' && (event.data as { state?: unknown }).state === 'started')
    this.schedule()
  }

  private clearTimers(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    if (this.openingRetry) clearTimeout(this.openingRetry)
    this.openingRetry = undefined
    if (this.patchRetry) clearTimeout(this.patchRetry)
    this.patchRetry = undefined
  }

  private firePatch(): void {
    this.pendingUpto = undefined
    this.forced = false
    this.urgent = false
    void this.exclusive(() => this.project())
  }

  private async consume(): Promise<void> {
    try {
      while (!this.stopped) {
        const next = await this.iterator?.next()
        if (!next || next.done || this.stopped) break
        this.handle(next.value)
      }
    } catch (error) {
      if (!this.stopped) this.sink.error(error)
    }
  }

  private schedule(): void {
    if (this.stopped || this.gated || this.jobs > 0) return
    if (this.timer) {
      if (!this.urgent) return
      clearTimeout(this.timer)
      this.timer = undefined
    }
    if (this.pendingUpto === undefined && !this.forced) return
    if (!this.baselineValid) {
      if (!this.starting) this.scheduleOpeningRetry()
      return
    }
    const remaining = REPROJECT_DEBOUNCE_MS - (Date.now() - this.lastProjectAt)
    if (this.urgent || remaining <= 0) {
      this.firePatch()
      return
    }
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.firePatch()
    }, remaining)
  }

  private install(timeline: UITimeline, reason: UIProjectionWindow['reason']): void {
    this.projectionRetries = 0
    clearTimeout(this.patchRetry)
    this.patchRetry = undefined
    this.current = this.options.isolate === 'share' ? timeline : structuredClone(timeline)
    this.appliedUpto = timeline.upto
    if (this.pendingUpto !== undefined && this.pendingUpto <= timeline.upto) {
      this.pendingUpto = undefined
      this.urgent = false
    }
    const window = this.window
    if (!window) throw new Error('UI_PROJECTION_WINDOW_MISSING')
    if (reason === 'opening') installWorkspaceChangesOpening(this.session)
    this.sink.timeline(timeline, {
      ...window,
      hasEarlier: this.history?.cursor !== undefined,
      reason,
    })
  }

  private rememberDeferred(id: string, node: UINode | null): void {
    if (!this.deferred.has(id) && this.deferred.size >= MAX_DEFERRED_UI_OVERLAYS)
      throw new Error('UI_PROJECTION_DEFERRED_OVERFLOW')
    this.deferred.delete(id)
    this.deferred.set(id, node === null ? null : structuredClone(node))
  }

  private installOpening(result: UIOpeningResult): void {
    const { timeline, history } = result
    if (
      history.startIndex + timeline.nodes.length !== history.totalNodes ||
      history.hasEarlier !== history.startIndex > 0
    )
      throw new Error('UI_PROJECTION_OPENING_COORDINATES')
    this.baselineValid = true
    this.deferred.clear()
    this.window = { startIndex: history.startIndex, totalNodes: history.totalNodes }
    this.history = {
      generation: timeline.generation,
      cut: timeline.upto,
      totalNodes: history.totalNodes,
      beforeIndex: history.startIndex,
      ...(history.hasEarlier ? { cursor: history.cursor } : {}),
    }
    this.install(timeline, 'opening')
  }

  private async open(epoch: number): Promise<OpenResult> {
    if (this.stopped || this.gated || epoch !== this.connectionEpoch) return { ok: false }
    if (this.baselineValid) return { ok: true }
    const controller = new AbortController()
    const { signal } = controller
    this.projectionController = controller
    this.lastProjectAt = Date.now()
    this.forced = false
    const bounds = this.options.opening ?? {}
    try {
      const opening = this.session.projectUIOpening(
        {
          surface: this.surface,
          ...(bounds.maxNodes === undefined ? {} : { maxNodes: bounds.maxNodes }),
          ...(bounds.maxBytes === undefined ? {} : { maxBytes: bounds.maxBytes }),
        },
        { signal },
      )
      this.projectionDrain = waitForUIOpeningDrain(opening)
      const result = await opening
      if (signal.aborted) return { ok: false }
      this.installOpening(result)
      return { ok: !signal.aborted }
    } catch (error) {
      return signal.aborted ? { ok: false } : { ok: false, error }
    } finally {
      this.projectionController = undefined
    }
  }

  private invalidateBaseline(): void {
    if (!this.baselineValid) return
    this.baselineValid = false
    this.history = undefined
    this.deferred.clear()
  }

  private async reopen(epoch: number): Promise<boolean> {
    if (this.stopped || this.gated || epoch !== this.connectionEpoch) return false
    this.invalidateBaseline()
    const opened = await this.open(epoch)
    if ('error' in opened && epoch === this.connectionEpoch) this.scheduleOpeningRetry(opened.error)
    return opened.ok
  }

  private async project(): Promise<void> {
    if (this.stopped || this.gated) return
    if (!this.current || !this.window || !this.baselineValid) {
      this.scheduleOpeningRetry()
      return
    }
    const epoch = this.connectionEpoch
    const controller = new AbortController()
    const { signal } = controller
    this.projectionController = controller
    this.lastProjectAt = Date.now()
    try {
      // Event notifications are only a dirty signal. Pinning `upto` to an early notification while
      // a turn has already committed a later head asks Core for a historical cut and necessarily
      // invalidates the daemon's window baseline.
      const pending = this.session.projectUIPatch(
        this.current.upto,
        undefined,
        { surface: this.surface },
        { signal },
      )
      this.projectionDrain = waitForUIPatchDrain(pending)
      const update = await pending
      if (signal.aborted) return
      if (update.kind === 'replace') {
        // A windowed client never renders an unbounded replacement. Older daemons can still send
        // one, so treat it exactly like the new stable resync signal and negotiate a fresh opening.
        await this.reopen(epoch)
      } else {
        try {
          const applied = applyWindowedUITimelinePatch(this.current, this.window, update.patch)
          this.window = applied.coordinates
          for (const change of applied.unseen) {
            if (!change.node) {
              this.rememberDeferred(change.id, null)
              continue
            }
            const loaded =
              change.index !== undefined &&
              change.index >= applied.coordinates.startIndex &&
              applied.timeline.nodes[change.index - applied.coordinates.startIndex]?.id === change.id
            const existedAtCut = change.node.seq === undefined || change.node.seq <= (this.history?.cut ?? -1)
            // A node created after the fixed history cut cannot be overlaid onto a page from that
            // cut. If it landed in the unloaded prefix, renegotiate a bounded opening at a new cut.
            if (!loaded && !existedAtCut) throw new Error('UI_PROJECTION_NEW_PREFIX_NODE')
            if (existedAtCut) this.rememberDeferred(change.id, change.node)
          }
          this.install(applied.timeline, 'live')
        } catch {
          if (!signal.aborted) await this.reopen(epoch)
        }
      }
    } catch (error) {
      if (signal.aborted) return
      if ((error as { data?: { code?: unknown } })?.data?.code === 'UI_PROJECTION_RESYNC_REQUIRED')
        await this.reopen(epoch)
      else {
        this.sink.error(error)
        // The changes the failed request was for are still unseen; ask again after a pause.
        const delay = signal.aborted ? 0 : this.nextRetryDelay(error)
        if (!delay) {
          clearTimeout(this.patchRetry)
          this.patchRetry = undefined
        } else if (!this.patchRetry)
          this.patchRetry = setTimeout(() => {
            this.patchRetry = undefined
            this.forced = true
            this.schedule()
          }, delay)
      }
    } finally {
      this.projectionController = undefined
    }
  }

  /** Loads one fixed-cut page. It never reads or mutates the live event attach cursor. */
  loadEarlier(): Promise<boolean> {
    const { history, connectionEpoch } = this
    if (this.stopped || !this.baselineValid || !this.current || !this.window || !history?.cursor)
      return Promise.resolve(false)
    if (this.historyLoading?.history === history) return this.historyLoading.promise
    const loading = this.exclusive(() => this.loadHistory(history, connectionEpoch)).finally(() => {
      if (this.historyLoading?.promise === loading) this.historyLoading = undefined
    })
    this.historyLoading = { history, promise: loading }
    return loading
  }

  private async loadHistory(history: HistoryWindow, epoch: number): Promise<boolean> {
    // History windows are replaced on every opening and page. A patch can reopen ahead of this job.
    if (this.stopped || epoch !== this.connectionEpoch || history !== this.history || !history.cursor)
      return false
    const controller = new AbortController()
    const { signal } = controller
    this.projectionController = controller
    try {
      const pending = this.session.projectUIHistory(
        history.cursor,
        {
          limit: this.options.historyLimit ?? 100,
          ...(this.options.opening?.maxBytes === undefined
            ? {}
            : { maxBytes: this.options.opening.maxBytes }),
        },
        { signal },
      )
      this.projectionDrain = waitForUIHistoryDrain(pending)
      const page = await pending
      if (signal.aborted) return false
      this.validateHistoryPage(page, history)
      const current = this.current
      if (!current) return false
      const currentIds = new Set(current.nodes.map((node) => node.id))
      const pageIds = new Set<string>()
      const older: UINode[] = []
      for (const raw of page.nodes) {
        if (pageIds.has(raw.id)) throw new Error('UI_HISTORY_DUPLICATE_NODE')
        pageIds.add(raw.id)
        const hasOverlay = this.deferred.has(raw.id)
        const overlay = this.deferred.get(raw.id)
        if (currentIds.has(raw.id)) {
          if (!hasOverlay) throw new Error('UI_HISTORY_OVERLAPS_WINDOW')
          this.deferred.delete(raw.id)
          continue
        }
        this.deferred.delete(raw.id)
        if (hasOverlay && overlay === null) continue
        older.push(hasOverlay && overlay ? overlay : raw)
      }
      const nodes = [...older, ...current.nodes]
      if (new Set(nodes.map((node) => node.id)).size !== nodes.length)
        throw new Error('UI_HISTORY_DUPLICATE_NODE')
      if (new Set(page.turns.map((turn) => turn.id)).size !== page.turns.length)
        throw new Error('UI_HISTORY_DUPLICATE_TURN')
      const turns = new Map(page.turns.map((turn) => [turn.id, turn]))
      for (const turn of current.turns) turns.set(turn.id, turn)
      this.history = {
        generation: history.generation,
        cut: history.cut,
        totalNodes: history.totalNodes,
        beforeIndex: page.startIndex,
        ...(page.hasEarlier ? { cursor: page.cursor } : {}),
      }
      const liveWindow = this.window
      if (!liveWindow) return false
      this.window = {
        startIndex: liveWindow.totalNodes - nodes.length,
        totalNodes: liveWindow.totalNodes,
      }
      if (this.window.startIndex < 0) throw new Error('UI_HISTORY_WINDOW_OVERFLOW')
      this.install(
        { ...current, nodes, turns: [...turns.values()].sort((a, b) => a.startSeq - b.startSeq) },
        'history',
      )
      return true
    } catch {
      if (!signal.aborted) await this.reopen(epoch)
      return false
    } finally {
      this.projectionController = undefined
    }
  }

  private validateHistoryPage(page: UIHistoryPage, history: HistoryWindow): void {
    if (
      !this.current ||
      page.sessionId !== this.current.sessionId ||
      page.generation !== history.generation ||
      page.generation !== this.current.generation ||
      page.cut !== history.cut ||
      page.totalNodes !== history.totalNodes ||
      page.startIndex + page.nodes.length !== history.beforeIndex ||
      page.startIndex >= history.beforeIndex ||
      page.hasEarlier !== page.startIndex > 0
    )
      throw new Error('UI_HISTORY_CURSOR_MISMATCH')
  }

  /** Re-establishes both the local baseline and daemon connection cache after a gap/reconnect. */
  async resync(): Promise<void> {
    if (this.stopped) return
    this.projectionRetries = 0
    // A reconnect reopens on its own once the connection is back.
    if (this.gated) {
      this.invalidateBaseline()
      return
    }
    const epoch = this.connectionEpoch
    // Invalidate in queue order. A superseded read still holds its slot until the RPC settles.
    this.projectionController?.abort()
    const opened = await this.exclusive(() => this.reopen(epoch))
    if (opened && epoch === this.connectionEpoch) this.subscribe()
  }

  async stop(): Promise<void> {
    if (this.stopped) return
    this.stopped = true
    this.projectionController?.abort()
    this.clearTimers()
    for (const dispose of this.disposers.splice(0)) dispose()
    for (const resolve of this.connectionWaiters.splice(0)) resolve()
    await this.iterator?.return?.()
  }
}
