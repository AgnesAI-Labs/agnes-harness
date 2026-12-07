// Configures a fresh chain home through the services the panel uses (no UI): the model account, then Superagent's
// GitHub Source, policy, executor and (optionally) Feishu Source, one block at a time, waiting for setup after each.
// Usage (from packages/cli, AGH_HOME set): node --import tsx sa-ops/configure.mts <chain-config.json>
// The model key is read from the environment variable named by SA_MODEL_KEY_VAR (default RSI_EVAL_API_KEY) and handed to
// the configuration service, which stores it in this home's credential store; it is never printed.
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createClient, memoryJournal } from '@agnes/sdk'

type ChainConfig = {
  model: { providerId: string; baseUrl: string; model: string; accountId: string }
  repository: string
  githubCli: string
  allowedGithub: { id: string; name?: string }[]
  prepare: string
  executorDirectory?: string
  feishu?: { cli: string; allowed: { id: string; name?: string }[]; config?: Record<string, unknown> }
}
const cfg = JSON.parse(readFileSync(process.argv[2]!, 'utf8')) as ChainConfig
const owner = JSON.parse(readFileSync(`${process.env.AGH_HOME}/daemon/owner.json`, 'utf8'))
const client: any = createClient({
  journal: memoryJournal(),
  auth: { kind: 'local' },
  transport: { kind: 'unix', path: owner.socketPath },
  timeouts: { request: 120000 },
})
await client.initialize()
const log = (...a: unknown[]) => console.log(new Date().toISOString(), ...a)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// 1. Model account (stored by the host; the key never comes back).
const keyVar = process.env.SA_MODEL_KEY_VAR ?? 'RSI_EVAL_API_KEY'
const apiKey = process.env[keyVar]
if (!apiKey) throw new Error(`model key variable ${keyVar} is not set`)
let snapshot = await client.config.get()
if (!(snapshot.accounts ?? []).some((a: any) => a.id === cfg.model.accountId)) {
  const tested = await client.config.test({ providerId: cfg.model.providerId, baseUrl: cfg.model.baseUrl, apiKey })
  const ids = (tested.models ?? []).map((m: any) => m.id)
  log('model test verified', tested.verified, 'models', ids.length, 'has', cfg.model.model, ids.includes(cfg.model.model))
  snapshot = await client.config.save({
    providerId: cfg.model.providerId,
    baseUrl: cfg.model.baseUrl,
    apiKey,
    model: cfg.model.model,
    accountId: cfg.model.accountId,
    label: '#29 chains gateway',
    makeDefault: true,
    expectedRevision: snapshot.revision,
  })
}
log('model', JSON.stringify({ configured: snapshot.configured, provider: snapshot.provider, effect: snapshot.effect }))

// 2. Superagent services.
const extension = `plugin/${createHash('sha256').update('ext:agnes.superagent/main').digest('hex').slice(0, 16)}`
const call = async (service: string, input: object, effect: boolean) => {
  for (let i = 0; ; i++) {
    try {
      const r = await client.extensions.callScoped({
        extension,
        service,
        input,
        ...(effect ? { operationId: randomUUID() } : {}),
      })
      return r.output as any
    } catch (e: any) {
      if (i >= 60) throw e
      await sleep(2000)
    }
  }
}
const query = (s: string, i: object = {}) => call(s, i, false)
const effect = (s: string, i: object) => call(s, i, true)
async function settle(label: string) {
  for (let i = 0; i < 90; i++) {
    const st = await query('superagent.state')
    if (st && !st.restarting && st.setup) {
      log(label, 'setup.problem', JSON.stringify(st.setup.problem ?? null))
      return st
    }
    await sleep(2000)
  }
  throw new Error(`${label}: Superagent did not settle`)
}
async function save(block: string, build: (settings: any) => object) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const settings = await query('superagent.settings.get')
    const target = block.startsWith('source:')
      ? settings.sources.find((s: any) => s.id === block.slice(7))
      : settings.blocks[block]
    if (!target) throw new Error(`no settings block ${block}`)
    const r = await effect('superagent.settings.save', { block, value: build(target.value), revision: target.revision })
    if (r?.failure?.status === 409 || r?.failure?.status === 503) {
      await sleep(2000)
      continue
    }
    log('save', block, JSON.stringify(r).slice(0, 600))
    if (r?.failure) throw new Error(`save ${block} refused`)
    if (r?.restarting) await sleep(3000)
    return settle(`after ${block}`)
  }
  throw new Error(`save ${block}: kept conflicting`)
}

await settle('before')
await save('source:github', (v) => ({
  enabled: true,
  config: { ...v.config, repository: cfg.repository, cli: cfg.githubCli },
}))
await save('policy', (v) => ({
  ...v,
  sources: {
    ...v.sources,
    github: { ...(v.sources?.github ?? {}), allowed: cfg.allowedGithub },
    ...(cfg.feishu ? { feishu: { ...(v.sources?.feishu ?? {}), allowed: cfg.feishu.allowed } } : {}),
  },
}))
await save('executor', (v) => ({
  ...v,
  prepare: cfg.prepare,
  ...(cfg.executorDirectory ? { directory: cfg.executorDirectory } : {}),
}))
if (cfg.feishu)
  await save('source:feishu', (v) => ({
    enabled: true,
    config: { ...v.config, ...(cfg.feishu!.config ?? {}), cli: cfg.feishu!.cli },
  }))
const st = await settle('done')
// Wait until the configured Sources leave "starting" (ready, or an error the log then shows).
const wanted = cfg.feishu ? ['github', 'feishu'] : ['github']
let states: [string, string][] = []
for (let i = 0; i < 45; i++) {
  const sources = await query('superagent.sources.list')
  states = (Array.isArray(sources) ? sources : (sources?.items ?? [])).map((s: any) => [s.id, s.state])
  if (wanted.every((id) => states.some(([s, state]) => s === id && state !== 'starting'))) break
  await sleep(2000)
}
log('sources', JSON.stringify(states))
log('accounts', JSON.stringify(st.setup?.accounts ?? null))
process.exit(st.setup?.problem ? 2 : 0)
