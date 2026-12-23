import { ensure, type TableHandle } from './table.js'

export type ActivityRow = { key: string; at: string }
export type ActivityQuery = {
  /** Shared database only. Candidates still require ownership validation. */
  principalId?: string
  scope: ReadonlySet<string> | undefined
  q: string | undefined
  cwd: string | undefined
  after: ActivityRow | undefined
  limit: number
  live: readonly string[]
}

const directLimit = 501
const activeOwner = "FROM session_principal_ownership WHERE principal_id = ? AND reservation_state = 'active'"
const activity = "COALESCE(NULLIF(last_active_at, ''), created_at, '')"
const order = `${activity} DESC, session_key ASC`
const supplementary = "('*[' || char(65536) || '-' || char(1114111) || ']*')"
// SQLite compares UTF-8 bytes, whereas JS compares UTF-16 units. Keep exceptions cheap to find.
const unsafeStorage = `instr(session_key, char(0)) OR instr(${activity}, char(0)) OR instr(cwd, char(0))
  OR typeof(session_key) != 'text' OR typeof(${activity}) != 'text'`
const exceptional = `(session_key GLOB ${supplementary} OR ${activity} GLOB ${supplementary}
  OR ${unsafeStorage}) = 1`
const exceptions = `INDEXED BY workspace_activity_exceptions WHERE ${exceptional}`

export function ensureActivityIndexes(t: TableHandle): void {
  ensure(t, `CREATE INDEX IF NOT EXISTS workspace_activity ON session_workspaces (${order})`)
  ensure(
    t,
    `CREATE INDEX IF NOT EXISTS workspace_activity_exceptions ON session_workspaces (session_key) WHERE ${exceptional}`,
  )
}

function unsafeText(value: string): boolean {
  return typeof value !== 'string' || value.includes('\0') || /[\ud800-\udfff]/u.test(value)
}

function compareActivity(a: ActivityRow, b: ActivityRow): number {
  if (a.at !== b.at) return a.at < b.at ? 1 : -1
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0
}

// Among BMP-only strings, the first code unit above a surrogate pair is U+E000.
function bmpBoundary(value: string): string | undefined {
  const start = value.search(/[\ud800-\udbff]/)
  return start < 0 ? undefined : `${value.slice(0, start)}\ue000`
}

export function activeLiveKey(t: TableHandle, principalId: string, key: string): boolean {
  return !!t.get(`SELECT 1 ${activeOwner} AND session_id = ?`, [principalId, key])
}

export function durableActivityPage(t: TableHandle, query: ActivityQuery): ActivityRow[] | undefined {
  const { principalId, scope, q, cwd, limit, live } = query
  if (scope?.size === 0) return []
  const keys = scope && scope.size <= directLimit ? [...scope] : undefined
  if (
    [principalId, q, cwd, query.after?.key, query.after?.at].some((s) => s !== undefined && unsafeText(s)) ||
    live.some(unsafeText) ||
    keys?.some(unsafeText)
  )
    return undefined

  const probe = `SELECT 1 FROM session_workspaces ${exceptions}`
  const hasExceptions = t.get(`${probe} LIMIT 1`)
  if (
    hasExceptions &&
    ((!keys && t.get(`${probe} LIMIT 1 OFFSET ?`, [directLimit])) ||
      t.get(`${probe} AND (${unsafeStorage}) LIMIT 1`))
  )
    return undefined

  const eligible = (row: ActivityRow) =>
    (!scope || scope.has(row.key)) && (!query.after || compareActivity(row, query.after) > 0)
  const select = `SELECT session_key AS key, ${activity} AS at FROM session_workspaces`
  // IS TRUE keeps cwd a filter so SQLite seeks sparse keys instead of scanning the whole directory.
  let filters = `${q ? ' AND instr(session_key, ?) > 0' : ''}${cwd === undefined ? '' : ' AND (cwd = ?) IS TRUE'}`
  const params = [...(q ? [q] : []), ...(cwd === undefined ? [] : [cwd])]
  // Seek by key for at most one page plus lookahead; otherwise walk the activity index.
  const sparse =
    principalId !== undefined &&
    !keys &&
    !t.get(`SELECT 1 ${activeOwner} LIMIT 1 OFFSET ?`, [principalId, directLimit])
  if (principalId !== undefined) {
    filters += sparse
      ? ` AND session_key IN (SELECT session_id ${activeOwner})`
      : ` AND EXISTS (SELECT 1 ${activeOwner} AND session_id = session_workspaces.session_key)`
    params.push(principalId)
  }
  if (keys || sparse) {
    const where = keys ? `session_key IN (${keys.map(() => '?').join(',')})` : '1'
    const sort = hasExceptions ? '' : ` ORDER BY ${order}`
    const rows = t.all<ActivityRow>(
      `${select} WHERE ${where}${filters}${sort}`,
      keys ? [...keys, ...params] : params,
    )
    if (hasExceptions) rows.sort(compareActivity)
    const page: ActivityRow[] = []
    for (const row of rows) {
      if (!eligible(row)) continue
      page.push(row)
      if (page.length === limit) break
    }
    return page
  }

  let extra: ActivityRow[] | undefined
  if (hasExceptions) {
    const rows = t.all<ActivityRow>(`${select} ${exceptions}${filters} LIMIT ?`, [...params, directLimit + 1])
    if (rows.length > directLimit) return undefined
    extra = rows.filter(eligible)
    filters += ` AND rowid NOT IN (SELECT rowid FROM session_workspaces ${exceptions})`
  }
  const read = (where: string, values: string[], sort: string, count: number) =>
    t.all<ActivityRow>(
      `${select} INDEXED BY workspace_activity WHERE ${where}${filters} ORDER BY ${sort} LIMIT ?`,
      [...values, ...params, count],
    )
  const result: ActivityRow[] = []
  let { after } = query
  let size = limit
  for (;;) {
    // Two seeks avoid rescanning the prefix, even when a long tie spans many pages.
    const at = after && bmpBoundary(after.at)
    let rows: ActivityRow[]
    if (!after) rows = read('1', [], order, size)
    else if (at !== undefined) rows = read(`${activity} < ?`, [at], order, size)
    else {
      const key = bmpBoundary(after.key)
      const op = key === undefined ? '>' : '>='
      rows = read(
        `${activity} = ? AND session_key ${op} ?`,
        [after.at, key ?? after.key],
        'session_key',
        size,
      )
      if (rows.length < size && after.at !== '')
        rows.push(...read(`${activity} < ?`, [after.at], order, size - rows.length))
    }
    for (const row of rows) {
      if (scope && !scope.has(row.key)) continue
      result.push(row)
      if (result.length === limit) break
    }
    if (result.length === limit || rows.length < size) break
    after = rows.at(-1)
    size = Math.max(128, limit)
  }
  return extra?.length ? result.concat(extra).sort(compareActivity).slice(0, limit) : result
}
