/**
 * Archives conversations that ended more than two weeks ago so the working tables stay small. A conversation is a thread
 * together with the triggers that reached it and the decisions made on it; it moves to the `*_archive` tables as a whole, or
 * not at all.
 */
import type { Thread, Ticket } from '../core/index.js'
import type { Receipt, Store } from './store.js'

/** How long a conversation stays after its last activity or the end of its last ticket; the polling horizon of subscribed threads. */
export const ARCHIVE_AFTER_MS = 14 * 24 * 3600_000
/** References longer than this are text, not identifiers. */
const ID_LENGTH = 256

const text = (value: unknown): string => (typeof value === 'string' ? value : '')

/** Collects the identifier-like strings found anywhere in a JSON value. */
function collect(value: unknown, into: Set<string>): void {
  if (typeof value === 'string') {
    if (value && value.length <= ID_LENGTH) into.add(value)
  } else if (Array.isArray(value)) {
    for (const item of value) collect(item, into)
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) collect(item, into)
  }
}

/** Identifiers that active work still refers to: open or delivering tickets, pending messages, and queued effects. */
function referenced(store: Store): { names: Set<string>; activeTickets: Set<string> } {
  const names = new Set<string>()
  const activeTickets = new Set<string>()
  const tickets = store.db
    .prepare(
      'SELECT id, value FROM ticket WHERE open = 1 UNION ALL SELECT id, value FROM ticket WHERE active = 1 AND open IS NULL',
    )
    .iterate()
  for (const row of tickets) {
    activeTickets.add(String(row.id))
    collect(JSON.parse(String(row.value)), names)
  }
  for (const row of store.db
    .prepare("SELECT value FROM outbox WHERE value ->> '$.status' = 'pending'")
    .iterate()) {
    const receipt = JSON.parse(String(row.value)) as Receipt
    collect(receipt, names)
    names.add(`${receipt.channel.source}:${receipt.channel.thread}`)
  }
  for (const row of store.db.prepare('SELECT key, value FROM effect').iterate()) {
    names.add(String(row.key))
    collect(JSON.parse(String(row.value)), names)
  }
  return { names, activeTickets }
}

/** Scan threads one at a time: even a recent thread can queue an old trigger or contain invalid data. */
function threadCandidates(store: Store, cutoff: string, names: Set<string>, activeTickets: Set<string>) {
  const candidates: string[] = []
  const queued = new Set<string>()
  const subscriptions = new Map<string, boolean>()
  const ticket = store.db.prepare('SELECT value FROM ticket WHERE id = ?')
  for (const row of store.db.prepare('SELECT key, value FROM thread').iterate()) {
    const thread = JSON.parse(String(row.value)) as Thread
    for (const id of thread.pending) if (typeof id === 'string') queued.add(id)
    for (const id of thread.evaluating?.triggerIds ?? []) if (typeof id === 'string') queued.add(id)
    let pinned = thread.pending.length > 0 || !!thread.evaluating || names.has(thread.key)
    for (const id of thread.subscriptions) {
      if (activeTickets.has(id)) {
        pinned = true
        continue
      }
      let held = subscriptions.get(id)
      if (held === undefined) {
        const saved = ticket.get(id)
        const ended = saved && (JSON.parse(String(saved.value)) as Ticket | null)?.ended
        held = text(ended?.at) >= cutoff
        subscriptions.set(id, held)
      }
      if (held) pinned = true
    }
    if (!pinned && text(thread.lastAt ?? thread.createdAt) < cutoff) candidates.push(String(row.key))
  }
  return { candidates, queued }
}

type TriggerLink = [thread: string, trigger: string]

/** SQL can handle string arrays directly. Retain the old iteration and coercion rules for other stored representations. */
function unusualDecisionLinks({ db }: Store): TriggerLink[] {
  const links: TriggerLink[] = []
  for (const row of db
    .prepare(`SELECT thread, value -> '$.triggerIds' AS ids FROM decision
      WHERE json_type(value, '$.triggerIds') <> 'array'
      OR EXISTS (SELECT 1 FROM json_each(decision.value, '$.triggerIds') WHERE type <> 'text')`)
    .iterate()) {
    for (const id of JSON.parse(String(row.ids ?? '[]')) as string[])
      links.push([String(row.thread), `${id}`])
  }
  return links
}

/** Each recursive step is an indexed lookup. UNION visits a node once even with cycles or many starting points. */
const expand = (from: string): string => `
  UNION SELECT link.target FROM ${from}
    CROSS JOIN retention_edge AS link ON substr(${from}.node, 1, 2) = 't:' AND link.source = ${from}.node
  UNION SELECT link.source FROM ${from}
    CROSS JOIN retention_edge AS link ON substr(${from}.node, 1, 2) = 'g:' AND link.target = ${from}.node
`

function selectUnprotected(store: Store, sparse: boolean, unusual: TriggerLink[]): void {
  const { db } = store
  // Each decision is attached to its thread, even if the thread row is absent. Use that vertex for the
  // decision's links and pins. A trigger that a decision names and that already reaches this thread adds no edge.
  db.exec(`
    CREATE TEMP TABLE retention_edge (source TEXT, target TEXT, PRIMARY KEY (source, target)) WITHOUT ROWID;
    INSERT INTO retention_edge SELECT 't:' || thread, 'g:' || id FROM trigger_thread;
    INSERT OR IGNORE INTO retention_edge
      SELECT 't:' || decision.thread, 'g:' || j.value
      FROM decision, json_each(decision.value, '$.triggerIds') AS j
      WHERE typeof(j.key) = 'integer' AND j.type = 'text';
  `)
  const insert = db.prepare('INSERT OR IGNORE INTO retention_edge VALUES (?, ?)')
  for (const [thread, trigger] of unusual) insert.run(`t:${thread}`, `g:${trigger}`)
  db.exec('CREATE INDEX temp.retention_edge_target ON retention_edge (target)')

  // Absent threads/triggers still join records but cannot pin them. For a sparse pass, start with the candidate
  // neighborhood to avoid walking unrelated recent groups. When most records are candidates, walk from the pins.
  const pinnedThread = "NOT EXISTS (SELECT 1 FROM retention_seed WHERE kind = 't' AND id = thread.key)"
  const pinnedTrigger = "NOT EXISTS (SELECT 1 FROM retention_seed WHERE kind = 'g' AND id = trigger.id)"
  const pinnedDecision = "NOT EXISTS (SELECT 1 FROM retention_seed WHERE kind = 'd' AND id = decision.id)"
  const connected = sparse
    ? `connected(node) AS (SELECT node FROM retention_seed ${expand('connected')}),`
    : ''
  const nodeId = 'CAST(substr(CAST(node AS BLOB), 3) AS TEXT)'
  const pinned = sparse
    ? `SELECT node FROM connected
       WHERE CASE substr(node, 1, 2)
         WHEN 'g:' THEN EXISTS (SELECT 1 FROM trigger WHERE id = ${nodeId} AND ${pinnedTrigger})
         WHEN 't:' THEN EXISTS (SELECT 1 FROM thread WHERE key = ${nodeId} AND ${pinnedThread})
                     OR EXISTS (SELECT 1 FROM decision WHERE thread = ${nodeId} AND ${pinnedDecision})
       END`
    : `SELECT 't:' || key FROM thread WHERE ${pinnedThread}
       UNION ALL SELECT 'g:' || id FROM trigger WHERE ${pinnedTrigger}
       UNION ALL SELECT 't:' || thread FROM decision WHERE ${pinnedDecision}`
  db.exec(`
    CREATE TEMP TABLE retention_move (kind TEXT, id TEXT, PRIMARY KEY (kind, id)) WITHOUT ROWID;
    WITH RECURSIVE ${connected} protected(node) AS (${pinned} ${expand('protected')})
    INSERT INTO retention_move SELECT kind, id FROM retention_seed WHERE node NOT IN (SELECT node FROM protected);
    DROP TABLE retention_edge;
  `)
}

type Selection = 'retention_seed' | 'retention_move'

/** All temporary state is owned by the enclosing savepoint, including cleanup after a failed move. */
function selectCandidates(store: Store, cutoff: string): Selection | undefined {
  const { db } = store
  const { names, activeTickets } = referenced(store)
  const { candidates, queued } = threadCandidates(store, cutoff, names, activeTickets)

  // Validate decision links even when nothing can move. SQLite's JSON operators will also reject malformed JSON here.
  const unusual = unusualDecisionLinks(store)
  const oldTrigger = db.prepare('SELECT 1 FROM trigger WHERE at < ? LIMIT 1').get(cutoff)
  // SQLite sorts numeric JSON values before the text cutoff, just as the empty fallback does for a missing date.
  const decisionAge = "coalesce(value ->> '$.at', '')"
  if (
    !candidates.length &&
    !oldTrigger &&
    !db.prepare(`SELECT 1 FROM decision WHERE (${decisionAge}) < ? LIMIT 1`).get(cutoff)
  )
    return

  db.exec(`
      CREATE TEMP TABLE retention_seed (kind TEXT, id TEXT, node TEXT NOT NULL, PRIMARY KEY (kind, id)) WITHOUT ROWID;
      CREATE TEMP TABLE retention_name (id TEXT PRIMARY KEY) WITHOUT ROWID;
      CREATE TEMP TABLE retention_queued (id TEXT PRIMARY KEY) WITHOUT ROWID;
    `)
  db.prepare("INSERT INTO retention_seed SELECT 't', value, 't:' || value FROM json_each(?)").run(
    JSON.stringify(candidates),
  )
  db.prepare('INSERT OR IGNORE INTO retention_name SELECT value FROM json_each(?)').run(
    JSON.stringify([...names]),
  )
  db.prepare('INSERT OR IGNORE INTO retention_queued SELECT value FROM json_each(?)').run(
    JSON.stringify([...queued]),
  )
  db.prepare(`
      INSERT INTO retention_seed
        SELECT 'g', id, 'g:' || id FROM trigger WHERE at < ? AND id NOT IN retention_name AND id NOT IN retention_queued
    `).run(cutoff)
  db.prepare(`
      INSERT INTO retention_seed
        SELECT 'd', id, 't:' || thread FROM decision WHERE (${decisionAge}) < ? AND id NOT IN retention_name
    `).run(cutoff)
  db.exec('DROP TABLE retention_name; DROP TABLE retention_queued;')

  const counts = db
    .prepare(`
      SELECT (SELECT count(*) FROM retention_seed) AS seeds,
        (SELECT count(*) FROM thread) + (SELECT count(*) FROM trigger) + (SELECT count(*) FROM decision) AS total
    `)
    .get()
  const seeds = Number(counts?.seeds)
  const total = Number(counts?.total)
  if (seeds === total && seeds > 0) return 'retention_seed'
  if (seeds > 0) selectUnprotected(store, seeds < total / 2, unusual)
  db.exec('DROP TABLE retention_seed')
  if (seeds > 0) return 'retention_move'
}

/**
 * Moves expired conversations as a unit. Recent records and active work protect their entire component, even through
 * shared triggers, decisions, or references to records that are absent from the working tables.
 */
export function archiveExpired(store: Store, now: number): { archived: number } {
  const cutoff = new Date(now - ARCHIVE_AFTER_MS).toISOString()
  const archivedAt = new Date(now).toISOString()
  const { db } = store
  return store.atomic(() => {
    const selection = selectCandidates(store, cutoff)
    // Delay any write to the main database until selection is complete.
    db.exec(`
      CREATE TABLE IF NOT EXISTS thread_archive (key TEXT PRIMARY KEY, value TEXT NOT NULL, archived_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS trigger_archive (id TEXT PRIMARY KEY, value TEXT NOT NULL, disposition TEXT, archived_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS decision_archive (id TEXT PRIMARY KEY, thread TEXT NOT NULL, value TEXT NOT NULL, archived_at TEXT NOT NULL);
    `)
    if (!selection) return { archived: 0 }
    const archived = db.prepare(`SELECT 1 FROM ${selection} LIMIT 1`).get()
      ? moveCandidates(store, selection, archivedAt)
      : 0
    db.exec(`DROP TABLE ${selection}`)
    return { archived }
  })
}

function moveCandidates({ db }: Store, selection: Selection, archivedAt: string): number {
  const threads = `SELECT id FROM ${selection} WHERE kind = 't'`
  const triggers = `SELECT id FROM ${selection} WHERE kind = 'g'`
  const decisions = `SELECT id FROM ${selection} WHERE kind = 'd'`
  db.prepare(`INSERT OR REPLACE INTO thread_archive
    SELECT key, value, ? FROM thread WHERE key IN (${threads})`).run(archivedAt)
  const movedThreads = db.prepare(`DELETE FROM thread WHERE key IN (${threads})`).run().changes
  db.prepare(`INSERT OR REPLACE INTO trigger_archive
    SELECT trigger.id, trigger.value, disposition.value, ? FROM trigger
    LEFT JOIN disposition USING (id) WHERE trigger.id IN (${triggers})`).run(archivedAt)
  db.exec(
    `DELETE FROM trigger_thread WHERE id IN (${triggers}); DELETE FROM disposition WHERE id IN (${triggers});`,
  )
  const movedTriggers = db.prepare(`DELETE FROM trigger WHERE id IN (${triggers})`).run().changes
  db.prepare(`INSERT OR REPLACE INTO decision_archive
    SELECT id, thread, value, ? FROM decision WHERE id IN (${decisions})`).run(archivedAt)
  const movedDecisions = db.prepare(`DELETE FROM decision WHERE id IN (${decisions})`).run().changes
  return Number(movedThreads) + Number(movedTriggers) + Number(movedDecisions)
}

/**
 * The ended tickets whose conversation retention has archived: each ended more than `ARCHIVE_AFTER_MS` before `now`, and no
 * thread left in the working tables subscribes to it or is one it follows. A person's reply can no longer resume such a
 * ticket, so its Session and directory are no longer needed; an ended ticket that is not retired keeps them.
 */
export function retiredTickets(store: Store, now: number): Ticket[] {
  const cutoff = new Date(now - ARCHIVE_AFTER_MS).toISOString()
  // Delivery and assignment activity can outlive the conversation and its subscriptions.
  const active = new Set(
    store.db
      .prepare('SELECT id FROM ticket WHERE active = 1')
      .all()
      .map((row) => String(row.id)),
  )
  const subscribed = new Set<string>()
  const threads = new Set<string>()
  for (const thread of store.threads.list()) {
    threads.add(thread.key)
    for (const id of thread.subscriptions) subscribed.add(id)
  }
  return store.tickets
    .list()
    .filter(
      (ticket) =>
        !!ticket.ended &&
        ticket.ended.at < cutoff &&
        !active.has(ticket.id) &&
        !subscribed.has(ticket.id) &&
        !(ticket.follows ?? []).some((follow) => threads.has(follow.thread)),
    )
}
