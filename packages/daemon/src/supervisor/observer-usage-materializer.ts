import type { ObserverSourceBatch } from '@agnes/observability/observer'
import { jcs, sha256Hex } from '@agnes/protocol'
import {
  type Hold,
  type SessionState,
  type UsageContext,
  usageFailureReason,
} from './observer-usage-context.js'
import { inspectUsageScope } from './observer-usage-scope.js'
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
      const { selected, grants, rebuild } = await inspectUsageScope(options.read, id, head, caller)
      if (rebuild) await index.transaction(() => index.set(`seed/${key(id)}`, rebuild))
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
      const projection = await projector(id)
      let after: string | undefined,
        materialized = false
      for (;;) {
        caller.throwIfAborted()
        const entry = await projection.nextRecord(after)
        if (!entry) break
        after = entry.key
        materialized = true
        await index.transaction(async () => {
          await index.set(`origin/${entry.record.recordId}`, entry.origin)
          await index.set(`turn-origin/${entry.origin.streamId}/${entry.origin.turnStartSeq}`, entry.origin)
        })
        await store.put(entry.record)
        if (!(await control.get(`created/${entry.record.recordId}`)))
          await control.set(`created/${entry.record.recordId}`, { at: new Date().toISOString() })
        await index.transaction(() =>
          index.set(
            `viewer/${key(id)}/${String(entry.record.sourceCut).padStart(16, '0')}/${entry.record.recordId}`,
            entry.record.recordId,
          ),
        )
      }
      await store.maintain()
      let viewerCursor: string | undefined,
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
