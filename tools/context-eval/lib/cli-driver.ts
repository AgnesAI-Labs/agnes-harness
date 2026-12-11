// Driver R ("real entry"): the product CLI against its own daemon and session worker, as a user runs it.
// The kit's stub MCP server is registered once through `agh mcp add/trust/enable` in a template AGH home;
// every run starts from a fresh copy of that template at the same path (memory, sessions and every other
// stored state are isolated per item), and every benchmark turn is one `agh -p` call (`--resume <session>`
// from the second turn on). No product module is imported here.
import { spawn } from 'node:child_process'
import { cpSync, existsSync, lstatSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { type LedgerRow, readLedger, sessionsSince } from './ledger.ts'
import type { Driver, RunCtx, TurnOutcome } from './types.ts'

export const MCP_ID = 'ctxstub'
// A stopped daemon can leave its socket files behind; they are not state and cannot be copied.
const copyHome = (from: string, to: string) => cpSync(from, to, { recursive: true, filter: (src) => !lstatSync(src).isSocket() })

export function cliDriver(o: {
  checkout: string
  home: string
  profile: string
  profileDoc: object
  secretEnv: string
  model: string
  stubServer: string
  specFile: string
  turnTimeoutS: number
  maxSteps: number
  log: (line: string) => void
}): Driver {
  const env: NodeJS.ProcessEnv = { ...process.env, AGH_HOME: o.home, AGNES_PROFILE: o.profile, [o.secretEnv]: 'context-eval-placeholder', NO_COLOR: '1' }
  let ctx: RunCtx | undefined
  let sessionId: string | undefined
  let startedIso = ''

  const agnes = (args: string[], timeoutMs: number) =>
    new Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>((resolve) => {
      // Started from the arm's own output folder, not from the code copy, so the daemon's default workspace
      // is not the product source tree (the session's workspace is given with --cwd on every turn).
      const child = spawn(process.execPath, [join(o.checkout, 'agnes.mjs'), ...args], { cwd: dirname(o.home), env, stdio: ['ignore', 'pipe', 'pipe'] })
      let stdout = ''
      let stderr = ''
      let timedOut = false
      child.stdout.on('data', (c: Buffer) => (stdout += c.toString('utf8')))
      child.stderr.on('data', (c: Buffer) => (stderr = (stderr + c.toString('utf8')).slice(-4000)))
      const timer = setTimeout(() => {
        timedOut = true
        child.kill('SIGTERM')
        setTimeout(() => child.kill('SIGKILL'), 5000).unref()
      }, timeoutMs)
      child.on('close', (code) => {
        clearTimeout(timer)
        resolve({ code, stdout, stderr, timedOut })
      })
    })
  const must = async (args: string[], timeoutMs = 180_000) => {
    const r = await agnes(args, timeoutMs)
    if (r.code !== 0) throw new Error(`agh ${args.slice(0, 3).join(' ')} failed (${r.timedOut ? 'timeout' : r.code}): ${(r.stdout + r.stderr).slice(-600)}`)
    return r.stdout
  }
  const revision = async () => {
    const m = /revision=([a-f0-9]{16,})/.exec(await must(['mcp', 'get', MCP_ID]))
    if (!m) throw new Error('cannot read the MCP revision')
    return m[1] as string
  }

  return {
    kind: 'cli',
    dataDir: () => join(o.home, 'data'),
    async prepare() {
      const template = `${o.home}.template`
      if (existsSync(join(template, 'context-eval-ready'))) return
      rmSync(template, { recursive: true, force: true })
      rmSync(o.home, { recursive: true, force: true })
      mkdirSync(o.home, { recursive: true })
      await must(['mcp', 'list']) // first call lays out the home and starts the daemon
      await must(['daemon', 'stop'])
      writeFileSync(join(o.home, 'profiles', o.profile, 'profile.yaml'), `${JSON.stringify(o.profileDoc, null, 2)}\n`)
      // The stub server is a local script of this kit; the product's default `strict` sandbox profile does
      // not let a stdio server read files outside a declared workspace, so the documented explicit choice
      // `off-with-warning` is used (docs/guide/mcp.md, "Sandboxing local community servers").
      await must(['mcp', 'add', MCP_ID, '--name', MCP_ID, '--stdio', 'node', '--arg', o.stubServer, '--arg', o.specFile, '--sandbox-profile', 'off-with-warning', '--yes'])
      await must(['mcp', 'trust', MCP_ID, '--expected-revision', await revision(), '--yes'])
      // Enabling connects to the server; on a loaded machine the first connection can time out once.
      await must(['mcp', 'enable', MCP_ID, '--expected-revision', await revision(), '--yes']).catch(async () => must(['mcp', 'enable', MCP_ID, '--expected-revision', await revision(), '--yes']))
      await must(['daemon', 'stop'])
      writeFileSync(join(o.home, 'context-eval-ready'), `${new Date().toISOString()}\n`)
      copyHome(o.home, template)
    },
    async begin(run) {
      ctx = run
      sessionId = undefined
      // Fresh state for every run: the home is replaced by the template (same path, so nothing stored in
      // it points elsewhere). The daemon of the previous run is stopped first.
      if (existsSync(o.home)) await agnes(['daemon', 'stop'], 120_000)
      rmSync(o.home, { recursive: true, force: true })
      copyHome(`${o.home}.template`, o.home)
      // The profile is written again on every run: the template may come from a run with another model
      // declaration (the trajectory suite uses a smaller context window).
      writeFileSync(join(o.home, 'profiles', o.profile, 'profile.yaml'), `${JSON.stringify(o.profileDoc, null, 2)}\n`)
      startedIso = new Date().toISOString()
      // Starts the daemon (on a loaded machine it can miss its readiness deadline once: tried up to 3 times);
      // the server connection is re-made so the tool list of this run's spec is read.
      let rev = ''
      for (let attempt = 1; ; attempt++) {
        try {
          rev = await revision()
          break
        } catch (error) {
          if (attempt >= 3) throw error
          await new Promise((r) => setTimeout(r, 5000))
        }
      }
      await must(['mcp', 'reconnect', MCP_ID, '--expected-revision', rev, '--yes'])
      const listed = await must(['mcp', 'status', MCP_ID])
      const tools = Number(/tools=(\d+)/.exec(listed)?.[1] ?? -1)
      if (tools !== run.offered.length) throw new Error(`stub server offers ${tools} tools, expected ${run.offered.length}: ${listed.slice(0, 200)}`)
    },
    async offer(names) {
      await must(['mcp', 'reconnect', MCP_ID, '--expected-revision', await revision(), '--yes'])
      const tools = Number(/tools=(\d+)/.exec(await must(['mcp', 'status', MCP_ID]))?.[1] ?? -1)
      if (tools !== names.length) throw new Error(`stub server offers ${tools} tools after the change, expected ${names.length}`)
    },
    async turn(text): Promise<TurnOutcome> {
      if (!ctx) throw new Error('no run')
      const started = Date.now()
      const args = ['-p', '--prompt', text, '--mode', 'json', '--cwd', ctx.workspace, '--model', `primary=${o.model}`, '--timeout', String(o.turnTimeoutS), '--max-turns', String(o.maxSteps)]
      // The permission level travels with session/new; a resumed session keeps the one it was opened with.
      if (sessionId) args.push('--resume', sessionId)
      else args.push('--permission', 'full-access')
      const r = await agnes(args, (o.turnTimeoutS + 90) * 1000)
      const line = r.stdout.split('\n').reverse().find((l) => l.includes('"agnes-cli-result/v1"'))
      let parsed: { sessionId?: string; reason?: string; exitCode?: number; text?: string; error?: { code?: string } } = {}
      try {
        if (line) parsed = JSON.parse(line)
      } catch {
        /* reported below as no result line */
      }
      if (parsed.sessionId) sessionId = parsed.sessionId
      if (!line) o.log(`  no result line (exit ${r.code}${r.timedOut ? ', timeout' : ''}): ${(r.stdout + r.stderr).slice(-400).replace(/\s+/g, ' ')}`)
      return {
        reason: parsed.reason ?? (r.timedOut ? 'runner-timeout' : 'no-result'),
        exitCode: parsed.exitCode ?? r.code ?? -1,
        text: parsed.text ?? '',
        ...(parsed.error?.code ? { errorCode: parsed.error.code } : {}),
        wallMs: Date.now() - started,
      }
    },
    async end(): Promise<{ sessionKey: string | null; rows: LedgerRow[] }> {
      const dataDir = join(o.home, 'data')
      const keys = sessionId ? [sessionId] : []
      for (const k of sessionsSince(dataDir, startedIso)) if (!keys.includes(k)) keys.push(k)
      let found: { sessionKey: string | null; rows: LedgerRow[] } = { sessionKey: sessionId ?? null, rows: [] }
      for (const k of keys) {
        const rows = readLedger(dataDir, k)
        if (rows.length > 0) {
          found = { sessionKey: k, rows }
          break
        }
      }
      // The run's home is not kept (about 130 MB each): the ledger rows are in hand, the request bodies
      // are with the proxy. Only the template stays until the arm is done.
      await agnes(['daemon', 'stop'], 120_000)
      rmSync(o.home, { recursive: true, force: true })
      return found
    },
    async close() {
      if (existsSync(o.home)) await agnes(['daemon', 'stop'], 120_000)
      rmSync(o.home, { recursive: true, force: true })
    },
  }
}
