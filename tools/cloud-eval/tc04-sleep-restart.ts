// TC-31-04 (H): S14 H-hibernation and wake, S15 kill -9 in the middle of a turn and restart on the same
// AGH_HOME. Real daemon, scripted gateway. "Confirmed product" = workspace files whose tool result was
// recorded + the ledger up to its last committed seq.
//
// S14: the profile sets `limits."worker.session_idle_close_ms"` to 3 s; after a turn the session idles
// for 12 s (the worker closes it and keeps a stub), then a prompt wakes it. Measured: model requests
// while asleep (expected 0), seq continuity across the wake, files intact, the woken turn completes.
// S15: two crash points (inside a tool that appends to trace.log before and after a sleep, and while
// the model streams). The daemon and all its processes get SIGKILL; the daemon is started again on the
// same home and the session reopened. Measured: how turn 1 ends, whether the interrupted tool ran again
// (trace.log), whether the turn went on by itself, the interrupted request's ledger row (estimated or
// not) against what the gateway billed for it, seq continuity.
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type LedgerRow, makeHome, pruneHome, ROUTE, readLedger } from './lib/agh.js'
import { connect, type DaemonHandle, killDaemonHard, startDaemon, stopDaemon } from './lib/daemon.js'
import type { Stack } from './lib/stack.js'

const CLIENT_ID = 'cloud-eval-31-client'
const sleep = (ms: number) => new Promise((wake) => setTimeout(wake, ms))

type Bill = {
  script: string | null
  clientGone: boolean
  requestId: string
  promptTokens: number
  completionTokens: number
  status: number
}
const bills = (out: string): Bill[] =>
  existsSync(join(out, 'bill.jsonl'))
    ? readFileSync(join(out, 'bill.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Bill)
    : []

const seqGaps = (rows: LedgerRow[]) => {
  let gaps = 0
  for (let i = 1; i < rows.length; i += 1)
    if ((rows[i] as LedgerRow).seq !== (rows[i - 1] as LedgerRow).seq + 1) gaps += 1
  return gaps
}
const hashes = (ws: string) =>
  Object.fromEntries(
    readdirSync(ws)
      .filter((n) => /^f\d\.txt$/.test(n))
      .sort()
      .map((n) => [
        n,
        createHash('sha256')
          .update(readFileSync(join(ws, n)))
          .digest('hex')
          .slice(0, 16),
      ]),
  )
const lines = (file: string) =>
  existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean) : []
const ends = (rows: LedgerRow[]) =>
  rows.filter((r) => r.type === 'turn/end' && (r.lane === null || r.lane === 'main'))

async function waitFor<T>(check: () => T | undefined, ms: number): Promise<T | undefined> {
  const until = Date.now() + ms
  for (;;) {
    const value = check()
    if (value !== undefined) return value
    if (Date.now() > until) return undefined
    await sleep(250)
  }
}

export type SleepRow = {
  scenario: 'S14'
  /** The idle close the profile sets: 3000 (hibernates) or 0 (the control, never hibernates). */
  idleCloseMs: number
  /** Session (re)starts recorded between the two turns: a hibernated session restarts when woken. */
  restartsBetweenTurns: number
  firstTurn: string | null
  requestsWhileAsleep: number
  wokeTurn: string | null
  seqGaps: number
  filesBefore: Record<string, string>
  filesAfter: Record<string, string>
  rowTypesAddedOnWake: string[]
  error?: string
}

export type CrashRow = {
  scenario: 'S15'
  trial: string
  killedPids: number
  turn1End: string | null
  turn1EndRow: unknown
  traceBefore: string[]
  traceAfter: string[]
  /** The tool interrupted by the crash ran again after restart. */
  toolReplayed: boolean
  /** Steps after the crash point were run without a new prompt. */
  continuedAlone: boolean
  filesBefore: Record<string, string>
  filesAfter: Record<string, string>
  seqGaps: number
  interruptedCostRows: unknown[]
  gatewayForScript: {
    requestId: string
    clientGone: boolean
    promptTokens: number
    completionTokens: number
  }[]
  ledgerRequestIds: (string | null)[]
  unknownOutcomeRows: number
  nextPromptTurn: string | null
  /** How turn 1 ended once the next prompt had been sent (null: still open). */
  turn1EndAfterNextPrompt: string | null
  /** The recovered turn 1 resumed only after the next prompt arrived (no progress while idle). */
  resumedOnlyByNextPrompt: boolean
  traceAfterNextPrompt?: string[]
  loadErrors: string[]
  loadMs: number
  /** The last ledger rows of turn 1 (type and a short payload), when it did not end. */
  tail: string[]
  error?: string
}

export async function runSleepRestart(opts: {
  root: string
  out: string
  stack: Stack
  log: (line: string) => void
}): Promise<{ sleep: SleepRow[]; crashes: CrashRow[] }> {
  // S14, and its control with hibernation off.
  const sleepRows: SleepRow[] = []
  for (const idleCloseMs of [3000, 0]) {
    const sleepRow: SleepRow = {
      scenario: 'S14',
      idleCloseMs,
      restartsBetweenTurns: 0,
      firstTurn: null,
      requestsWhileAsleep: 0,
      wokeTurn: null,
      seqGaps: 0,
      filesBefore: {},
      filesAfter: {},
      rowTypesAddedOnWake: [],
    }
    const name = `s14-idle${idleCloseMs}`
    const dir = join(opts.root, 'tc04', name)
    const home = join(dir, 'home')
    const ws = join(dir, 'workspace')
    mkdirSync(ws, { recursive: true })
    opts.stack.scripts[`tc04-${name}-a`] = [{ shell: 'echo 1 > f1.txt' }, { text: 'first done' }]
    opts.stack.scripts[`tc04-${name}-b`] = [{ shell: 'echo 2 > f2.txt' }, { text: 'woken turn done' }]
    await makeHome(
      home,
      { baseUrl: opts.stack.baseUrl(`tc04-${name}`), model: 'stub-model' },
      { limits: { 'worker.session_idle_close_ms': idleCloseMs } },
    )
    let daemon: DaemonHandle | undefined
    try {
      daemon = startDaemon(home, 'CANARYMODELKEYtc04', ws)
      const a = await connect(daemon, CLIENT_ID)
      await a.workspace.add(ws)
      const session = await a.session.new({ cwd: ws, permission: 'full-access' })
      await session.setModel({ slot: 'primary', route: ROUTE, model: 'stub-model' })
      sleepRow.firstTurn = (
        await session.prompt(`first [[script:tc04-${name}-a]]`, { unattended: true })
      ).reason
      await a.close()
      // Let the title request after the first turn finish before the quiet window starts.
      await sleep(5_000)
      sleepRow.filesBefore = hashes(ws)
      const rowsBefore = readLedger(home, session.id)
      const billsBefore = bills(opts.out).length
      await sleep(15_000)
      sleepRow.requestsWhileAsleep = bills(opts.out).length - billsBefore
      const b = await connect(daemon, CLIENT_ID)
      const woken = await b.session.load(session.id, { history: 'none' })
      sleepRow.wokeTurn = (await woken.prompt(`wake [[script:tc04-${name}-b]]`, { unattended: true })).reason
      await b.close()
      const rowsAfter = readLedger(home, session.id)
      sleepRow.seqGaps = seqGaps(rowsAfter)
      sleepRow.filesAfter = hashes(ws)
      const lastBefore = rowsBefore.at(-1)?.seq ?? 0
      const added = rowsAfter.filter((r) => r.seq > lastBefore)
      const secondStart = added.find((r) => r.type === 'turn/start')?.seq ?? Number.POSITIVE_INFINITY
      sleepRow.restartsBetweenTurns = added.filter(
        (r) =>
          r.seq < secondStart &&
          r.type === 'x/agnes/code-mode/kernel' &&
          (r.data as { reason?: string }).reason === 'session-start',
      ).length
      sleepRow.rowTypesAddedOnWake = [...new Set(added.filter((r) => r.seq < secondStart).map((r) => r.type))]
    } catch (error) {
      sleepRow.error = String((error as Error)?.stack ?? error).slice(0, 800)
    } finally {
      if (daemon) stopDaemon(daemon)
      pruneHome(home)
    }
    sleepRows.push(sleepRow)
    appendFileSync(join(opts.out, 'tc04-sleep.jsonl'), `${JSON.stringify(sleepRow)}\n`)
    opts.log(
      `tc04 S14 idle=${idleCloseMs}: first ${sleepRow.firstTurn}; restarts between turns ${sleepRow.restartsBetweenTurns}; quiet-window requests ${sleepRow.requestsWhileAsleep}; woke ${sleepRow.wokeTurn}; seq gaps ${sleepRow.seqGaps}${sleepRow.error ? `; ERROR ${sleepRow.error.slice(0, 200)}` : ''}`,
    )
  }

  // S15
  const crashes: CrashRow[] = []
  const trials = [
    {
      trial: 'kill-during-tool',
      script: [
        { shell: 'echo s1 >> trace.log; echo 1 > f1.txt' },
        { shell: 'echo s2-start >> trace.log; sleep 15; echo s2-end >> trace.log; echo 2 > f2.txt' },
        { shell: 'echo s3 >> trace.log; echo 3 > f3.txt' },
        { text: 'crash turn done' },
      ],
      killAtMs: 7_000,
    },
    {
      trial: 'kill-during-stream',
      script: [
        { shell: 'echo s1 >> trace.log; echo 1 > f1.txt' },
        { shell: 'echo s2 >> trace.log; echo 2 > f2.txt', streamMs: 15_000 },
        { shell: 'echo s3 >> trace.log; echo 3 > f3.txt' },
        { text: 'crash turn done' },
      ],
      killAtMs: 7_000,
    },
  ]
  for (const t of trials) {
    const dir = join(opts.root, 'tc04', t.trial)
    const home = join(dir, 'home')
    const ws = join(dir, 'workspace')
    mkdirSync(ws, { recursive: true })
    const script = `tc04-${t.trial}`
    opts.stack.scripts[script] = t.script
    opts.stack.scripts[`${script}-next`] = [{ text: 'next turn done' }]
    await makeHome(home, { baseUrl: opts.stack.baseUrl(script), model: 'stub-model' })
    const row: CrashRow = {
      scenario: 'S15',
      trial: t.trial,
      killedPids: 0,
      turn1End: null,
      turn1EndRow: null,
      traceBefore: [],
      traceAfter: [],
      toolReplayed: false,
      continuedAlone: false,
      filesBefore: {},
      filesAfter: {},
      seqGaps: 0,
      interruptedCostRows: [],
      gatewayForScript: [],
      ledgerRequestIds: [],
      unknownOutcomeRows: 0,
      nextPromptTurn: null,
      turn1EndAfterNextPrompt: null,
      resumedOnlyByNextPrompt: false,
      loadErrors: [],
      loadMs: 0,
      tail: [],
    }
    let daemon: DaemonHandle | undefined
    try {
      daemon = startDaemon(home, 'CANARYMODELKEYtc04', ws)
      const a = await connect(daemon, CLIENT_ID)
      await a.workspace.add(ws)
      const session = await a.session.new({ cwd: ws, permission: 'full-access' })
      await session.setModel({ slot: 'primary', route: ROUTE, model: 'stub-model' })
      const before = bills(opts.out).length
      void session.prompt(`crash test [[script:${script}]]`, { unattended: true }).catch(() => undefined)
      await sleep(t.killAtMs)
      row.killedPids = killDaemonHard(daemon).length
      await a.close().catch(() => undefined)
      daemon = undefined
      await sleep(1_000)
      row.traceBefore = lines(join(ws, 'trace.log'))
      row.filesBefore = hashes(ws)
      // Restart on the same home and reopen the session.
      daemon = startDaemon(home, 'CANARYMODELKEYtc04', ws)
      const b = await connect(daemon, CLIENT_ID)
      // The first load right after the restart has failed with INTERNAL_ERROR: count the refusals.
      let reopened: Awaited<ReturnType<typeof b.session.load>> | undefined
      const loadStarted = Date.now()
      for (let attempt = 0; attempt < 20 && !reopened; attempt += 1) {
        try {
          reopened = await b.session.load(session.id, { history: 'none' })
        } catch (error) {
          const e = error as { message?: string; data?: unknown }
          row.loadErrors.push(`${e.message ?? String(error)} ${JSON.stringify(e.data ?? null)}`.slice(0, 300))
          await sleep(3_000)
        }
      }
      row.loadMs = Date.now() - loadStarted
      if (!reopened) throw new Error('session did not reopen after restart')
      const end = await waitFor(() => ends(readLedger(home, session.id))[0], 60_000)
      await sleep(20_000)
      row.turn1End = end ? String((end.data as { reason?: string }).reason) : null
      row.turn1EndRow = end?.data ?? null
      row.traceAfter = lines(join(ws, 'trace.log'))
      row.toolReplayed =
        row.traceAfter.filter((l) => l.startsWith('s2')).length >
          row.traceBefore.filter((l) => l.startsWith('s2')).length &&
        row.traceAfter.filter((l) => l === 's2-start' || l === 's2').length > 1
      row.continuedAlone = row.traceAfter.includes('s3')
      row.filesAfter = hashes(ws)
      const ledger = readLedger(home, session.id)
      row.seqGaps = seqGaps(ledger)
      row.tail = ledger.slice(-8).map((r) => `${r.seq} ${r.type} ${JSON.stringify(r.data).slice(0, 160)}`)
      const costs = ledger.filter((r) => r.type === 'cost/ledger')
      row.interruptedCostRows = costs
        .filter((r) => (r.data as { interrupted?: boolean }).interrupted)
        .map((r) => {
          const d = r.data as {
            purpose?: string
            tokens?: unknown
            creditSource?: string
            credits?: number
            response?: { headers?: Record<string, string> }
          }
          return {
            purpose: d.purpose,
            tokens: d.tokens,
            creditSource: d.creditSource,
            credits: d.credits,
            requestId: d.response?.headers?.['x-oneapi-request-id'] ?? null,
          }
        })
      row.ledgerRequestIds = costs.map(
        (r) =>
          (r.data as { response?: { headers?: Record<string, string> } }).response?.headers?.[
            'x-oneapi-request-id'
          ] ?? null,
      )
      row.unknownOutcomeRows = ledger.filter((r) =>
        JSON.stringify(r.data ?? '').includes('TOOL_OUTCOME_UNKNOWN'),
      ).length
      row.gatewayForScript = bills(opts.out)
        .slice(before)
        .filter((x) => x.script === script)
        .map(({ requestId, clientGone, promptTokens, completionTokens }) => ({
          requestId,
          clientGone,
          promptTokens,
          completionTokens,
        }))
      await reopened.setModel({ slot: 'primary', route: ROUTE, model: 'stub-model' })
      const nextTurn = reopened.prompt(`next [[script:${script}-next]]`, { unattended: true })
      row.nextPromptTurn = (
        await Promise.race([nextTurn, sleep(60_000).then(() => ({ reason: 'no-answer-in-60s' }))]).catch(
          (e: unknown) => ({ reason: `rejected:${String(e).slice(0, 100)}` }),
        )
      ).reason
      const after = readLedger(home, session.id)
      const end1 = ends(after)[0]
      row.turn1EndAfterNextPrompt = end1 ? String((end1.data as { reason?: string }).reason) : null
      row.resumedOnlyByNextPrompt = row.turn1End === null && end1 !== undefined
      row.traceAfterNextPrompt = lines(join(ws, 'trace.log'))
      // The tool that was running at the crash (kill-during-tool) started twice: it was run again.
      row.toolReplayed = row.traceAfterNextPrompt.filter((l) => l === 's2-start').length > 1
      await b.close()
    } catch (error) {
      row.error = String((error as Error)?.stack ?? error).slice(0, 800)
    } finally {
      if (daemon) stopDaemon(daemon)
      pruneHome(home)
    }
    crashes.push(row)
    appendFileSync(join(opts.out, 'tc04-crash.jsonl'), `${JSON.stringify(row)}\n`)
    opts.log(
      `tc04 S15 ${t.trial}: turn1 ${row.turn1End}; trace ${row.traceBefore.join(',')} -> ${row.traceAfter.join(',')}; replayed ${row.toolReplayed}; continued ${row.continuedAlone}; next ${row.nextPromptTurn}${row.error ? `; ERROR ${row.error.slice(0, 300)}` : ''}`,
    )
  }
  return { sleep: sleepRows, crashes }
}
