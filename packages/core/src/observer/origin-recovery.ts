import type { SessionLogImpl } from '@agnes/core-ledger/log/session-log'
import type { SessionImpl } from '../step/session.js'
import type {
  BindingCell,
  ObserverOriginRecovery,
  OriginGeneration,
  Owner,
  Producer,
  Receipt,
  Slot,
} from './origin.js'
import { readObserverBirth, retireObserverBirth } from './origin-birth.js'
import type { OriginSeal, OriginSealBinding } from './origin-seal.js'

type Access = {
  cell(session: SessionImpl): BindingCell | undefined
  actual(session: SessionImpl): OriginGeneration | undefined
  receipt(
    generation: OriginGeneration,
    query: { originSeq: number; originDigest: string; childSessionId: string; creationId: string },
  ): Receipt | undefined
  create(owner: Owner, log: SessionLogImpl, lane: string): OriginGeneration
  collect(owner: Owner, slot: Slot): void
}
/** The callback is held only by the creating executable producer; no token/JSON can acknowledge it. */
export function createOriginRecovery(producer: Producer, access: Access): ObserverOriginRecovery {
  const binding = (session: SessionImpl) => {
    const cell = access.cell(session)
    if (
      !cell ||
      cell.producer !== producer ||
      cell.log !== session.d.log ||
      cell.lane !== session.lane ||
      session.closingOrClosed ||
      cell.log.isClosed ||
      cell.log.faulted ||
      !producer.owns(session)
    )
      throw Error('observerOriginIssuerRequired')
    return cell
  }
  const certified = (session: SessionImpl, context: Parameters<ObserverOriginRecovery['baseline']>[1]) => {
    const cell = binding(session)
    const expected: OriginSealBinding = {
      sessionId: cell.log.key,
      lane: cell.lane,
      streamId: context.streamId,
      continuityId: context.continuityId,
      bindingDigest: context.bindingDigest,
    }
    const owner = producer.owners.get(JSON.stringify([cell.log.key, cell.lane]))
    const value = context.originSeal ?? owner?.certified
    const seal = value == null ? undefined : producer.seals.verify(value, expected)
    if ((value != null && !seal) || (!owner && !seal) || (seal && seal.coveredSeq > session.lastSeq))
      throw Error('observerOriginSealInvalid')
    return { cell, owner, seal }
  }
  return {
    birth(session) {
      return readObserverBirth(producer, session, binding(session))?.descriptor
    },
    restoreBirth(session) {
      const cell = binding(session)
      if (!readObserverBirth(producer, session, cell)) throw Error('observerOriginIssuerRequired')
      if (cell.generation?.alive()) return
      const key = JSON.stringify([cell.log.key, cell.lane])
      const owner = producer.owners.get(key) ?? {
        key,
        producer,
        identity: Object.freeze({}),
        slots: new Set<Slot>(),
      }
      owner.current?.close()
      const generation = access.create(owner, cell.log, cell.lane)
      generation.bindLoop(session.d.loopSourcePackage)
      owner.current = generation
      producer.owners.set(key, owner)
      cell.generation = generation
      cell.install(generation)
    },
    baseline(session, context) {
      const { seal } = certified(session, context)
      return seal
        ? {
            throughSeq: seal.coveredSeq,
            integrityDigest: seal.integrityDigest,
            policyRevision: seal.policyRevision,
          }
        : { throughSeq: 0, policyRevision: 0 }
    },
    restore(session, context) {
      const { cell, owner: found, seal } = certified(session, context)
      if (cell.generation?.alive()) return
      // This synchronous join-or-install never follows a foreign Producer or invents absent drain.
      const key = JSON.stringify([cell.log.key, cell.lane])
      const owner = producer.owners.get(key) ??
        found ?? { key, producer, identity: Object.freeze({}), slots: new Set<Slot>() }
      if (!seal || owner.producer !== producer) throw Error('observerOriginSealInvalid')
      owner.current?.close()
      const generation = access.create(owner, cell.log, cell.lane)
      generation.bindLoop(session.d.loopSourcePackage)
      owner.current = generation
      owner.certified = seal
      producer.owners.set(key, owner)
      cell.generation = generation
      cell.install(generation)
    },
    owner(session) {
      const generation = access.actual(session)
      return generation?.owner.producer === producer ? generation.owner.identity : undefined
    },
    begin(session, throughSeq, coveredThrough, current) {
      const generation = access.actual(session)
      if (!generation || generation.owner.producer !== producer) throw Error('observerOriginIssuerRequired')
      const operation = Object.freeze({})
      let completed = false
      let candidate: OriginSeal | undefined
      const born = readObserverBirth(producer, session, binding(session))
      return {
        verify(query) {
          if (!current() || access.actual(session) !== generation) return false
          const receipt = access.receipt(generation, query)
          if (!receipt) return false
          receipt.validated = operation
          return true
        },
        prepareSeal(context) {
          if (
            !current() ||
            access.actual(session) !== generation ||
            context.sessionId !== session.key ||
            context.lane !== session.lane ||
            context.coveredSeq !== throughSeq
          )
            throw Error('observerOriginSealInvalid')
          for (const slot of generation.owner.slots)
            if (
              slot.kind === 'receipt' &&
              slot.proof &&
              slot.proof.seq > coveredThrough &&
              slot.proof.seq <= throughSeq &&
              slot.validated !== operation
            )
              throw Error('observerOriginIssuerRequired')
          candidate = producer.seals.prepare(context)
          return candidate
        },
        complete() {
          if (completed) return
          try {
            if (!current() || access.actual(session) !== generation) return
          } catch {
            return
          }
          completed = true
          if (candidate) generation.owner.certified = candidate
          if (candidate) retireObserverBirth(producer, born?.token)
          for (const slot of generation.owner.slots) {
            if (
              slot.kind !== 'receipt' ||
              !slot.proof ||
              slot.proof.seq > throughSeq ||
              (slot.proof.seq > coveredThrough && slot.validated !== operation)
            )
              continue
            delete slot.proof
            delete slot.validated
            if (!slot.refs && (slot.settled || !slot.generation.alive()))
              access.collect(generation.owner, slot)
          }
        },
      }
    },
  }
}
