// Development probe (not part of the acceptance run): which sandbox profile lets the local service stub
// connect on this machine. Usage: node --import tsx tools/market-eval/scripts/probe-mcp.ts <base dir>
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { Run } from '../lib/harness.ts'

const base = process.argv[2]
if (!base) throw new Error('usage: probe-mcp.ts <base dir>')
const run = new Run(join(base, 'w'), 'probe-mcp', join(base, 'uh'))
const out: Record<string, unknown> = { root: run.root.dir, node: process.execPath }
const tool = { name: 'add', description: 'Adds two numbers together', inputSchema: { type: 'object', properties: { firstNumber: { type: 'number' }, secondNumber: { type: 'number' } }, required: ['firstNumber', 'secondNumber'] }, result: { kind: 'math' } }
try {
  await run.begin()
  for (const profile of (process.env.PROBE_PROFILES ?? 'workspace-write,strict,off-with-warning').split(',')) {
    const id = `probe_${profile.replaceAll('-', '_')}`
    const stub = run.stub(id, { serverName: id, tools: [tool] })
    const install = await run.mcpInstall(id, id, stub, { sandboxProfile: profile })
    const waited = await run.mcpWait(id, (s) => s.connectionState === 'ready' || s.connectionState === 'unavailable', 20_000)
    const tools = await run.mcpTools(id).then((t) => (t as unknown[]).length).catch((e) => String(e))
    out[profile] = { install, state: (waited as { status?: { connectionState?: string; lastSafeError?: unknown } }).status, tools, stubLog: run.stubLog(id).map((r) => r.event) }
  }
  await run.newSession('A')
  out.sessionTools = (await run.sessionTools('A'))?.filter((t) => t.startsWith('mcp__')) ?? null
  const name = (out.sessionTools as string[] | null)?.[0]
  if (name) out.turn = await run.scriptedMcpCall('call mcp', 'A', name, { firstNumber: 2, secondNumber: 5 })
  out.unknown = await run.scriptedMcpCall('call unknown', 'A', 'mcp__probe_nope__add', { firstNumber: 2, secondNumber: 5 })
} catch (e) {
  out.error = String((e as Error)?.stack ?? e)
}
// Daemon log lines that mention MCP or the sandbox (to see why a connection was refused).
const lines: string[] = []
const walk = (dir: string, depth: number) => {
  if (depth > 5 || !existsSync(dir)) return
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    const st = statSync(p)
    if (st.isDirectory()) walk(p, depth + 1)
    else if (/\.(log|jsonl|ndjson)$/.test(name) && st.size < 5_000_000)
      for (const line of readFileSync(p, 'utf8').split('\n'))
        if (/probe_|sandbox|seatbelt|MCP_|mcp\./i.test(line) && lines.length < 60) lines.push(`${name}: ${line.slice(0, 500)}`)
  }
}
walk(run.root.home, 0)
out.logLines = lines.map((l) => l.replaceAll(run.root.dir, '<root>'))
out.steps = run.steps.filter((s) => s.code !== 0)
out.killed = await run.finish(process.env.PROBE_KEEP === '1')
console.log(JSON.stringify(out, null, 1))
