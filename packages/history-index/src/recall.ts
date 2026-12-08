import type { DatabaseSync } from 'node:sqlite'
import { buildQuery, fuse, tokenize } from '@agnes/lexical-search'
import { cjkPartial } from './cjk-backfill.js'
import { HistoryIndexError, searchError } from './errors.js'
import type { HistoryItem, HistoryPage, HistoryQuery } from './store.js'
import { HISTORY_FETCH_CAP } from './text.js'

function excerpt(text: string, words: string[]) {
  const lower = text.toLowerCase()
  let at = -1
  for (const term of words) {
    at = lower.indexOf(term)
    if (at >= 0) break
  }
  const start = Math.max(0, at - 50)
  return (start ? '…' : '') + text.slice(start, start + 160) + (text.length > start + 160 ? '…' : '')
}

const singleEnglishWord = /^[a-z]{4,}$/

function englishVariants(term: string): string[] {
  if (!singleEnglishWord.test(term)) return []
  const variants: string[] = []
  if (term.endsWith('ies') && term.length >= 5) variants.push(`${term.slice(0, -3)}y`)
  else if (/(?:sh|ch|x|z|s)es$/u.test(term) && term.length >= 5) variants.push(term.slice(0, -2))
  else if (term.endsWith('s') && !/(?:ss|us|is)$/u.test(term) && term.length >= 5)
    variants.push(term.slice(0, -1))
  else variants.push(`${term}s`)

  if (term.endsWith('ing') && term.length >= 6) {
    const stem = term.slice(0, -3)
    variants.push(stem, `${stem}e`)
    if (/(.)\1$/u.test(stem) && stem.length >= 4) variants.push(stem.slice(0, -1))
  } else if (term.endsWith('ed') && term.length >= 5) {
    const stem = term.slice(0, -2)
    variants.push(stem, term.slice(0, -1))
    if (/(.)\1$/u.test(stem) && stem.length >= 4) variants.push(stem.slice(0, -1))
  } else if (!/(?:s|ed|ing)$/u.test(term)) {
    variants.push(`${term}ed`, `${term}ing`)
  }
  return variants
}

function expandEnglishInflections(match: string): string {
  if (!match) return ''
  const terms = new Set<string>()
  for (const part of match.matchAll(/"((?:[^"]|"")*)"/gu)) {
    const term = part[1]!.replaceAll('""', '"')
    if (term) terms.add(term)
  }
  for (const term of [...terms]) {
    for (const variant of englishVariants(term)) {
      if (terms.size >= 128) break
      terms.add(variant)
    }
    if (terms.size >= 128) break
  }
  return Array.from(terms)
    .slice(0, 128)
    .map((term) => `"${term.replaceAll('"', '""')}"`)
    .join(' OR ')
}

export function recallEvents(
  db: DatabaseSync,
  request: HistoryQuery,
  where: string,
  params: (string | number)[],
  limit: number,
  readGeneration: () => number,
): HistoryPage {
  if (request.cursor) throw new HistoryIndexError('INVALID_CURSOR')
  if (!request.query.trim() || request.query.length > 256) throw new HistoryIndexError('INVALID_QUERY')
  const query = buildQuery(request.query)
  const { words, bigrams, english } = tokenize(request.query)
  const terms = [...words, ...bigrams, ...english]
  type Row = HistoryItem & { id: number; seq: number }
  const columns = 'e.rowid AS id,e.session_id AS sessionId,e.seq,e.ts,e.type,s.title,s.workspace'
  const channel = (table: 'docs_en' | 'docs_cjk', match: string): Row[] => {
    if (!match) return []
    const snippet = table === 'docs_en' ? "snippet(docs_en,0,'[',']','…',12)" : 'e.text'
    const sql = `SELECT ${columns},${snippet} AS snippet
      FROM ${table} JOIN docs e ON e.rowid=${table}.rowid JOIN sessions s ON s.session_id=e.session_id
      WHERE ${table} MATCH ? AND e.seq>=1 AND ${where}
      ORDER BY rank,e.session_id,e.seq LIMIT ?`
    const rows = db.prepare(sql).all(match, ...params, HISTORY_FETCH_CAP + 1) as Row[]
    if (table === 'docs_cjk') {
      for (const row of rows) row.snippet = excerpt(row.snippet, terms)
    }
    return rows
  }
  // Han characters that form no bigram match the raw text. The LIKE group is parenthesised so its ORs
  // cannot bypass the visibility filter, which applies before the limit; newest-indexed rows come first.
  const singles = (chars: string[]): Row[] => {
    if (!chars.length) return []
    const sql = `SELECT ${columns},e.text AS snippet
      FROM docs e JOIN sessions s ON s.session_id=e.session_id
      WHERE (${chars.map(() => 'e.text LIKE ?').join(' OR ')}) AND e.seq>=1 AND ${where}
      ORDER BY e.rowid DESC LIMIT ?`
    const rows = db
      .prepare(sql)
      .all(...chars.map((char) => `%${char}%`), ...params, HISTORY_FETCH_CAP + 1) as Row[]
    for (const row of rows) row.snippet = excerpt(row.snippet, terms)
    return rows
  }
  // Reading the generation first pins a WAL snapshot for every channel and the backfill status.
  db.exec('BEGIN')
  try {
    const generation = readGeneration()
    const ranked = fuse(
      [
        channel('docs_en', query.en),
        // The CJK table holds English glued to Han as its own token, without stemming: inflections reach it.
        channel('docs_cjk', [query.cjk, expandEnglishInflections(query.en)].filter(Boolean).join(' OR ')),
        singles(query.chars),
      ],
      (row) => row.id,
    )
    const page = {
      items: ranked.slice(0, limit).map(({ item: { id: _, ...item } }) => item),
      truncated: ranked.length > limit,
      generation,
      ...(cjkPartial(db) ? { partial: true } : {}),
    }
    db.exec('COMMIT')
    return page
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw searchError(error)
  }
}
