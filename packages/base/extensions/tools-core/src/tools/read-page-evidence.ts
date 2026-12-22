import { redactionEdits, redactionFeatures } from '@agnes/extension-api'

export function secretPageEdits(text: string): ReturnType<typeof redactionEdits> {
  const edits = redactionEdits(text, 8192, { secretsOnly: true })
  if (edits.some((edit) => edit.replacement.length > 128))
    throw new RangeError('Redaction span budget exceeded')
  return edits
}

export type PageEvidence = Map<
  number,
  { first: number; last: number; shape: ReturnType<typeof redactionFeatures> }
>
export function sourcePageEvidence(evidence: PageEvidence, start: number, end: number) {
  const groups = new Map<string, ReturnType<typeof redactionFeatures> & { count: number }>()
  for (const span of evidence.values()) {
    if (span.last < start || span.first > end) continue
    const key = JSON.stringify(span.shape)
    const group = groups.get(key)
    if (group) group.count++
    else groups.set(key, { ...span.shape, count: 1 })
  }
  return [...groups.values()]
}

// The page indexes original rows, including wrapped lines. A continuation row can intersect a
// credential whose opener is on a previous page. Render that row in original coordinates.
export function pageRows(text: string, offset?: number, evidence?: PageEvidence) {
  try {
    return { ok: true as const, render: continuationRows(text, offset, evidence) }
  } catch (error) {
    if (!(error instanceof RangeError)) throw error
    return { ok: false as const, message: 'Text exceeds the redaction span budget.' }
  }
}

function continuationRows(text: string, offset = 1, evidence?: PageEvidence) {
  const edits = secretPageEdits(text)
  let index = 0
  let row = 0
  return (line: string, start: number) => {
    row++
    const end = start + line.length
    while (index < edits.length && edits[index]!.to <= start) index++
    if (index === edits.length || edits[index]!.from >= end) return line
    let result = ''
    let cursor = start
    for (let i = index; i < edits.length && edits[i]!.from < end; i++) {
      const edit = edits[i]!
      if (
        (offset <= 1 || (edit.kind === 'assigned' && !edit.credentialField && !edit.evidenceKind)) &&
        (edit.matchFrom ?? edit.from) >= start &&
        edit.to <= end
      )
        continue
      if (evidence) {
        const seen = evidence.get(edit.from)
        if (seen) seen.last = row
        else evidence.set(edit.from, { first: row, last: row, shape: redactionFeatures(text, edit) })
      }
      result += text.slice(cursor, Math.max(cursor, edit.from)) + edit.replacement
      cursor = Math.min(end, edit.to)
    }
    return result + text.slice(cursor, end)
  }
}
