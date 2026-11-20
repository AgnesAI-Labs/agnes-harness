import { randomBytes } from 'node:crypto'
import {
  type ObserverExportProof,
  type ObserverSourceBatch,
  type OtlpScopeDescriptor,
  otlpAuthorizationBytes,
} from '@agnes/observability/observer'
import { inspectJsonData, jcs, type ObserverGrant, sha256Hex, validateAgainst } from '@agnes/protocol'
import { TurnEnd } from '@agnes/protocol/gen/session-v1'
import type { OtlpPageJob } from '@agnes/worker-runtime'
import type { createObserverBackendClient } from './observer-backend-client.js'
import { prepareOtlpActivation, settleOtlpActivation } from './observer-otlp-activation.js'
import {
  OtlpChildRefused,
  OtlpRootRefused,
  type OtlpSettledChild,
  settleOtlpChild,
} from './observer-otlp-child.js'
import { createOtlpControl, OtlpControlCapacity } from './observer-otlp-control.js'
import { deadOtlpScope, retainOtlpNative, unpublishedOtlpRoot } from './observer-otlp-native.js'
import { readOtlpConfiguration } from './observer-otlp-policy.js'
import { createOtlpProgress, createOtlpRecordBudget, OtlpRecordCapacity } from './observer-otlp-progress.js'
import { createOtlpReset } from './observer-otlp-reset.js'
import type {
  OtlpJob as Job,
  OtlpRootProof as Root,
  OtlpScope as Scope,
  OtlpSession as Session,
} from './observer-otlp-state.js'
import { readOtlpCanonicalView } from './observer-otlp-view.js'
import type { createObserverPolicyRuntime } from './observer-policy-runtime.js'
import { admitObserverRecovery } from './observer-recovery-admission.js'
import type { createObserverUsageOwner } from './observer-usage.js'
import type { WorkerPool } from './worker-pool.js'

type Usage = ReturnType<typeof createObserverUsageOwner>
type Policy = ReturnType<typeof createObserverPolicyRuntime>
type Staged = {
  sessionId: string
  fromSeq: number
  toSeq: number
  rows: { seq: number; completion: boolean; type: string }[]
  release(): void
  offExit(): void
}
function refuse(): never {
  throw Error('observerOtlpUnavailable')
}

type OtlpRuntimeOptions = {
  home: string
  ownerGeneration: string
  pool: WorkerPool
  signal: AbortSignal
  backend: ReturnType<typeof createObserverBackendClient>['backend']
  usage(): Usage
  policy(): Policy
  source<T>(id: string, signal: AbortSignal, work: (signal: AbortSignal) => Promise<T>): Promise<T>
}
/** One daemon-home owner; the existing index and original control/provider lifetimes stay unique. */
export function createObserverOtlpRuntime(options: OtlpRuntimeOptions) {
  const runtime = new ObserverOtlpRuntime(options)
  return {
    configuration: runtime.configuration,
    prepareReset: runtime.prepareReset,
    projectionClosed: runtime.projectionClosed,
    recover: runtime.recover,
    priority: runtime.priority,
    recovery: runtime.recovery,
    reserveRecovery: runtime.reserveRecovery,
    prepareConfiguration: runtime.prepareConfiguration,
    beforeActivate: runtime.beforeActivate,
    activate: runtime.activate,
    current: runtime.current,
    fence: runtime.fence,
    drop: runtime.drop,
    ownerChanged: runtime.ownerChanged,
    beforeProjectionOpen: runtime.beforeProjectionOpen,
    stage: runtime.stage,
    detached: runtime.detached,
    detachedEvents: runtime.detachedEvents,
    detachedRead: runtime.detachedRead,
    request: runtime.request,
    health: runtime.health,
    close: runtime.close,
  }
}
class ObserverOtlpRuntime {
  private readonly budget = createOtlpRecordBudget()
  private readonly controls: ReturnType<typeof createOtlpControl>
  private readonly reset: ReturnType<typeof createOtlpReset>
  private readonly sessions = new Map<string, Session>()
  private readonly jobs = new Map<string, Job>()
  private readonly stages: Staged[] = []
  /** Dropped child sessions of the current Worker, for a re-activation's settlement only; bounded, no charge. */
  private readonly settled = new Map<string, OtlpSettledChild>()
  private readonly dropping = new Map<string, Promise<void>>()
  private epoch = 0
  /** N-2: scanned rows never delivered, settled as dropped (channel 1 is best effort with counted loss). */
  private dropped = 0
  private generation: string | undefined
  private barrier = Promise.resolve()
  private boundary = 'idle'
  private closing: Promise<void> | undefined
  constructor(private readonly options: OtlpRuntimeOptions) {
    this.controls = createOtlpControl(options.pool, options.ownerGeneration)
    this.reset = createOtlpReset({
      ownerGeneration: options.ownerGeneration,
      sessions: this.sessions,
      budget: this.budget,
      controls: this.controls,
      policy: this.options.policy,
      usage: this.options.usage,
      epoch: () => this.epoch,
      generation: () => this.generation,
      root: (id, input = {}) => this.root(id, input, this.options.signal),
      drop: (id) => this.drop(id),
    })
  }
  configuration = () => readOtlpConfiguration(this.options.home)
  prepareReset = () => this.reset.prepare()
  projectionClosed = () => this.reset.closed()
  recover = (id: string) => this.reset.recover(id)
  priority = <T>(work: () => Promise<T>) => this.controls.priority(work)
  private retainedRecovery = 0
  reserveRecovery = (input: unknown, count: number, bytes: number) => {
    if (this.retainedRecovery >= 2) throw new OtlpRecordCapacity()
    const release = this.budget.reserve(input, count, bytes)
    this.retainedRecovery++
    let held = true
    return () => {
      if (!held) return
      held = false
      release()
      this.retainedRecovery--
    }
  }
  recovery = <T>(input: unknown, original: () => Promise<T>) =>
    admitObserverRecovery(this.controls, this.budget, input, original)
  private ownerCurrent = (session: Session) =>
    !session.fenced &&
    session.progress.current() &&
    session.epoch === this.epoch &&
    session.generation === this.generation &&
    session.control.current()
  private root = async (
    id: string,
    input: unknown,
    signal: AbortSignal,
    original?: NonNullable<ReturnType<WorkerPool['businessWorker']>>,
  ) => {
    const worker = original ?? this.options.pool.businessWorker()
    if (!worker || this.options.pool.businessWorker()?.link !== worker.link) refuse()
    const result = (await this.options.source(id, signal, (abort) =>
      this.options.backend(id, 'otlp.root', input, abort, worker),
    )) as Root
    // Only exactly `{supported:false}` is the Host's clear refusal; it published nothing.
    if (unpublishedOtlpRoot(result)) throw new OtlpRootRefused()
    if (
      !result?.supported ||
      !Number.isSafeInteger(result.throughSeq) ||
      result.throughSeq < 1 ||
      !/^[a-f0-9]{64}$/.test(result.integrityDigest) ||
      !/^[a-f0-9]{64}$/.test(result.startDigest) ||
      !Number.isSafeInteger(result.otlpGrants) ||
      result.otlpGrants < 0 ||
      this.options.pool.businessWorker()?.link !== worker.link
    )
      refuse()
    return result
  }
  private retire = (session: Session, scope: Scope) =>
    (scope.retiring ??= (async () => {
      scope.closed = true
      // The authenticated retire reply joins Host/provider original drain; only captured true exit is an alternative.
      await scope.control.retire(scope.id, session.fenced || scope.dead === true)
      for (const range of scope.ranges) await session.progress.drained(range)
      // A job its scope never completed delivered no confirmed row: it settles here as dropped.
      for (const [id, job] of this.jobs)
        if (job.scope === scope) {
          this.jobs.delete(id)
          this.dropped++
        }
      scope.release()
      session.scopes.delete(scope.descriptor.logicalTurnId)
    })())
  /**
   * N-2: the captured Worker fenced this scope for good (its Host guard died, for example) while this
   * owner got no fence. It retires through the drain rules as if fenced; the rest of a live turn is dropped.
   */
  private deadScope = (session: Session, scope: Scope, turn: boolean) => {
    scope.dead = true
    if (turn && !scope.revision) session.deadTurn = scope.descriptor.logicalTurnId
    void this.retire(session, scope).catch(() => undefined)
  }
  /** I-1: a child's OTLP session ends for good once its original work drains; ordinary sessions are kept. */
  drop = (id: string): Promise<void> => {
    const session = this.sessions.get(id)
    if (!session?.child) return Promise.resolve()
    const pending =
      this.dropping.get(id) ??
      (async () => {
        const worker = session.control.worker,
          root = session.root
        const cut = await settleOtlpChild(session, (scope) => this.retire(session, scope)).catch(
          () => undefined,
        )
        if (!cut || this.sessions.get(id) !== session) return
        this.sessions.delete(id)
        const current = this.options.pool.businessWorker()
        if (current?.link !== worker.link || current.generation !== worker.generation) return
        if (!this.settled.has(id) && this.settled.size >= 512)
          this.settled.delete(this.settled.keys().next().value!)
        this.settled.set(id, {
          worker: { link: worker.link, generation: worker.generation },
          startDigest: root.startDigest,
          otlpGrants: root.otlpGrants,
          ...cut,
        })
      })().finally(() => this.dropping.delete(id))
    this.dropping.set(id, pending)
    return pending
  }
  /** The settled record of a dropped child session, only while the same Worker is captured. */
  private settledChild = (id: string) => {
    const value = this.settled.get(id),
      worker = this.options.pool.businessWorker()
    return value && worker?.link === value.worker.link && worker.generation === value.worker.generation
      ? value
      : undefined
  }
  fence = (id?: string) => {
    for (const [key, session] of this.sessions)
      if (!id || id === key) {
        session.fenced = true
        session.progress.fence()
        for (const scope of session.scopes.values()) void this.retire(session, scope).catch(() => undefined)
      }
  }
  close = () =>
    (this.closing ??= (async () => {
      this.fence()
      // Keep the actual original links and index alive until each captured retirement joins
      // original auth/SPI/provider work. Unknown originals retain these same counted owners.
      await Promise.all(
        [...this.sessions.values()].flatMap((session) =>
          [...session.scopes.values()].map((scope) => this.retire(session, scope)),
        ),
      )
    })())
  private selected = (id: string) => {
    const value = this.sessions.get(id),
      candidate = this.options.policy().otlpCandidate(id)
    if (
      !value ||
      !candidate ||
      !this.ownerCurrent(value) ||
      jcs(candidate.grant) !== jcs(value.grant) ||
      candidate.worker.link !== value.control.worker.link ||
      candidate.host !== value.control.host
    )
      return
    return { session: value, candidate }
  }
  private scopeFor = async (
    id: string,
    session: Session,
    view: NonNullable<Awaited<ReturnType<typeof readOtlpCanonicalView>>>,
    batch: ObserverSourceBatch,
    sourceSeq: number,
    signal: AbortSignal,
  ) => {
    const cut = view.first.cut
    if (
      cut.turnStartSeq <= session.grant.grantCut ||
      cut.streamId !== session.grant.streamId ||
      cut.rulesDigest !== session.grant.rulesDigest
    )
      return
    const existing = session.scopes.get(cut.turnId)
    if (existing) {
      if (existing.descriptor.privacyDigest !== sha256Hex(jcs(batch.privacy))) {
        this.fence(id)
        refuse()
      }
      if (existing.closed) throw new OtlpRecordCapacity()
      return { scope: existing, revision: existing.revision }
    }
    const originalStart =
      sourceSeq === cut.turnStartSeq &&
      batch.events.some((event) => event.seq === cut.turnStartSeq && event.type === 'turn/start')
    if (!originalStart && !view.nonempty) return
    if (session.nativeRetained) throw new OtlpRecordCapacity()
    const consumed = retainOtlpNative(session)
    const verified = await this.root(
      id,
      {
        grant: session.grant,
        turnStartSeq: cut.turnStartSeq,
        turnId: cut.turnId,
        sourceProof: view.first.sourceProof,
        ...(session.child ? { child: session.child } : {}),
      },
      signal,
      session.control.worker,
    ).catch((error: unknown) => {
      // The Host clearly published nothing, so the claim covers no native target. Any uncertain
      // outcome (a lost reply, a transport error) keeps it until the captured Worker exits.
      if (error instanceof OtlpRootRefused) consumed()
      // I-2: for a child, that refusal means it is not the same live child.
      throw session.child && error instanceof OtlpRootRefused ? new OtlpChildRefused() : error
    })
    // F6: a verified prefix the Host refused to publish carries no source binding; nothing went live.
    if (!Object.hasOwn(verified, 'sourceBinding')) {
      consumed()
      refuse()
    }
    const candidate = this.options.policy().otlpCandidate(id),
      config = this.configuration()
    if (
      !candidate ||
      !config ||
      !this.ownerCurrent(session) ||
      jcs(verified.grant) !== jcs(session.grant) ||
      verified.sourceBinding !== session.root.sourceBinding ||
      !verified.grantActorDigest ||
      candidate.worker.link !== session.control.worker.link ||
      candidate.host !== session.control.host
    )
      refuse()
    const descriptor: OtlpScopeDescriptor = {
      sessionId: id,
      logicalTurnId: cut.turnId,
      grantActorDigest: verified.grantActorDigest,
      grant: structuredClone(session.grant),
      policyNamespaceId: candidate.policy.policyNamespaceId,
      destinationKey: config.destinationId,
      configurationDigest: config.configurationDigest,
      contentDigest: config.contentDigest,
      sourceBinding: verified.sourceBinding!,
      privacyDigest: sha256Hex(jcs(batch.privacy)),
      routeGeneration: candidate.policy.channels.otlp.routeGeneration,
      projectionGeneration: session.generation,
      captureEpoch: session.epoch,
      ...(session.child ? { child: structuredClone(session.child) } : {}),
    }
    const release = this.budget.reserve(descriptor, 1, 2 * otlpAuthorizationBytes(descriptor)),
      scope: Scope = {
        id: randomBytes(32).toString('hex'),
        descriptor,
        control: session.control,
        ranges: new Set(),
        release,
        closed: false,
        revision: !originalStart,
      }
    session.scopes.set(cut.turnId, scope)
    this.boundary = 'scope-install'
    try {
      await scope.control.send('install', scope.id, descriptor)
    } catch (error) {
      if (error instanceof OtlpControlCapacity) {
        session.scopes.delete(cut.turnId)
        scope.release()
      }
      // N-2: an install refused with its scope fenced bound no native target: the claim ends, the scope
      // retires, and nothing was scanned, so a later tick admits this row again.
      if (deadOtlpScope(error)) {
        consumed()
        this.deadScope(session, scope, false)
        if (!session.child) throw new OtlpRecordCapacity()
      }
      // A refusal reply (not a transport failure) to a child scope's install: the Host refused its target.
      throw session.child && !(error instanceof Error) ? new OtlpChildRefused() : error
    }
    this.boundary = 'scope-installed'
    if (!this.ownerCurrent(session)) refuse()
    consumed()
    if (originalStart) delete session.deadTurn
    return { scope, revision: !originalStart }
  }
  prepareConfiguration = async () => {
    const config = this.configuration()
    if (!config) refuse()
    const result = (await this.options.backend(
      undefined,
      'otlp.prepare',
      {
        configurationDigest: config.configurationDigest,
        contentDigest: config.contentDigest,
        destinationKey: config.destinationId,
      },
      this.options.signal,
    )) as Record<string, unknown>
    if (
      !result ||
      result.configurationDigest !== config.configurationDigest ||
      result.contentDigest !== config.contentDigest ||
      result.destinationKey !== config.destinationId ||
      !Number.isSafeInteger(result.revision)
    )
      refuse()
  }
  beforeActivate = async (id: string, child?: Session['child']) => {
    const release = this.budget.reserve({ sessionId: id, preflight: true })
    try {
      const prior = this.sessions.get(id)
      await prepareOtlpActivation(
        prior,
        (input) => this.root(id, { ...(input as object), ...(child ? { child } : {}) }, this.options.signal),
        !prior && child ? this.settledChild(id) : undefined,
      )
    } finally {
      release()
    }
  }
  activate = async (id: string, grant: ObserverGrant, _policy?: unknown, child?: Session['child']) => {
    const resources = await this.options.usage().otlpIndex()
    await this.barrier
    const activationEpoch = this.epoch
    const candidate = this.options.policy().otlpCandidate(id)
    if (!candidate || jcs(candidate.grant) !== jcs(grant) || resources.generation !== this.generation)
      refuse()
    const proof = await this.root(id, child ? { child } : {}, this.options.signal)
    if (
      !proof.sourceBinding ||
      !proof.grantActorDigest ||
      jcs(proof.grant) !== jcs(grant) ||
      this.epoch !== activationEpoch ||
      resources.generation !== this.generation
    )
      refuse()
    const prior = this.sessions.get(id),
      settled = !prior && child ? this.settledChild(id) : undefined
    await settleOtlpActivation(prior, proof, grant, settled)
    if (settled) this.settled.delete(id)
    const control = this.controls.capture(candidate.worker, candidate.host)
    const progress = createOtlpProgress({
      index: resources.index,
      budget: this.budget,
      key: sha256Hex(id),
      sourceBinding: proof.sourceBinding,
      projectionGeneration: resources.generation,
      frontier: {
        sessionId: id,
        root: proof,
        grant,
        captureEpoch: activationEpoch,
        ownerGeneration: this.options.ownerGeneration,
        workerGeneration: candidate.worker.generation,
        hostIncarnation: candidate.host,
      },
    })
    const next: Session = {
      root: proof,
      grant: structuredClone(grant),
      progress,
      scopes: new Map(),
      epoch: activationEpoch,
      generation: resources.generation,
      control,
      fenced: true,
      ...(child ? { child: structuredClone(child) } : {}),
    }
    this.sessions.set(id, next)
    prior?.progress.releaseFrontier()
    await progress.baseline(proof.throughSeq, proof)
    const current = this.options.policy().otlpCandidate(id)
    if (
      !control.current() ||
      this.epoch !== activationEpoch ||
      this.generation !== resources.generation ||
      !current ||
      current.worker.link !== candidate.worker.link ||
      current.host !== candidate.host ||
      jcs(current.grant) !== jcs(grant)
    )
      refuse()
    next.fenced = false
  }
  current = (id: string, grant: ObserverGrant) => {
    const value = this.sessions.get(id)
    return !!value && this.ownerCurrent(value) && jcs(value.grant) === jcs(grant)
  }
  ownerChanged = () => {
    this.fence()
    // A child granted under the old Worker is not re-grantable (child grants are live-only).
    this.settled.clear()
    for (const session of this.sessions.values()) {
      session.resetOriginals ??= [...session.scopes.values()].map((scope) => this.retire(session, scope))
      if (session.nativeRetained && !session.resetOriginals.includes(session.nativeRetained.drained))
        session.resetOriginals = [...session.resetOriginals, session.nativeRetained.drained]
    }
  }
  beforeProjectionOpen = (next: string) => {
    this.epoch++
    this.fence()
    this.generation = next
    this.barrier = this.options.policy().acknowledgeCaptureFence()
    void this.barrier.catch(() => undefined)
  }
  private releaseStage = (stage: Staged) => {
    const at = this.stages.indexOf(stage)
    if (at < 0) return
    this.stages.splice(at, 1)
    stage.offExit()
    stage.release()
  }
  stage = (batch: ObserverSourceBatch) => {
    const selected = this.selected(batch.sessionId)
    if (!selected) return
    const previous = this.stages.find(
      (value) =>
        value.sessionId === batch.sessionId && value.fromSeq === batch.fromSeq && value.toSeq === batch.toSeq,
    )
    if (previous) return
    if (this.stages.length >= 2) refuse()
    const data = {
      sessionId: batch.sessionId,
      fromSeq: batch.fromSeq,
      toSeq: batch.toSeq,
      rows: batch.events.map((event) => ({
        seq: event.seq,
        type: event.type,
        completion:
          event.type === 'turn/end' &&
          event.origin === 'system' &&
          event.trust === 'trusted' &&
          validateAgainst(TurnEnd, event.data).ok &&
          (event.data as { reason: string }).reason !== 'parked',
      })),
    }
    const stage: Staged = { ...data, release: this.budget.reserve(data), offExit() {} }
    this.stages.push(stage)
    stage.offExit = selected.session.control.watchExit(() => this.releaseStage(stage))
  }
  /** `detached` reads a page's events only for a selected session; any other page it just accepts. */
  detachedEvents = (id: string) => !!this.selected(id)
  /** A page must be read while the session is selected or still has a staged page to release. */
  detachedRead = (id: string) => !!this.selected(id) || this.stages.some((stage) => stage.sessionId === id)
  detached = async (batch: ObserverSourceBatch, signal: AbortSignal, proof: ObserverExportProof) => {
    const at = this.stages.findIndex(
      (value) =>
        value.sessionId === batch.sessionId && value.fromSeq === batch.fromSeq && value.toSeq === batch.toSeq,
    )
    const active = this.selected(batch.sessionId)
    if (!active) {
      if (at >= 0) this.releaseStage(this.stages[at]!)
      return { acceptedThrough: batch.toSeq }
    }
    if (at < 0) refuse()
    const stage = this.stages[at]!,
      session = active.session
    this.boundary = 'detached'
    let accepted = batch.fromSeq - 1
    try {
      for (const row of stage.rows) {
        const previous = session.progress.snapshot()
        if (!previous || row.seq <= previous.scanThrough) {
          accepted = row.seq
          continue
        }
        if (row.seq !== previous.scanThrough + 1 || !this.ownerCurrent(session)) refuse()
        this.boundary = 'canonical-view'
        const view = await readOtlpCanonicalView((cursor) =>
          this.options.usage().canonical({
            sessionId: batch.sessionId,
            sourceCut: row.seq,
            limit: 64,
            ...(cursor ? { cursor } : {}),
          }),
        )
        const event = batch.events.find((event) => event.seq === row.seq)
        this.boundary = view ? (event ? 'scope-admission' : 'filtered-cut') : 'no-indexed-cut'
        // N-2: the rest of a logical turn whose live scope died is dropped and counted, never delivered.
        if (view && event && view.first.cut.turnId === session.deadTurn) {
          this.dropped++
          if (row.completion) delete session.deadTurn
          await session.progress.scan(row.seq, undefined, proof)
          accepted = row.seq
          continue
        }
        const eligible =
          view && event
            ? await this.scopeFor(batch.sessionId, session, view, batch, row.seq, signal)
            : undefined
        let job: Job | undefined
        if (eligible && view && event) {
          const { scope, revision } = eligible
          const wire: OtlpPageJob = {
            jobId: randomBytes(32).toString('hex'),
            scopeId: scope.id,
            sourceSeq: row.seq,
            sourceCut: view.first.cut.sourceCut,
            projectionGeneration: session.generation,
            changeDigest: view.changeDigest,
            sourceProof: view.first.sourceProof,
            ...(revision
              ? { completion: 'revision' as const }
              : row.completion
                ? { completion: 'turn-end' as const }
                : {}),
          }
          const delivery = {
            job: wire,
            lane: scope.revision ? ('revision' as const) : ('live' as const),
            descriptor: scope.descriptor,
            cut: view.first.cut,
            ownerGeneration: this.options.ownerGeneration,
            workerGeneration: session.control.worker.generation,
            hostIncarnation: session.control.host,
            ordinal: 0,
            cursor: null,
          }
          const progressId = await session.progress.scan(
            row.seq,
            view.nonempty ? { changeDigest: view.changeDigest, cut: view.first.cut } : undefined,
            proof,
            delivery,
          )
          if (!progressId) refuse()
          job = { wire, scope, ordinal: 0, done: false, active: true, progressId }
          this.jobs.set(wire.jobId, job)
          scope.ranges.add(progressId)
          this.boundary = 'original-delivery'
          let dead = false
          try {
            await this.options.backend(
              batch.sessionId,
              'deliver',
              { ...batch, fromSeq: row.seq, toSeq: row.seq, events: [event], otlpJobs: [wire] },
              signal,
              session.control.worker,
            )
          } catch (error) {
            // N-2: only the Worker's definitive refusal settles the job; an uncertain outcome holds it.
            if (!deadOtlpScope(error)) throw error
            dead = true
          } finally {
            job.active = false
          }
          if (dead) {
            this.boundary = 'scope-dead'
            this.deadScope(session, scope, true)
            accepted = row.seq
            continue
          }
          if (!job.done) {
            this.boundary = 'page-unconsumed'
            refuse()
          }
          await session.progress.complete(progressId, wire.jobId)
          this.jobs.delete(wire.jobId)
          this.boundary = 'page-consumed'
          if (wire.completion) void this.retire(session, scope).catch(() => undefined)
        } else await session.progress.scan(row.seq, undefined, proof)
        accepted = row.seq
      }
      return { acceptedThrough: accepted }
    } catch (error) {
      if (error instanceof OtlpControlCapacity || error instanceof OtlpRecordCapacity)
        return { acceptedThrough: accepted }
      // I-2: end the child's operator entry; this session stops, every other session continues.
      if (error instanceof OtlpChildRefused) {
        this.options.policy().releaseChild(batch.sessionId)
        return { acceptedThrough: accepted }
      }
      throw error
    } finally {
      this.releaseStage(stage)
    }
  }
  request = async (
    id: string,
    operation: string,
    input: Record<string, unknown>,
    origin: { generation: number; link: object },
  ) => {
    const active = this.selected(id)
    if (
      !active ||
      active.session.control.worker.link !== origin.link ||
      active.session.control.worker.generation !== origin.generation
    )
      refuse()
    if (operation === 'export-admission') {
      if (
        !Array.isArray(input.jobs) ||
        !Array.isArray(input.seqs) ||
        input.jobs.length !== 1 ||
        input.seqs.length !== 1
      )
        refuse()
      const original = this.jobs.get(input.jobs[0] as string)
      if (
        !original?.active ||
        original.scope.control !== active.session.control ||
        original.wire.sourceSeq !== input.seqs[0] ||
        original.scope.descriptor.sessionId !== id
      )
        refuse()
      return {}
    }
    if (operation === 'otlp.authorize') {
      const descriptor = input.descriptor as OtlpScopeDescriptor
      const scope = [...active.session.scopes.values()].find(
        (value) => value.id === input.scopeId && jcs(value.descriptor) === jcs(descriptor),
      )
      if (!scope) refuse()
      return this.options.policy().authorizeOtlp(id, descriptor)
    }
    if (operation !== 'otlp.page' || !inspectJsonData(input, 16 * 1024).ok) refuse()
    const job = this.jobs.get(input.jobId as string)
    if (
      !job?.active ||
      job.done ||
      job.scope.closed ||
      job.scope.descriptor.sessionId !== id ||
      input.ordinal !== job.ordinal ||
      input.cursor !== job.cursor ||
      input.limit !== 64
    )
      refuse()
    const { ordinal: _, cursor: __, limit: ___, ...binding } = input
    if (jcs(binding) !== jcs(job.wire)) refuse()
    const page = await this.options.usage().canonical({
      sessionId: id,
      sourceCut: job.wire.sourceSeq,
      limit: 64,
      ...(job.cursor ? { cursor: job.cursor } : {}),
    })
    if (
      !page ||
      page.projectionGeneration !== job.wire.projectionGeneration ||
      jcs(page.sourceProof) !== jcs(job.wire.sourceProof) ||
      !this.ownerCurrent(active.session)
    )
      refuse()
    await active.session.progress.page(
      job.progressId,
      { jobId: job.wire.jobId, ordinal: job.ordinal, cursor: job.cursor },
      page.cursor,
    )
    if (!this.ownerCurrent(active.session) || !job.active) refuse()
    job.ordinal++
    job.cursor = page.cursor
    job.done = !page.cursor
    return {
      cut: page.cut,
      sourceSeq: job.wire.sourceSeq,
      projectionGeneration: page.projectionGeneration,
      sourceProof: page.sourceProof,
      destinationId: active.session.grant.destinationId,
      toolProof: page.toolProof,
      page: { entries: page.entries, ...(page.cursor ? { cursor: page.cursor } : {}) },
      ...(job.wire.completion ? { completion: job.wire.completion } : {}),
      ...(job.wire.completion === 'revision'
        ? {
            revision: {
              sourceSeq: job.wire.sourceSeq,
              changeDigest: job.wire.changeDigest,
              mode: 'replacement',
            },
          }
        : {}),
    }
  }
  health = () => ({
    ...this.budget.health(),
    boundary: this.boundary,
    dropped: this.dropped,
    sessions: this.sessions.size,
    scopes: [...this.sessions.values()].reduce((n, value) => n + value.scopes.size, 0),
    retainedNative: [...this.sessions.values()].filter((session) => !!session.nativeRetained).length,
    retiring: [...this.sessions.values()].reduce(
      (n, value) => n + [...value.scopes.values()].filter((scope) => scope.closed).length,
      0,
    ),
    jobs: this.jobs.size,
    stages: this.stages.length,
    frontiers: [...this.sessions.values()].map((value) => {
      const head = value.progress.snapshot()
      return head
        ? { A: head.A, D: head.D, scanThrough: head.scanThrough, proofThrough: head.proofThrough }
        : null
    }),
  })
}
