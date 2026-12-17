import type { PersistenceMetadataNamespace } from '@agnes/extension-api'

export type ToolIndexRow = { name: string; description: string; schema: string; remoteName?: string }
export type ToolIndexHit = { name: string; score: number }

export interface ToolIndex {
  clear(): void
  upsert(rows: ToolIndexRow[]): void
  /** Removes exactly the named rows, leaving every other row untouched. A name this index does not
   * hold is a no-op, not an error. */
  delete(names: readonly string[]): void
  search(query: string, limit: number): ToolIndexHit[]
  get(name: string): ToolIndexRow | undefined
}

/** What `tool_search`/`tool_describe` actually need -- read-only, no write/ownership authority. A
 * `ToolIndex` satisfies this structurally; so does `McpCatalogHub` (stage 2b, `mcp-server/catalog-hub.ts`),
 * which lets `agnes/mcp-search` depend on the hub alone instead of also reaching for the raw index. */
export type ToolIndexReader = Pick<ToolIndex, 'search' | 'get'>

const HAN = /\p{Script=Han}/u

function singular(word: string): string {
  if (word.length < 4) return word
  if (/[^aeiou]ies$/.test(word)) return `${word.slice(0, -3)}y`
  if (/(?:ches|shes|sses|xes|zzes)$/.test(word)) return word.slice(0, -2)
  return word.endsWith('s') && !/(?:ss|us|is)$/.test(word) ? word.slice(0, -1) : word
}

function words(value: string): string[] {
  const pieces = value
    .normalize('NFKC')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
    .replace(/\p{Script=Han}+/gu, ' $& ')
    .toLowerCase()
    .match(/[\p{L}\p{M}\p{N}]+/gu)
  return pieces ?? []
}

function queryTerms(tokens: readonly string[]): Set<string> {
  const terms = new Set(tokens)
  for (const token of tokens.filter((word) => HAN.test(word))) {
    let previous = ''
    for (const char of token) {
      if (previous) terms.add(previous + char)
      previous = char
    }
  }
  return terms
}

const CHILD_SCHEMAS = ['items', 'prefixItems', 'additionalProperties', 'anyOf', 'oneOf', 'allOf'] as const
const SCHEMA_MAPS = ['$defs', 'definitions', 'patternProperties', 'dependentSchemas'] as const

function parameterText(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(parameterText)
  if (value === null || typeof value !== 'object') return []
  const schema = value as Record<string, unknown>
  const properties = schema.properties
  return [
    ...(typeof schema.description === 'string' ? [schema.description] : []),
    ...(properties && typeof properties === 'object'
      ? Object.entries(properties).flatMap(([key, child]) => [key, ...parameterText(child)])
      : []),
    ...CHILD_SCHEMAS.flatMap((key) => parameterText(schema[key])),
    ...SCHEMA_MAPS.flatMap((key) => {
      const children = schema[key]
      return children && typeof children === 'object' ? Object.values(children).flatMap(parameterText) : []
    }),
  ]
}

function parameterWords(schema: string): string[] {
  try {
    return words(parameterText(JSON.parse(schema)).join(' '))
  } catch {
    return []
  }
}

function matchTerms(tokens: readonly string[]) {
  const inflections = new Set(tokens.map(singular))
  return (term: string, folded: string) => {
    const literal = HAN.test(term)
      ? tokens.some((token) => token.includes(term))
      : tokens.some((token) => token === term || (term.length >= 3 && token.startsWith(term)))
    return literal ? 2 : inflections.has(folded) ? 1 : 0
  }
}

const scoreRows = (rows: ToolIndexRow[], query: string, limit: number): ToolIndexHit[] => {
  const tokens = words(query)
  const terms = [...queryTerms(tokens)].map((term) => [term, singular(term)] as const)
  if (!terms.length || limit <= 0) return []
  const normalized = query.normalize('NFKC').trim()
  const lower = normalized.toLowerCase()
  const rawNames = new Set(lower.match(/[\p{L}\p{N}_-]+/gu))
  const identifier = /^[\p{Script=Latin}\p{N}_-]+$/u.test(normalized) && tokens.length > 1
  const phrase = tokens.map(singular).join(' ')
  // A name match outranks the maximum score available from term matches alone.
  const nameWeight = terms.length * 4.5 + 1
  return rows
    .map((row) => {
      const name = words(row.name)
      const remoteWords = row.remoteName ? words(row.remoteName) : []
      const rawName = row.name.normalize('NFKC').toLowerCase()
      const remote = row.remoteName?.normalize('NFKC').toLowerCase()
      const exactName = rawNames.has(rawName)
      const exactAlias =
        (rawName.startsWith('mcp__') && rawName.slice(5).endsWith(`__${lower}`)) ||
        (remote !== undefined && (remote === lower || rawNames.has(remote)))
      const matchName = matchTerms(remoteWords.length ? [...name, ...remoteWords] : name)
      const matchDescription = matchTerms(words(row.description))
      const matchParameter = matchTerms(parameterWords(row.schema))
      let score = 0
      for (const [term, folded] of terms) {
        const nameMatch = matchName(term, folded)
        const weight =
          (nameMatch === 2 ? 3 : nameMatch) +
          (matchDescription(term, folded) ? 1 : 0) +
          (matchParameter(term, folded) ? 0.5 : 0)
        if (identifier && weight === 0 && !exactName && !exactAlias) return { name: row.name, score: 0 }
        score += weight
      }
      const spelling = name.map(singular).join(' ')
      const remoteSpelling = remoteWords.map(singular).join(' ')
      if (exactName) score += 2 * nameWeight
      else if (
        exactAlias ||
        spelling === phrase ||
        remoteSpelling === phrase ||
        (tokens.length > 1 && (spelling.endsWith(` ${phrase}`) || remoteSpelling.endsWith(` ${phrase}`)))
      )
        score += nameWeight
      return { name: row.name, score }
    })
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .slice(0, limit)
}

export const scoreToolIndexRows = scoreRows

/** Small catalogs use the same portable lexical ranking on every persistence provider. */
export class MetadataToolIndex implements ToolIndex {
  readonly mode = 'portable'
  constructor(private readonly ns: PersistenceMetadataNamespace) {}
  clear(): void {
    this.ns.transaction(() => {
      for (const { key } of this.ns.entries()) this.ns.delete(key)
    })
  }
  upsert(rows: ToolIndexRow[]): void {
    this.ns.transaction(() => {
      for (const row of rows) this.ns.set(row.name, row)
    })
  }
  delete(names: readonly string[]): void {
    this.ns.transaction(() => {
      for (const name of names) this.ns.delete(name)
    })
  }
  get(name: string): ToolIndexRow | undefined {
    return this.ns.get(name) as ToolIndexRow | undefined
  }
  search(query: string, limit: number): ToolIndexHit[] {
    return scoreRows(
      this.ns.entries().map(({ value }) => value as ToolIndexRow),
      query,
      limit,
    )
  }
}
