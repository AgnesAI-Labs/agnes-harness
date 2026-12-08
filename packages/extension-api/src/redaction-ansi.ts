import type { RedactionEdit } from './redact.js'

// biome-ignore lint/suspicious/noControlCharactersInRegex: Remove complete ANSI escape sequences.
export const ANSI_ESCAPE = /\x1b\[[0-?]*[ -/]*[@-~]/g

/** Page indices retain only secret spans. Replay formatting locations for those few endpoints. */
export function ansiPageEdits(original: string, scan: (text: string) => RedactionEdit[]) {
  const matches = original.matchAll(ANSI_ESCAPE)
  let match = matches.next().value
  if (!match) return scan(original)
  let cursor = 0
  const chunks: string[] = []
  let pieces: string[] = []
  while (match) {
    if (cursor < match.index) pieces.push(original.slice(cursor, match.index))
    cursor = match.index + match[0].length
    if (pieces.length >= 4096) {
      chunks.push(pieces.join(''))
      pieces = []
    }
    match = matches.next().value
  }
  chunks.push(pieces.join(''), original.slice(cursor))
  const edits = scan(chunks.join(''))
  const points = edits
    .flatMap((edit) =>
      (['from', 'to', 'matchFrom', 'evidenceFrom', 'evidenceTo'] as const).flatMap((key) => {
        const at = edit[key]
        return at === undefined ? [] : [{ edit, key, at, right: key === 'to' || key === 'evidenceTo' }]
      }),
    )
    .sort((a, b) => a.at - b.at || Number(b.right) - Number(a.right))
  const replay = original.matchAll(ANSI_ESCAPE)
  match = replay.next().value
  let removed = 0
  for (const point of points) {
    while (
      match &&
      (match.index - removed < point.at || (!point.right && match.index - removed === point.at))
    ) {
      removed += match[0].length
      match = replay.next().value
    }
    point.edit[point.key] = point.at + removed
  }
  return edits
}
