// TC-29 recovery: call a documented SDK session control on a session. Usage: sess.mts <sessionId> resume|promote [itemId]
import { readFileSync } from 'node:fs'
import { createClient, memoryJournal } from '@agnes/sdk'

const owner = JSON.parse(readFileSync(`${process.env.AGH_HOME}/daemon/owner.json`, 'utf8'))
const client: any = createClient({
  journal: memoryJournal(),
  auth: { kind: 'local' },
  transport: { kind: 'unix', path: owner.socketPath },
})
await client.initialize()
const [id, action, item] = process.argv.slice(2)
const s = await client.session.load(id, { history: 'none' })
try {
  const r = action === 'resume' ? await s.resume() : await s.promoteQueued(item)
  console.log(new Date().toISOString(), action, 'ok', JSON.stringify(r))
} catch (e: any) {
  console.log(new Date().toISOString(), action, 'ERR', e?.code, e?.message)
}
process.exit(0)
