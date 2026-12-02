/**
 * The MCP market: the published `servers.json` catalog.
 *
 * Each entry describes an external MCP server. Because the document comes from an external feed,
 * every field is validated and narrowed to display metadata, transport command/URL, and required
 * credential slots; anything invalid is dropped.
 */

export type McpMarketField = Readonly<{
  name: string
  description?: string
  descriptionZh?: string
  required: boolean
}>

export type McpMarketEntry = Readonly<{
  id: string
  name: string
  description: Readonly<{ en: string; 'zh-CN'?: string }>
  transport:
    | Readonly<{ kind: 'stdio'; executable: string; args: readonly string[] }>
    | Readonly<{ kind: 'http'; url: string }>
  env: readonly McpMarketField[]
  headers: readonly McpMarketField[]
  installationNotes?: Readonly<{ en: string; 'zh-CN'?: string }>
  link?: string
  category?: string
  categoryLabel?: Readonly<{ en?: string; 'zh-CN'?: string }>
  recommendCards?: readonly string[]
  sort?: number
  showInstallLink?: boolean
}>

export type McpMarketSnapshot = Readonly<{
  entries: readonly McpMarketEntry[]
  status: 'ok' | 'empty' | 'failed'
}>

const MAX_ENTRIES = 500
const MAX_TEXT = 2048
const MAX_RECOMMENDED_CARDS = 8
const ENV_NAME = /^[A-Z][A-Z0-9_]{0,63}$/
const SERVER_ID = /^[a-z][a-z0-9._-]{0,127}$/
const CARD_ID = /^[a-z][a-z0-9._-]{0,63}$/
const HEADER_NAME = /^[A-Za-z][A-Za-z0-9-]{0,63}$/
const COMMAND_TOKEN = /(?:[^\s"']|"[^"]*"|'[^']*')+/g

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const text = (value: unknown, max = 240): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value.trim().slice(0, max) : undefined

function webUrl(raw: unknown, server = false): string | undefined {
  if (typeof raw !== 'string') return undefined
  const value = raw.trim()
  if (!/^https?:\/\/[^\s]+$/.test(value) || value.length > MAX_TEXT) return undefined
  const url = URL.parse(value)
  if (!url || url.username || url.password) return undefined
  if (
    server &&
    (url.hash ||
      [...url.searchParams.keys()].some((name) =>
        /(?:token|secret|password|api[_-]?key|credential)/i.test(name),
      ))
  )
    return undefined
  return value
}

function recommendCards(raw: unknown): readonly string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const ids = new Set<string>()
  for (const value of raw) {
    const id = typeof value === 'string' ? value.trim() : ''
    if (CARD_ID.test(id) && ids.size < MAX_RECOMMENDED_CARDS) ids.add(id)
  }
  return ids.size > 0 ? [...ids] : undefined
}

function marketSort(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isInteger(raw) && raw > 0 ? raw : undefined
}

function serverId(raw: unknown): string | undefined {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : undefined
  return value && SERVER_ID.test(value) ? value : undefined
}

function fields(raw: unknown, pattern: RegExp): readonly McpMarketField[] | undefined {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) return undefined
  const slots: McpMarketField[] = []
  const names = new Set<string>()
  for (const value of raw) {
    if (!record(value)) continue
    const name = typeof value.name === 'string' ? value.name.trim() : ''
    if (value.required !== undefined && typeof value.required !== 'boolean') return undefined
    const required = value.required === true
    if (!pattern.test(name)) {
      if (required) return undefined
      continue
    }
    const key = pattern === HEADER_NAME ? name.toLowerCase() : name
    if (names.has(key)) return undefined
    names.add(key)
    const description = text(value.description, 512)
    const descriptionZh = text(value.description_zh, 512)
    slots.push({
      name,
      required,
      ...(description ? { description } : {}),
      ...(descriptionZh ? { descriptionZh } : {}),
    })
  }
  return slots
}

function unquote(token: string): string {
  return token.replace(/"([^"]*)"|'([^']*)'/g, (_, d?: string, s?: string) => d ?? s ?? '')
}

function stdio(command: string): McpMarketEntry['transport'] | undefined {
  const [executable, ...args] = (command.match(COMMAND_TOKEN) ?? []).map(unquote)
  if (!executable || (executable.includes('=') && !executable.startsWith('-'))) return undefined
  return { kind: 'stdio', executable, args }
}

function transportOf(entry: Record<string, unknown>): McpMarketEntry['transport'] | undefined {
  if (typeof entry.url === 'string' && entry.url.trim()) {
    const url = webUrl(entry.url, true)
    return url ? { kind: 'http', url } : undefined
  }
  const command = typeof entry.command === 'string' ? entry.command.trim() : ''
  if (command.length > MAX_TEXT) return undefined
  return command ? stdio(command) : undefined
}

/** Validate and normalize `servers.json` entries; built-ins and malformed items are dropped. */
export function parseMcpMarket(raw: unknown, warn?: (message: string) => void): readonly McpMarketEntry[] {
  if (!Array.isArray(raw)) return []
  if (raw.length > MAX_ENTRIES) warn?.(`MCP market limited to ${MAX_ENTRIES} entries`)
  const seen = new Set<string>()
  const entries: McpMarketEntry[] = []
  for (const value of raw.slice(0, MAX_ENTRIES)) {
    if (!record(value) || value.is_builtin === true) continue
    const id = serverId(value.id)
    const name = text(value.name, 128)
    const description = text(value.description, MAX_TEXT) ?? name
    const transport = transportOf(value)
    if (!id || !name || !description || !transport || seen.has(id)) continue
    const env = fields(value.environmentVariables, ENV_NAME)
    const headers = fields(value.headers, HEADER_NAME)
    if (!env || !headers || (transport.kind === 'http' ? env : headers).some(({ required }) => required)) {
      warn?.(`MCP market entry ${id} has invalid credential slots`)
      continue
    }
    seen.add(id)
    const descriptionZh = text(value.description_zh, MAX_TEXT)
    const category = text(value.category, 64)
    const categoryEn = text(value.category_name, 64)
    const categoryZh = text(value.category_name_zh, 64)
    const cards = recommendCards(value.recommend_cards)
    const sort = marketSort(value.sort)
    const link = webUrl(value.link)
    const notesZh = text(value.installation_notes_zh, MAX_TEXT)
    const notes = text(value.installation_notes, MAX_TEXT) ?? notesZh
    const showInstallLink = value.show_install_link !== false
    entries.push({
      id,
      name,
      description: { en: description, ...(descriptionZh ? { 'zh-CN': descriptionZh } : {}) },
      transport,
      env,
      headers,
      ...(notes ? { installationNotes: { en: notes, ...(notesZh ? { 'zh-CN': notesZh } : {}) } } : {}),
      ...(link ? { link } : {}),
      ...(showInstallLink ? {} : { showInstallLink: false }),
      ...(category ? { category } : {}),
      ...(categoryEn || categoryZh
        ? {
            categoryLabel: {
              ...(categoryEn ? { en: categoryEn } : {}),
              ...(categoryZh ? { 'zh-CN': categoryZh } : {}),
            },
          }
        : {}),
      ...(cards ? { recommendCards: cards } : {}),
      ...(sort === undefined ? {} : { sort }),
    })
  }
  return entries
}

/** Validate a normalized entry received by the browser from the local BFF. */
export function isMcpMarketEntry(value: unknown): value is McpMarketEntry {
  if (!record(value)) return false
  if (typeof value.id !== 'string' || !SERVER_ID.test(value.id)) return false
  if (typeof value.name !== 'string' || !value.name) return false
  if (!record(value.description) || typeof value.description.en !== 'string') return false
  if (!record(value.transport)) return false
  if (value.transport.kind === 'stdio') {
    if (
      typeof value.transport.executable !== 'string' ||
      !Array.isArray(value.transport.args) ||
      !value.transport.args.every((arg) => typeof arg === 'string')
    )
      return false
  } else if (value.transport.kind === 'http') {
    if (typeof value.transport.url !== 'string' || !/^https?:\/\//.test(value.transport.url)) return false
  } else {
    return false
  }
  if (value.link !== undefined && !webUrl(value.link)) return false
  const isField = (item: unknown): boolean =>
    record(item) &&
    typeof item.name === 'string' &&
    item.name.length > 0 &&
    typeof item.required === 'boolean'
  return (
    Array.isArray(value.env) &&
    value.env.every(isField) &&
    Array.isArray(value.headers) &&
    value.headers.every(isField)
  )
}
