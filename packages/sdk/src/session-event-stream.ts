import {
  type AttachFilter,
  type Cursor,
  type HarnessMeta,
  rpcError,
  type SessionAttachParams,
  type SessionAttachResult,
} from '@agnes/protocol'
import { sameFilter } from './attach-filter.js'
import type { Client } from './client.js'
import { JsonRpcError, ProtocolViolation, TransportClosed } from './errors.js'
import { type WorkspaceAttachGrant, workspaceAttachOptions } from './workspace-read-attach.js'
import type { WorkspaceReadScope } from './workspace-read-scope-state.js'

type AttachIntent = { filter: AttachFilter; cursor?: Cursor; resume?: boolean }
type AttachAttempt = {
  intent?: AttachIntent
  sentCursor?: Cursor
  promise: Promise<void>
  mayGrant: () => boolean
}
type InitialAttachment = {
  attempt: AttachAttempt
  lifetime: AbortController
  generation?: number
  hasConsumer?: boolean
}

export type PendingInitialAttachment = {
  ready: Promise<void>
  signal: AbortSignal
  isCurrent(): boolean
}

const DEFAULT_FILTER = { acpUpdates: false }

function sameCursor(requested: Cursor, used: Cursor | undefined): boolean {
  return requested.fromSeq === used?.fromSeq && requested.generation === used.generation
}

function followsAttempt(
  attempt: AttachAttempt,
  filter: AttachFilter,
  cursor: Cursor | undefined,
  followCursor: boolean,
): boolean {
  const { intent, sentCursor } = attempt
  if (!intent || !sameFilter(intent.filter, filter)) return false
  if (cursor) return sameCursor(cursor, intent.cursor) || sameCursor(cursor, sentCursor)
  return followCursor || (!intent.resume && !intent.cursor)
}

export class SessionEventStream {
  lastSeq = 0
  generation = 0
  lastServerSeq = 0
  attached = false
  closed = false
  epoch = 0
  // The admission watermark deduplicates replay. Only rows a consumer actually took
  // advance the applied watermark. With several readers it follows the leading one.
  lastAdmitted = 0
  lastApplied = 0
  private currentFilter: AttachFilter = DEFAULT_FILTER
  private pending: AttachAttempt | null = null
  // Undefined until the first attempt, null once that attempt has been superseded.
  private initialAttachment: InitialAttachment | null | undefined
  private detaching: Promise<void> | null = null
  overflowed = false
  private recoveryTimer: ReturnType<typeof setTimeout> | null = null
  private recoveryAttempts = 0

  constructor(
    private readonly client: Client,
    private readonly id: string,
    private readonly readScope: WorkspaceReadScope,
    private readonly onReadBindingChanged: (attached?: boolean, grant?: WorkspaceAttachGrant) => void,
  ) {}

  get filter(): AttachFilter {
    return { ...this.currentFilter }
  }

  cursor(): Cursor {
    return { fromSeq: this.lastSeq, generation: this.generation }
  }

  // fromSeq is exclusive: tell the server the last row applied, even when it is zero.
  appliedCursor(): Cursor {
    return { fromSeq: this.lastApplied, generation: this.generation }
  }

  admit(seq: number): void {
    this.recoveryAttempts = 0
    this.lastAdmitted = seq
  }

  apply(seq: number): void {
    this.lastApplied = Math.max(this.lastApplied, seq)
  }

  observe(meta: HarnessMeta): void {
    this.lastSeq = Math.max(this.lastSeq, meta.eventSequence)
    this.setGeneration(Math.max(this.generation, meta.generation))
  }

  setGeneration(generation: number): void {
    if (generation === this.generation) return
    if (this.initialAttachment?.generation !== undefined) this.retireInitialAttachment()
    this.generation = generation
    this.onReadBindingChanged()
  }

  loseAttachment(): void {
    this.retireWorkspaceGrant()
    this.retireInitialAttachment()
    this.attached = false
    this.onReadBindingChanged()
  }

  isCurrent(epoch: number): boolean {
    return !this.closed && this.epoch === epoch
  }

  requireCurrent(epoch: number): void {
    if (!this.isCurrent(epoch)) throw new TransportClosed({ reason: 'closed' })
  }

  attach({ cursor, filter }: { cursor?: Cursor; filter?: AttachFilter }): Promise<void> {
    const requestedFilter = { ...DEFAULT_FILTER, ...filter }
    if (this.pending && followsAttempt(this.pending, requestedFilter, cursor, false))
      return this.pending.promise
    return this.subscribe({ filter: requestedFilter, ...(cursor ? { cursor } : {}) })
  }

  join(): Promise<void> {
    if (this.closed) return Promise.reject(new TransportClosed({ reason: 'closed' }))
    if (this.pending) return this.pending.promise
    if (this.attached && !this.detaching) return Promise.resolve()
    if (this.overflowed) return Promise.reject(new TransportClosed({ reason: 'closed' }))
    return this.subscribe()
  }

  pendingInitialAttachment(): PendingInitialAttachment | undefined {
    const initial = this.initialAttachment
    if (!initial || this.pending !== initial.attempt || this.generation !== 0 || this.attached) return
    return {
      ready: initial.attempt.promise,
      signal: initial.lifetime.signal,
      isCurrent: () =>
        !initial.lifetime.signal.aborted &&
        this.initialAttachment === initial &&
        this.attached &&
        this.generation === initial.generation &&
        (!initial.attempt.sentCursor || initial.attempt.sentCursor.generation === this.generation),
    }
  }

  initialAttachmentConsumer(attaching: Promise<void>): (() => void) | undefined {
    const initial = this.initialAttachment
    if (!initial || initial.attempt.promise !== attaching || initial.hasConsumer) return
    initial.hasConsumer = true
    // Releasing the projection's iterator retires dependent reads without detaching the session.
    return () => initial.lifetime.abort(new TransportClosed({ reason: 'closed' }))
  }

  private retireInitialAttachment(): void {
    this.initialAttachment?.lifetime.abort(new TransportClosed({ reason: 'closed' }))
    this.initialAttachment = null
  }

  ensureAttached(filter: AttachFilter, cursor?: Cursor): Promise<void> {
    if (this.closed || this.overflowed) return Promise.resolve()
    if (this.pending && followsAttempt(this.pending, filter, cursor, true)) return this.pending.promise
    if (!this.pending && !this.detaching && this.attached && sameFilter(this.currentFilter, filter))
      return Promise.resolve()
    return this.subscribe({
      filter,
      ...(cursor ? { cursor } : this.attached || this.pending?.intent ? { resume: true } : {}),
    })
  }

  private subscribe(intent?: AttachIntent): Promise<void> {
    const previous = this.pending
    // A join starts without its own preferences. Until dispatch, an event reader or
    // explicit attach can supply them, including while the default journal read is pending.
    if (previous && !previous.intent && intent) {
      previous.intent = intent
      return previous.promise
    }
    const epoch = this.epoch
    const detaching = this.detaching
    const initial = this.initialAttachment === undefined && this.generation === 0
    this.retireInitialAttachment()
    const attempt: AttachAttempt = {
      ...(intent ? { intent } : {}),
      mayGrant: this.readScope.attachmentEligibility(),
      promise: Promise.resolve()
        .then(async () => {
          if (previous) await previous.promise.catch(() => undefined)
          if (detaching) await detaching.catch(() => undefined)
          await this.doAttach(attempt, epoch, detaching !== null)
        })
        .finally(() => {
          if (this.pending === attempt) this.pending = null
        }),
    }
    if (initial) this.initialAttachment = { attempt, lifetime: new AbortController() }
    this.pending = attempt
    return attempt.promise
  }

  private async doAttach(attempt: AttachAttempt, epoch: number, followsDetach: boolean): Promise<void> {
    this.requireCurrent(epoch)
    const intent = attempt.intent
    let cursor =
      intent?.cursor ??
      ((followsDetach || (intent?.resume && this.attached)) && this.generation > 0
        ? this.appliedCursor()
        : undefined)
    if (!cursor) {
      try {
        cursor = (await this.client.journal.cursor(this.id)) ?? undefined
      } catch (error) {
        this.requireCurrent(epoch)
        if (!attempt.intent?.cursor) throw error
      }
      this.requireCurrent(epoch)
      cursor = attempt.intent?.cursor ?? cursor
    }
    attempt.intent ??= { filter: DEFAULT_FILTER }
    const { filter } = attempt.intent
    // Generation numbering starts at one. A new stream without a saved position omits the cursor.
    const params: SessionAttachParams = {
      sessionId: this.id,
      ...(cursor && cursor.generation >= 1 ? { cursor } : {}),
      filter,
    }
    const checkCursor = () => {
      this.requireCurrent(epoch)
      if (params.cursor && params.cursor.generation < this.generation)
        throw new JsonRpcError(rpcError('GENERATION_STALE', { generation: this.generation }))
    }
    checkCursor()
    if (params.cursor) attempt.sentCursor = params.cursor
    const workspace = workspaceAttachOptions(
      this.readScope,
      () => this.isCurrent(epoch) && this.pending === attempt && !this.overflowed && attempt.mayGrant(),
      checkCursor,
    )
    const result = await this.client.call<SessionAttachResult>(
      '_agnes/v1/session.attach',
      params,
      workspace.options,
    )
    this.requireCurrent(epoch)
    // Replay may already have observed this generation before the attach answers.
    if (result.generation < this.generation)
      throw new ProtocolViolation('session.attach result precedes the observed generation')
    this.currentFilter = filter
    this.generation = result.generation
    if (this.initialAttachment?.attempt === attempt) this.initialAttachment.generation = result.generation
    this.lastServerSeq = result.lastSeq
    if (params.cursor) {
      const { fromSeq } = params.cursor
      this.lastSeq = Math.max(this.lastSeq, fromSeq)
      this.lastAdmitted = Math.max(this.lastAdmitted, fromSeq)
      this.lastApplied = Math.max(this.lastApplied, fromSeq)
    }
    this.attached = !this.overflowed
    const grant =
      !params.cursor || result.generation === params.cursor.generation ? workspace.grant() : undefined
    this.onReadBindingChanged(workspace.connectionCurrent() ? this.attached : undefined, grant)
  }

  detach(flushCursor: () => Promise<void>): Promise<void> {
    this.invalidate()
    this.attached = false
    this.overflowed = false
    const epoch = this.epoch
    const previous = this.detaching
    const detaching = (async () => {
      if (previous) await previous.catch(() => undefined)
      if (this.closed || this.client.isClosed) throw new TransportClosed({ reason: 'closed' })
      try {
        await this.client.call('_agnes/v1/session.detach', { sessionId: this.id })
      } catch (error) {
        if (this.isCurrent(epoch)) await flushCursor().catch(() => undefined)
        throw error
      }
      if (this.isCurrent(epoch)) await flushCursor()
    })().finally(() => {
      if (this.detaching === detaching) this.detaching = null
    })
    this.detaching = detaching
    return detaching
  }

  private invalidate(): void {
    this.retireInitialAttachment()
    this.epoch++
    this.pending = null
    if (this.recoveryTimer) clearTimeout(this.recoveryTimer)
    this.recoveryTimer = null
  }

  private retireWorkspaceGrant(): void {
    if (this.pending) this.pending.mayGrant = () => false
    if (this.readScope.retireGrant()) this.readScope.invalidateAttachment()
  }

  onOverloaded(recover: () => Promise<void>): void {
    if (
      (!this.attached && !this.pending) ||
      this.closed ||
      this.detaching ||
      this.overflowed ||
      this.recoveryTimer
    )
      return
    this.retireWorkspaceGrant()
    if (++this.recoveryAttempts > 3) {
      this.loseAttachment()
      this.client.notice({ kind: 'stream-recovery-failed', sessionId: this.id })
      return
    }
    const epoch = this.epoch
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = null
      void (async () => {
        while (this.pending && this.isCurrent(epoch)) await this.pending.promise.catch(() => undefined)
        if (!this.isCurrent(epoch) || !this.attached) return
        try {
          await recover()
        } catch {
          if (!this.isCurrent(epoch)) return
          this.loseAttachment()
          this.client.notice({ kind: 'stream-recovery-failed', sessionId: this.id })
        }
      })()
    }, 500)
  }

  close(): void {
    this.invalidate()
    this.closed = true
    this.attached = false
  }
}
