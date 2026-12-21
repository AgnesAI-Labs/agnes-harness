import type { ContextPipelinePins } from '@agnes/core-common/context-pipeline'
import { CoreError, type Event, type EventInput, type PreparedEvent } from '@agnes/core-common/types'
import { jcs } from '@agnes/protocol'
import type { ContextMetadataV2 } from '@agnes/protocol/gen/context-pipeline'
import type { AppendOptions, OpenLogOptions } from './append-gate.js'
import {
  classifyContextBatch,
  contextClaim,
  REFS,
  relation,
  SUMMARY,
  splitContextRefBatch,
} from './context-batch.js'
import { contextReplayStorage, verifyContextPrefix } from './context-prefix.js'
import { RETENTION, type ToolRetentionData } from './context-retention.js'
import { type ContextIdentity, checkCreation, optedIn, privateFields } from './context-storage.js'
import { ContextLedgerView } from './context-view.js'
import { verifyCheckpointHistory } from './history-verification.js'
import type { SessionLogImpl } from './session-log.js'
import type { IntegrityRow, OpenResult } from './storage.js'

type State = { metadata: ContextMetadataV2; view: ContextLedgerView; identity?: ContextIdentity }
const states = new WeakMap<SessionLogImpl, State>()
const creation = new WeakMap<SessionLogImpl, EventInput[]>()

export function contextState(log: SessionLogImpl) {
  return states.get(log)
}
export function claimFor(o: OpenLogOptions) {
  if (optedIn(o.contextPipeline) && !o.storage.contextV2)
    throw new CoreError('E_FORMAT', 'storage does not declare context v2')
  return {
    writerRunId: o.writerRunId,
    ttlMs: o.ttlMs,
    ...(o.contextPipeline ? { contextPipeline: o.contextPipeline } : {}),
    ...(o.contextStart ? { initializeContext: true } : {}),
  }
}

export async function replayContext(o: OpenLogOptions, opened: OpenResult) {
  let state: State | undefined
  let store = o.storage
  if (opened.formatVersion === 2) {
    if (!store.contextV2 || !opened.contextMetadata)
      throw new CoreError('E_FORMAT', 'v2 storage metadata is unavailable')
    const metadata = opened.contextMetadata
    if (o.contextPipeline && jcs(o.contextPipeline) !== jcs(metadata.contextPipeline))
      throw new CoreError('E_FORMAT', 'context pin mismatch')
    const view = new ContextLedgerView(store, o.key)
    state = { view, metadata }
    store = contextReplayStorage(store, view)
  } else if (optedIn(o.contextPipeline))
    throw new CoreError('E_FORMAT', 'existing v1 session cannot enable context pins')
  const pending: Event[] = []
  const checked = await verifyCheckpointHistory(
    store,
    o.key,
    opened.lastSeq,
    o.verification ?? {},
    (events) => {
      if (!state) {
        for (const e of events) {
          if (
            privateFields(e) ||
            (e.type === 'session/start' &&
              optedIn((e.data as { contextPipeline?: ContextPipelinePins })?.contextPipeline))
          )
            throw new CoreError('E_FORMAT', 'v2 creation in a v1 ledger')
        }
        classifyContextBatch(events, undefined, false)
      }
      if (!o.replay) return
      if (!state) return o.replay.page(events)
      const ready: Event[] = []
      for (const e of events) {
        const member = privateFields(e)?.member
        if (!member) ready.push(publicEvent(e))
        else {
          pending.push(publicEvent(e))
          if (member.index + 1 === member.count) {
            for (const e of pending) ready.push(e)
            pending.length = 0
          }
        }
      }
      if (ready.length) o.replay.page(ready)
    },
  )
  state?.view.finish()
  return { ...checked, context: state }
}

export function publicEvent(e: Event): Event {
  if (!privateFields(e)) return e
  const { ledgerContext: _, ...publicRow } = e as Event & { ledgerContext: unknown }
  return publicRow
}

/** Return the same public rows the verified prefix describes, without a second storage read.
 * No page escapes if verification, cancellation or the session's seal check fails. */
export async function readContextEvents(log: SessionLogImpl, cut: number, signal: AbortSignal) {
  const check = log.forkCheck()
  const pages: Event[][] = []
  const prefix = await verifyContextPrefix(log.storage, log.key, cut, signal, (events) => {
    check()
    pages.push(events.map(publicEvent))
  })
  signal.throwIfAborted()
  check()
  return { prefix, pages }
}

export async function initializeContext(log: SessionLogImpl, state: State | undefined, o: OpenLogOptions) {
  if (!state) return
  states.set(log, state)
  if (log.lastSeq === (log.parent?.boundarySeq ?? 0)) {
    if (!o.contextStart?.length || !o.contextPipeline)
      throw new CoreError('E_FORMAT', 'v2 session requires a physical creation batch and pinned settings')
    const start = structuredClone(o.contextStart)
    delete start[0]!.id
    creation.set(log, start)
    try {
      await log.append(start, o.contextCreationCheck ? { commitCheck: o.contextCreationCheck } : {})
    } finally {
      creation.delete(log)
    }
  }
  const identity = await o.storage.contextV2!.inspect(o.key)
  if (!identity || !state.view.matchesOwner(o.key, identity))
    throw new CoreError('E_FORMAT', 'physical context creation does not match storage')
  state.identity = identity
}

export function contextInputs(log: SessionLogImpl, tx: EventInput[], opts: AppendOptions): EventInput[] {
  if (!states.has(log)) return tx
  const snapshot = structuredClone(tx)
  if (!contextClaim(log, opts.contextAuthority)) return snapshot
  const positions: number[] = []
  let next = 0
  return snapshot.flatMap((e, index) => {
    positions.push(next++)
    if (e.type === RETENTION) {
      const d = e.data as Pick<ToolRetentionData, 'sourceEventId' | 'sourceOffset'> | undefined
      // A Core writer may supply only the receipt ID. Persist the physical offset after expansion.
      const prior =
        d?.sourceOffset === undefined
          ? snapshot.findIndex((row) => row.type === 'tool/result' && row.id === d?.sourceEventId)
          : index + d.sourceOffset
      if (
        !Number.isSafeInteger(prior) ||
        prior < 0 ||
        prior >= index ||
        snapshot[prior]?.type !== 'tool/result' ||
        snapshot[prior]?.id !== d?.sourceEventId
      )
        relation('retention draft does not address a preceding receipt')
      // Large reference companions expand before physical sequence assignment.
      e.data = { ...(e.data as object), sourceOffset: positions[prior]! - positions[index]! }
    }
    if (e.type !== REFS) return [e]
    const data = e.data as import('@agnes/protocol/gen/context-pipeline').ContextRefBatchData
    if (!Array.isArray(data?.entries) || data.entries.length <= 256) return [e]
    const { id, ...rest } = e
    const chunks = splitContextRefBatch(data)
    next += chunks.length - 1
    return chunks.map((chunk, index) => ({
      ...rest,
      ...(index === 0 && id ? { id } : {}),
      data: chunk,
    }))
  })
}

export function admitContext(
  log: SessionLogImpl,
  tx: EventInput[],
  events: PreparedEvent[],
  opts: AppendOptions,
) {
  const state = states.get(log)
  const claim = contextClaim(log, opts.contextAuthority)
  if (events.some((e) => Object.hasOwn(e, 'ledgerContext')))
    relation('caller supplied private ledger metadata')
  const initializing = creation.get(log) === tx
  if (initializing && events[0]?.type !== 'session/start')
    relation('v2 creation requires session/start first')
  if (state && !state.identity && !initializing)
    throw new CoreError('E_FORMAT', 'context creation is incomplete')
  if (
    initializing &&
    events
      .slice(1)
      .some(
        (e) =>
          !((e.type === 'budget.state' || e.type === 'inbox') && e.register === e.type && e.data === null) &&
          !(e.type === 'x/core/model-switch' && e.register === undefined) &&
          !(e.type === 'x/core/human-fork' && e.register === undefined),
      )
  )
    relation('context creation batch contains execution facts')
  const approved = new Set<string>()
  for (const [index, event] of events.entries()) {
    if (event.type === 'session/start') {
      const pins = (event.data as { contextPipeline?: ContextPipelinePins }).contextPipeline
      if (state) {
        if (!initializing || index !== 0 || !pins || jcs(pins) !== jcs(state.metadata.contextPipeline))
          relation('invalid or repeated v2 session start')
        Object.assign(event, { ledgerContext: { creation: state.metadata } })
      } else if (optedIn(pins)) throw new CoreError('E_FORMAT', 'v1 session start cannot enable context pins')
    }
    const approval = claim?.approvals.get(event.id)
    if (approval) {
      if (event.type !== 'tool/result') relation('approval must name a tool receipt')
      approved.add(event.id)
      Object.assign(event, { ledgerContext: { approval } })
    }
  }
  if (claim && approved.size !== claim.approvals.size) relation('receipt approval does not match this batch')
}

export function classifyAppend(log: SessionLogImpl, events: PreparedEvent[], opts: AppendOptions) {
  const batch = classifyContextBatch(
    events,
    states.get(log)?.metadata.contextPipeline,
    !!contextClaim(log, opts.contextAuthority),
  )
  if (batch.protocol && batch.history) {
    const summary = events.find((e) => e.type === SUMMARY)
    const state = states.get(log)
    if (summary && state?.identity) {
      const { ticketId } = summary.data as { ticketId: string }
      const replaceSeq = state.view.replaceSeq(state.identity.incarnation, summary.lane ?? 'main', ticketId)
      if (replaceSeq !== undefined)
        throw new CoreError('E_CAS', 'context ticket already committed', { replaceSeq })
    }
  }
  return batch
}
export function stampMembers(log: SessionLogImpl, events: PreparedEvent[]) {
  const incarnation = states.get(log)?.identity?.incarnation
  if (!incarnation) relation('protocol batch requires completed creation')
  const id = jcs([log.key, incarnation, log.lastSeq + 1])
  for (const [index, e] of events.entries()) {
    Object.assign(e, { ledgerContext: { ...privateFields(e), member: { id, index, count: events.length } } })
  }
}

export function stageContext(
  log: SessionLogImpl,
  rows: IntegrityRow[],
  protocol: boolean,
  originals?: Map<number, IntegrityRow>,
) {
  const state = states.get(log)
  if (!state || !rows.length) return
  const first = rows[0]!
  if (privateFields(first.event)?.creation) {
    let identity: ContextIdentity
    try {
      identity = checkCreation(log.key, (log.parent?.boundarySeq ?? 0) + 1, first, state.metadata)
    } catch {
      throw new CoreError('E_ENVELOPE', 'context start conflicts with the creation settings')
    }
    return () => {
      state.view.addOwner(log.key, identity.incarnation, state.metadata)
      state.view.record(rows)
    }
  }
  return protocol ? state.view.stage(rows, originals) : () => state.view.record(rows)
}
