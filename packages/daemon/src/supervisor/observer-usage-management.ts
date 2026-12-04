import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { jcs, sha256Hex } from '@agnes/protocol'
import {
  type Hold,
  type SessionState,
  type UsageContext,
  usageFailureReason,
} from './observer-usage-context.js'
import type { createUsageMaterializer } from './observer-usage-materializer.js'
export function createUsageManagement(
  context: UsageContext,
  materializer: ReturnType<typeof createUsageMaterializer>,
) {
  const { signal, options, key, ready, release, projector, generation, status, mutate, requireRevision } =
    context
  // A home that never recorded (the Observer is off by default) has no local usage files; reads and
  // the off drain leave it that way.
  const recorded = () => existsSync(join(options.home, 'observability', 'usage', 'control'))
  const unrecorded = { revision: 0, state: 'outOfScope' as const }
  return {
    async rebuild(
      input: { sessionId: string; expectedRevision: number },
      write: () => Promise<unknown>,
      caller: AbortSignal,
    ) {
      caller = AbortSignal.any([signal, caller])
      return mutate(async () => {
        caller.throwIfAborted()
        const current = await requireRevision(input.sessionId, input.expectedRevision),
          { control } = await ready()
        caller.throwIfAborted()
        await write()
        await control.set(`session/${key(input.sessionId)}`, {
          revision: current.revision + 1,
          state: 'blocked',
          reason: 'observerRebuildPending',
        })
        let head: number | undefined, cursor: string | undefined
        do {
          const page = await options.read.list(cursor, 64, caller)
          head = page.items.find((row) => row.sessionId === input.sessionId)?.lastSeq
          cursor = page.cursor
        } while (head === undefined && cursor)
        if (head === undefined) throw Error('observerSourceUnsupported')
        await materializer.beforeContext(input.sessionId, head, caller)
        const lease = await options.read.snapshot?.(input.sessionId, head, caller)
        let digest: string
        try {
          for (let from = 1; from <= head; ) {
            const query = {
              fromSeq: from,
              toSeq: head,
              limit: 64,
              maxBytes: 1024 * 1024,
              maxEventBytes: 4 * 1024 * 1024,
            }
            const page = lease
              ? await lease.scan(query, caller)
              : await options.read.scan(input.sessionId, query, caller)
            await materializer.consume(
              {
                sessionId: input.sessionId,
                events: page.events,
                fromSeq: from,
                toSeq: page.nextSeq - 1,
                privacy: { privateRoots: [], memory: false },
              },
              caller,
            )
            from = page.nextSeq
          }
          digest = await (lease
            ? lease.integrityAt(head, caller)
            : options.read.integrityAt(input.sessionId, head, caller))
        } finally {
          await lease?.close()
        }
        await materializer.afterContext(input.sessionId, head, digest, caller)
        return status(input.sessionId)
      })
    },
    async discard(input: { sessionId: string; expectedRevision: number }, caller: AbortSignal) {
      caller = AbortSignal.any([signal, caller])
      return mutate(async () => {
        caller.throwIfAborted()
        // A discarded view serves no OTLP page: refuse while the session's operator export reads it.
        if (options.otlpActive?.(input.sessionId)) throw Error('observerOtlpActive')
        const current = await requireRevision(input.sessionId, input.expectedRevision),
          { control, index, store } = await ready()
        caller.throwIfAborted()
        const previous = await control.get<SessionState>(`session/${key(input.sessionId)}`)
        const discarded: SessionState = {
          ...previous,
          revision: current.revision + 1,
          state: 'discarded',
          reason: 'observerRetentionUnknown',
        }
        await control.set(`session/${key(input.sessionId)}`, discarded)
        let cursor: string | undefined,
          retained = false
        const prefix = `viewer/${key(input.sessionId)}/`
        for (;;) {
          const row = await index.next<string>(prefix, cursor)
          if (!row) break
          cursor = row[0]
          if (await store.discard(row[1])) {
            const reasonId = `usage:${sha256Hex(jcs([input.sessionId, row[1]]))}`,
              hold = await control.get<Hold>(`hold/${reasonId}`)
            if (hold && hold.state !== 'released') await release(hold, caller)
            await index.transaction(() => index.set(row[0], null))
          } else retained = true
        }
        const proof = await index.get<{ throughSeq: number }>(`proof/${key(input.sessionId)}`)
        if (
          !retained &&
          previous?.grants === false &&
          proof &&
          (previous.head ?? Infinity) <= proof.throughSeq
        ) {
          if (previous.hold) {
            const hold = await control.get<Hold>(`hold/${previous.hold}`)
            if (hold && hold.state !== 'released') await release(hold, caller)
          }
          delete discarded.reason
          discarded.released = true
          await control.set(`session/${key(input.sessionId)}`, discarded)
        }
        return status(input.sessionId)
      })
    },
    async canonical(input: { sessionId: string; sourceCut: number; cursor?: string; limit: number }) {
      if (!context.canPublish()) return
      const { index } = await ready(),
        proof = await index.get<{ generation: string; throughSeq: number; integrityDigest: string }>(
          `proof/${key(input.sessionId)}`,
        )
      if (
        !proof ||
        proof.generation !== generation ||
        proof.throughSeq < input.sourceCut ||
        (await status(input.sessionId)).state !== 'active'
      )
        return
      const projection = await projector(input.sessionId),
        page = await projection.changedCalls(input.sourceCut, input.cursor, input.limit)
      if (!page) return
      const toolProof = await projection.toolProof(input.sourceCut)
      return {
        ...page,
        projectionGeneration: generation,
        sourceProof: { throughSeq: proof.throughSeq, integrityDigest: proof.integrityDigest },
        ...(toolProof ? { toolProof } : {}),
      }
    },
    status: async (input: { sessionId: string }) => (recorded() ? status(input.sessionId) : unrecorded),
    async page(input: { sessionId: string; cursor?: string; limit?: number }) {
      if (!recorded()) return { records: [] as string[], status: unrecorded }
      const { index, store } = await ready(),
        prefix = `viewer/${key(input.sessionId)}/`,
        limit = input.limit ?? 100
      if (
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 100 ||
        (input.cursor && !input.cursor.startsWith(prefix))
      )
        throw Error('observerViewerInput')
      const state = await status(input.sessionId),
        records: string[] = []
      if (state.state === 'discarded') return { records, status: state }
      let cursor = input.cursor
      for (let i = 0; i < limit; i++) {
        const item = await index.next<string>(prefix, cursor)
        if (!item) return { records, status: state }
        const bytes = await store.read(item[1]),
          text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
        const prospective = { records: [...records, text], cursor: item[0], status: state }
        if (Buffer.byteLength(JSON.stringify(prospective)) > 1024 * 1024) break
        records.push(text)
        cursor = item[0]
      }
      return { records, ...(cursor ? { cursor } : {}), status: state }
    },
    /**
     * Off: release every session's inspection source hold. Record holds stay under the retention
     * rules. A home that never recorded has no control directory and gets none.
     */
    async releaseInspection(caller: AbortSignal) {
      if (!recorded()) return
      caller = AbortSignal.any([signal, caller])
      const control = await context.controlReady()
      for (let cursor: string | undefined; ; ) {
        const row = await control.next<SessionState>('session/', cursor)
        if (!row) return
        cursor = row[0]
        const hold = row[1]?.hold ? await control.get<Hold>(`hold/${row[1].hold}`) : undefined
        if (hold && hold.state !== 'released') await release(hold, caller)
      }
    },
    async blocked(id: string, error: unknown) {
      const control = await context.controlReady(),
        old = await control.get<SessionState>(`session/${key(id)}`)
      const reason = usageFailureReason(error)
      await control.set(`session/${key(id)}`, {
        ...old,
        revision: old?.revision ?? 0,
        state: 'blocked',
        reason,
      })
    },
  }
}
