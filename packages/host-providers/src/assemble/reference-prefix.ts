import { createHash } from 'node:crypto'
import { type SessionDeps, scanPages } from '@agnes/core'
import type { ReferenceContext, ReferenceLimits } from '@agnes/extension-api'
import { boundReferenceText } from './reference-text.js'

export function referencePrefix(deps: SessionDeps, limits: ReferenceLimits): ReferenceContext['sessions'] {
  async function visit(accept: (id: string, text: string) => void) {
    const { log, lane, historyAuthorizer, resolveAuthSnapshot } = deps
    const identity = log.contextIdentity
    if (!identity || !historyAuthorizer || !resolveAuthSnapshot)
      throw new Error('Reference history permission unavailable.')
    const session = log.key,
      cut = log.lastSeq
    const snap = await resolveAuthSnapshot({
      session,
      cut,
      incarnation: identity.incarnation,
      lane,
      purpose: 'search',
    })
    await log.fullVerified()
    const used = new Map<
      string,
      { origin: { session: string; incarnation: string; lane: string }; requiredSeq: number }
    >()
    let origin: { session: string; incarnation: string; lane: string } | undefined
    for await (const page of scanPages((q) => log.scan(q), { toSeq: cut })) {
      for (const event of page) {
        if (event.type === 'session/start')
          origin = { session: (event.data as { key: string }).key, incarnation: event.id, lane }
        if (
          !origin ||
          origin.session === session ||
          (event.lane ?? 'main') !== lane ||
          !['user/message', 'assistant/message'].includes(event.type)
        )
          continue
        const dep = { origin, requiredSeq: event.seq }
        if (!historyAuthorizer.authorize(snap.ctx, [dep], snap.snapshot).allow || !snap.current()) continue
        const text = (event.data as { content?: { type: string; text?: string }[] }).content
          ?.flatMap((b) => (b.type === 'text' && typeof b.text === 'string' ? [b.text] : []))
          .join('\n')
        if (!text) continue
        accept(origin.session, text)
        used.set(origin.session, dep)
      }
    }
    if (
      snap.refresh?.() === false ||
      !snap.current() ||
      !historyAuthorizer.authorize(snap.ctx, [...used.values()], snap.snapshot).allow
    )
      throw new Error('Reference history permission unavailable.')
  }
  return {
    async search(query) {
      const needle = query.trim().toLowerCase()
      const matches = new Set<string>()
      await visit((id, text) => {
        if (id.toLowerCase().includes(needle) || text.toLowerCase().includes(needle)) matches.add(id)
      })
      const found = [...matches]
      return {
        items: found.slice(0, 20).map((id) => ({ source: 'session', id, label: id, description: '' })),
        truncated: found.length > 20,
      }
    },
    async read(id) {
      const hash = createHash('sha256')
      const chunks: Buffer[] = []
      let bytes = 0
      let found = false
      let truncated = false
      await visit((source, text) => {
        if (source !== id) return
        const chunk = Buffer.from(found ? '\n' + text : text)
        found = true
        hash.update(chunk)
        const remaining = limits.maxSourceBytes - bytes
        if (chunk.length > remaining) truncated = true
        if (remaining <= 0) return
        let end = Math.min(chunk.length, remaining)
        while (end < chunk.length && end > 0 && (chunk[end]! & 0xc0) === 0x80) end--
        chunks.push(Buffer.from(chunk.subarray(0, end)))
        bytes += truncated ? remaining : end
      })
      if (!found) throw new Error('Reference history permission unavailable.')
      const bounded = boundReferenceText(Buffer.concat(chunks).toString(), limits)
      return {
        label: id,
        text: bounded.text,
        truncated: truncated || bounded.truncated,
        hash: hash.digest('hex'),
      }
    },
  }
}
