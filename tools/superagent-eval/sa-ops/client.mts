import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createClient, memoryJournal } from '@agnes/sdk'

const owner = JSON.parse(readFileSync(`${process.env.AGH_HOME}/daemon/owner.json`, 'utf8'))
const client = createClient({
  journal: memoryJournal(),
  auth: { kind: 'local' },
  transport: { kind: 'unix', path: owner.socketPath },
})
await client.initialize()
const extension = `plugin/${createHash('sha256').update('ext:agnes.superagent/main').digest('hex').slice(0, 16)}`
export const query = async (service: string, input: object = {}) =>
  (await client.extensions.callScoped({ extension, service, input })).output
export const effect = async (service: string, input: object) =>
  (await client.extensions.callScoped({ extension, service, input, operationId: randomUUID() })).output
