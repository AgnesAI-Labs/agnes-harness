import { AsyncLocalStorage } from 'node:async_hooks'
import type { OpStateObj } from '@agnes/core-common/step/op-state'
import type { Event } from '@agnes/core-common/types'
import type { ExecuteAttempt } from '@agnes/core-effects/effects/execute-permits'
import type { AppendedExtra, SessionLogImpl } from '@agnes/core-ledger/log/session-log'
import type { ToolContext } from '@agnes/extension-api'
import type { DecisionSnapshot, EffectIntent, ObserverChildOrigin, TurnStart } from '@agnes/protocol'
import { withChildAdmission } from '../child/idle-retirement.js'
import { childLifecycle } from '../child/lifecycle.js'
import { sessionIdentity } from '../loop/scope.js'
import type { SessionImpl } from '../step/session.js'

/** Host-private producer capability. Neither fields nor copied JSON can recreate its identity. */
export type ObserverOriginBridge = Readonly<Record<never, never>>
export type ObserverOriginSlot = { current?: ObserverOriginBridge | undefined }
type Producer = {
  record(session: SessionImpl, origin: Readonly<ObserverChildOrigin>, current: () => boolean): Promise<void>
  owns(session: SessionImpl): boolean
  owners: Map<string, Owner>
}
type Owner = { slots: Set<Slot>; current?: OriginGeneration | undefined; key: string; producer: Producer }
type First = { seq: number; at: string }
type Gate = { id: string; toolUseId: string; turn: number; step: number }
type Lineage = {
  kind: 'lineage'
  generation: OriginGeneration
  first: First
  turn: number
  stepStart?: number
  step?: number
  gate?: Gate
}
type Binding = { childSessionId: string; creationId: string; kind: 'fork' | 'spawn'; boundary: number }
type UnboundOrigin<T = ObserverChildOrigin> = T extends ObserverChildOrigin
  ? Omit<T, 'childSessionId' | 'creationId'>
  : never
type Receipt = {
  kind: 'receipt'
  generation: OriginGeneration
  origin: UnboundOrigin
  toolUseId?: string
  invocationId?: string
  attempt: number
  refs: number
  settled: boolean
  bound?: Binding
}
type Slot = Lineage | Receipt
const bridges = new WeakMap<ObserverOriginBridge, Producer>()
const generations = new WeakMap<object, OriginGeneration>()
type Invocation = { session: SessionImpl; receipt: Receipt; eligible(): boolean }
const invoking = new AsyncLocalStorage<Invocation | undefined>()

/** Only trusted executable composition receives this bridge; extensions receive no issuer. */
export function createObserverOriginBridge(
  record: Producer['record'],
  owns: Producer['owns'],
): ObserverOriginBridge {
  const bridge = Object.freeze({})
  bridges.set(bridge, { record, owns, owners: new Map() })
  return bridge
}
function collect(owner: Owner, slot: Slot) {
  if (slot.kind === 'receipt' && slot.refs) return
  owner.slots.delete(slot)
  if (!owner.current && !owner.slots.size && owner.producer.owners.get(owner.key) === owner)
    owner.producer.owners.delete(owner.key)
}
/** Only normal committed receipts enter this bounded, generation-owned registry. */
export class OriginGeneration {
  private current: Lineage | undefined
  private live = true
  private loopSource: string | undefined
  bindLoop(source: string | undefined) {
    this.loopSource = source
  }
  constructor(
    readonly owner: Owner,
    readonly log: SessionLogImpl,
    readonly lane: string,
  ) {}
  private add<T extends Slot>(slot: T): T | undefined {
    if (!this.live || this.owner.slots.size >= 64) return
    this.owner.slots.add(slot)
    return slot
  }
  committed(events: Event[], extra: AppendedExtra): void {
    if (!this.live) return
    const op = extra.op?.lane === this.lane ? extra.op.data : undefined
    for (const event of events) {
      if (event.lane !== this.lane || event.origin !== 'system' || event.trust !== 'trusted') continue
      if (event.type === 'turn/start' && op) this.start(event, op)
      if (event.type === 'step/start' && this.current) {
        const data = event.data as { turn: number; step: number }
        if (data.turn === this.current.turn) {
          this.current.stepStart = event.seq
          this.current.step = data.step
        }
      }
      if (event.type === 'step/end' && this.current) {
        const data = event.data as { turn: number; step: number }
        if (data.turn === this.current.turn && data.step === this.current.step) delete this.current.stepStart
      }
      if (event.type === 'x/core/loop-child-start' && op) this.loopIntent(event, op, extra)
      if (event.type === 'decision/state') this.decision(event.data as DecisionSnapshot)
      if (event.type === 'effect/intent' && op) this.intent(event, op, extra)
      if (event.type === 'effect/settled') {
        const effectId = (event.data as { effectId: string }).effectId
        for (const slot of this.owner.slots)
          if (
            slot.kind === 'receipt' &&
            slot.generation === this &&
            slot.origin.source.kind === 'tool' &&
            slot.origin.source.effectId === effectId
          ) {
            slot.settled = true
            if (!slot.refs) collect(this.owner, slot)
          }
      }
      if (event.type === 'turn/end') {
        if (this.current) collect(this.owner, this.current)
        this.current = undefined
      }
    }
  }
  private start(event: Event, op: OpStateObj) {
    const data = event.data as TurnStart
    if (op.meta.turn !== data.turn || op.meta.lane !== this.lane) return
    if (this.current) collect(this.owner, this.current)
    this.current = undefined
    const continues = data.continues
    if (data.trigger === 'approval-resume') {
      for (const slot of this.owner.slots) {
        if (slot.kind !== 'lineage' || slot.generation !== this || !continues || !slot.gate) continue
        const gate = slot.gate
        if (
          gate.id !== continues.requestId ||
          gate.toolUseId !== continues.toolUseId ||
          gate.turn !== continues.turn ||
          gate.step !== continues.step
        )
          continue
        delete slot.gate
        slot.turn = data.turn
        delete slot.stepStart
        this.current = slot
        return
      }
      return
    }
    this.current = this.add({
      kind: 'lineage',
      generation: this,
      first: { seq: event.seq, at: event.ts },
      turn: data.turn,
    })
  }
  private decision(value: DecisionSnapshot) {
    if (
      value.request.sourcePackage !== '@agnes/core' ||
      !['core/tool-permission', 'core/unknown-outcome'].includes(value.request.owner)
    )
      return
    const existing = [...this.owner.slots].find(
      (slot): slot is Lineage =>
        slot.kind === 'lineage' && slot.generation === this && slot.gate?.id === value.handle.id,
    )
    if (existing) {
      // An immediate consumption in the still-open original turn has no parked continuation.
      if (value.consumption && this.current?.turn === existing.gate?.turn) collect(this.owner, existing)
      return
    }
    const current = this.current
    if (!current || value.consumption || value.invalidation) return
    const subject = value.request.spec.subject as {
      turn?: number
      step?: number
      toolUseId?: string
      invocationId?: string
      call?: { toolUseId?: string; argsSeq?: number }
    }
    const toolUseId = subject.call?.toolUseId ?? subject.toolUseId
    if (
      typeof subject.step !== 'number' ||
      subject.turn !== current.turn ||
      subject.step !== current.step ||
      !toolUseId ||
      value.request.operationId !== toolUseId
    )
      return
    this.add({
      kind: 'lineage',
      generation: this,
      first: current.first,
      turn: current.turn,
      gate: { id: value.handle.id, toolUseId, turn: current.turn, step: subject.step },
    })
  }
  private intent(event: Event, op: OpStateObj, extra: AppendedExtra) {
    const data = event.data as EffectIntent
    const current = this.current
    if (
      !current?.stepStart ||
      current.turn !== op.meta.turn ||
      data.kind !== 'tool' ||
      !data.tool ||
      !data.argsSeq ||
      op.phase.kind !== 'tools'
    )
      return
    const call = op.phase.batch.calls.find(
      (call) =>
        call.effectId === data.effectId &&
        call.toolUseId === data.tool?.toolUseId &&
        call.name === data.tool.name &&
        call.argsSeq === data.argsSeq,
    )
    const digest = extra.integrity?.find((entry) => entry.seq === event.seq)?.digest
    if (!call || !digest || !/^[a-f0-9]{64}$/.test(digest)) return
    this.add({
      kind: 'receipt',
      generation: this,
      toolUseId: call.toolUseId,
      attempt: 0,
      refs: 0,
      settled: false,
      origin: {
        schemaVersion: 1,
        parentLane: this.lane,
        parentPhysicalTurn: current.turn,
        parentTurnStartSeq: current.first.seq,
        parentTurnStartedAt: current.first.at,
        parentStepStartSeq: current.stepStart,
        parentSourceCut: event.seq,
        parentSourceDigest: digest,
        parentIntentRecordedAt: event.ts,
        source: { kind: 'tool', effectId: data.effectId, intentSeq: event.seq, toolCallSeq: data.argsSeq },
      },
    })
  }
  private loopIntent(event: Event, op: OpStateObj, extra: AppendedExtra) {
    const current = this.current
    const data = event.data as { invocationId?: string; childId?: string; providerId?: string }
    if (
      !current ||
      !this.loopSource ||
      current.turn !== op.meta.turn ||
      typeof data.invocationId !== 'string' ||
      !data.invocationId ||
      data.invocationId.length > 256 ||
      data.childId !== undefined ||
      data.providerId !== undefined
    )
      return
    const digest = extra.integrity?.find((entry) => entry.seq === event.seq)?.digest
    if (!digest || !/^[a-f0-9]{64}$/.test(digest)) return
    const common = {
      parentLane: this.lane,
      parentPhysicalTurn: current.turn,
      parentTurnStartSeq: current.first.seq,
      parentTurnStartedAt: current.first.at,
      parentSourceCut: event.seq,
      parentSourceDigest: digest,
      parentIntentRecordedAt: event.ts,
      source: { kind: 'loop' as const, invocationId: data.invocationId, intentSeq: event.seq },
    }
    const origin: UnboundOrigin =
      current.stepStart === undefined
        ? { ...common, schemaVersion: 2, parentStepStartSeq: null }
        : { ...common, schemaVersion: 1, parentStepStartSeq: current.stepStart }
    this.add({
      kind: 'receipt',
      generation: this,
      invocationId: data.invocationId,
      origin,
      attempt: 0,
      refs: 0,
      settled: false,
    })
  }
  claimLoop(invocationId: string, seq: number, source: string | undefined): Receipt | undefined {
    if (!this.live || !source || source !== this.loopSource) return
    for (const slot of this.owner.slots) {
      if (
        slot.kind !== 'receipt' ||
        slot.generation !== this ||
        slot.settled ||
        slot.attempt ||
        slot.invocationId !== invocationId ||
        slot.origin.source.kind !== 'loop' ||
        slot.origin.source.intentSeq !== seq
      )
        continue
      slot.attempt = 1
      slot.refs++
      return slot
    }
  }
  private toolReceipt(effectId: string, startSeq: number, toolUseId: string): Receipt | undefined {
    if (!this.live) return
    for (const slot of this.owner.slots) {
      if (slot.kind !== 'receipt' || slot.generation !== this || slot.settled || slot.toolUseId !== toolUseId)
        continue
      const source = slot.origin.source
      if (source.kind === 'tool' && source.effectId === effectId && source.intentSeq === startSeq) return slot
    }
  }
  retainDispatch(effectId: string, startSeq: number, toolUseId: string): (() => void) | undefined {
    const receipt = this.toolReceipt(effectId, startSeq, toolUseId)
    if (!receipt) return
    receipt.refs++
    return () => this.release(receipt)
  }
  claim(effectId: string, startSeq: number, toolUseId: string, attempt: ExecuteAttempt): Receipt | undefined {
    const receipt = this.toolReceipt(effectId, startSeq, toolUseId)
    if (!receipt || attempt !== receipt.attempt + 1) return
    receipt.attempt = attempt
    receipt.refs++
    return receipt
  }
  alive() {
    return this.live && this.owner.current === this && !this.log.isClosed && !this.log.faulted
  }
  release(receipt: Receipt) {
    receipt.refs--
    if (!receipt.refs && (receipt.settled || !this.live)) collect(this.owner, receipt)
  }
  close() {
    if (!this.live) return
    this.live = false
    this.current = undefined
    if (this.owner.current === this) this.owner.current = undefined
    for (const slot of this.owner.slots) if (slot.generation === this) collect(this.owner, slot)
    if (!this.owner.slots.size) this.owner.producer.owners.delete(this.owner.key)
  }
}
export function openObserverOrigin(
  bridge: ObserverOriginBridge | undefined,
  log: SessionLogImpl,
  lane: string,
  previous?: SessionImpl,
): OriginGeneration | undefined {
  const producer = bridge && bridges.get(bridge)
  if (!producer) return
  const key = JSON.stringify([log.key, lane])
  const prior = previous && generations.get(sessionIdentity(previous))
  let owner = producer.owners.get(key)
  if (!owner && prior?.owner.producer === producer && prior.log.key === log.key && prior.lane === lane)
    owner = prior.owner
  // A data key selects capacity. It cannot prove that an unknown previous producer drained.
  if (!owner && !log.created) return
  owner ??= { key, producer, slots: new Set() }
  owner.current?.close()
  const generation = new OriginGeneration(owner, log, lane)
  owner.current = generation
  producer.owners.set(key, owner)
  return generation
}
export function bindObserverOrigin(session: SessionImpl, generation: OriginGeneration | undefined) {
  if (generation) {
    generation.bindLoop(session.d.loopSourcePackage)
    generations.set(sessionIdentity(session), generation)
  }
}
export function closeObserverOrigin(session: SessionImpl) {
  generations.get(sessionIdentity(session))?.close()
}

/** The actual loop start has its own one-shot committed receipt, independent of tools. */
export async function observerLoopInvocation<T>(
  session: SessionImpl,
  invocationId: string,
  seq: number,
  signal: AbortSignal,
  work: () => Promise<T>,
): Promise<T> {
  const actual = sessionIdentity(session) as SessionImpl,
    generation = generations.get(actual)
  const receipt = generation?.claimLoop(invocationId, seq, session.d.loopSourcePackage)
  if (!generation || !receipt) return invoking.run(undefined, work)
  const lifecycle = childLifecycle(session),
    scope = session.loopScope
  let active = true
  const invocation: Invocation = {
    session: actual,
    receipt,
    eligible: () =>
      active &&
      generation.alive() &&
      !signal.aborted &&
      !lifecycle.signal.aborted &&
      scope.alive &&
      !session.closingOrClosed,
  }
  return invoking.run(invocation, async () => {
    try {
      return await work()
    } finally {
      active = false
      receipt.settled = true
      generation.release(receipt)
    }
  })
}

/** Starts before workspace readiness; outward timeout cannot release the original dispatch. */
export async function observerToolDispatch<T>(
  session: SessionImpl,
  effectId: string,
  startSeq: number,
  toolUseId: string,
  work: () => Promise<T>,
): Promise<T> {
  const release = generations.get(sessionIdentity(session))?.retainDispatch(effectId, startSeq, toolUseId)
  try {
    return await work()
  } finally {
    release?.()
  }
}

/** Joins only the original dispatch, independently of the original author invocation. */
export async function withObserverToolInvocation<T>(
  session: SessionImpl,
  started: { effectId: string; startSeq: number },
  context: ToolContext,
  attempt: ExecuteAttempt,
  work: (invoke: <R>(operation: () => Promise<R>) => Promise<R>) => Promise<T>,
): Promise<T> {
  const origin = observerToolInvocation(
    session,
    started.effectId,
    started.startSeq,
    context.session.toolUseId,
    attempt,
    context.signal,
  )
  try {
    return await work(origin.invoke)
  } finally {
    origin.dispatched()
  }
}

/** The dispatch and the original author promise retain independently, in the same charged slot. */
function observerToolInvocation(
  session: SessionImpl,
  effectId: string,
  startSeq: number,
  toolUseId: string,
  attempt: ExecuteAttempt,
  signal: AbortSignal,
) {
  const actual = sessionIdentity(session) as SessionImpl
  const generation = generations.get(actual)
  const receipt = generation?.claim(effectId, startSeq, toolUseId, attempt)
  const lifecycle = childLifecycle(session),
    scope = session.loopScope
  let entering = true
  const eligible = () => {
    if (
      !receipt ||
      !generation?.alive() ||
      signal.aborted ||
      lifecycle.signal.aborted ||
      !scope.alive ||
      session.closingOrClosed
    )
      return false
    return true
  }
  return {
    invoke<T>(work: () => Promise<T>): Promise<T> {
      lifecycle.assertActive()
      if (!receipt || !generation || !entering || !eligible()) return invoking.run(undefined, work)
      receipt.refs++
      let active = true
      const invocation: Invocation = {
        session: actual,
        receipt,
        eligible: () => active && eligible(),
      }
      return invoking.run(invocation, async () => {
        try {
          return await work()
        } finally {
          active = false
          generation.release(receipt)
        }
      })
    },
    dispatched() {
      entering = false
      if (receipt && generation) generation.release(receipt)
    },
  }
}
/** Begins before any asynchronous child admission; detached author work cannot gain a new slot. */
export async function withObserverChildCreation<T>(session: SessionImpl, work: () => Promise<T>): Promise<T> {
  const invocation = invoking.getStore()
  const admitted = () => withChildAdmission(session, work)
  if (!invocation || invocation.session !== sessionIdentity(session) || !invocation.eligible())
    return admitted()
  const receipt = invocation.receipt
  receipt.refs++
  try {
    return await admitted()
  } finally {
    receipt.generation.release(receipt)
  }
}
export async function recordObserverChildOrigin(
  session: SessionImpl,
  childSessionId: string,
  creationId: string,
  kind: Binding['kind'],
  boundary: number,
): Promise<void> {
  const binding: Binding = { childSessionId, creationId, kind, boundary }
  const invocation = invoking.getStore()
  if (!invocation || invocation.session !== sessionIdentity(session) || !invocation.eligible()) return
  const receipt = invocation.receipt,
    producer = receipt.generation.owner.producer
  if (receipt.bound || receipt.generation.log !== session.d.log || !producer.owns(invocation.session)) return
  receipt.bound = Object.freeze({ ...binding })
  const origin: ObserverChildOrigin = {
    ...receipt.origin,
    childSessionId: binding.childSessionId,
    creationId: binding.creationId,
  }
  Object.freeze(origin.source)
  await producer.record(
    invocation.session,
    Object.freeze(origin),
    () => invocation.eligible() && producer.owns(invocation.session),
  )
}
