// Development probe (not part of the acceptance run): checks the kit's assumptions against one checkout
// with the offline demo model. Usage: node --import tsx tools/market-eval/scripts/probe.ts <base dir>
import { join } from 'node:path'
import { generateFixtures, observations, pkgId, toolName } from '../lib/fixtures.ts'
import { Run } from '../lib/harness.ts'

const base = process.argv[2]
if (!base) throw new Error('usage: probe.ts <base dir>')
const run = new Run(join(base, 'w'), 'probe', join(base, 'uh'), process.env.PROBE_REVIEW ? { env: { AGNES_MCP_REQUIRE_TOOL_REVIEW: '1' } } : {})
const fx = generateFixtures(run.root.dir, run.root.ws)
const out: Record<string, unknown> = { root: run.root.dir }
try {
  await run.begin()
  const cat = await run.cli('catalog', ['package', 'catalog', 'eval27'])
  out.catalog = cat.stdout.split('\n').filter((l) => l.includes('eval27')).length
  out.catalogNormal = cat.stdout.split('\n').filter((l) => l.includes('normal'))
  const insp = await run.cli('inspect', ['package', 'inspect', fx.indexRef('v1')])
  out.inspect = { code: insp.code, out: run.sanitize(insp.stdout).slice(0, 800), err: run.sanitize(insp.stderr).slice(0, 400) }
  const add = await run.cli('plugins add v1', ['plugins', 'add', fx.indexRef('v1'), '--yes'])
  out.add = { code: add.code, tail: run.sanitize(add.stdout).slice(-300), err: run.sanitize(add.stderr).slice(-300) }
  out.status = Run.view(await run.status(pkgId('normal')))
  const cfg = await run.cli('config get', ['plugins', 'config', 'get', pkgId('normal')])
  out.config = { code: cfg.code, out: cfg.stdout.slice(0, 600), err: cfg.stderr.slice(0, 300) }
  // MCP stub
  const stub = run.stub('probe_math', { serverName: 'probe_math', tools: [{ name: 'add', description: 'Adds two numbers together', inputSchema: { type: 'object', properties: { firstNumber: { type: 'number' }, secondNumber: { type: 'number' } }, required: ['firstNumber', 'secondNumber'] }, result: { kind: 'math' } }] })
  out.mcpInstall = await run.mcpInstall('probe_math', 'Probe Math', stub)
  const waited = await run.mcpWait('probe_math', (s) => s.connectionState === 'ready' || s.connectionState === 'unavailable')
  out.mcpStatus = waited
  out.mcpTools = await run.mcpTools('probe_math').catch((e) => String(e))
  out.mcpGet = await run.mcpGet('probe_math').catch((e) => String(e))
  await run.newSession('A')
  const tools = await run.sessionTools('A')
  out.sessionTools = tools?.filter((t) => t.includes('eval27') || t.includes('mcp')) ?? null
  out.sessionToolCount = tools?.length
  const t1 = await run.turn('call plugin', 'A', `call ${toolName('normal')} {}`)
  out.turn1 = t1
  const mcpName = tools?.find((t) => t.startsWith('mcp__probe')) ?? 'mcp__probe_math__add'
  const t2 = await run.scriptedMcpCall('call mcp', 'A', mcpName, { firstNumber: 2, secondNumber: 5 })
  out.turn2 = t2
  out.stubLog = run.stubLog('probe_math')
  out.obs = observations(fx.obs)
  out.steps = run.steps
} catch (e) {
  out.error = String((e as Error)?.stack ?? e)
  out.steps = run.steps
} finally {
  out.killed = await run.finish(process.env.PROBE_KEEP === '1')
}
console.log(JSON.stringify(out, null, 1))
