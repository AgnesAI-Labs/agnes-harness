import type { ClaimView, KbHit, KbRead, Origin, Role, SearchResult, Trust } from '@agnes/knowledge-store'

/** `YYYY-MM-DD HH:mm`, UTC. */
const minute = (time: string | number) => new Date(time).toISOString().slice(0, 16).replace('T', ' ')
/** `YYYY-MM-DD`, UTC. */
const day = (time: string | number) => new Date(time).toISOString().slice(0, 10)
const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`

const roleLabel = (role: Role) =>
  role === 'assistant' ? 'assistant (said by the assistant, not given by the user)' : role

type Provenance = {
  origin: Origin
  trust: Trust
  capturedAt: string
  fileChange?: 'modified' | 'missing'
}

/** Where a passage came from; trusted text written by a loading script has no label. */
function originLabel(p: Provenance): string | undefined {
  const untrusted = p.trust === 'untrusted'
  if (p.origin.kind === 'file') {
    const change = p.fileChange && `file ${p.fileChange === 'modified' ? 'changed' : 'missing'} since import`
    return [untrusted && 'untrusted', `file:${p.origin.ref ?? ''}`, `read ${minute(p.capturedAt)}`, change]
      .filter(Boolean)
      .join(' · ')
  }
  if (p.origin.kind === 'web')
    return `${untrusted ? 'untrusted (web)' : 'web'} · ${p.origin.ref ?? ''} · fetched ${minute(p.capturedAt)}`
  return untrusted ? 'untrusted (chat text)' : undefined
}

/** `claim #<id> [marks] <text>`: its state, what it replaced, a conflict and an untrusted anchor. */
function claimLine(c: ClaimView): string {
  const marks: string[] = []
  if (c.status === 'corrected') marks.push(c.replacedBy ? `[corrected → #${c.replacedBy}]` : '[corrected]')
  if (c.status === 'retracted')
    marks.push(
      `[${['retracted', c.changedAt && day(c.changedAt)].filter(Boolean).join(' ')}${c.note ? `: ${c.note}` : ''}]`,
    )
  if (c.reason === 'source_superseded') marks.push('[source superseded]')
  if (c.reason === 'source_deleted') marks.push('[source deleted]')
  if (c.correctedFrom !== undefined) marks.push(`[replaces #${c.correctedFrom}]`)
  if (c.conflict !== undefined) marks.push(`[conflict: ${c.conflict}]`)
  if (c.trust === 'untrusted') marks.push('[untrusted source]')
  return [`claim #${c.id}`, ...marks, c.text].join(' ')
}

/** `newest`, or how many sources in this result took effect later and the latest of their dates. */
function recency(hit: KbHit, hits: readonly KbHit[]): string | undefined {
  if (hit.newest) return 'newest'
  if (hit.newerSources === 0) return undefined
  const later = hits
    .filter((h) => h.kind !== 'deleted' && h.role !== 'assistant' && h.uri !== hit.uri)
    .map((h) => h.effectiveAt)
    .filter((at) => at > hit.effectiveAt)
    .sort()
    .at(-1)
  return `${count(hit.newerSources, 'later source')}${later ? ` (latest ${day(later)})` : ''}`
}

function renderHit(hit: KbHit, hits: readonly KbHit[]): string {
  if (hit.kind === 'deleted' && hit.deleted) {
    const d = hit.deleted
    return `${hit.cite} ${hit.title} · deleted ${day(d.at)} · last content v${d.lastSeq} (effective ${day(d.lastEffectiveAt)}) · not current`
  }
  const later = hit.laterChange && `${hit.laterChange.status} at ${day(hit.laterChange.at)}`
  const meta = [minute(hit.effectiveAt), roleLabel(hit.role), originLabel(hit), later, recency(hit, hits)]
  return [
    `${hit.cite} ${meta.filter(Boolean).join(' · ')}`,
    ...(hit.kind === 'passage' ? [hit.text] : []),
    ...hit.claims.map(claimLine),
  ].join('\n')
}

/** The text of a `knowledge_search` result: a header line, then the hits oldest first. */
export function renderSearch(query: string, result: SearchResult, opts: { asOf?: number }): string {
  const searched = `${count(result.sources, 'source')} searched`
  if (result.hits.length === 0)
    return result.noRecordAtTime && opts.asOf !== undefined
      ? `No record matching "${query}" existed at ${minute(opts.asOf)} (${searched}).`
      : `No passage in the knowledge base matches "${query}" (${searched}).`
  return [
    `Knowledge base results for "${query}", oldest first (${searched}). Answer by the knowledge base rules in your instructions.`,
    '',
    ...result.hits.map((hit) => renderHit(hit, result.hits)),
  ].join('\n')
}

/** The text of a `knowledge_read` result: the version with its status now, its lines by role, its claims. */
export function renderRead(read: KbRead): string {
  const deleted = read.deleted
  if (deleted && read.seq > deleted.lastSeq)
    return `${read.cite} ${read.title}\nDeleted at ${minute(deleted.at)}. The last content is v${deleted.lastSeq}; read it with version ${deleted.lastSeq}.`
  const status =
    read.sourceStatus === 'current'
      ? 'current'
      : deleted
        ? `source deleted at ${day(deleted.at)}`
        : `superseded at ${read.validTo ? day(read.validTo) : '?'}`
  const meta = [minute(read.effectiveAt), `v${read.seq}`, status, originLabel(read)]
  const out = [`${read.cite} ${read.title} · ${meta.filter(Boolean).join(' · ')}`]
  for (const group of read.lines)
    out.push(`L${group.from}-${group.to} · ${roleLabel(group.role)}`, group.text)
  if (read.truncated)
    out.push(`The result stops at 16 KiB; read again from line ${(read.lines.at(-1)?.to ?? 0) + 1} for more.`)
  if (read.quoteFound === true) out.push('The quoted text is in this version.')
  else if (read.quoteFound === false)
    out.push(
      read.lines.length === 0
        ? 'Quote not found: the quoted text is not in this version, so no lines are shown.'
        : 'The quoted text is not in the lines read.',
    )
  out.push(...read.claims.map(claimLine))
  return out.join('\n')
}
