// TC-01-02 follow-up: does a failed upgrade (v3) leave new sessions on v1, with and without a daemon
// restart between installing v1 and the failed upgrade? Measured on bb4b55ad6 (darwin):
//   RESTART=0 -> B has eval01_echo and calls v1;  RESTART=1 -> B has no eval01_echo (plugin gone)
//   RESTART=1 node --import tsx tools/plugin-eval/probes/revert-after-restart.ts
import { readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { newRunBase, REAL_TMP, Root } from '../driver.ts'
import { generateFixtures } from '../fixtures.ts'

const T = REAL_TMP
const RESTART = process.env.RESTART === '1'
const root = new Root(newRunBase(), 'probe6', join(T, 'ae01-userhome'))
const fx = generateFixtures(root.dir)
await root.init({ memory: false })
const obs = () => {
  try {
    return readFileSync(fx.obs, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
  } catch {
    return []
  }
}
async function turn(label: string) {
  const client = await root.connect()
  try {
    const s = await client.session.new({
      cwd: root.ws,
      preset: 'standard',
      permission: 'full-access',
      bundles: [],
    })
    const { tools } = await s.tools()
    const r = await s.prompt('call eval01_echo {}', { signal: AbortSignal.timeout(60000), unattended: true })
    const mine = obs().filter((o) => o.sessionKey === s.id)
    console.log(
      `[${label}] reason=${r.reason} echoInTools=${tools.filter((t) => t.name === 'eval01_echo').length} obs=${JSON.stringify(mine.map((o) => `${o.kind}:${o.version}:${o.event}`))}`,
    )
  } catch (e) {
    console.log(`[${label}] ERROR ${(e as Error).message}`)
  } finally {
    await root.disconnect()
  }
}
try {
  await root.start()
  await root.cli(['plugins', 'add', fx.path('tool', 'v1'), '--yes'])
  if (RESTART) {
    await root.stop()
    await root.start()
    await new Promise((d) => setTimeout(d, 4000))
  }
  await turn('A')
  const r = await root.cli(['plugins', 'add', fx.path('tool', 'v3'), '--yes'])
  console.log('v3 add exit', r.code)
  await new Promise((d) => setTimeout(d, 3000))
  await turn('B')
  const tree = JSON.parse((await root.cli(['plugins', 'tree', 'show', '--json'])).stdout)
  const doc = JSON.parse(Buffer.from(tree.desired.canonicalBase64, 'base64').toString('utf8'))
  console.log(
    'desired',
    tree.desired.digest ?? '',
    'pending',
    tree.pending,
    'actual',
    JSON.stringify(tree.actual).slice(0, 300),
  )
  console.log(
    'rows',
    JSON.stringify(
      doc.tree.rows
        .filter((r: any) => /eval01/.test(r.id))
        .map((r: any) => [r.id, r.plugin.slice(-60), r.entryRevision?.slice(0, 20), r.disabled]),
    ),
  )
  const audit = readFileSync(join(root.home, 'data/audit/daemon.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l))
    .filter((a) => a.kind === 'plugin.tree.reverted')
  console.log(
    'audit',
    JSON.stringify(
      audit.map((a) => [a.detail.level, a.detail.digest.slice(0, 20), a.detail.target.slice(0, 20)]),
    ),
  )
  const gens = JSON.parse((await root.cli(['plugins', 'generations', '--json'])).stdout)
  console.log(
    'gens',
    JSON.stringify(
      gens.generations.map((g: any) => [
        g.current,
        g.state,
        g.digest?.slice(0, 20) ?? g.id,
        (g.packages ?? []).filter((p: any) => /eval01/.test(p.id)).map((p: any) => p.version),
        g.boundSessions,
      ]),
    ),
  )
  console.log((await root.cli(['packages', 'pins', 'inspect'])).stdout.slice(0, 600))
} finally {
  console.log('killed', await root.dispose(false))
  rmSync(dirname(root.dir), { recursive: true, force: true })
}
