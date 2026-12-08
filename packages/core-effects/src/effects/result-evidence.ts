import type { ResultStamp } from '@agnes/core-common/context-pipeline'
import { sha256Hex } from '@agnes/core-common/request/hash'

export type Match = { key: string; block: number; start: number; end: number; json: boolean; multiple?: true }
type Block = { type: string; text?: string }

// JSON.parse validates the grammar. Walk the original spelling so duplicate keys and
// escapes remain visible, and a nested key can never impersonate a declared top-level key.
function jsonMembers(text: string, fields: ReadonlySet<string>, block: number, add: (m: Match) => void) {
  try {
    JSON.parse(text)
  } catch {
    return false
  }
  const tokens = /"(?:\\[\s\S]|[^"\\])*"|[{}[\],:]|[^\s{}[\],:"]+/g
  let depth = 0
  let keyExpected = false
  let member: Match | undefined
  for (const token of text.matchAll(tokens)) {
    const raw = token[0]
    if (depth === 1 && (raw === ',' || raw === '}')) {
      if (member) add(member)
      member = undefined
      keyExpected = raw === ','
    } else if (depth === 1 && keyExpected && raw.startsWith('"')) {
      const key: string = JSON.parse(raw)
      keyExpected = false
      if (fields.has(key)) member = { key, block, start: token.index, end: 0, json: true }
    }
    if (member) member.end = token.index + raw.length
    if (raw === '{' || raw === '[') {
      if (member && depth === 1) member.multiple = true
      if (!depth) keyExpected = raw === '{'
      depth++
    } else if (raw === '}' || raw === ']') depth--
  }
  return true
}

export function declaredEvidence(blocks: readonly Block[], fields: readonly string[] = []) {
  const keys = new Set(fields)
  const longest = fields.reduce((n, key) => Math.max(n, key.length), 0)
  const selected = new Map<string, Match[] | null>()
  const spelling = (m: Match) => blocks[m.block]!.text!.slice(m.start, m.end)
  const add = (match: Match) => {
    const group = selected.get(match.key)
    if (match.multiple || group === null) selected.set(match.key, null)
    else if (!group) selected.set(match.key, [match])
    else if (!match.json && !group[0]!.json && spelling(group[0]!) === spelling(match)) group.push(match)
    else selected.set(match.key, null)
  }
  if (keys.size)
    for (const [block, value] of blocks.entries()) {
      if (value.type !== 'text' || !value.text) continue
      const text = value.text
      if (text.trimStart().startsWith('{') && jsonMembers(text, keys, block, add)) continue
      if (text.trimStart().startsWith('[')) {
        try {
          JSON.parse(text)
          continue
        } catch {
          /* A text header can start with a bracket. */
        }
      }
      let start = 0
      while (start < text.length) {
        const nl = text.indexOf('\n', start)
        const end = nl < 0 ? text.length : nl
        const equal = text.slice(start, Math.min(start + longest + 1, end)).indexOf('=')
        if (equal > 0) {
          const key = text.slice(start, start + equal)
          if (keys.has(key) && start + equal + 1 < end) add({ key, block, start, end, json: false })
        }
        if (nl < 0) break
        start = nl + 1
      }
    }
  return {
    matches: [...selected.values()]
      .flatMap((group) => group ?? [])
      .sort((a, b) => a.block - b.block || a.start - b.start),
    ambiguous: [...selected.values()].some((group) => group === null),
  }
}

export function evidenceSpans(blocks: readonly Block[], fields?: readonly string[]): ResultStamp['evidence'] {
  return locateEvidence(blocks, declaredEvidence(blocks, fields).matches).map(
    ({ block, bytes, spanSha }) => ({ block, bytes, spanSha }),
  )
}

/** Walk disjoint ordered ranges once, carrying the UTF-8 cursor across repeated keys. */
export function locateEvidence(blocks: readonly Block[], matches: readonly Match[]) {
  let priorBlock = -1,
    index = 0,
    offset = 0
  return matches.map((match) => {
    const { block, start, end } = match
    if (block !== priorBlock) {
      priorBlock = block
      index = 0
      offset = 0
    }
    const text = blocks[block]!.text!
    const selected = text.slice(start, end)
    const lo = offset + Buffer.byteLength(text.slice(index, start))
    index = end
    offset = lo + Buffer.byteLength(selected)
    return { ...match, bytes: [lo, offset] as const, spanSha: sha256Hex(selected) }
  })
}
