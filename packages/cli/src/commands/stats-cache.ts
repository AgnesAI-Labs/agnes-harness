import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { inDataDir } from '@agnes/host'
import { UsageError } from '../errors.js'
import type { BootDeps, ParsedArgs } from '../types.js'

function sinceTime(value?: string): string {
  if (value === undefined) return ''
  const date = new Date(value)
  if (
    !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/.test(value) ||
    !Number.isFinite(date.getTime()) ||
    new Date(value.slice(0, 10)).toISOString().slice(0, 10) !== value.slice(0, 10)
  )
    throw new UsageError('--since requires an ISO timestamp with a time zone')
  return date.toISOString()
}

function counts() {
  return {
    requests: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    missingUsage: 0,
    estimated: 0,
    cacheHitRate: 0,
  }
}
type Counts = ReturnType<typeof counts>
function count(n: unknown) {
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0)
    throw new Error('invalid cache token count in sessions.db')
  return n
}
function add(c: Counts, item: Record<string, unknown>) {
  c.requests++
  if (item.creditSource === 'estimated') c.estimated++
  const tokens = item.tokens as Record<string, unknown> | undefined
  if (tokens === undefined || tokens === null || tokens.cacheRead === undefined) c.missingUsage++
  if (tokens !== undefined && tokens !== null) {
    c.inputTokens = count(c.inputTokens + count(tokens.input))
    c.outputTokens = count(c.outputTokens + count(tokens.output))
    c.cacheReadTokens = count(c.cacheReadTokens + count(tokens.cacheRead ?? 0))
    c.cacheWriteTokens = count(c.cacheWriteTokens + count(tokens.cacheWrite ?? 0))
  }
  const size = c.inputTokens + c.cacheReadTokens
  c.cacheHitRate = size ? c.cacheReadTokens / size : 0
}

// Group by sent requests. Prepared headers can be abandoned or reused. A sent
// receipt identifies its header and effect intent in the same session and lane.
// Project only the comparison fields, never tool schemas or conversation text.
const events = `
SELECT e.session_key AS session,e.type,e.seq,
       CASE WHEN e.type='cost/ledger' THEN e.data END AS cost,
       CASE WHEN e.type='request/sent' THEN json_extract(e.data,'$.model.route') END AS route,
       CASE WHEN e.type='request/sent' THEN json_extract(e.data,'$.model.id') END AS model,
       h.seq AS header, json_extract(h.data,'$.prompt_prefix_hash') AS prompt,
       json_extract(h.data,'$.tool_schema_hash') AS tools,
       json_extract(i.data,'$.kind') AS kind,json_extract(i.data,'$.slot') AS slot
FROM events e
LEFT JOIN events h ON e.type='request/sent' AND h.session_key=e.session_key AND h.lane=e.lane
  AND h.seq=json_extract(e.source_event_seqs,'$[0]') AND h.seq<e.seq AND h.type='request/header'
LEFT JOIN events i ON e.type='request/sent' AND i.session_key=e.session_key AND i.lane=e.lane
  AND i.seq=json_extract(e.source_event_seqs,'$[1]') AND i.seq<e.seq AND i.type='effect/intent'
WHERE e.ts>=? AND (e.type='cost/ledger' OR
  (CAST(e.lane AS BLOB)=x'6d61696e' AND (e.type IN ('request/sent','x/core/compaction-end')
  OR (e.type='assistant/message' AND json_extract(e.surface_op,'$.op')='replace'))))
`

type Mutation = { seq: number; sentSeq: number; model: string; promptChanged: boolean; toolsChanged: boolean }
type Prefix = { route: string; model: string; prompt: string; tools: string }
type Row = Prefix & {
  session: string
  seq: number
  type: string
  header: number
  cost: string
  kind: string
  slot: string
}
function report(db: DatabaseSync, session: string | undefined, since: string) {
  const total = counts()
  const byPurpose = new Map<string, Counts>()
  const mutations = { count: 0, promptChanged: 0, toolsChanged: 0, unattributed: 0 }
  const details: Mutation[] = []
  let key: string | undefined
  let previous: Prefix | undefined
  let observed = false
  const sql = events + (session ? ' AND e.session_key=?' : '') + ' ORDER BY e.session_key,e.seq'
  for (const row of db
    .prepare(sql)
    .iterate(since, ...(session ? [session] : [])) as unknown as Iterable<Row>) {
    if (row.type === 'cost/ledger') {
      const item = JSON.parse(row.cost)
      if (item.adjustment) continue
      if (typeof item.purpose !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(item.purpose))
        throw new Error('invalid cache purpose in sessions.db')
      const bucket = byPurpose.get(item.purpose) ?? counts()
      add(bucket, item)
      add(total, item)
      byPurpose.set(item.purpose, bucket)
      observed = true
      continue
    }
    if (key !== row.session || row.type !== 'request/sent') previous = undefined
    key = row.session
    if (row.type !== 'request/sent') continue
    if ((row.kind && row.kind !== 'inference') || (row.slot && row.slot !== 'primary')) continue
    observed = true
    if (
      !row.kind ||
      !row.slot ||
      !row.header ||
      ![row.model, row.route, row.prompt, row.tools].every((s) => typeof s === 'string' && s.length)
    ) {
      mutations.unattributed++
      previous = undefined
      continue
    }
    if (previous && previous.model === row.model && previous.route === row.route) {
      const promptChanged = previous.prompt !== row.prompt,
        toolsChanged = previous.tools !== row.tools
      if (promptChanged || toolsChanged) {
        mutations.count++
        if (promptChanged) mutations.promptChanged++
        if (toolsChanged) mutations.toolsChanged++
        if (session)
          details.push({ seq: row.header, sentSeq: row.seq, model: row.model, promptChanged, toolsChanged })
      }
    }
    previous = row
  }
  if (!observed) return
  return {
    total,
    byPurpose: Object.fromEntries(byPurpose),
    prefixMutations: { ...mutations, ...(session ? { details } : {}) },
  }
}

export function statsCache(p: ParsedArgs, deps: BootDeps): string {
  if (p.positional.length !== 1 || p.key === '')
    throw new UsageError('stats cache [--session <key>] [--since <iso>] [--json]')
  const since = sinceTime(p.since),
    file = inDataDir(deps.home, 'sessions.db')
  const empty = p.json ? '{}' : '0 rows'
  if (!existsSync(file)) return empty
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='events'").get()) return empty
    const result = report(db, p.key, since)
    if (!result) return empty
    if (p.json) return JSON.stringify(result, null, 2)
    const m = result.prefixMutations
    return [
      'purpose\trequests\tinput\tcache read\tcache write\toutput\thit rate\tmissing\testimated',
      ...Object.entries({ ...result.byPurpose, total: result.total }).map(([name, c]) =>
        [
          name,
          c.requests,
          c.inputTokens,
          c.cacheReadTokens,
          c.cacheWriteTokens,
          c.outputTokens,
          (c.cacheHitRate * 100).toFixed(2) + '%',
          c.missingUsage,
          c.estimated,
        ].join('\t'),
      ),
      [
        'prefix changes',
        m.count,
        'prompt',
        m.promptChanged,
        'tools',
        m.toolsChanged,
        'unattributed',
        m.unattributed,
      ].join('\t'),
      ...(m.details ?? []).map((d) =>
        [d.seq, d.model, d.promptChanged ? 'prompt' : '', d.toolsChanged ? 'tools' : '']
          .filter(Boolean)
          .join('\t'),
      ),
    ].join('\n')
  } finally {
    db.close()
  }
}
