import { type ArtifactRef, redactionEdits, redactionFeatures } from '@agnes/extension-api'
import { decodeArtifact, plainPage, sourceLength, utf8Boundary } from './artifact-utf8.js'
import { type PageEvidence, sourcePageEvidence } from './read-page-evidence.js'

type Span = {
  start: number
  end: number
  displayBytes: number
  replacement: string
  shape: ReturnType<typeof redactionFeatures>
  boundaryOnly: boolean
}

// Only the mask locations and non-secret evidence survive the read. Access to the bytes is
// checked by the artifact store on every page, including cache hits.
// At most three complete indices, each with this many fixed-size span/evidence records.
const MAX_SPANS = 8192
const indices = new Map<string, Span[]>()
function spansFor(ref: ArtifactRef, bytes: Uint8Array): Span[] {
  const key = ref.sha256 + '/' + ref.size
  const existing = indices.get(key)
  if (existing) return existing
  const text = decodeArtifact(bytes)
  const spans: Span[] = []
  let char = 0
  let byte = 0
  for (const edit of redactionEdits(text, MAX_SPANS)) {
    if (edit.kind === 'syntax' || edit.from === edit.to) continue
    if (edit.replacement.length > 128) throw new RangeError('Redaction span budget exceeded')
    const start = byte + sourceLength(bytes, byte, text.slice(char, edit.from))
    const value = text.slice(edit.from, edit.to)
    byte = start + sourceLength(bytes, start, value)
    char = edit.to
    spans.push({
      start,
      end: byte,
      displayBytes: Buffer.byteLength(value),
      // A delimiter from an embedded JSON string can share the artifact's backing string.
      replacement: Buffer.from(edit.replacement).toString(),
      shape: redactionFeatures(text, edit),
      boundaryOnly: edit.kind === 'assigned' && !edit.credentialField && !edit.evidenceKind,
    })
  }
  if (indices.size >= 3) indices.delete(indices.keys().next().value!)
  indices.set(key, spans)
  return spans
}

function firstIntersection(spans: Span[], offset: number) {
  let low = 0,
    high = spans.length
  while (low < high) {
    const mid = low + Math.floor((high - low) / 2)
    if (spans[mid]!.end <= offset) low = mid + 1
    else high = mid
  }
  return low
}

export function artifactCursorPage(ref: ArtifactRef, bytes: Uint8Array, offset: number, budget: number) {
  const spans = spansFor(ref, bytes)
  const limit = utf8Boundary(bytes, Math.min(bytes.length, offset + budget))
  const evidence: PageEvidence = new Map()
  const pieces: string[] = []
  let end = offset
  let remaining = budget
  const plain = (to: number) => {
    const part = plainPage(bytes, end, to, remaining)
    pieces.push(part.text)
    remaining -= part.cost
    end = part.end
  }
  for (let i = firstIntersection(spans, offset); i < spans.length; i++) {
    const span = spans[i]!
    if (span.start >= limit) break
    if (end < span.start) plain(span.start)
    if (end < span.start || remaining === 0) break
    const whole = end === span.start && span.end <= limit && span.displayBytes <= remaining
    // A complete initial-page value follows normal read/Judgment handling. Mask every
    // credential cut by either page edge, including the very first cursor's right edge.
    if (whole && (offset === 0 || span.boundaryOnly)) {
      plain(span.end)
      continue
    }
    const marker = Buffer.byteLength(span.replacement) > budget ? '*' : span.replacement
    const cost = Buffer.byteLength(marker)
    if (cost > remaining) break
    pieces.push(marker)
    remaining -= cost
    end = Math.min(limit, span.end)
    evidence.set(span.start, { first: 1, last: 1, shape: span.shape })
  }
  // An unaffordable marker ends the page before its first source byte.
  const next = spans[firstIntersection(spans, end)]
  if (!next || next.start > end) plain(Math.min(limit, next?.start ?? limit))
  if (end === offset && offset < bytes.length)
    throw new Error('Output budget cannot represent one UTF-8 character')
  return { text: pieces.join(''), end, pageEvidence: sourcePageEvidence(evidence, 1, 1) }
}
