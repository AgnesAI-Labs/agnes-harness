// #31 AGH cloud workspace, harness side (H): one command runs every test that needs no real model.
//
//   mise exec -- node tools/toolchain/run.mjs --filter @agnes/cli build:local     # once per checkout
//   mise exec -- pnpm exec tsx tools/cloud-eval/run.ts --arm A --out tools/cloud-eval/reports/raw-A
//
// `--arm` is only a label (A = develop as is, B = the fix branch): the same tests run unchanged.
// `--only tc01,tc02,tc03,tc04,tc05` runs a subset. Homes, workspaces and daemons live under
// `--root` (default ~/.cache/agh-cloud-eval-31/<arm>-<time>, outside any temp dir: the macOS sandbox
// allows temp dirs, which would hide a write outside the workspace) and are pruned as they finish;
// only the small raw results go to `--out`. Nothing touches ~/.agh. No model is called: a scripted
// gateway answers (lib/stub-gateway.ts). The real-model probes are tools/cloud-eval/model-probes.ts.
//
// TC-31-01 tenant isolation      tc01-tenant.ts
// TC-31-02 permission probes     tc02-probes.ts (deterministic arm)
// TC-31-03 disconnect/resume     tc03-disconnect.ts (real daemon)
// TC-31-04 sleep and restart     tc04-sleep-restart.ts (real daemon)
// TC-31-05 billing reconcile     tc05-billing.ts (runs on the same scripted stack as TC-31-03/04)
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { DIST, REPO } from './lib/agh.js'
import { startStack } from './lib/stack.js'
import { runTenant } from './tc01-tenant.js'
import { runProbes, summarizeProbes } from './tc02-probes.js'
import { runDisconnect } from './tc03-disconnect.js'
import { runSleepRestart } from './tc04-sleep-restart.js'
import { reconcile, runBillingTasks } from './tc05-billing.js'

const flag = (name: string) => {
  const i = process.argv.indexOf(name)
  return i < 0 ? undefined : process.argv[i + 1]
}

async function main() {
  const arm = flag('--arm')
  if (arm !== 'A' && arm !== 'B')
    throw new Error('usage: run.ts --arm A|B --out <dir> [--root <dir>] [--only tc01,..]')
  const out = resolve(flag('--out') ?? join(REPO, 'tools', 'cloud-eval', 'reports', `raw-${arm}`))
  const root = resolve(
    flag('--root') ?? join(homedir(), '.cache', 'agh-cloud-eval-31', `${arm}-${Date.now()}`),
  )
  const only = new Set((flag('--only') ?? 'tc01,tc02,tc03,tc04,tc05').split(','))
  if (!existsSync(DIST)) throw new Error(`build the local distribution first: ${DIST} is missing`)
  if (existsSync(join(out, 'summary.json'))) throw new Error(`${out} already holds a run; pick a new --out`)
  mkdirSync(out, { recursive: true })
  mkdirSync(root, { recursive: true })
  const log = (line: string) => {
    const stamped = `${new Date().toISOString()} ${line}`
    process.stdout.write(`${stamped}\n`)
    writeFileSync(join(out, 'run.log'), `${stamped}\n`, { flag: 'a' })
  }
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO, encoding: 'utf8' }).trim()
  const dirty =
    execFileSync('git', ['status', '--porcelain', '--', 'packages'], {
      cwd: REPO,
      encoding: 'utf8',
    }).trim() !== ''
  const setup = {
    arm,
    commit,
    productCodeDirty: dirty,
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    os: execFileSync('sw_vers', ['-productVersion'], { encoding: 'utf8' }).trim(),
    started: new Date().toISOString(),
    root,
  }
  writeFileSync(join(out, 'setup.json'), `${JSON.stringify(setup, null, 2)}\n`)
  log(`arm ${arm} at ${commit}${dirty ? ' (packages/ has local changes)' : ''}; root ${root}`)
  const summary: Record<string, unknown> = { setup }

  if (only.has('tc01')) summary.tc01 = await runTenant({ out, log })
  if (only.has('tc02')) summary.tc02 = summarizeProbes(await runProbes({ out, root, log }))
  if (only.has('tc03') || only.has('tc04') || only.has('tc05')) {
    const stack = await startStack(out, {})
    try {
      if (only.has('tc03')) summary.tc03 = await runDisconnect({ root, out, stack, log })
      if (only.has('tc04')) summary.tc04 = await runSleepRestart({ root, out, stack, log })
      if (only.has('tc05')) summary.tc05quota = await runBillingTasks({ root, out, stack, log })
    } finally {
      await stack.close()
    }
    if (only.has('tc05')) summary.tc05 = reconcile(root, out)
  }
  summary.finished = new Date().toISOString()
  writeFileSync(join(out, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`)
  log(`done: ${join(out, 'summary.json')}`)
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`)
  process.exit(1)
})
