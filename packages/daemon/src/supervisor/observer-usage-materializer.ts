import type { ObserverSourceBatch } from '@agnes/observability/observer'
import { jcs, sha256Hex } from '@agnes/protocol'
import {
  type Hold,
  type SessionState,
  type UsageContext,
  usageFailureReason,
} from './observer-usage-context.js'
import { inspectUsageScope, type UsageScopeState } from './observer-usage-scope.js'

/**
 * A session selected only after an earlier out-of-scope inspection (an enrolled live child, a fork enrolled
 * later, a rebuild binding) has nothing folded yet: its prefix must be folded before the coordinator's next page.
 */
export function foldsUsagePrefix(old: { scope?: boolean } | undefined, selected: boolean) {
  return selected && !!old && !old.scope
}
/**
 * Folds the source prefix [1, head] under one lease that first re-verifies the inspected digest at head; rows
 * already folded are skipped by the projection.
 */
export async function foldUsagePrefix(
  read: UsageContext['options']['read'],
  projection: { fold(events: Iterable<Readonly<import('@agnes/protocol').EventEnvelope>>): Promise<unknown> },
  id: string,
  head: number,
  digest: string,
  signal: AbortSignal,
) {
  const lease = await read.snapshot?.(id, head, signal)
  try {
    const actual = lease ? await lease.integrityAt(head, signal) : await read.integrityAt(id, head, signal)
    if (actual !== digest) throw Error('observerSourceChanged')
    for (let from = 1; from <= head; ) {
      const query = {
        fromSeq: from,
        toSeq: head,
        limit: 64,
        maxBytes: 1024 * 1024,
        maxEventBytes: 4 * 1024 * 1024,
      }
      const page = lease ? await lease.scan(query, signal) : await read.scan(id, query, signal)
      if (page.nextSeq <= from || page.nextSeq > head + 1) throw Error('observerSourceUnsupported')
      await projection.fold(page.events)
      from = page.nextSeq
    }
  } finally {
    await lease?.close()
  }
}
/**
 * Materialization progress for one session namespace, in the disposable projection index: the last
 * record key already put, viewed and created, and the retained viewer count (null: recount).
 */
type Materialized = { namespace: string; after: string; retained: number | null }
export function createUsageMaterializer(context: UsageContext) {
  const { signal, options, key, ready, retain, release, projector, generation } = context
  return {
    async beforeContext(id: string, head: number, caller: AbortSignal) {
      caller = AbortSignal.any([signal, caller])
      if (!head) return
      context.invalidatePublication()
      let control: Awaited<ReturnType<typeof context.controlReady>>, old: SessionState | undefined
      const hold: Hold = {
        sessionId: id,
        fromSeq: 1,
        toSeq: head,
        reasonId: `usage:${sha256Hex(jcs([id, 'inspection', head]))}`,
        state: 'planned',
      }
      try {
        control = await context.controlReady()
        old = await control.get<SessionState>(`session/${key(id)}`)
        if (old?.state === 'discarded') {
          context.finishPreparation()
          return
        }
        await control.set(`session/${key(id)}`, {
          ...old,
          revision: old?.revision ?? 0,
          state: 'blocked',
          reason: 'observerProjectionPending',
          released: false,
          head,
          hold: hold.reasonId,
        })
        await retain(control, hold, caller)
      } catch (error) {
        context.failPublication()
        throw error
      }
      context.finishPreparation()
      const { index } = await ready()
      await index.transaction(() => index.set(`proof/${key(id)}`, null))
      // Resumes the previous scope fold only after this pass's lease re-verifies its source cut.
      const previous = await index.get<UsageScopeState>(`scope/${key(id)}`)
      const { selected, grants, rebuild, state } = await inspectUsageScope(
        options.read,
        id,
        head,
        caller,
        previous,
      )
      await index.transaction(async () => {
        await index.set(`scope/${key(id)}`, state)
        if (rebuild) await index.set(`seed/${key(id)}`, rebuild)
      })
      // Selected only after an earlier out-of-scope inspection (an enrolled live child or fork, a rebuild
      // binding): nothing is folded yet, so fold its prefix now; the coordinator's next page continues in order.
      if (foldsUsagePrefix(old, selected))
        await foldUsagePrefix(options.read, await projector(id), id, head, state.digest, caller)
      await control.set(`session/${key(id)}`, {
        ...old,
        revision: old?.revision ?? 0,
        state: selected ? 'active' : 'outOfScope',
        scope: selected,
        released: false,
        head,
        grants,
        hold: hold.reasonId,
      })
      if (old?.hold && old.hold !== hold.reasonId) {
        const previous = await control.get<Hold>(`hold/${old.hold}`)
        if (previous && previous.state !== 'released') await release(previous, caller)
      }
      if (!selected) await release(hold, caller)
    },
    async consume(batch: ObserverSourceBatch, caller: AbortSignal) {
      caller = AbortSignal.any([signal, caller])
      caller.throwIfAborted()
      const { control } = await ready(),
        state = await control.get<SessionState>(`session/${key(batch.sessionId)}`)
      if (!state?.scope || state.state === 'discarded') return
      try {
        await (await projector(batch.sessionId)).fold(batch.events)
      } catch (error) {
        await control
          .set(`session/${key(batch.sessionId)}`, {
            ...state,
            state: 'blocked',
            reason: usageFailureReason(error),
          })
          .catch(() => undefined)
        throw error
      }
    },
    async afterContext(id: string, head: number, digest: string, caller: AbortSignal) {
      caller = AbortSignal.any([signal, caller])
      const { control, index, store } = await ready(),
        state = await control.get<SessionState>(`session/${key(id)}`)
      if (!state?.scope || state.state === 'discarded') return
      await index.transaction(() =>
        index.set(`proof/${key(id)}`, { generation, throughSeq: head, integrityDigest: digest }),
      )
      const projection = await projector(id),
        progressKey = `materialized/${key(id)}`
      const saved = await index.get<Materialized>(progressKey),
        resumed = saved?.namespace === projection.namespace ? saved : undefined
      // Records sort by source cut, so everything after the cursor is new. Each record's work is
      // idempotent; the cursor advances with its viewer row, after the store and control writes.
      let after = resumed?.after,
        added = 0
      for (;;) {
        caller.throwIfAborted()
        const entry = await projection.nextRecord(after)
        if (!entry) break
        const claimed = await index.get<{ sessionId: string }>(`origin/${entry.record.recordId}`)
        // P-1: a record another session already owns is never re-attributed, stored or listed here.
        if (claimed && claimed.sessionId !== entry.origin.sessionId) {
          await index.transaction(() =>
            index.set(progressKey, { namespace: projection.namespace, after: entry.key, retained: null }),
          )
          after = entry.key
          continue
        }
        await index.transaction(async () => {
          await index.set(`origin/${entry.record.recordId}`, entry.origin)
          await index.set(`turn-origin/${entry.origin.streamId}/${entry.origin.turnStartSeq}`, entry.origin)
        })
        await store.put(entry.record)
        if (!(await control.get(`created/${entry.record.recordId}`)))
          await control.set(`created/${entry.record.recordId}`, { at: new Date().toISOString() })
        const cursor = entry.key,
          viewer = `viewer/${key(id)}/${String(entry.record.sourceCut).padStart(16, '0')}/${entry.record.recordId}`
        await index.transaction(async () => {
          if ((await index.get(viewer)) !== entry.record.recordId) added++
          await index.set(viewer, entry.record.recordId)
          await index.set(progressKey, { namespace: projection.namespace, after: cursor, retained: null })
        })
        after = cursor
      }
      const materialized = after !== undefined
      // Only retention removes canonical records, so the viewer rows are re-read only after it did,
      // or when no earlier complete count exists for this namespace.
      const removed = await store.maintain()
      let retainedRecords = resumed?.retained ?? null
      if (retainedRecords !== null && !removed) retainedRecords += added
      else {
        let viewerCursor: string | undefined
        retainedRecords = 0
        for (;;) {
          const row = await index.next<string>(`viewer/${key(id)}/`, viewerCursor)
          if (!row) break
          viewerCursor = row[0]
          try {
            await store.read(row[1])
            retainedRecords++
          } catch (error) {
            if (!(error instanceof Error) || error.message !== 'usageRecordMissing') throw error
            const hold = await control.get<Hold>(`hold/usage:${sha256Hex(jcs([id, row[1]]))}`)
            if (hold && hold.state !== 'released') await release(hold, caller)
            await index.transaction(() => index.set(row[0], null))
          }
        }
      }
      if (after !== undefined) {
        const progress: Materialized = { namespace: projection.namespace, after, retained: retainedRecords }
        await index.transaction(() => index.set(progressKey, progress))
      }
      if (materialized && !(await projection.hasOpenTurns()) && state.hold) {
        const hold = await control.get<Hold>(`hold/${state.hold}`)
        if (hold && hold.state !== 'released') await release(hold, caller)
      }
      await control.set(`session/${key(id)}`, {
        ...state,
        state: 'active',
        head,
        released: materialized && retainedRecords === 0 && !(await projection.hasOpenTurns()),
      })
    },
  }
}
