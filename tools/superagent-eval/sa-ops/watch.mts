// Superagent watcher without the web UI.
// Usage (from packages/cli, AGH_HOME set):
//   node --import tsx sa-ops/watch.mts            one snapshot: setup/health, sources, tickets, recent threads, decisions
//   node --import tsx sa-ops/watch.mts --loop 30  repeat every 30 s
//   node --import tsx sa-ops/watch.mts --senders  list Feishu/GitHub senders seen (to find an open_id for the allowlist)
//   node --import tsx sa-ops/watch.mts --ticket <id> | --thread <key>   full JSON of one ticket / thread
import { query } from './client.mts'

const args = process.argv.slice(2)
const j = (v: unknown, n = 400) => {
  const s = JSON.stringify(v)
  return s.length > n ? `${s.slice(0, n)}…` : s
}
const safe = async (s: string, i: object = {}) => {
  try {
    return (await query(s, i)) as any
  } catch (e: any) {
    return { error: e?.message }
  }
}
const items = (r: any) => (Array.isArray(r) ? r : (r?.items ?? []))

async function senders() {
  const threads = items(await safe('superagent.threads.list', { filter: 'all', limit: 50 }))
  const seen = new Map<string, string>()
  for (const t of threads) {
    const d = await safe('superagent.threads.get', { key: t.key, limit: 50 })
    const walk = (o: any) => {
      if (!o || typeof o !== 'object') return
      if (o.actor && typeof o.actor === 'object') seen.set(j(o.actor, 300), `${t.key}`)
      for (const v of Object.values(o)) walk(v)
    }
    walk(d)
  }
  for (const [actor, thread] of seen) console.log(actor, ' in ', thread)
  if (!seen.size) console.log('no senders seen yet')
}

async function snapshot() {
  console.log(`=== ${new Date().toISOString()}`)
  const st = await safe('superagent.state')
  console.log(
    'setup.problem:',
    j(st.setup?.problem),
    '| feishuProblem:',
    j(st.setup?.feishuProblem),
    '| paused:',
    st.paused,
    '| load:',
    j(st.load),
  )
  console.log('accounts:', j(st.setup?.accounts))
  for (const [k, v] of Object.entries<any>(st.health ?? {}))
    if (v.state !== 'ready') console.log(`  health ${k}: ${v.state} - ${v.detail}`)
  for (const s of items(await safe('superagent.sources.list')))
    console.log(
      `source ${s.id}: ${s.state} stats=${j(s.stats)} filtered=${j(s.filtered, 200)} dropped=${j(s.dropped, 200)}`,
    )
  const tickets = items(await safe('superagent.tickets.list', { limit: 50 }))
  console.log(`tickets (${tickets.length}):`)
  for (const t of tickets) console.log('  ', j(t, 500))
  const threads = items(await safe('superagent.threads.list', { filter: 'recent', limit: 10 }))
  console.log(`recent threads (${threads.length}):`)
  for (const t of threads) console.log('  ', j(t, 400))
  const decisions = items(await safe('superagent.decisions.list', { limit: 10 }))
  console.log(`decisions, last 24h (${decisions.length}):`)
  for (const d of decisions) console.log('  ', j(d, 400))
}

if (args[0] === '--senders') await senders()
else if (args[0] === '--ticket')
  console.log(JSON.stringify(await safe('superagent.tickets.get', { id: args[1] }), null, 2))
else if (args[0] === '--thread')
  console.log(JSON.stringify(await safe('superagent.threads.get', { key: args[1] }), null, 2))
else if (args[0] === '--loop') {
  for (;;) {
    await snapshot()
    await new Promise((r) => setTimeout(r, Number(args[1] ?? 30) * 1000))
  }
} else await snapshot()
process.exit(0)
