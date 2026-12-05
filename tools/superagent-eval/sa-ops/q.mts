// Usage: node --import tsx sa-ops/q.mts <service> [json-input]   (read-only queries)
import { query } from './client.mts'

const [service, input] = process.argv.slice(2)
try {
  console.log(JSON.stringify(await query(service!, input ? JSON.parse(input) : {}), null, 2))
} catch (e: any) {
  console.log('ERR', e?.message, JSON.stringify(e?.data ?? {}))
}
process.exit(0)
