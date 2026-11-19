import { createHash } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import type { EventEnvelope, ObserverStatus } from '@agnes/protocol'
import { rawObservabilityPreview } from './content.js'
import type { ObserverReadPort, ObserverWriterPort } from './observer-contract.js'
import { type ObserverExportProof, readDetachedObserverPage } from './observer-export-page.js'
import {
  filterObserverEvent,
  type ObserverPrivacy,
  ObserverPrivacyGraph,
  requireObserverPrivacy,
} from './observer-privacy.js'
/**
 * Trusted local provenance only: roots cover the connected privacy family; memory keeps the
 * source flag. Omitted taint means unresolved reconstruction, never a public-content proof.
 * Never forward this context or its roots as plugin binding resources.
 */
export type ObserverSourcePrivacy = ObserverPrivacy & { tainted?: boolean }
export type ObserverSourceBatch = {
  sessionId: string
  fromSeq: number
  toSeq: number
  events: readonly Readonly<EventEnvelope>[]
  privacy: ObserverSourcePrivacy
}
/**
 * Page callbacks may await local non-source I/O only. Source reads and writer operations that
 * reconstruct source must be scheduled outside callback context after its snapshot closes.
 * The executable budget rejects recursive acquisition instead of deadlocking.
 */
export type ObserverExportAcceptance = Readonly<{ acceptedThrough: number }>
export type ObserverCoordinatorOptions = {
  read: ObserverReadPort
  writer?: ObserverWriterPort
  /** Background discovery runs even when the source cut and privacy are unchanged. */
  discover?(sessionId: string, fixedHead: number, signal: AbortSignal): Promise<void>
  /** Trusted owner work before opening a source lease; pins precede fallible staging. */
  beforeContext?(sessionId: string, fixedHead: number, signal: AbortSignal): Promise<void>
  /** Fresh proof publication after the source lease has closed. */
  afterContext?(sessionId: string, fixedHead: number, digest: string, signal: AbortSignal): Promise<void>
  /** Local raw reconstruction, including history/controls. Taint is true when proven, otherwise omitted. */
  onContext?(batch: ObserverSourceBatch, signal: AbortSignal): Promise<void>
  /** Local raw new-cut facts, with explicit taint after complete reconstruction and fresh cut proof. */
  onCommitted(batch: ObserverSourceBatch, signal: AbortSignal): Promise<void>
  /** Trusted bounded metadata staging only; no source, writer or network work under the lease. */
  stageExport?(batch: ObserverSourceBatch, signal: AbortSignal): void
  /** Owning ordered walk over EVERY verified detached page, including filtered-empty pages. */
  onDetachedPage?(
    batch: ObserverSourceBatch,
    signal: AbortSignal,
    proof: ObserverExportProof,
  ): Promise<void | ObserverExportAcceptance>
  /**
   * Whether `onDetachedPage` reads this session's filtered events now. When false the coordinator
   * passes an empty page instead of filtering one nobody reads; nothing awaits between this answer
   * and that call, so it must describe exactly the state the call sees.
   */
  detachedEvents?(sessionId: string): boolean
  /**
   * Whether this session's detached page must be read from source now. False promises that no
   * consumer reads it: `onDetachedPage` accepts it unread, `stageExport` stages nothing and
   * `onCommitted` adds nothing to what `onContext` already received for the same events (every
   * delivered event was inspected first). The coordinator then
   * calls `onDetachedPage` once with an empty page through the inspected head, proved by the
   * digest that pass verified; nothing awaits between this answer and that call.
   */
  detachedRead?(sessionId: string): boolean
  /** Channel1 adapter only: bounded new-cut previews with explicit taint and current admission. */
  onExport?(
    batch: ObserverSourceBatch,
    signal: AbortSignal,
    proof?: ObserverExportProof,
  ): Promise<void | ObserverExportAcceptance>
  authorizeExport?(
    id: string,
    seqs: readonly number[],
    signal: AbortSignal,
    proof?: ObserverExportProof,
  ): Promise<void>
  signal?: AbortSignal
  clock?: () => number
  yield?: () => Promise<void>
  secrets?: readonly string[]
  privacyParents?(
    id: string,
    signal: AbortSignal,
  ): Promise<readonly { key: string; throughSeq: number }[] | null>
  ancestry?(id: string, signal: AbortSignal): Promise<readonly { key: string; throughSeq: number }[]>
}
/** One owner serializes discovery, source pages and redaction. Notifications contain no payloads. */
export function createObserverCoordinator(options: ObserverCoordinatorOptions) {
  const abort = new AbortController(),
    signal = options.signal ? AbortSignal.any([abort.signal, options.signal]) : abort.signal
  const wakes = new Set<string>(),
    states = new Map<
      string,
      {
        head: number
        inspected: number
        delivered: number
        committed: number
        digest?: string
        privacyDigest?: string
      }
    >()
  const views = new Map<string, ObserverPrivacy>()
  const graph = new ObserverPrivacyGraph(),
    yieldWork = options.yield ?? (() => setImmediate(undefined, { signal }))
  let pending: Promise<void> | undefined,
    reconcileNeeded = false
  let status: ObserverStatus = { channel: 'usage', state: 'active', policyRevision: 0 }
  const failure = (error: unknown): ObserverStatus['state'] =>
    error instanceof Error && error.message.includes('eventTooLarge')
      ? 'eventTooLarge'
      : error instanceof Error && error.message.includes('observerSourceUnsupported')
        ? 'observerSourceUnsupported'
        : 'blocked'
  const fail = (error: unknown) => {
    status = { ...status, state: failure(error) }
  }
  // A refused discovery belongs to its own session: one session that cannot be inspected (for example
  // one no live Worker hosts) must not report every other session's source as unavailable.
  const discoveryFailures = new Map<string, ObserverStatus['state']>()
  const now = options.clock ?? (() => performance.now())
  let yieldedAt = now()
  const cooperate = async () => {
    signal.throwIfAborted()
    if (now() - yieldedAt >= 5) {
      await yieldWork()
      yieldedAt = now()
    }
  }

  const privacyDigest = (view: ObserverPrivacy) =>
    createHash('sha256')
      .update(
        JSON.stringify({
          workspace: view.workspace,
          memory: view.memory,
          roots: [...new Set(view.privateRoots)].sort(),
        }),
      )
      .digest('hex')
  const familyPrivacy = (id: string): ObserverPrivacy => {
    const view = views.get(id)
    if (!view) throw Error('observerPrivacyUnavailable')
    const roots = new Set<string>()
    for (const member of graph.connected(id)) {
      const context = views.get(member)
      if (!context) throw Error('observerPrivacyUnavailable')
      for (const root of context.privateRoots) roots.add(root)
    }
    return { ...view, privateRoots: [...roots].sort() }
  }
  async function pages(
    id: string,
    from: number,
    to: number,
    consume: (events: readonly Readonly<EventEnvelope>[], privacy: ObserverPrivacy) => Promise<void>,
    expected?: { seq: number; digest: string },
  ): Promise<string | undefined> {
    if (from > to) return expected?.digest
    const privacy = familyPrivacy(id)
    for (const member of graph.connected(id)) {
      const current = requireObserverPrivacy(await options.read.privacy(member, signal))
      if (privacyDigest(current) !== privacyDigest(views.get(member)!)) throw Error('observerPrivacyChanged')
      await cooperate()
    }
    const lease = await options.read.snapshot?.(id, to, signal)
    const integrityAt = (seq: number) =>
      lease ? lease.integrityAt(seq, signal) : options.read.integrityAt(id, seq, signal)
    try {
      if (expected && (await integrityAt(expected.seq)) !== expected.digest)
        throw Error('observerSourceMismatch')
      if (!lease && !/^[a-f0-9]{64}$/.test(await integrityAt(to))) throw Error('observerIntegrityUnavailable')
      for (let seq = from; seq <= to; ) {
        signal.throwIfAborted()
        const query = {
          fromSeq: seq,
          toSeq: to,
          limit: 64,
          maxBytes: 1024 * 1024,
          maxEventBytes: 4 * 1024 * 1024,
        }
        const page = lease ? await lease.scan(query, signal) : await options.read.scan(id, query, signal)
        if (
          !page.events.length ||
          page.events.length > 64 ||
          page.nextSeq !== seq + page.events.length ||
          page.events.some((event, index) => event.seq !== seq + index) ||
          page.nextSeq > to + 1 ||
          page.sourceBytes > (page.events.length === 1 ? 4 : 1) * 1024 * 1024
        )
          throw Error('observerSourceUnsupported')
        await consume(page.events, privacy)
        seq = page.nextSeq
        await yieldWork()
      }
      const digest = await integrityAt(to)
      if (!/^[a-f0-9]{64}$/.test(digest)) throw Error('observerIntegrityUnavailable')
      return digest
    } finally {
      await lease?.close()
    }
  }
  const accepted = (acceptance: void | ObserverExportAcceptance, from: number, last: number): number => {
    if (
      acceptance !== undefined &&
      (Object.keys(acceptance).join() !== 'acceptedThrough' ||
        !Number.isSafeInteger(acceptance.acceptedThrough) ||
        acceptance.acceptedThrough < from - 1 ||
        acceptance.acceptedThrough > last)
    )
      throw Error('observerExportAcceptanceInvalid')
    return acceptance?.acceptedThrough ?? last
  }
  async function work() {
    status = { ...status, state: 'active' }
    let cursor: string | undefined
    const seenCursors = new Set<string>()
    do {
      signal.throwIfAborted()
      const page = await options.read.list(cursor, 64, signal)
      if (page.items.length > 64 || (page.cursor && seenCursors.has(page.cursor)))
        throw Error('observerSourceUnsupported')
      for (const item of page.items) {
        if (!Number.isSafeInteger(item.lastSeq) || item.lastSeq < 0) throw Error('observerSourceUnsupported')
        const state = states.get(item.sessionId)
        if (state && item.lastSeq < state.head) throw Error('observerSourceRegressed')
        states.set(
          item.sessionId,
          state
            ? { ...state, head: item.lastSeq }
            : { head: item.lastSeq, inspected: 0, delivered: item.lastSeq, committed: item.lastSeq },
        )
      }
      for (const item of page.items) {
        try {
          await options.discover?.(item.sessionId, item.lastSeq, signal)
          discoveryFailures.delete(item.sessionId)
        } catch (error) {
          signal.throwIfAborted()
          if (discoveryFailures.size < 4096 || discoveryFailures.has(item.sessionId))
            discoveryFailures.set(item.sessionId, failure(error))
          else fail(error) // Past the bound, fall back to the conservative channel-wide state.
        }
        await cooperate()
      }
      cursor = page.cursor
      if (cursor) seenCursors.add(cursor)
      await yieldWork()
    } while (cursor)
    if (wakes.size || reconcileNeeded) {
      wakes.clear()
      reconcileNeeded = false
    }
    // Complete local privacy reconstruction before any session can release a page. This also
    // handles reordered child notifications and a parent whose key sorts after its child.
    const blocked = new Set<string>()
    views.clear()
    for (const [id] of states) {
      try {
        for (const ancestor of (await options.ancestry?.(id, signal)) ?? []) graph.link(id, ancestor.key)
        if (options.privacyParents) {
          const parents = await options.privacyParents(id, signal)
          if (parents === null) graph.mark(id) // Unknown custom ownership can only release structure.
          for (const parent of parents ?? []) {
            graph.link(id, parent.key)
            if (!states.has(parent.key) || states.get(parent.key)!.head < parent.throughSeq)
              throw Error('observerPrivacyCutChanged')
          }
        }
        const view = requireObserverPrivacy(await options.read.privacy(id, signal))
        views.set(id, view)
        if (view.memory) graph.mark(id)
      } catch (error) {
        signal.throwIfAborted()
        fail(error)
        blocked.add(id)
      }
      await cooperate()
    }
    // A newly discovered family root requires historical reinspection, retaining the previous
    // digest check. Source-derived links may enlarge the family once the first pass is verified.
    let repeat: boolean
    do {
      repeat = false
      for (const [id, state] of states) {
        if (blocked.has(id)) continue
        try {
          const contextDigest = privacyDigest(familyPrivacy(id))
          if (state.inspected === state.head && state.privacyDigest === contextDigest) continue
          const from = state.privacyDigest === contextDigest ? state.inspected + 1 : 1
          await options.beforeContext?.(id, state.head, signal)
          const digest = await pages(
            id,
            from,
            state.head,
            async (events, privacy) => {
              for (const event of events) {
                graph.inspect(id, event, privacy, options.secrets ?? [])
                await cooperate()
              }
              await options.onContext?.(
                {
                  sessionId: id,
                  fromSeq: events[0]!.seq,
                  toSeq: events.at(-1)!.seq,
                  events,
                  privacy: { ...privacy, ...(graph.has(id) ? { tainted: true } : {}) },
                },
                signal,
              )
            },
            state.digest ? { seq: state.inspected, digest: state.digest } : undefined,
          )
          if (digest) {
            await options.afterContext?.(id, state.head, digest, signal)
            state.digest = digest
          }
          state.inspected = state.head
          state.privacyDigest = contextDigest
        } catch (error) {
          signal.throwIfAborted()
          fail(error)
          blocked.add(id)
        }
      }
      for (const [id, state] of states) {
        if (blocked.has(id)) continue
        try {
          if (state.privacyDigest !== privacyDigest(familyPrivacy(id))) repeat = true
        } catch (error) {
          fail(error)
          blocked.add(id)
        }
      }
    } while (repeat)
    // Unknown ancestry/privacy can affect another session: fail closed for this reconciliation.
    const withheld = new Set([...blocked].flatMap((id) => [...graph.connected(id)]))
    for (const [id, state] of states) {
      if (withheld.has(id)) continue
      try {
        for (let from = state.delivered + 1; from <= state.head; ) {
          const privacy = familyPrivacy(id)
          for (const member of graph.connected(id)) {
            const current = requireObserverPrivacy(await options.read.privacy(member, signal))
            if (privacyDigest(current) !== privacyDigest(views.get(member)!))
              throw Error('observerPrivacyChanged')
          }
          if (
            options.onDetachedPage &&
            options.detachedRead &&
            state.digest &&
            state.inspected === state.head &&
            !options.detachedRead(id)
          ) {
            const acceptance = await options.onDetachedPage(
              {
                sessionId: id,
                fromSeq: from,
                toSeq: state.head,
                events: [],
                privacy: { ...privacy, tainted: graph.has(id) },
              },
              signal,
              { throughSeq: state.head, integrityDigest: state.digest },
            )
            state.committed = Math.max(state.committed, state.head)
            state.delivered = accepted(acceptance, from, state.head)
            if (state.delivered < state.head) break
            from = state.head + 1
            await yieldWork()
            continue
          }
          const detached = await readDetachedObserverPage({
            read: options.read,
            id,
            from,
            through: state.head,
            signal,
            ...(state.digest ? { expected: { seq: state.inspected, digest: state.digest } } : {}),
            local: async (events) => {
              options.stageExport?.(
                {
                  sessionId: id,
                  fromSeq: events[0]!.seq,
                  toSeq: events.at(-1)!.seq,
                  events,
                  privacy: { ...privacy, tainted: graph.has(id) },
                },
                signal,
              )
              const fresh = events.filter((event) => event.seq > state.committed)
              if (fresh.length) {
                await options.onCommitted(
                  {
                    sessionId: id,
                    fromSeq: fresh[0]!.seq,
                    toSeq: fresh.at(-1)!.seq,
                    events: fresh,
                    privacy: { ...privacy, tainted: graph.has(id) },
                  },
                  signal,
                )
                state.committed = fresh.at(-1)!.seq
              }
            },
          })
          signal.throwIfAborted()
          for (const member of graph.connected(id)) {
            const current = requireObserverPrivacy(await options.read.privacy(member, signal))
            if (privacyDigest(current) !== privacyDigest(views.get(member)!))
              throw Error('observerPrivacyChanged')
          }
          const filtered: Readonly<EventEnvelope>[] = []
          const read = options.onDetachedPage
            ? (options.detachedEvents?.(id) ?? true)
            : !!(options.authorizeExport && options.onExport)
          for (const event of read ? detached.events : []) {
            const safe = filterObserverEvent(
              rawObservabilityPreview(event),
              privacy,
              graph.has(id),
              options.secrets,
            )
            if (safe) filtered.push(safe.event)
            await cooperate()
          }
          let acceptance: void | ObserverExportAcceptance
          acceptance = undefined
          if (options.onDetachedPage) {
            acceptance = await options.onDetachedPage(
              {
                sessionId: id,
                fromSeq: detached.events[0]!.seq,
                toSeq: detached.events.at(-1)!.seq,
                events: filtered,
                privacy: { ...privacy, tainted: graph.has(id) },
              },
              signal,
              detached.proof,
            )
          }
          if (!options.onDetachedPage && filtered.length && options.authorizeExport && options.onExport) {
            try {
              await options.authorizeExport(
                id,
                filtered.map((event) => event.seq),
                signal,
                detached.proof,
              )
              signal.throwIfAborted()
              acceptance = await options.onExport(
                {
                  sessionId: id,
                  fromSeq: detached.events[0]!.seq,
                  toSeq: detached.events.at(-1)!.seq,
                  events: filtered,
                  privacy: { ...privacy, tainted: graph.has(id) },
                },
                signal,
                detached.proof,
              )
            } catch {
              signal.throwIfAborted()
            }
          }
          const last = detached.events.at(-1)!.seq
          state.delivered = accepted(acceptance, from, last)
          if (state.delivered < last) break
          from = detached.nextSeq
          await yieldWork()
        }
      } catch (error) {
        signal.throwIfAborted()
        fail(error)
      }
    }
  }
  return {
    notify(id: string): void {
      if (!signal.aborted) {
        if (wakes.size < 1024) wakes.add(id)
        else reconcileNeeded = true
      }
    },
    tick(): Promise<void> {
      if (signal.aborted) return Promise.resolve()
      if (!pending)
        pending = work()
          .catch((error) => {
            if (!signal.aborted) fail(error)
          })
          .finally(() => {
            pending = undefined
          })
      return pending
    },
    health(): ObserverStatus {
      return { ...status, ...(signal.aborted ? { state: 'disabled' as const } : {}) }
    },
    /** The state of one session's last refused discovery, or undefined when its last one succeeded. */
    discoveryState(id: string): ObserverStatus['state'] | undefined {
      return discoveryFailures.get(id)
    },
    /** Whether the channel, or this session's last discovery, reports the source unsupported. */
    sourceUnsupported(id: string): boolean {
      return (
        !signal.aborted &&
        (status.state === 'observerSourceUnsupported' ||
          discoveryFailures.get(id) === 'observerSourceUnsupported')
      )
    },
    async dispose(): Promise<void> {
      abort.abort()
      wakes.clear()
      await pending
    },
  }
}
