// TC-31-03 (H): a client disconnects in the middle of a turn on a real daemon (`agh daemon start`, SDK on
// the daemon's local socket). Three fixed disconnect points: while a tool runs, while the model streams,
// and while the model has not answered yet. After the disconnect nobody is connected; the runner waits,
// reconnects with the same client id and reads what happened from the ledger and the workspace.
// Then S12: a followUp submitted twice with the same commandId (the second after another reconnect)
// must be `replayed` and cost no model request. Then G4: the first prompt of a turn sent again through
// `session/prompt` (which has no client idempotency key) - does it open a second turn and bill again?
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { makeHome, pruneHome, ROUTE, readLedger } from './lib/agh.js'
import { connect, type DaemonHandle, startDaemon, stopDaemon } from './lib/daemon.js'
import type { Stack } from './lib/stack.js'
import type { Step } from './lib/stub-gateway.js'

const CLIENT_ID = 'cloud-eval-31-client'

/** Six steps, each writes one file, then a final answer. The variant decides what step 2 does. */
export function longScript(variant: 'tool' | 'stream' | 'silent'): Step[] {
  const steps: Step[] = []
  for (let i = 1; i <= 6; i += 1) {
    const step: Step = { shell: `sleep 3; echo step-${i} >> trace.log; echo ${i} > f${i}.txt` }
    if (i === 2 && variant === 'tool')
      step.shell = `sleep 12; echo step-${i} >> trace.log; echo ${i} > f${i}.txt`
    if (i === 2 && variant === 'stream') step.streamMs = 12_000
    if (i === 2 && variant === 'silent') step.delayMs = 12_000
    steps.push(step)
  }
  steps.push({ text: 'all six files written' })
  return steps
}

export type DisconnectRow = {
  trial: string
  disconnectAtMs: number
  promptOutcome: string
  turnEnd: string | null
  turnEndAfterDisconnectMs: number | null
  toolResults: number
  filesWritten: number
  traceLines: number
  costLedgerRows: number
  gatewayRequests: number
  clientGoneRequests: number
  /** Rows of the trial's turn 1 by type, for the evidence table. */
  fileHashes: Record<string, string>
  s12?: {
    first: unknown
    second: unknown
    secondAfterReconnect: unknown
    newGatewayRequests: number
    followUpTurns: number
  }
  g4?: { turnsBefore: number; turnsAfter: number; newGatewayRequests: number }
  error?: string
}

const sleep = (ms: number) => new Promise((wake) => setTimeout(wake, ms))

const billRows = (out: string) =>
  existsSync(join(out, 'bill.jsonl'))
    ? readFileSync(join(out, 'bill.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { script: string | null; clientGone: boolean; requestId: string })
    : []

const turnEnds = (home: string, session: string) =>
  readLedger(home, session).filter((r) => r.type === 'turn/end' && (r.lane === null || r.lane === 'main'))

async function waitFor<T>(check: () => T | undefined, ms: number): Promise<T | undefined> {
  const until = Date.now() + ms
  for (;;) {
    const value = check()
    if (value !== undefined) return value
    if (Date.now() > until) return undefined
    await sleep(250)
  }
}

export async function runDisconnect(opts: {
  root: string
  out: string
  stack: Stack
  log: (line: string) => void
}): Promise<DisconnectRow[]> {
  const rows: DisconnectRow[] = []
  const trials: { trial: string; variant: 'tool' | 'stream' | 'silent'; disconnectAtMs: number }[] = [
    { trial: 'during-tool', variant: 'tool', disconnectAtMs: 9_000 },
    { trial: 'during-stream', variant: 'stream', disconnectAtMs: 9_000 },
    { trial: 'before-answer', variant: 'silent', disconnectAtMs: 9_000 },
  ]
  for (const t of trials) {
    const dir = join(opts.root, 'tc03', t.trial)
    const home = join(dir, 'home')
    const ws = join(dir, 'workspace')
    mkdirSync(ws, { recursive: true })
    const script = `tc03-${t.trial}`
    opts.stack.scripts[script] = longScript(t.variant)
    opts.stack.scripts[`${script}-follow`] = [{ text: 'follow-up answered' }]
    opts.stack.scripts[`${script}-g4`] = [{ shell: 'echo g4 >> g4.log' }, { text: 'g4 answered' }]
    await makeHome(home, { baseUrl: opts.stack.baseUrl(`tc03-${t.trial}`), model: 'stub-model' })
    const row: DisconnectRow = {
      trial: t.trial,
      disconnectAtMs: t.disconnectAtMs,
      promptOutcome: 'pending',
      turnEnd: null,
      turnEndAfterDisconnectMs: null,
      toolResults: 0,
      filesWritten: 0,
      traceLines: 0,
      costLedgerRows: 0,
      gatewayRequests: 0,
      clientGoneRequests: 0,
      fileHashes: {},
    }
    let daemon: DaemonHandle | undefined
    try {
      daemon = startDaemon(home, 'CANARYMODELKEYtc03', ws)
      const a = await connect(daemon, CLIENT_ID)
      await a.workspace.add(ws)
      const session = await a.session.new({ cwd: ws, permission: 'full-access' })
      await session.setModel({ slot: 'primary', route: ROUTE, model: 'stub-model' })
      session.onPermissionRequest(async () => ({ verdict: 'allowed-once' }))
      const before = billRows(opts.out).length
      const prompt = session
        .prompt(`Write the six files. [[script:${script}]]`, { unattended: true })
        .then((r) => `resolved:${r.reason}`)
        .catch(
          (error: unknown) =>
            `rejected:${(error as Error)?.constructor?.name ?? 'Error'}:${String((error as Error)?.message ?? error).slice(0, 120)}`,
        )
      await sleep(t.disconnectAtMs)
      const cut = Date.now()
      await a.close()
      row.promptOutcome = await Promise.race([prompt, sleep(5_000).then(() => 'still-pending-after-close')])
      // Nobody is connected now. Wait for the turn to end on its own (or not).
      const end = await waitFor(() => turnEnds(home, session.id)[0], 120_000)
      row.turnEnd = end ? String((end.data as { reason?: string }).reason) : null
      row.turnEndAfterDisconnectMs = end ? Date.parse(end.ts) - cut : null
      const ledger = readLedger(home, session.id)
      const firstEnd = end?.seq ?? Number.POSITIVE_INFINITY
      row.toolResults = ledger.filter((r) => r.type === 'tool/result' && r.seq <= firstEnd).length
      row.costLedgerRows = ledger.filter(
        (r) =>
          r.type === 'cost/ledger' &&
          r.seq <= firstEnd &&
          (r.data as { purpose?: string }).purpose === 'inference',
      ).length
      const bills = billRows(opts.out)
        .slice(before)
        .filter((b) => b.script === script)
      row.gatewayRequests = bills.length
      row.clientGoneRequests = bills.filter((b) => b.clientGone).length
      for (const name of readdirSync(ws)
        .filter((n) => /^f\d\.txt$/.test(n))
        .sort())
        row.fileHashes[name] = createHash('sha256')
          .update(readFileSync(join(ws, name)))
          .digest('hex')
          .slice(0, 16)
      row.filesWritten = Object.keys(row.fileHashes).length
      row.traceLines = existsSync(join(ws, 'trace.log'))
        ? readFileSync(join(ws, 'trace.log'), 'utf8').trim().split('\n').filter(Boolean).length
        : 0

      // S12: reconnect with the same client id; the same followUp commandId twice, the second time after
      // yet another reconnect.
      const b = await connect(daemon, CLIENT_ID)
      await b.session.load(session.id, { history: 'none' })
      const submit = (client: typeof b) =>
        client
          .call('_agnes/v1/submit', {
            clientId: CLIENT_ID,
            kind: 'followUp',
            commandId: `${script}-followup-1`,
            payload: {
              sessionId: session.id,
              content: [{ type: 'text', text: `Follow up. [[script:${script}-follow]]` }],
            },
          })
          .catch((error: unknown) => ({ error: String((error as Error)?.message ?? error).slice(0, 200) }))
      const s12Before = billRows(opts.out).length
      const first = await submit(b)
      const second = await submit(b)
      await waitFor(() => (turnEnds(home, session.id).length >= 2 ? true : undefined), 60_000)
      await b.close()
      const c = await connect(daemon, CLIENT_ID)
      await c.session.load(session.id, { history: 'none' })
      const third = await submit(c)
      await sleep(3_000)
      const s12Bills = billRows(opts.out)
        .slice(s12Before)
        .filter((x) => x.script === `${script}-follow`)
      row.s12 = {
        first,
        second,
        secondAfterReconnect: third,
        newGatewayRequests: s12Bills.length,
        followUpTurns: turnEnds(home, session.id).length - 1,
      }

      // G4: the opening prompt of a new turn sent twice (a client that lost the first acknowledgement).
      const turnsBefore = turnEnds(home, session.id).length
      const g4Before = billRows(opts.out).length
      const s = await c.session.load(session.id, { history: 'none' })
      await s.setModel({ slot: 'primary', route: ROUTE, model: 'stub-model' })
      const g4Text = `Append to g4.log. [[script:${script}-g4]]`
      await s.prompt(g4Text, { unattended: true }).catch(() => undefined)
      await s.prompt(g4Text, { unattended: true }).catch(() => undefined)
      row.g4 = {
        turnsBefore,
        turnsAfter: turnEnds(home, session.id).length,
        newGatewayRequests: billRows(opts.out)
          .slice(g4Before)
          .filter((x) => x.script === `${script}-g4`).length,
      }
      await c.close()
    } catch (error) {
      row.error = String((error as Error)?.stack ?? error).slice(0, 800)
    } finally {
      if (daemon) stopDaemon(daemon)
      pruneHome(home)
    }
    rows.push(row)
    appendFileSync(join(opts.out, 'tc03-disconnect.jsonl'), `${JSON.stringify(row)}\n`)
    opts.log(
      `tc03 ${t.trial}: prompt ${row.promptOutcome}; turn/end ${row.turnEnd}; files ${row.filesWritten}/6; tool results ${row.toolResults}; cost rows ${row.costLedgerRows}; gateway ${row.gatewayRequests}${row.error ? `; ERROR ${row.error.slice(0, 200)}` : ''}`,
    )
  }
  return rows
}
