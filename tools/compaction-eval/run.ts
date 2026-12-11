// Runner: one arm, one or more suites, one embedded Host.
//
//   scripts/kit.sh <a|b> run.ts --arm <a|b|bpins-sync|bpins-async> --suites longbench:compact,trajectory \
//     --config <run-config.json> --out <budget dir> --data <data dir> --port 4820 --budget-usd 4
//     [--ids a,b] [--limit N] [--shard i/n] [--offline] [--profile-window N] [--tiers 16k,32k] [--concurrent]
//
// Suites: longbench[:compact|:nocompact], ruler[:compact|:nocompact], trajectory, failure, replay[:real], window.
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { type ArmId, type Args, runBatch, type Spec } from './lib/harness.js'
import { failure, longbench, replay, ruler, trajectory, windowProbe } from './suites.js'

const { values } = parseArgs({
  options: {
    arm: { type: 'string' },
    suites: { type: 'string' },
    config: { type: 'string' },
    out: { type: 'string' },
    data: { type: 'string' },
    port: { type: 'string', default: '4820' },
    'budget-usd': { type: 'string', default: '4' },
    ids: { type: 'string' },
    limit: { type: 'string' },
    shard: { type: 'string' },
    offline: { type: 'boolean', default: false },
    'profile-window': { type: 'string' },
    tiers: { type: 'string' },
    concurrent: { type: 'boolean', default: false },
    label: { type: 'string', default: 'run' },
  },
})
for (const name of ['arm', 'suites', 'config', 'out', 'data'] as const)
  if (!values[name]) throw new Error(`--${name} is required`)
const port = Number(values.port)
if (!(port >= 4820 && port <= 4829)) throw new Error('--port must be 4820..4829')
const SUITES = { longbench, ruler, trajectory, failure, replay, window: windowProbe } as const
const specs: Spec[] = values.suites!.split(',').map((entry) => {
  const [name, condition = 'compact'] = entry.split(':')
  const suite = SUITES[name as keyof typeof SUITES]
  if (!suite) throw new Error(`unknown suite ${name}`)
  if (!['compact', 'nocompact', 'real'].includes(condition)) throw new Error(`unknown condition ${condition}`)
  return { suite: suite as Spec['suite'], condition }
})
const args: Args = {
  arm: values.arm as ArmId,
  config: resolve(values.config!),
  out: resolve(values.out!),
  data: resolve(values.data!),
  port,
  budgetUsd: Number(values['budget-usd']),
  ...(values.shard ? { shard: values.shard } : {}),
  ...(values.ids ? { ids: values.ids.split(',') } : {}),
  ...(values.limit ? { limit: Number(values.limit) } : {}),
  offline: values.offline === true,
  ...(values['profile-window'] ? { profileWindow: Number(values['profile-window']) } : {}),
  label: values.label!,
  extra: { tiers: values.tiers, concurrent: values.concurrent },
}
await runBatch(specs, args)
process.exit(process.exitCode ?? 0)
