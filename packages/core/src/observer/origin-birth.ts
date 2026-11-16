import { AsyncLocalStorage } from 'node:async_hooks'
import type { PresetView } from '@agnes/core-common/step/preset'
import type { Event, EventInput } from '@agnes/core-common/types'
import {
  type AppendedExtra,
  createForkBirthCapture,
  readForkBirthReceipt,
  readNormalBirthReceipt,
  type SessionLogImpl,
  takeForkBirthReceipt,
} from '@agnes/core-ledger/log/session-log'
import { inspectJsonData } from '@agnes/protocol'
import type { SessionImpl } from '../step/session.js'
import type { BindingCell, ObserverOriginBridge, OriginGeneration, Producer } from './origin.js'

export type ObserverBirth = Readonly<{
  lane: string
  ownStartSeq: number
  ownStartDigest: string
  parent: null | { sessionId: string; boundarySeq: number }
}>
type BirthData = { descriptor: ObserverBirth; storage: SessionLogImpl['storage']; key: string }
const prepared = new WeakMap<
  object,
  BirthData & { bridge: ObserverOriginBridge; log: WeakRef<SessionLogImpl> }
>()
const tokens = new WeakMap<object, BirthData & { producer: Producer }>()
const starting = new AsyncLocalStorage<{
  session: SessionImpl
  generation: OriginGeneration
  data: unknown
  active: boolean
}>()

export async function forkObserverSession(
  bridge: ObserverOriginBridge | undefined,
  parent: SessionLogImpl,
  boundary: number,
  key: string,
  opener: Parameters<SessionLogImpl['forkInto']>[2],
) {
  if (!bridge) return { log: await parent.forkInto(boundary, key, opener), birth: undefined }
  const scope = createForkBirthCapture()
  const expected = {
    ...opener,
    actor: structuredClone(opener.actor),
    ...(opener.delegation ? { delegation: structuredClone(opener.delegation) } : {}),
    parent,
    storage: parent.storage,
    key,
    boundarySeq: boundary,
  }
  try {
    const log = await parent.forkInto(boundary, key, { ...opener, birthCapture: scope.capture })
    const receipt = takeForkBirthReceipt(scope.capture, log, expected)
    const proof = receipt && readForkBirthReceipt(receipt, log, expected)
    let birth: object | undefined
    if (bridge && proof) {
      birth = Object.freeze({})
      prepared.set(birth, {
        bridge,
        log: new WeakRef(log),
        storage: parent.storage,
        key,
        descriptor: Object.freeze({
          lane: opener.lane,
          ...proof,
          parent: Object.freeze({ sessionId: parent.key, boundarySeq: boundary }),
        }),
      })
    }
    return { log, birth }
  } finally {
    scope.close()
  }
}
export function takePreparedBirth(
  bridge: ObserverOriginBridge | undefined,
  log: SessionLogImpl,
  lane: string,
  birth?: object,
): BirthData | undefined {
  const value = birth && prepared.get(birth)
  if (birth) prepared.delete(birth)
  if (
    value &&
    value.bridge === bridge &&
    value.log.deref() === log &&
    value.storage === log.storage &&
    value.key === log.key &&
    value.descriptor.lane === lane
  )
    return { descriptor: value.descriptor, storage: value.storage, key: value.key }
}
export async function appendObserverSessionStart(
  session: SessionImpl,
  generation: OriginGeneration | undefined,
  rows: EventInput[],
) {
  if (!generation || !session.d.log.created) return session.d.log.append(rows)
  const scope = { session, generation, data: rows[0]?.data, active: true }
  try {
    return await starting.run(scope, () => session.d.log.append(rows))
  } finally {
    scope.active = false
  }
}
export function normalObserverBirth(
  generation: OriginGeneration,
  events: Event[],
  extra: AppendedExtra,
): BirthData | undefined {
  const scope = starting.getStore(),
    event = events[0]
  if (
    !scope?.active ||
    scope.generation !== generation ||
    scope.session.d.log !== generation.log ||
    !event ||
    event.seq !== 1 ||
    event.type !== 'session/start' ||
    event.data !== scope.data ||
    event.origin !== 'system' ||
    event.trust !== 'trusted' ||
    (event.data as { key?: string }).key !== generation.log.key
  )
    return
  const digest = readNormalBirthReceipt(generation.log, events, extra)?.ownStartDigest
  if (digest && /^[a-f0-9]{64}$/.test(digest))
    return {
      key: generation.log.key,
      storage: generation.log.storage,
      descriptor: Object.freeze({
        lane: generation.lane,
        ownStartSeq: event.seq,
        ownStartDigest: digest,
        parent: null,
      }),
    }
}
export function publishObserverBirth(session: SessionImpl, cell: BindingCell) {
  const generation = cell.generation,
    candidate = generation?.birthCandidate,
    register = cell.producer.birth?.register
  if (!register) return
  if (!candidate || !generation) {
    if (cell.log.created && !cell.log.parent) cell.generation?.close()
    return
  }
  let token: object | undefined
  try {
    register(session, () => {
      if (
        token ||
        cell.log !== session.d.log ||
        session.closingOrClosed ||
        !inspectJsonData({ sessionId: candidate.key, ...candidate.descriptor }, 1024).ok
      )
        return
      token = Object.freeze({})
      tokens.set(token, { ...candidate, producer: cell.producer })
      cell.birth = token
      return token
    })
  } finally {
    delete generation.birthCandidate
    if (!token) cell.generation?.close()
  }
}
export function readObserverBirth(
  producer: Producer,
  session: SessionImpl,
  cell: BindingCell,
  token = cell.birth ?? producer.birth?.lookup(session),
) {
  const value = token && tokens.get(token)
  if (
    !value ||
    value.producer !== producer ||
    value.storage !== session.d.log.storage ||
    value.key !== session.key ||
    value.descriptor.lane !== session.lane ||
    cell.log !== session.d.log
  )
    return
  return { token, descriptor: value.descriptor }
}
export function retireObserverBirth(producer: Producer, token?: object) {
  if (token && tokens.get(token)?.producer === producer) tokens.delete(token)
}

export function observerForkModels(preset: PresetView) {
  return Object.entries(preset.model.id).flatMap(([slot, model]) => {
    const route = preset.model.route[slot]
    return model && route
      ? [
          {
            slot,
            route,
            model,
            ...(preset.model.thinking[slot] === undefined ? {} : { thinking: preset.model.thinking[slot] }),
            ...(preset.model.contextWindow?.[slot] === undefined
              ? {}
              : { contextWindow: preset.model.contextWindow[slot] }),
          },
        ]
      : []
  })
}
