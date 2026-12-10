export type CiteParts = { uri: string; seq: number; lineStart?: number; lineEnd?: number }

/**
 * `[kb:<uri>@v<seq>#L<a>-<b>]` for a passage; `[kb:<uri>@v<seq>]` for a whole version or a deletion record.
 * parseCite also reads the single-line form `#L<a>` as `#L<a>-<a>`.
 */
export function formatCite(c: CiteParts): string {
  const lines = c.lineStart === undefined || c.lineEnd === undefined ? '' : `#L${c.lineStart}-${c.lineEnd}`
  return `[kb:${c.uri}@v${c.seq}${lines}]`
}

const BODY = /^(.+)@v([1-9]\d{0,8})(?:#L([1-9]\d{0,8})(?:-([1-9]\d{0,8}))?)?$/su

/**
 * Reads a marker written as `[kb:…]` or `kb:…` (or bare `<uri>@v<seq>…`). The uri runs up to the last `@v`,
 * so a uri may itself contain `@v`.
 */
export function parseCite(text: string): CiteParts | undefined {
  let body = text.trim()
  if (body.startsWith('[')) {
    if (!body.startsWith('[kb:') || !body.endsWith(']')) return undefined
    body = body.slice(4, -1)
  } else if (body.startsWith('kb:')) body = body.slice(3)
  const match = BODY.exec(body)
  if (!match) return undefined
  const [, uri, seq, start, end] = match
  if (!uri) return undefined
  if (start === undefined) return { uri, seq: Number(seq) }
  const lineStart = Number(start)
  const lineEnd = Number(end ?? start)
  if (lineEnd < lineStart) return undefined
  return { uri, seq: Number(seq), lineStart, lineEnd }
}
