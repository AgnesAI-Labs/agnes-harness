import { redactionEditSteps, type redactionFeatures } from '@agnes/extension-api'
import { object } from '../questions.js'

type Edit = Parameters<typeof redactionFeatures>[1]
type ResultText = {
  raw: string
  edits: Edit[]
  source: string
  sourceEdits: Edit[]
  displayOnly: Edit[]
}

function evidenceRank(edit: Edit) {
  const kind = edit.evidenceKind ?? edit.kind
  if (['aws', 'sk', 'github', 'jwt', 'pem', 'vendor'].includes(kind)) return 3
  if (['secret', 'basic', 'bearer'].includes(kind)) return 2
  return Number(edit.credentialField === true)
}

function evidenceRange(edit: Edit) {
  return {
    evidenceKind: edit.evidenceKind ?? edit.kind,
    evidenceFrom: edit.evidenceFrom ?? edit.from,
    evidenceTo: edit.evidenceTo ?? edit.to,
  }
}

// A separator belongs after a range ending at a block edge, and before one starting there.
function displayPoint(boundaries: readonly number[], position: number, right: boolean) {
  let low = 0,
    high = boundaries.length
  while (low < high) {
    const mid = low + Math.floor((high - low) / 2)
    if (boundaries[mid]! < position || (!right && boundaries[mid] === position)) low = mid + 1
    else high = mid
  }
  return position + low
}

/** Scan before adding display separators. Keep the same source-coordinate windows and hash input. */
export function* resultTextSteps(content: unknown): Generator<void, ResultText> {
  const blocks = Array.isArray(content)
    ? content.flatMap((b) => (object(b) && b.type === 'text' && typeof b.text === 'string' ? [b.text] : []))
    : []
  const source = blocks.join('')
  const boundaries: number[] = []
  let offset = 0
  for (const block of blocks.slice(0, -1)) {
    offset += block.length
    boundaries.push(offset)
  }
  const sourceEdits = yield* redactionEditSteps(source, Infinity, boundaries)
  if (blocks.length < 2) return { raw: source, edits: sourceEdits, source, sourceEdits, displayOnly: [] }
  const raw = blocks.join('\n')
  // Preserve detections that rely on the original display's word or line boundaries as well.
  const display = yield* redactionEditSteps(raw)
  if (!sourceEdits.length) return { raw, edits: display, source, sourceEdits, displayOnly: display }
  const edits: Edit[] = []
  const sourceEvidence: Edit[] = []
  const displayOnly: Edit[] = []
  let cursor = 0
  const appendOrdinary = () => {
    const edit = display[cursor++]!
    edits.push(edit)
    displayOnly.push(edit)
  }
  let block = 0
  for (const [i, edit] of sourceEdits.entries()) {
    if (i % 512 === 0) yield
    while (block < boundaries.length && boundaries[block]! <= edit.from) block++
    const first = block
    while (block < boundaries.length && boundaries[block]! < edit.to) block++
    const from = edit.from + first
    const to = edit.to + block
    while (cursor < display.length && display[cursor]!.to <= from) appendOrdinary()
    // A displayed assignment can overlap one or more cross-block tokens. Keep the full union.
    let start = from,
      end = to
    let strongest: Edit | undefined
    while (cursor < display.length && display[cursor]!.from < to) {
      const overlap = display[cursor++]!
      if (evidenceRank(overlap) > evidenceRank(strongest ?? edit)) strongest = overlap
      start = Math.min(start, overlap.from)
      end = Math.max(end, overlap.to)
    }
    if (strongest) displayOnly.push(strongest)
    else sourceEvidence.push(edit)
    const evidence = strongest
      ? evidenceRange(strongest)
      : {
          evidenceKind: edit.evidenceKind ?? edit.kind,
          evidenceFrom:
            edit.evidenceFrom === undefined ? from : displayPoint(boundaries, edit.evidenceFrom, false),
          evidenceTo: edit.evidenceTo === undefined ? to : displayPoint(boundaries, edit.evidenceTo, true),
        }
    const replacement = edit.replacement + '\n'.repeat(block - first)
    const previous = edits.at(-1)
    if (previous && previous.to > start) {
      if (evidenceRank(strongest ?? edit) > evidenceRank(previous)) Object.assign(previous, evidence)
      previous.to = Math.max(previous.to, end)
      previous.replacement += replacement
    } else {
      edits.push({ ...edit, ...evidence, from: start, to: end, replacement })
    }
  }
  while (cursor < display.length) appendOrdinary()
  return { raw, edits, source, sourceEdits: sourceEvidence, displayOnly }
}

/** Projections replay synchronously, while live review drives the same iterator cooperatively. */
export function resultText(content: unknown): ResultText {
  const steps = resultTextSteps(content)
  for (;;) {
    const next = steps.next()
    if (next.done) return next.value
  }
}
