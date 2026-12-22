import { createHash } from 'node:crypto'
import { type SessionDeps, verifyIntegrityRows } from '@agnes/core'
import type { ReferenceContext, ReferenceLimits } from '@agnes/extension-api'
import { resolveContextHistoryView } from './context-ref-reader.js'
import { boundReferenceText } from './reference-text.js'

export function referencePrefix(
  deps: Pick<SessionDeps, 'log' | 'lane' | 'resolveAuthSnapshot' | 'historyAuthorizer'>,
  limits: ReferenceLimits,
): ReferenceContext['sessions'] {
  async function visit(accept: (id: string, text: string) => void) {
    const { log, lane } = deps
    const view = await resolveContextHistoryView(deps, '')
    for (let seq = 1; seq <= view.cut; seq++) {
      const physical = view.physicalEvent(seq)
      if (
        !physical ||
        physical.origin.session === log.key ||
        physical.origin.lane !== lane ||
        !view.authorizeMessage(physical.origin)
      )
        continue
      const [row] = await log.storage.scanIntegrity(physical.origin.session, {
        fromSeq: seq,
        toSeq: seq,
        limit: 1,
      })
      if (
        !row?.integrity ||
        row.sessionKey !== physical.origin.session ||
        row.event.seq !== seq ||
        row.event.id !== physical.origin.eventId ||
        (row.event.lane ?? 'main') !== lane ||
        row.integrity.digest !== physical.digest
      )
        throw new Error('Reference history permission unavailable.')
      if (!['user/message', 'assistant/message'].includes(row.event.type)) continue
      verifyIntegrityRows([row], {
        lastSeq: seq - 1,
        headDigest: row.integrity.previousDigest,
        legacyThroughSeq: row.integrity.mode === 'anchor' ? seq - 1 : 0,
      })
      const text = (row.event.data as { content?: { type: string; text?: string }[] }).content
        ?.flatMap((b) => (b.type === 'text' && typeof b.text === 'string' ? [b.text] : []))
        .join('\n')
      if (!text) continue
      accept(row.sessionKey, text)
    }
    if (!(await view.verifyDelivery()) || !view.current())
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
