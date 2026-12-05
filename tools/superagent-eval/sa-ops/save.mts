// Usage: node --import tsx sa-ops/save.mts <block> <json-patch>
// block: policy | eval | executor | source:<id>. For a Source the patch merges into value.config
// (or give {"enabled":false} at top level via key "enabled"); for other blocks it merges into value.
import { effect, query } from './client.mts'

const [block, patchText] = process.argv.slice(2)
const patch = JSON.parse(patchText ?? '{}')
const settings = (await query('superagent.settings.get')) as any
let value: any, revision: number
if (block!.startsWith('source:')) {
  const src = settings.sources.find((s: any) => s.id === block!.slice(7))
  if (!src) throw new Error(`no source ${block}`)
  const { enabled, ...config } = patch
  value = { enabled: enabled ?? src.value.enabled, config: { ...src.value.config, ...config } }
  revision = src.revision
} else {
  value = { ...settings.blocks[block!].value, ...patch }
  revision = settings.blocks[block!].revision
}
const result = await effect('superagent.settings.save', { block, value, revision })
console.log(JSON.stringify(result, null, 2))
process.exit(0)
