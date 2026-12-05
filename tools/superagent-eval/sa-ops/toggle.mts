import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createClient, memoryJournal } from '@agnes/sdk'

const owner = JSON.parse(readFileSync(`${process.env.AGH_HOME}/daemon/owner.json`, 'utf8'))
const client: any = createClient({
  journal: memoryJournal(),
  auth: { kind: 'local' },
  transport: { kind: 'unix', path: owner.socketPath },
})
await client.initialize()
const PROFILE = process.env.AGH_PROFILE ?? 'local-dev',
  PACKAGE = '@agnes/superagent'
const command = async (step: string) => ({
  profile: PROFILE,
  clientId: await client.clientId(),
  commandId: `sa-toggle-${step}-${randomUUID()}`,
})
const wait = async (receipt: any) => {
  for (let i = 0; i < 120; i++) {
    const r = await client.packages.operation.get(receipt)
    if (r.state !== 'pending' && r.state !== 'running' && r.state !== 'queued') return r.state
    await new Promise((r) => setTimeout(r, 1000))
  }
  return 'timeout'
}
const op = process.argv[2]
const t0 = Date.now()
const receipt =
  op === 'disable'
    ? await client.packages.disable({ ...(await command('disable')), id: PACKAGE })
    : await client.packages.enable({ ...(await command('enable')), id: PACKAGE })
console.log(new Date().toISOString(), op, await wait(receipt), `${Date.now() - t0} ms`)
process.exit(0)
