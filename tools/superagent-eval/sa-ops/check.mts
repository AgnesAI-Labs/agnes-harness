// Usage: node --import tsx sa-ops/check.mts   (superagent.setup.check: re-runs the deployment check)
import { effect } from './client.mts'

console.log(JSON.stringify(await effect('superagent.setup.check', {})))
process.exit(0)
