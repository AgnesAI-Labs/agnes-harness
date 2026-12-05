// Usage: node --import tsx sa-ops/allowed.mts <sourceId> <json-part-patch>  — merges into policy.sources[<sourceId>]
import { effect, query } from './client.mts'

const [id, patchText] = process.argv.slice(2)
const s = (await query('superagent.settings.get')) as any
const pol = s.blocks.policy
const part = { ...pol.value.sources[id!], ...JSON.parse(patchText!) }
console.log(
  JSON.stringify(
    await effect('superagent.settings.save', {
      block: 'policy',
      value: { ...pol.value, sources: { ...pol.value.sources, [id!]: part } },
      revision: pol.revision,
    }),
  ),
)
const after = (await query('superagent.settings.get')) as any
console.log(JSON.stringify(after.blocks.policy.value.sources[id!]))
process.exit(0)
