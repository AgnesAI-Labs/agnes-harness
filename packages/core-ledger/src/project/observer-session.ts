import {
  type CostLedger,
  type EventEnvelope,
  jcs,
  type ObserverIdentity,
  type ObserverProjectionRules,
  type ObserverRebuildBinding,
  type ObserverRulesEvent,
  type ObserverUsageRecord,
  sha256Hex,
} from '@agnes/protocol'
import type {
  ObserverCanonicalCallContext,
  ObserverCanonicalCallCut,
  ObserverCanonicalChangedCallPage,
} from './observer-projection.js'
import {
  type ObserverProjectionCall,
  observerProjectionCallView,
  observerTurnEvent,
} from './observer-turn.js'
import { createObserverTurnState, type ObserverTurnHeader } from './observer-usage.js'
import {
  projectionNumber as number,
  type ObserverProjectionIndex,
  runIndexedProjection,
} from './projection-state.js'
import { sameJcsValue } from './same-jcs.js'

type SessionHeader = {
  lastSeq: number
  identity?: { seq: number; data: ObserverIdentity }
  boundary?: { seq: number; rulesDigest: string; effectiveAfterSeq: number }
  admission?: number
  /**
   * False from an inherited ancestor's `session/start` until this session's own start (its key is this
   * session's id): inherited rows are never this session's turns. Absent in older headers: eligible.
   */
  own?: boolean
}
export type ObserverRecordOrigin = Readonly<{
  sessionId: string
  streamId: string
  turnStartSeq: number
  sourceCut: number
  rulesDigest: string
  rulesEventSeq: number
  createdAt: string
  historical: boolean
}>
type Entry = { record: ObserverUsageRecord; origin: ObserverRecordOrigin }
type Link = {
  requestCount?: number
  settledCount?: number
  requestSeq: number | null
  stepStartSeq: number | null
  startedAt: string | null
  endedAt: string | null
}
const emptyLink = (): Link => ({ requestSeq: null, stepStartSeq: null, startedAt: null, endedAt: null })
/** One session router, with every growing relation stored behind the injected bounded index. */
export function openObserverSessionProjection(
  sessionId: string,
  index: ObserverProjectionIndex,
  options: {
    namespace?: string
    /**
     * The owner's key for this session, unique within `index` and kept with it; every row of the
     * session carries it. Defaults to the session id's digest.
     */
    key?: string
    implementations?: readonly string[]
    rebuild?: {
      rulesEvent: { seq: number; data: ObserverRulesEvent }
      binding: { seq: number; data: ObserverRebuildBinding }
      streamId: string
    }
  } = {},
) {
  const prefix = `session/${options.key ?? sha256Hex(sessionId)}/${options.namespace ?? 'live'}/`
  const get = <T>(key: string) => index.get<T>(prefix + key)
  const set = (key: string, value: unknown) => index.set(prefix + key, value)
  const turnPrefix = (start: number) => `${prefix}turn/${number(start)}/`
  const readyRules = (rules: ObserverProjectionRules) => {
    if (!(options.implementations ?? ['v1']).includes(rules.rulesVersion))
      throw Error('projectionRulesUnavailable')
  }
  // Consecutive events usually belong to one turn; its identity is hashed once per run of them.
  let lastTurn: { streamId: unknown; start: unknown; id: string } | undefined
  const turnId = ({ streamId, turnStartSeq: start }: ObserverTurnHeader) => {
    if (!lastTurn || lastTurn.streamId !== streamId || lastTurn.start !== start)
      lastTurn = { streamId, start, id: sha256Hex(jcs([streamId, start])) }
    return lastTurn.id
  }
  const currentCut = (header: ObserverTurnHeader, seq: number): ObserverCanonicalCallCut => ({
    streamId: header.streamId,
    turnId: turnId(header),
    turnStartSeq: header.turnStartSeq,
    sourceCut: seq,
    rulesDigest: header.rulesDigest,
  })
  const changed = async (start: number, seq: number, callSeq: number) => {
    const call = await index.get<ObserverProjectionCall>(`${turnPrefix(start)}call/${callSeq}`)
    if (!call) return
    const link = (await get<Link>(`link/${call.effectId}`)) ?? emptyLink()
    const view = {
      call: observerProjectionCallView(call),
      requestSeq: link.requestSeq,
      stepStartSeq: link.stepStartSeq,
      startedAt: link.startedAt,
      endedAt: link.endedAt,
    }
    // Every view is still checked by jcs(). The last emitted view is its own immutable changed row,
    // so last-view names that row instead of keeping a second serialized copy; a view jcs() accepts
    // survives the index's JSON round trip, so comparing it with that row compares canonical forms.
    jcs(view)
    const lastKey = `last-view/${number(start)}/${number(callSeq)}`,
      last = await get<number>(lastKey)
    if (last !== undefined && sameJcsValue(await get(`changed/${number(last)}/${number(callSeq)}`), view))
      return
    await set(`changed/${number(seq)}/${number(callSeq)}`, view)
    await set(lastKey, seq)
  }
  const apply = async (event: Readonly<EventEnvelope>) =>
    index.transaction(async () => {
      const header = (await get<SessionHeader>('header')) ?? { lastSeq: 0 }
      if (event.seq <= header.lastSeq) return
      if (event.seq !== header.lastSeq + 1) throw Error('observerSourceOrder')
      const data = event.data as Record<string, unknown>,
        lane = event.lane ?? 'main'
      let target: number | undefined
      const trusted = event.origin === 'system' && event.trust === 'trusted'
      if (event.type === 'session/start') {
        delete header.identity
        delete header.boundary
        delete header.admission
        header.own = data.key === sessionId
        // No turn or step of an ancestor ever continues into this session's own rows.
        await set(`active/${lane}`, null)
        await set(`step/${lane}`, null)
      }
      if (event.type === 'x/observer/rules' && trusted) {
        const row = event.data as ObserverRulesEvent
        if (sha256Hex(jcs(row.rules)) !== row.rulesDigest) throw Error('projectionConflict')
        await set(`rules/${event.seq}`, { seq: event.seq, data: row })
        await set(`rules-digest/${row.rulesDigest}`, event.seq)
      }
      if (event.type === 'x/observer/identity' && trusted) {
        header.identity = { seq: event.seq, data: event.data as ObserverIdentity }
        header.boundary = {
          seq: event.seq,
          rulesDigest: header.identity.data.rulesDigest,
          effectiveAfterSeq: event.seq,
        }
        delete header.admission
      }
      if (event.type === 'x/observer/rules-boundary' && trusted)
        header.boundary = {
          seq: event.seq,
          rulesDigest: String(data.rulesDigest),
          effectiveAfterSeq: Number(data.effectiveAfterSeq),
        }
      if (event.type === 'x/observer/local-admission' && trusted) {
        const original = await get<{ seq: number; data: ObserverRulesEvent }>(`rules/${data.rulesEventSeq}`)
        if (
          data.schemaVersion !== 1 ||
          !original ||
          !header.identity ||
          data.identitySeq !== header.identity.seq ||
          data.rulesEventSeq !== header.identity.data.rulesEventSeq ||
          data.rulesDigest !== original.data.rulesDigest ||
          data.rulesDigest !== header.identity.data.rulesDigest ||
          original.seq >= header.identity.seq ||
          header.identity.seq >= event.seq
        )
          throw Error('projectionRulesUnavailable')
        header.admission = event.seq
      }
      const own = header.own !== false
      const eligibleLocal = own && header.admission !== undefined && event.seq > header.admission
      const rebuilt =
        own &&
        !eligibleLocal &&
        options.rebuild &&
        event.seq >= options.rebuild.binding.data.fromSeq &&
        event.seq <= options.rebuild.binding.data.toSeq
      if (event.type === 'turn/start' && (eligibleLocal || rebuilt)) {
        if (data.trigger === 'approval-resume')
          target = await get<number>(`physical/${Number((data.continues as { turn?: unknown })?.turn)}`)
        else {
          target = event.seq
          const ruleSeq = header.boundary
            ? await get<number>(`rules-digest/${header.boundary.rulesDigest}`)
            : undefined
          const original = rebuilt
            ? options.rebuild!.rulesEvent
            : ruleSeq === undefined
              ? undefined
              : await get<{ seq: number; data: ObserverRulesEvent }>(`rules/${ruleSeq}`)
          const streamId = rebuilt ? options.rebuild!.streamId : header.identity?.data.streamId
          if (!original || !streamId) throw Error('projectionRulesUnavailable')
          readyRules(original.data.rules)
          const { entries: _entries, ...state } = createObserverTurnState({
            streamId,
            turnStartSeq: target,
            rules: original.data.rules,
            ...(rebuilt
              ? { provenance: { rulesEvent: original, rebuildBinding: options.rebuild!.binding } }
              : {}),
          })
          if (!rebuilt) {
            state.rulesSeenSeq = original.seq
            state.boundary = header.boundary!
            state.identity = header.identity!.data
          }
          await index.set(`${turnPrefix(target)}header`, state)
          await set(`origin/${number(target)}`, {
            sessionId,
            streamId,
            turnStartSeq: target,
            rulesDigest: original.data.rulesDigest,
            rulesEventSeq: original.seq,
            createdAt: event.ts,
            historical: !!rebuilt,
          })
        }
        if (target !== undefined) {
          await set(`active/${lane}`, target)
          await set(`step/${lane}`, null)
          await set(`physical/${Number(data.turn)}`, target)
          await set(`range/${lane}/${number(event.seq)}`, { start: event.seq, end: null, turn: target, lane })
        }
      } else target = (await get<number | null>(`active/${lane}`)) ?? undefined
      if (event.type === 'step/start') await set(`step/${lane}`, event.seq)
      if (event.type === 'effect/intent' && typeof data.effectId === 'string') {
        await set(`effect/${data.effectId}`, target ?? null)
        await set(`intent/${event.seq}`, { effectId: data.effectId, turn: target ?? null })
        await set(`link/${data.effectId}`, {
          ...emptyLink(),
          startedAt: event.ts,
          stepStartSeq: (await get<number>(`step/${lane}`)) ?? null,
        })
      }
      if (event.type === 'cost/ledger') {
        const row = event.data as CostLedger
        if (row.adjustment) target = (await get<number | null>(`original/${row.adjustment.of}`)) ?? undefined
        else {
          const effect = await get<number | null>(`effect/${row.effectId}`)
          if (effect === null) target = undefined
          else if (effect !== undefined) target = effect
          else if (row.invocationSeq !== undefined) {
            const range = await index.floor<{
              start: number
              end: number | null
              turn: number
              lane: string
            }>(`${prefix}range/${lane}/`, `${prefix}range/${lane}/${number(row.invocationSeq)}`)
            target =
              range && range[1].lane === lane && (range[1].end === null || row.invocationSeq < range[1].end)
                ? range[1].turn
                : undefined
          } else if (row.sourceTurn !== undefined) target = await get<number>(`physical/${row.sourceTurn}`)
        }
      }
      if (event.type === 'tool/call' && typeof data.toolUseId === 'string')
        await set(`tool/${data.toolUseId}`, target ?? null)
      if (event.type === 'tool/result' && typeof data.toolUseId === 'string')
        target = (await get<number | null>(`tool/${data.toolUseId}`)) ?? undefined
      if (
        event.type === 'request/sent' &&
        trusted &&
        event.sourceEventSeqs &&
        event.sourceEventSeqs.length <= 64
      ) {
        let match: { effectId: string; turn: number | null } | undefined
        for (const seq of event.sourceEventSeqs) {
          const candidate = await get<{ effectId: string; turn: number | null }>(`intent/${seq}`)
          if (candidate) {
            if (match) {
              match = undefined
              break
            }
            match = candidate
          }
        }
        if (match) {
          const link = (await get<Link>(`link/${match.effectId}`)) ?? emptyLink()
          link.requestCount = (link.requestCount ?? 0) + 1
          link.requestSeq = link.requestCount === 1 ? event.seq : null
          await set(`link/${match.effectId}`, link)
          target = match.turn ?? undefined
          const callSeq = await get<number>(`call-effect/${match.effectId}`)
          if (target !== undefined && callSeq !== undefined) await changed(target, event.seq, callSeq)
        }
      }
      if (event.type === 'effect/settled' && trusted && typeof data.effectId === 'string') {
        target = (await get<number | null>(`effect/${data.effectId}`)) ?? undefined
        const link = (await get<Link>(`link/${data.effectId}`)) ?? emptyLink()
        link.settledCount = (link.settledCount ?? 0) + 1
        link.endedAt = link.settledCount === 1 ? event.ts : null
        await set(`link/${data.effectId}`, link)
        const callSeq = await get<number>(`call-effect/${data.effectId}`)
        if (target !== undefined && callSeq !== undefined) await changed(target, event.seq, callSeq)
      }
      if (target !== undefined) {
        const state = await index.get<ObserverTurnHeader>(`${turnPrefix(target)}header`)
        if (state) {
          readyRules(state.rules)
          const record = await runIndexedProjection(
            observerTurnEvent(state, event),
            index,
            turnPrefix(target),
          )
          await index.set(`${turnPrefix(target)}header`, state)
          await set(`cut/${number(event.seq)}`, target)
          if (
            event.type === 'tool/call' &&
            event.trust === 'trusted' &&
            event.origin === 'model' &&
            typeof data.definitionFingerprint === 'string' &&
            /^[a-f0-9]{64}$/.test(data.definitionFingerprint)
          )
            await set(`tool-proof/${number(event.seq)}`, {
              callSeq: event.seq,
              definitionFingerprint: data.definitionFingerprint,
              version: 'sha256',
            })
          if (event.type === 'cost/ledger') {
            const row = event.data as CostLedger,
              callSeq = row.adjustment?.of ?? event.seq
            if (await index.get(`${turnPrefix(target)}call/${callSeq}`)) {
              await changed(target, event.seq, callSeq)
              if (!row.adjustment) {
                await set(`original/${event.seq}`, target)
                await set(`call-effect/${row.effectId}`, event.seq)
              }
            }
          }
          if (record) {
            const base = await get<Omit<ObserverRecordOrigin, 'sourceCut'>>(`origin/${number(target)}`)
            if (!base) throw Error('observerOriginUnavailable')
            const origin = { ...base, sourceCut: record.sourceCut }
            await set(`record/${number(record.sourceCut)}/${number(target)}`, { record, origin })
          }
          if (event.type === 'turn/end') {
            await set(`active/${lane}`, null)
            const range = await index.floor<{
              start: number
              end: number | null
              turn: number
              lane: string
            }>(`${prefix}range/${lane}/`, `${prefix}range/${lane}/${number(event.seq)}`)
            if (range && range[1].turn === target) await index.set(range[0], { ...range[1], end: event.seq })
          }
        }
      }
      header.lastSeq = event.seq
      await set('header', header)
    })
  return {
    async hasOpenTurns() {
      return !!(await index.next(`${prefix}active/`))
    },
    async fold(events: Iterable<Readonly<EventEnvelope>>) {
      // The header only advances, and apply() returns for any event at or below it.
      const folded = (await get<SessionHeader>('header'))?.lastSeq ?? 0
      for (const event of events) if (event.seq > folded) await apply(event)
    },
    async nextRecord(after?: string): Promise<({ key: string } & Entry) | undefined> {
      const row = await index.next<Entry>(prefix + 'record/', after)
      return row ? { key: row[0], ...row[1] } : undefined
    },
    toolProof(sourceCut: number) {
      return get<Readonly<{ callSeq: number; definitionFingerprint: string; version: 'sha256' }>>(
        `tool-proof/${number(sourceCut)}`,
      )
    },
    async changedCalls(
      sourceCut: number,
      cursor?: string,
      limit = 64,
    ): Promise<ObserverCanonicalChangedCallPage | undefined> {
      if (
        !Number.isSafeInteger(sourceCut) ||
        sourceCut < 1 ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 64
      )
        throw Error('observerProjectionLimit')
      const target = await get<number>(`cut/${number(sourceCut)}`)
      if (target === undefined) return
      const header = await index.get<ObserverTurnHeader>(`${turnPrefix(target)}header`)
      if (!header) throw Error('observerProjectionUnavailable')
      const cut = currentCut(header, sourceCut)
      const key = prefix + `changed/${number(sourceCut)}/`
      if (cursor && !cursor.startsWith(key)) throw Error('observerProjectionCursor')
      const entries: ObserverCanonicalCallContext[] = []
      let after = cursor,
        bytes = 0
      while (entries.length < limit) {
        const row = await index.next<ObserverCanonicalCallContext>(key, after)
        if (!row) return { cut, entries }
        const size = new TextEncoder().encode(jcs(row[1])).length
        if (size > 1024 * 1024) throw Error('observerProjectionLimit')
        if (bytes + size > 1024 * 1024) break
        bytes += size
        entries.push(row[1])
        after = row[0]
      }
      return { cut, entries, ...(after ? { cursor: after } : {}) }
    },
  }
}
