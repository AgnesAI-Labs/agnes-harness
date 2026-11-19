import type { Event } from '@agnes/core-common/types'
import { jcs } from '@agnes/protocol'
import type { AppendedExtra } from './append-types.js'
import type { SessionLogImpl } from './session-log.js'
import type { IntegrityCommit, StorageAdapter } from './storage.js'

export type ForkBirthCapture = Readonly<Record<never, never>>
export type ForkBirthReceipt = Readonly<Record<never, never>>
/** A claimed recording armed for one child-creation append, offered each batch that append commits. */
export type ForkBirthArmed = {
  committed(log: SessionLogImpl, writer: string, events: Event[], integrity: readonly IntegrityCommit[]): void
}
export type ForkBirthExpected = Omit<Parameters<SessionLogImpl['forkInto']>[2], 'birthCapture'> & {
  parent: SessionLogImpl
  storage: StorageAdapter
  key: string
  boundarySeq: number
}
type State = {
  active: boolean
  claimed: boolean
  taken: boolean
  expected?: ForkBirthExpected
  binding?: string
  log?: SessionLogImpl
  proof?: Readonly<{ ownStartSeq: number; ownStartDigest: string }>
}
const binding = (value: ForkBirthExpected) =>
  jcs({
    key: value.key,
    parent: { key: value.parent.key, boundarySeq: value.boundarySeq },
    writerRunId: value.writerRunId,
    lane: value.lane,
    actor: value.actor,
    delegation: value.delegation ?? null,
  })

/** SessionLog retains the sole canonical instance. A fresh foreign registry cannot sign for it. */
export function createForkBirthRecorder() {
  const captures = new WeakMap<ForkBirthCapture, State>(),
    receipts = new WeakMap<ForkBirthReceipt, State>()
  const normal = new WeakMap<
    AppendedExtra,
    {
      log: SessionLogImpl
      storage: StorageAdapter
      key: string
      events: Event[]
      data: unknown
      proof: Readonly<{ ownStartSeq: number; ownStartDigest: string }>
    }
  >()
  const matches = (state: State | undefined, log: SessionLogImpl, expected: ForkBirthExpected) =>
    !!state?.active &&
    state.log === log &&
    state.expected?.parent === expected.parent &&
    state.expected.storage === expected.storage &&
    log.storage === expected.storage &&
    state.binding === binding(expected)
  return {
    readNormal(log: SessionLogImpl, events: Event[], extra: AppendedExtra) {
      const receipt = normal.get(extra)
      return receipt?.log === log &&
        receipt.storage === log.storage &&
        receipt.key === log.key &&
        receipt.events === events &&
        receipt.data === events[0]?.data
        ? receipt.proof
        : undefined
    },
    notifyNormal(
      binding: { log: SessionLogImpl; storage: StorageAdapter; key: string },
      events: Event[],
      extra: AppendedExtra,
      notify: (events: Event[], extra: AppendedExtra) => void,
    ) {
      const first = events[0],
        digest = extra.integrity?.find((value) => value.seq === first?.seq)?.digest,
        header = first?.data as { key?: string; parent?: unknown } | undefined
      if (
        header?.key === binding.key &&
        header.parent === undefined &&
        first?.seq === 1 &&
        first.type === 'session/start' &&
        first.origin === 'system' &&
        first.trust === 'trusted' &&
        digest
      )
        normal.set(extra, {
          ...binding,
          events,
          data: first.data,
          proof: Object.freeze({ ownStartSeq: first.seq, ownStartDigest: digest }),
        })
      try {
        notify(events, extra)
      } finally {
        normal.delete(extra)
      }
    },
    create() {
      const capture = Object.freeze({}),
        state: State = { active: true, claimed: false, taken: false }
      captures.set(capture, state)
      return {
        capture,
        close() {
          state.active = false
          delete state.expected
          delete state.log
          delete state.proof
          captures.delete(capture)
        },
      }
    },
    take(
      capture: ForkBirthCapture,
      log: SessionLogImpl,
      expected: ForkBirthExpected,
    ): ForkBirthReceipt | undefined {
      const state = captures.get(capture)
      if (!state || state.taken || !state.proof || !matches(state, log, expected)) return
      state.taken = true
      const receipt = Object.freeze({})
      receipts.set(receipt, state)
      return receipt
    },
    read(receipt: ForkBirthReceipt, log: SessionLogImpl, expected: ForkBirthExpected) {
      const state = receipts.get(receipt)
      return matches(state, log, expected) ? state?.proof : undefined
    },
    claim(capture: ForkBirthCapture | undefined, input: ForkBirthExpected) {
      const state = capture && captures.get(capture)
      if (!state?.active || state.claimed) return
      state.claimed = true
      const expected = {
        ...input,
        actor: structuredClone(input.actor),
        ...(input.delegation ? { delegation: structuredClone(input.delegation) } : {}),
      }
      state.expected = expected
      state.binding = binding(expected)
      const recording = {
        record(
          log: SessionLogImpl,
          writer: string,
          event: Event,
          digest: string | undefined,
          data: unknown,
          seq: number,
        ) {
          if (
            !state.active ||
            event.data !== data ||
            event.seq !== seq ||
            event.type !== 'session/start' ||
            event.origin !== 'system' ||
            event.trust !== 'trusted'
          )
            return
          const header = event.data as { key?: string; parent?: unknown; delegation?: unknown }
          if (
            log.key !== expected.key ||
            writer !== expected.writerRunId ||
            log.storage !== expected.storage ||
            header.key !== expected.key ||
            jcs(header.parent ?? null) !==
              jcs({ key: expected.parent.key, boundarySeq: expected.boundarySeq }) ||
            jcs(header.delegation ?? null) !== jcs(expected.delegation ?? null) ||
            jcs(event.actor) !== jcs(expected.actor) ||
            !digest ||
            !/^[a-f0-9]{64}$/.test(digest)
          )
            return
          state.log = log
          state.proof = Object.freeze({ ownStartSeq: seq, ownStartDigest: digest })
        },
        /** The child's `session/start` must be the first row of a batch, carrying `data` at `seq`. */
        arm(data: unknown, seq: number): ForkBirthArmed {
          return {
            committed(log, writer, events, integrity) {
              const first = events[0]
              if (first)
                recording.record(
                  log,
                  writer,
                  first,
                  integrity.find((entry) => entry.seq === first.seq)?.digest,
                  data,
                  seq,
                )
            },
          }
        },
      }
      return recording
    },
  }
}
