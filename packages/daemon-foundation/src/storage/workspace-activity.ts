import { ensure, type TableHandle } from './table.js'

export type ActivityRow = { key: string; at: string }
export type ActivityQuery = {
  scope: ReadonlySet<string> | undefined
  q: string | undefined
  cwd: string | undefined
  after: ActivityRow | undefined
  limit: number
  live: readonly string[]
}

const activity = "COALESCE(NULLIF(last_active_at, ''), created_at, '')"
const order = `${activity} DESC, session_key ASC`
const supplementary = "('*[' || char(65536) || '-' || char(1114111) || ']*')"
// SQLite compares UTF-8 bytes, whereas JS compares UTF-16 units. Keep exceptions cheap to find.
const exceptional = `(session_key GLOB ${supplementary} OR ${activity} GLOB ${supplementary}
  OR instr(session_key, char(0)) OR instr(${activity}, char(0)) OR instr(cwd, char(0))
  OR typeof(session_key) != 'text' OR typeof(${activity}) != 'text') = 1`

export function ensureActivityIndexes(t: TableHandle): void {
  ensure(t, `CREATE INDEX IF NOT EXISTS workspace_activity ON session_workspaces (${order})`)
  ensure(
    t,
    `CREATE INDEX IF NOT EXISTS workspace_activity_exceptions ON session_workspaces (session_key) WHERE ${exceptional}`,
  )
}

function needsCodeUnits(value: string): boolean {
  return value.includes('\0') || /[\ud800-\udfff]/.test(value)
}

export function durableActivityPage(t: TableHandle, query: ActivityQuery): ActivityRow[] | undefined {
  const { scope, q, cwd, limit, live } = query
  let { after } = query
  if (scope?.size === 0) return []
  const keys = scope && scope.size <= 100 ? [...scope] : undefined
  if (
    [q, cwd, after?.key, after?.at].some((s) => s !== undefined && needsCodeUnits(s)) ||
    live.some(needsCodeUnits) ||
    keys?.some(needsCodeUnits) ||
    t.get(
      `SELECT 1 FROM session_workspaces INDEXED BY workspace_activity_exceptions WHERE ${exceptional} LIMIT 1`,
    )
  )
    return undefined

  const select = `SELECT session_key AS key, ${activity} AS at FROM session_workspaces`
  const filters = `${q ? ' AND instr(session_key, ?) > 0' : ''}${cwd === undefined ? '' : ' AND cwd = ?'}`
  const params = [...(q ? [q] : []), ...(cwd === undefined ? [] : [cwd])]
  if (keys) {
    const rows = t.all<ActivityRow>(
      `${select} WHERE session_key IN (${keys.map(() => '?').join(',')})${filters} ORDER BY ${order}`,
      [...keys, ...params],
    )
    return rows
      .filter(({ key, at }) => !after || at < after.at || (at === after.at && key > after.key))
      .slice(0, limit)
  }

  const read = (where: string, values: string[], sort: string, count: number) =>
    t.all<ActivityRow>(
      `${select} INDEXED BY workspace_activity WHERE ${where}${filters} ORDER BY ${sort} LIMIT ?`,
      [...values, ...params, count],
    )
  const result: ActivityRow[] = []
  let size = limit
  for (;;) {
    // Two seeks avoid rescanning the prefix, even when a long tie spans many pages.
    const rows = after
      ? read(`${activity} = ? AND session_key > ?`, [after.at, after.key], 'session_key', size)
      : read('1', [], order, size)
    if (after && rows.length < size && after.at !== '')
      rows.push(...read(`${activity} < ?`, [after.at], order, size - rows.length))
    for (const row of rows) {
      if (scope && !scope.has(row.key)) continue
      result.push(row)
      if (result.length === limit) return result
    }
    if (rows.length < size) return result
    after = rows.at(-1)
    size = Math.max(128, limit)
  }
}
