// Usage: node --import tsx sa-ops/sync.mts <sourceId> <chatId>
// Sets the policy part syncChat for <sourceId>, then runs superagent.policy.sync; prints allowed before/after.
import { effect, query } from './client.mts'

const [id, chat] = process.argv.slice(2)
const s = (await query('superagent.settings.get')) as any
const pol = s.blocks.policy
const part = pol.value.sources[id!] ?? {}
console.log('before', JSON.stringify(part))
const saved = await effect('superagent.settings.save', {
  block: 'policy',
  value: { ...pol.value, sources: { ...pol.value.sources, [id!]: { ...part, syncChat: chat } } },
  revision: pol.revision,
})
console.log('saved', JSON.stringify(saved))
const r = await effect('superagent.policy.sync', { id })
console.log('synced', JSON.stringify((r as any).policy?.sources?.[id!] ?? r).slice(0, 800))
process.exit(0)
