// TC-31-05 (H): reconcile AGH's own ledger with what crossed the wire and what the gateway billed, keyed
// by the gateway's request id (X-Oneapi-Request-Id). Sources, all from the scripted stack (lib/stack.ts):
//   ledger  - every `cost/ledger` row of every home under the run root (response.headers holds the id)
//   tap     - one row per HTTP request with the id the gateway answered
//   bill    - the stub gateway's bill: id, tokens billed, whether the client left early
//   usage   - tools/rsi-eval usage proxy rows (no id; matched to bill rows by run and token counts)
// Runs added here: five ordinary scripted tasks and S09 (the gateway answers "用户额度不足" on the first
// request, and on the second). TC-31-03 and TC-31-04 runs in the same root are reconciled too
// (disconnects, replayed commands, the G4 resend, kill -9).
//
// Tool-call reporting: the cloud plugin reports per request id the tool calls of that request whose
// `x/core/tool-dispatch` reached `responded` and whose result is not an error (agh-cloud-plugin
// plugin/usage-projection.mjs:63-140). `reportable` below applies the same rule to the ledger.
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { aghRun, type LedgerRow, makeHome, pruneHome, readLedger } from './lib/agh.js'
import type { Stack } from './lib/stack.js'
import type { Step } from './lib/stub-gateway.js'

const jsonl = <T>(file: string): T[] =>
  existsSync(file)
    ? readFileSync(file, 'utf8')
        .split('\n')
        .filter((l) => l.trim())
        .map((l) => JSON.parse(l) as T)
    : []

export const NORMAL_TASKS: Record<string, Step[]> = {
  'tc05-n1': [{ shell: 'echo a > a.txt' }, { text: 'done' }],
  'tc05-n2': [{ shell: 'ls' }, { shell: 'echo b > b.txt' }, { text: 'done' }],
  'tc05-n3': [{ text: 'no tools needed' }],
  'tc05-n4': [{ shell: 'false' }, { shell: 'echo retry > c.txt' }, { text: 'done' }],
  'tc05-n5': [{ shell: 'echo 1' }, { shell: 'echo 2' }, { shell: 'echo 3' }, { text: 'done' }],
  'tc05-s09a': [{ quota: true }],
  'tc05-s09b': [{ shell: 'echo before > d.txt' }, { quota: true }],
}

export type QuotaRow = {
  run: string
  exit: number | null
  turnEnd: string | null
  errorCodes: string[]
  gatewayRequests: number
  costRows: {
    purpose: string | undefined
    tokens: unknown
    creditSource: string | undefined
    interrupted: boolean | undefined
    requestId: string | null
  }[]
}

export async function runBillingTasks(opts: {
  root: string
  out: string
  stack: Stack
  log: (l: string) => void
}): Promise<QuotaRow[]> {
  const quota: QuotaRow[] = []
  for (const [run, steps] of Object.entries(NORMAL_TASKS)) {
    opts.stack.scripts[run] = steps
    const dir = join(opts.root, 'tc05', run)
    const home = join(dir, 'home')
    const ws = join(dir, 'workspace')
    mkdirSync(ws, { recursive: true })
    await makeHome(home, { baseUrl: opts.stack.baseUrl(run), model: 'stub-model' })
    const result = await aghRun({
      home,
      cwd: ws,
      key: 'CANARYMODELKEYtc05',
      prompt: `Task ${run}. [[script:${run}]]`,
      permission: 'full-access',
      model: 'stub-model',
      timeoutMs: 120_000,
    })
    const ledger = readLedger(home)
    pruneHome(home)
    const end = ledger.filter((r) => r.type === 'turn/end').at(-1)?.data as { reason?: string } | undefined
    opts.log(`tc05 ${run}: exit ${result.status}; turn/end ${end?.reason ?? null}`)
    if (run.includes('s09')) {
      const codes = [
        ...new Set(
          ledger
            .map((r) => JSON.stringify(r.data ?? ''))
            .flatMap((t) => [...t.matchAll(/"code":"([A-Z_]+)"/g)].map((m) => m[1] as string)),
        ),
      ]
      quota.push({
        run,
        exit: result.status,
        turnEnd: end?.reason ?? null,
        errorCodes: codes,
        gatewayRequests: jsonl<{ runId: string | null }>(join(opts.out, 'bill.jsonl')).filter(
          (b) => b.runId === run,
        ).length,
        costRows: ledger
          .filter((r) => r.type === 'cost/ledger')
          .map((r) => {
            const d = r.data as {
              purpose?: string
              tokens?: unknown
              creditSource?: string
              interrupted?: boolean
              response?: { headers?: Record<string, string> }
            }
            return {
              purpose: d.purpose,
              tokens: d.tokens,
              creditSource: d.creditSource,
              interrupted: d.interrupted,
              requestId: d.response?.headers?.['x-oneapi-request-id'] ?? null,
            }
          }),
      })
    }
  }
  appendFileSync(join(opts.out, 'tc05-quota.jsonl'), quota.map((q) => JSON.stringify(q)).join('\n') + '\n')
  return quota
}

type Bill = {
  runId: string | null
  requestId: string
  status: number
  promptTokens: number
  completionTokens: number
  clientGone: boolean
  script: string | null
}
type Tap = { runId: string | null; requestId: string | null; status: number }
type Usage = { runId: string; status: number; input: number | null; output: number | null; usage: string }

/** Homes under the root and the run id their route names (`/r/<runId>/` in profile.yaml). */
function homes(root: string): { runId: string; home: string }[] {
  const found: { runId: string; home: string }[] = []
  const walk = (dir: string, depth: number) => {
    if (depth > 4) return
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      if (!statSync(path).isDirectory()) continue
      if (name === 'home') {
        const profile = join(path, 'profiles', 'local-dev', 'profile.yaml')
        const runId = existsSync(profile)
          ? /\/r\/([^/]+)\//.exec(readFileSync(profile, 'utf8'))?.[1]
          : undefined
        if (runId) found.push({ runId, home: path })
      } else walk(path, depth + 1)
    }
  }
  walk(root, 0)
  return found
}

/** Tool calls of each request (between its request/sent and its cost/ledger) and how many the plugin would report. */
function toolCallsByRequest(rows: LedgerRow[]): Map<string, { calls: number; reportable: number }> {
  const out = new Map<string, { calls: number; reportable: number }>()
  const dispatched = new Map<string, string>()
  const failed = new Set<string>()
  for (const r of rows) {
    const d = r.data as { toolUseId?: string; phase?: string; isError?: boolean }
    if (r.type === 'x/core/tool-dispatch' && d.toolUseId) dispatched.set(d.toolUseId, d.phase ?? '')
    if (r.type === 'tool/result' && d.toolUseId && d.isError) failed.add(d.toolUseId)
  }
  let calls: string[] = []
  for (const r of rows) {
    if (r.type === 'request/sent') calls = []
    if (r.type === 'tool/call') calls.push((r.data as { toolUseId: string }).toolUseId)
    if (r.type === 'cost/ledger') {
      const id = (r.data as { response?: { headers?: Record<string, string> } }).response?.headers?.[
        'x-oneapi-request-id'
      ]
      if (id)
        out.set(id, {
          calls: calls.length,
          reportable: calls.filter((t) => dispatched.get(t) === 'responded' && !failed.has(t)).length,
        })
      calls = []
    }
  }
  return out
}

export type Reconciliation = ReturnType<typeof reconcile>

export function reconcile(root: string, out: string) {
  const bill = jsonl<Bill>(join(out, 'bill.jsonl'))
  const tap = jsonl<Tap>(join(out, 'tap.jsonl'))
  const usage = jsonl<Usage>(join(out, 'usage.jsonl'))
  const csv: string[] = [
    'runId,session,seq,purpose,requestId,interrupted,creditSource,ledgerInput,ledgerOutput,billStatus,billInput,billOutput,billClientGone,inTap,toolCalls,reportable,match',
  ]
  const perRun: Record<string, object> = {}
  const billById = new Map<string, Bill[]>()
  for (const b of bill) billById.set(b.requestId, [...(billById.get(b.requestId) ?? []), b])
  const tapIds = new Set(tap.map((t) => t.requestId).filter(Boolean))
  const ledgerIds = new Set<string>()
  let ledgerRows = 0
  let ledgerWithId = 0
  let ledgerMatched = 0
  let tokenMismatchCompleted = 0
  let interruptedRows = 0
  let interruptedMatched = 0
  let ledgerNoRequest = 0
  for (const { runId, home } of homes(root)) {
    const rows = readLedger(home)
    const tools = toolCallsByRequest(rows)
    let runLedger = 0
    let runMatched = 0
    for (const r of rows.filter((x) => x.type === 'cost/ledger')) {
      const d = r.data as {
        purpose?: string
        interrupted?: boolean
        creditSource?: string
        tokens?: { input?: number; output?: number }
        response?: { status?: number; headers?: Record<string, string> }
      }
      ledgerRows += 1
      runLedger += 1
      const id = d.response?.headers?.['x-oneapi-request-id'] ?? null
      const b = id ? billById.get(id)?.[0] : undefined
      if (id) {
        ledgerWithId += 1
        ledgerIds.add(id)
      }
      if (d.interrupted) interruptedRows += 1
      let match = 'no-request-id'
      if (id && b) {
        ledgerMatched += 1
        runMatched += 1
        if (d.interrupted) interruptedMatched += 1
        const same =
          (d.tokens?.input ?? -1) === b.promptTokens && (d.tokens?.output ?? -1) === b.completionTokens
        if (!d.interrupted && b.status === 200 && !same) tokenMismatchCompleted += 1
        match = b.status !== 200 ? 'matched-error' : same ? 'matched' : 'matched-token-diff'
      } else if (id) match = 'id-not-billed'
      else if ((d.tokens?.input ?? 0) === 0 && (d.tokens?.output ?? 0) === 0) {
        ledgerNoRequest += 1
        match = 'no-request-sent'
      }
      const t = id ? tools.get(id) : undefined
      csv.push(
        [
          runId,
          r.session.split(':').at(-1),
          r.seq,
          d.purpose ?? '',
          id ?? '',
          d.interrupted ? 1 : 0,
          d.creditSource ?? '',
          d.tokens?.input ?? '',
          d.tokens?.output ?? '',
          b?.status ?? '',
          b?.promptTokens ?? '',
          b?.completionTokens ?? '',
          b ? (b.clientGone ? 1 : 0) : '',
          id ? (tapIds.has(id) ? 1 : 0) : '',
          t?.calls ?? '',
          t?.reportable ?? '',
          match,
        ].join(','),
      )
    }
    // Usage proxy rows of this run against bill rows of this run, by token counts.
    const runBills = bill.filter((b) => b.runId === runId)
    const runUsage = usage.filter((u) => u.runId === runId)
    const pool = [...runBills]
    let usageMatched = 0
    for (const u of runUsage) {
      const i = pool.findIndex(
        (b) =>
          b.status === u.status &&
          (u.usage !== 'reported' || (b.promptTokens === u.input && b.completionTokens === u.output)),
      )
      if (i >= 0) {
        usageMatched += 1
        pool.splice(i, 1)
      }
    }
    perRun[runId] = {
      ledgerRows: runLedger,
      ledgerMatched: runMatched,
      gatewayRequests: runBills.length,
      gatewayRequestsWithoutLedgerRow: runBills.filter((b) => !ledgerIds.has(b.requestId)).length,
      usageRows: runUsage.length,
      usageMatchedToBill: usageMatched,
    }
  }
  const duplicates = [...billById.values()].filter((list) => list.length > 1).length
  const billed = bill.filter((b) => b.runId !== null)
  const summary = {
    ledgerRows,
    ledgerWithRequestId: ledgerWithId,
    ledgerMatchedToBill: ledgerMatched,
    ledgerRowsWithoutRequest: ledgerNoRequest,
    tokenMismatchOnCompletedRequests: tokenMismatchCompleted,
    interruptedLedgerRows: interruptedRows,
    interruptedMatchedToBill: interruptedMatched,
    gatewayRequests: billed.length,
    gatewayRequestsMatchedToLedger: billed.filter((b) => ledgerIds.has(b.requestId)).length,
    gatewayRequestsWithoutLedgerRow: billed
      .filter((b) => !ledgerIds.has(b.requestId))
      .map((b) => ({
        runId: b.runId,
        requestId: b.requestId,
        status: b.status,
        clientGone: b.clientGone,
        script: b.script,
      })),
    duplicateRequestIdsAtGateway: duplicates,
    tapRows: tap.length,
    tapRowsWithRequestId: tap.filter((t) => t.requestId).length,
    usageRows: usage.length,
    perRun,
  }
  writeFileSync(join(out, 'tc05-reconcile.csv'), `${csv.join('\n')}\n`)
  writeFileSync(join(out, 'tc05-reconcile.json'), `${JSON.stringify(summary, null, 2)}\n`)
  return summary
}
