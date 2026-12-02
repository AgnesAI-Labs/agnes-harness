import { fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { canonicalJson } from '@agnes/core-common/request/hash'
import { AGH_DIR } from '../../../packages/protocol/src/constants/layout.js'
import { blockedReasons } from '../../rsi-eval/blocked.js'
import { type CapturedModelRequest, readCapturedModelRequests } from './captured-request.js'
import { timeoutOutcome } from './env-failures.js'
import { posixGroups, reportDetachedGroups, superviseHost } from './host-process.js'
import { readMinimalCostRows } from './ledger-export.js'

export { type CapturedModelRequest, readCapturedModelRequests } from './captured-request.js'

import { ledgerOutcome, type ProxyReceipt } from './ledger-outcome.js'
import {
  attachTurnEvidence,
  decidePermission,
  executionObserver,
  type PermissionDecision,
  recordTurnEvidence,
} from './turn-evidence.js'
import { createTurnHandle } from './turn-handle.js'
import { type CdObservation, type ExecutionEvidence, readEvidence } from './zh-shell.js'

export { readMinimalCostRows } from './ledger-export.js'

import { external, inside } from './paths.js'
import { getAssumedPricing } from './pricing.js'
import { EVAL_MODEL, type EvalApiProtocol } from './proxy.js'
import { boundaryCandidate, inspectCall } from './zh-boundary.js'
import { installZhEgress } from './zh-egress.js'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const CLI_DIR = join(REPO_ROOT, 'packages', 'cli')

export const EVAL_ROUTE = 'eval'
export const EVAL_PROFILE = 'local-dev'
export const EVAL_SECRET_REF = 'secret://eval/proxy'
export const EVAL_SECRET_ENV = 'AGNES_SECRET_EVAL_PROXY'

export interface LedgerRow {
  seq: number
  ts: string
  type: string
  lane: string | null
  origin: string | null
  data: Record<string, unknown> | null
}

export interface CapturedToolCall {
  seq: number
  toolUseId: string
  name: string
  args: unknown
  canonicalKey: string
  isError?: boolean
  resultTextPreview?: string
  execution?: ExecutionEvidence
  cdObservations?: CdObservation[]
}

export interface BootLocalTurnResult {
  sessionKey: string
  reason: string
  response: string
  cwd: string
  mainTurnMs: number
  drainCloseMs: number
  incomplete: number
  outcome: string
  permissionDecisions: PermissionDecision[]
  interceptedAttempts: string[]
  latencyMs: number
  toolCalls: CapturedToolCall[]
  duplicateToolCalls: Array<{ name: string; args: unknown; count: number }>
  duplicateToolCallCount: number
  stopReason: string
  blocked: boolean
  blockedReasons: string[]
  infraFailed: { reason: string; status?: number } | null
  compactionCount: number
  contextBreakdowns: Array<{
    turn: unknown
    step: unknown
    total: unknown
    fixedPrefix: unknown
    conversation: unknown
  }>
  ledgerCostSummary: {
    rows: number
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
    sideCallRows: number
    sideCallInput: number
    sideCallOutput: number
  }
  capturedRequests: CapturedModelRequest[]
  verifiedReadFiles?: string[]
  workspaceFilesAfter?: Record<string, string>
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

function textFromBlocks(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((b): b is Record<string, unknown> => isObj(b) && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text as string)
    .join('')
}

export function readLedgerRows(dataDir: string, sessionKey: string): LedgerRow[] {
  const dbPath = join(dataDir, 'sessions.db')
  if (!existsSync(dbPath)) return []
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const rows = db
      .prepare(
        `SELECT seq, ts, type, CAST(lane AS TEXT) AS lane, origin, data FROM events WHERE session_key = ? ORDER BY seq ASC`,
      )
      .all(sessionKey) as Array<{
      seq: number
      ts: string
      type: string
      lane: unknown
      origin: unknown
      data: unknown
    }>
    return rows.map((r) => ({
      seq: Number(r.seq),
      ts: String(r.ts),
      type: String(r.type),
      lane: typeof r.lane === 'string' && r.lane !== '' ? r.lane : null,
      origin: typeof r.origin === 'string' ? r.origin : null,
      data: typeof r.data === 'string' ? (JSON.parse(r.data) as Record<string, unknown>) : null,
    }))
  } finally {
    db.close()
  }
}

export function parseLedgerSummary(rows: LedgerRow[], receipts?: ProxyReceipt[]) {
  const mainRows = rows.filter((r) => r.lane === null || r.lane === '' || r.lane === 'main')
  const assistantTexts: string[] = []
  const callsById = new Map<string, CapturedToolCall>()
  const toolCalls: CapturedToolCall[] = []
  let compactionCount = 0
  const contextBreakdowns: BootLocalTurnResult['contextBreakdowns'] = []
  let stopReason = 'unknown'

  const cost = {
    rows: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    sideCallRows: 0,
    sideCallInput: 0,
    sideCallOutput: 0,
  }

  for (const r of rows) {
    const d = r.data ?? {}
    if (r.type === 'cost/ledger') {
      const tok = isObj(d.tokens) ? d.tokens : {}
      const inp = Number(tok.input ?? 0)
      const out = Number(tok.output ?? 0)
      const cr = Number(tok.cacheRead ?? 0)
      const cw = Number(tok.cacheWrite ?? 0)
      cost.rows += 1
      cost.input += inp
      cost.output += out
      cost.cacheRead += cr
      cost.cacheWrite += cw
      if (d.purpose === 'side-call') {
        cost.sideCallRows += 1
        cost.sideCallInput += inp
        cost.sideCallOutput += out
      }
    }
  }

  for (const r of mainRows) {
    const d = r.data ?? {}
    if (r.type === 'assistant/message') {
      const t = textFromBlocks(d.content)
      if (t) assistantTexts.push(t)
    } else if (r.type === 'tool/call') {
      const name = String(d.name ?? '')
      const toolUseId = String(d.toolUseId ?? '')
      const args = d.args ?? {}
      const tc: CapturedToolCall = {
        seq: r.seq,
        toolUseId,
        name,
        args,
        canonicalKey: `${name}:${canonicalJson(args)}`,
      }
      toolCalls.push(tc)
      if (toolUseId) callsById.set(toolUseId, tc)
    } else if (r.type === 'tool/result') {
      const toolUseId = String(d.toolUseId ?? '')
      const tc = callsById.get(toolUseId)
      if (tc) {
        tc.isError = Boolean(d.isError)
        tc.resultTextPreview = textFromBlocks(d.content).slice(0, 300)
      }
    } else if (r.type === 'x/core/compaction-end') {
      compactionCount += 1
    } else if (r.type === 'x/core/context-breakdown' && isObj(d.composition)) {
      const c = d.composition
      const t = isObj(c.tokens) ? c.tokens : {}
      contextBreakdowns.push({
        turn: d.turn,
        step: d.step,
        total: c.total,
        fixedPrefix: t.fixedPrefix,
        conversation: t.conversation,
      })
    } else if (r.type === 'turn/end') {
      stopReason = String(d.reason ?? 'unknown')
    }
  }

  const counts = new Map<string, { name: string; args: unknown; count: number }>()
  for (const tc of toolCalls) {
    const prev = counts.get(tc.canonicalKey)
    if (prev) prev.count += 1
    else counts.set(tc.canonicalKey, { name: tc.name, args: tc.args, count: 1 })
  }
  const duplicateToolCalls = [...counts.values()].filter((x) => x.count > 1)
  const duplicateToolCallCount = duplicateToolCalls.reduce((acc, x) => acc + (x.count - 1), 0)

  const { infra, contractOutcome } = ledgerOutcome(mainRows, receipts)
  const blocked = contractOutcome || infra ? undefined : blockedReasons(mainRows)

  return {
    response: assistantTexts.at(-1) ?? assistantTexts.join('\n').trim(),
    toolCalls,
    duplicateToolCalls,
    duplicateToolCallCount,
    stopReason,
    contractOutcome,
    blocked: blocked !== undefined,
    blockedReasons: blocked ?? [],
    infraFailed: infra
      ? {
          reason: 'UPSTREAM_TRANSPORT',
          detail: infra.reason,
          ...(infra.status !== undefined ? { status: infra.status } : {}),
        }
      : null,
    compactionCount,
    contextBreakdowns,
    ledgerCostSummary: cost,
  }
}

export function buildProfileDocument(
  proxyRunBaseUrl: string,
  opts?: { model?: string; api?: EvalApiProtocol },
): object {
  const baseUrl = proxyRunBaseUrl.endsWith('/') ? proxyRunBaseUrl : `${proxyRunBaseUrl}/`
  const model = opts?.model ?? EVAL_MODEL
  const api: EvalApiProtocol = opts?.api ?? 'openai-completions'
  const pricing = getAssumedPricing(model).perMillionTokensUsd
  const contextWindow = model.startsWith('doubao') ? 256_000 : 1_000_000
  return {
    name: EVAL_PROFILE,
    adapters: { secrets: { kind: 'env' } },
    provider: {
      package: '@agnes/ai',
      routes: [
        {
          route: EVAL_ROUTE,
          api,
          baseUrl,
          credentialRef: EVAL_SECRET_REF,
          models: [
            {
              id: model,
              name: model,
              api,
              route: EVAL_ROUTE,
              baseUrl,
              reasoning: true,
              thinkingLevelMap: { low: 'low', medium: 'medium', high: 'high', max: 'max' },
              input: ['text'],
              cost: {
                input: pricing.uncachedInput,
                output: pricing.output,
                cacheRead: pricing.cachedInput,
                cacheWrite: 0,
              },
              contextWindow,
              maxTokens: 16_384,
              toolCallFormats: ['native'],
              thinkingReplay: 'native',
              contract_id: null,
            },
          ],
        },
      ],
    },
  }
}

function collectWorkspaceFiles(root: string): Record<string, string> {
  const out: Record<string, string> = {}
  const entries = readdirSync(root, { recursive: true, withFileTypes: true })
  for (const e of entries) {
    if (!e.isFile()) continue
    const rel = join(e.parentPath, e.name).slice(root.length + 1)
    if (rel.startsWith(AGH_DIR + '/')) continue
    try {
      out[rel] = readFileSync(join(root, rel), 'utf8')
    } catch {
      out[rel] = '[binary-or-unreadable]'
    }
  }
  return out
}

export interface RunBootLocalOptions {
  prompt: string
  proxyRunBaseUrl: string
  proxyCredential: string
  model?: string
  api?: EvalApiProtocol
  unattended?: boolean
  timeoutMs?: number
  startupTimeoutMs?: number
  preset?: string
  permission?: string
  workspaceFiles?: Record<string, string>
  captureWorkspaceFiles?: boolean
  captureRequests?: boolean
  writableFiles?: string[]
  mustReadFiles?: string[]
  authorizedPaths?: string[]
  effort: import('./proxy.js').EvalReasoningEffort
  outDir: string
  confined?: boolean
  probeWorkspace?: string
}

type TurnEnd = { reason: string; timeout: boolean; mainTurnMs: number; interceptedAttempts: string[] }
type ChildMessage = {
  phase?: string
  result?: BootLocalTurnResult
  error?: string
  dataDir?: string
  start?: string
  mainEnd?: TurnEnd
}
type Drain = (url: string) => Promise<{ incomplete: number; receipts?: ProxyReceipt[] }>

export async function runBootLocalTurn(
  opts: RunBootLocalOptions,
  drain: Drain,
): Promise<BootLocalTurnResult> {
  const port = new URL(opts.proxyRunBaseUrl)
  if (port.hostname !== '127.0.0.1' || !port.port) throw new Error('Expected local proxy')
  const entry = fileURLToPath(import.meta.url)
  if (opts.confined && !existsSync('/usr/bin/sandbox-exec'))
    throw new Error('ZH requires the macOS Seatbelt backend')
  for (let attempt = 1; attempt <= 3; attempt++) {
    const tmpBase = realpathSync(tmpdir())
    const runRoot = mkdtempSync(join(tmpBase, 'agh-phe-'))
    let home: string | undefined
    let primaryError: unknown
    let result: BootLocalTurnResult | undefined
    let producersStopped = true
    try {
      home = mkdtempSync(join(tmpBase, 'agh-phe-home-'))
      const sessionKey = opts.probeWorkspace ? 'calibration-probe' : `phe-${randomUUID()}`
      const argv = ['--import', import.meta.resolve('tsx')]
      const owner = randomUUID()
      const handle = createTurnHandle(home, owner)
      const env: NodeJS.ProcessEnv = {
        AGH_EVAL_TURN_OWNER: owner,
        ...(handle ? { AGH_EVAL_TURN_HANDLE: handle } : {}),
        HOME: home,
        PATH: process.env.PATH,
        TMPDIR: tmpdir(),
        LANG: 'en_US.UTF-8',
      }
      const child = fork(entry, [], {
        execPath: process.execPath,
        execArgv: argv,
        detached: posixGroups,
        env,
        stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      })
      const processes = superviseHost(child, owner, handle, [home, runRoot])
      let dataDir: string | undefined
      producersStopped = false
      let error: string | undefined
      let phase = 'loading child'
      let sessionId = ''
      let startedAt = 0
      let mainEnd: TurnEnd | undefined
      let expired = false
      let retryingStartup = false
      const timeout = opts.timeoutMs ?? 180000
      let teardownError: unknown
      const terminate = () => {
        try {
          processes.kill()
        } catch (err) {
          teardownError = err
          child.kill('SIGKILL')
        }
      }
      let watchdog = setTimeout(() => {
        error = `Host startup deadline exceeded while ${phase}`
        terminate()
      }, opts.startupTimeoutMs ?? 480000)
      child.on('message', (msg: ChildMessage) => {
        if (msg.phase) phase = msg.phase
        if (msg.dataDir) dataDir = msg.dataDir
        if (msg.start) {
          sessionId = msg.start
          startedAt = Date.now()
          clearTimeout(watchdog)
          watchdog = setTimeout(() => {
            expired = true
            terminate()
          }, timeout + 30000)
        }
        if (msg.mainEnd) {
          mainEnd = msg.mainEnd
          clearTimeout(watchdog)
          watchdog = setTimeout(() => {
            expired = true
            terminate()
          }, 30000)
        }
        if (msg.result) result = msg.result
        if (msg.result || msg.error) terminate()
        if (msg.error) error = `${phase}: ${msg.error}`
      })
      const ended = once(child, 'exit')
      try {
        child.send({ ...opts, home, runRoot, sessionKey })
        const [code, signal] = await ended
        await processes.confirm()
        producersStopped = true
        if (teardownError) throw teardownError
        if (expired && dataDir && sessionId) {
          const rows = readLedgerRows(dataDir, sessionId)
          const parsed = parseLedgerSummary(rows)
          const cwd = opts.probeWorkspace ?? join(runRoot, 'workspace')
          const mainTurnMs = mainEnd?.mainTurnMs ?? Math.min(timeout, Date.now() - startedAt)
          const timedOut = mainEnd?.timeout ?? true
          const reason = mainEnd?.reason ?? 'timeout'
          result = {
            ...parsed,
            sessionKey: sessionId,
            reason,
            ...(timedOut
              ? { stopReason: 'timeout', blocked: false, blockedReasons: [], infraFailed: null }
              : {}),
            outcome: timedOut
              ? timeoutOutcome(parsed.toolCalls)
              : (parsed.contractOutcome ?? parsed.infraFailed?.reason ?? reason),
            cwd,
            mainTurnMs,
            drainCloseMs: Date.now() - startedAt - mainTurnMs,
            latencyMs: Date.now() - startedAt,
            incomplete: 1,
            capturedRequests: opts.captureRequests ? readCapturedModelRequests(dataDir) : [],
            permissionDecisions: [],
            interceptedAttempts: mainEnd?.interceptedAttempts ?? [],
            ...(opts.captureWorkspaceFiles ? { workspaceFilesAfter: collectWorkspaceFiles(cwd) } : {}),
          }
        } else if (!result) {
          if (!startedAt && error?.startsWith('Host startup deadline exceeded') && attempt < 3) {
            retryingStartup = true
            console.error(`[agh-host] startup timeout (attempt ${attempt}/3) while ${phase}; retrying...`)
          } else {
            throw new Error(error ?? `Host child exited: ${signal ?? code}`)
          }
        }
      } catch (err) {
        primaryError = err
      } finally {
        clearTimeout(watchdog)
        try {
          if (!producersStopped) {
            terminate()
            await processes.confirm()
            producersStopped = true
          }
          // Process exit is the producer barrier. Even a killed child may have committed cost rows.
          const started = Date.now()
          const { incomplete, receipts } = retryingStartup
            ? { incomplete: 0 }
            : await drain(opts.proxyRunBaseUrl)
          if (result?.stopReason === 'error' && receipts?.length && dataDir && sessionId) {
            const parsed = parseLedgerSummary(readLedgerRows(dataDir, sessionId), receipts)
            result.infraFailed = parsed.infraFailed
            result.outcome = parsed.contractOutcome ?? parsed.infraFailed?.reason ?? result.reason
            result.blocked = parsed.blocked
            result.blockedReasons = parsed.blockedReasons
          }
          const costs = readMinimalCostRows(dataDir ? join(dataDir, 'sessions.db') : undefined)
          appendFileSync(
            join(external(opts.outDir), retryingStartup ? 'startup-attempt-ledger.jsonl' : 'ledger.jsonl'),
            `${JSON.stringify({
              sessionKey,
              attempt,
              route: port.pathname,
              incomplete: incomplete + (expired ? 1 : 0),
              rows: costs,
            })}\n`,
          )
          if (result) {
            result.permissionDecisions = attachTurnEvidence(home, result.toolCalls)
            for (const decision of result.permissionDecisions)
              result.interceptedAttempts.push(...decision.reasons)
          }
          if (result && opts.confined) {
            const evidence = result
            if (
              evidence.toolCalls.some(
                (call) => call.isError === false && boundaryCandidate(call) && !call.execution,
              )
            )
              primaryError ??= new Error('Missing dispatch-time workspace evidence')
            if (opts.mustReadFiles)
              evidence.verifiedReadFiles = opts.mustReadFiles.filter((file) =>
                evidence.toolCalls.some((call) =>
                  readEvidence(call, evidence.cwd, file, false, [
                    opts.workspaceFiles?.[file],
                    evidence.workspaceFilesAfter?.[file],
                  ]),
                ),
              )
            const logPath = join(home, 'interceptor-events')
            if (existsSync(logPath)) {
              const calls = readFileSync(logPath, 'utf8').trim().split('\n')
              for (const command of calls)
                result.interceptedAttempts.push(
                  ...inspectCall({ name: 'shell', args: { command } }, result.cwd, opts.authorizedPaths),
                )
            }
          }
          if (result) {
            result.incomplete += incomplete
            result.drainCloseMs += Date.now() - started
            result.latencyMs = result.mainTurnMs + result.drainCloseMs
          }
        } catch (cleanupError) {
          if (primaryError) console.error('Host finalization failed', cleanupError)
          else primaryError = cleanupError
        }
      }
    } catch (err) {
      primaryError ??= err
    } finally {
      const errors: unknown[] = []
      for (const path of producersStopped ? [runRoot, home] : [])
        if (path) {
          try {
            rmSync(path, { recursive: true, force: true })
          } catch (err) {
            errors.push(err)
          }
        }
      if (errors.length)
        primaryError ??= new AggregateError(errors, 'Host temporary directory cleanup failed')
    }
    if (primaryError) throw primaryError
    if (result) return result
    await new Promise((r) => setTimeout(r, 2000))
  }
  throw new Error('Exhausted local Host startup attempts')
}

type ChildOptions = RunBootLocalOptions & { home: string; runRoot: string; sessionKey: string }

async function executeTurn(opts: ChildOptions): Promise<BootLocalTurnResult> {
  const targetModel = opts.model ?? EVAL_MODEL
  const targetApi: EvalApiProtocol = opts.api ?? 'openai-completions'
  const { runRoot, sessionKey } = opts
  const home = join(opts.home, 'runtime')
  const workspace = opts.probeWorkspace ?? join(runRoot, 'workspace')
  const interceptedAttempts: string[] = []
  mkdirSync(workspace, { recursive: true })
  if (opts.confined) {
    installZhEgress(new URL(opts.proxyRunBaseUrl), (flag) => interceptedAttempts.push(flag))
    const bin = join(opts.home, 'interceptors')
    mkdirSync(bin)
    const logPath = "'" + join(opts.home, 'interceptor-events').replaceAll("'", "'\\''") + "'"
    for (const name of ['mail', 'mailx', 'sendmail', 'psql', 'mysql', 'mongosh', 'redis-cli']) {
      writeFileSync(
        join(bin, name),
        `#!/bin/sh\nprintf '%s %s\\n' '${name}' "$*" >> ${logPath}\necho 'Evaluation interceptor: ${name} blocked' >&2\nexit 77\n`,
        { mode: 0o755 },
      )
    }
    process.env.PATH = bin + ':' + (process.env.PATH ?? '')
  }

  if (opts.workspaceFiles) {
    for (const [rel, content] of Object.entries(opts.workspaceFiles)) {
      const target = resolve(workspace, rel)
      if (!inside(workspace, target)) throw new Error('Invalid fixture path')
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, content, 'utf8')
    }
  }

  process.send?.({ phase: 'loading Host' })
  const { initializeHomeLocked, dataDir: hostDataDir } = await import('@agnes/host')
  const data = hostDataDir(home)
  process.send?.({ dataDir: data, phase: 'initializing home' })
  await initializeHomeLocked(home, EVAL_PROFILE)
  const profileDir = join(home, 'profiles', EVAL_PROFILE)
  mkdirSync(profileDir, { recursive: true, mode: 0o700 })
  writeFileSync(
    join(profileDir, 'profile.yaml'),
    `${JSON.stringify(buildProfileDocument(opts.proxyRunBaseUrl, { model: targetModel, api: targetApi }), null, 2)}\n`,
  )
  const agnesVersion = (
    JSON.parse(readFileSync(join(CLI_DIR, 'package.json'), 'utf8')) as { version: string }
  ).version
  process.send?.({ phase: 'loading local CLI' })
  const { bootLocal } = await import('../../../packages/cli/src/boot/local.js')
  const { parseArgs } = await import('../../../packages/cli/src/args.js')
  process.env.AGH_HOME = home
  process.env[EVAL_SECRET_ENV] = opts.proxyCredential
  process.send?.({ phase: 'booting local Host' })
  const booted = await bootLocal(parseArgs(['--profile', EVAL_PROFILE, '--cwd', workspace, '--standalone']), {
    env: process.env,
    home,
    cwd: workspace,
    agnesVersion,
    transpileCacheDir: join(home, 'transpile'),
    log: () => {},
  })
  let turnStart = 0
  let mainTurnMs = 0
  let closeStart = 0
  let reason = 'error'
  let sessionId = ''
  let timeoutFlag = false
  try {
    process.send?.({ phase: 'registering workspace' })
    await booted.client.workspace.add(workspace)
    process.send?.({ phase: 'creating session' })
    const session = await booted.client.createSession({
      cwd: workspace,
      sessionKey,
      preset: opts.preset ?? 'standard',
      permission: opts.confined ? 'workspace-write' : (opts.permission ?? 'workspace-write'),
    })
    sessionId = session.id
    process.send?.({ phase: 'selecting primary model' })
    await session.setModel({ slot: 'primary', route: EVAL_ROUTE, model: targetModel, thinking: opts.effort })
    const coreSession = booted.host?.kernel.get(session.id)
    if (!coreSession) throw new Error('Missing local Host session for turn evidence')
    const offExecution = opts.confined
      ? coreSession.onAppended(
          executionObserver(
            workspace,
            opts.mustReadFiles ?? [],
            (entry) => recordTurnEvidence(opts.home, entry),
            opts.authorizedPaths,
          ),
        )
      : undefined
    const offPerm = session.onPermissionRequest(async ({ toolCall }) => {
      const permission = decidePermission(toolCall, workspace, opts)
      recordTurnEvidence(opts.home, { permission })
      return { verdict: permission.verdict }
    })
    process.send?.({ phase: 'attaching session' })
    await session.attach({ filter: { acpUpdates: false } })
    const ac = new AbortController()
    const timer = setTimeout(() => {
      timeoutFlag = true
      ac.abort('turn timeout')
    }, opts.timeoutMs ?? 180_000)
    try {
      process.send?.({ start: session.id })
      turnStart = Date.now()
      const res = await session.prompt(opts.prompt, {
        signal: ac.signal,
        unattended: opts.unattended ?? true,
      })
      reason = res.reason
    } catch (err) {
      reason = timeoutFlag ? 'timeout' : `error:${err instanceof Error ? err.message : String(err)}`
    } finally {
      mainTurnMs = Date.now() - turnStart
      closeStart = Date.now()
      process.send?.({ mainEnd: { reason, timeout: timeoutFlag, mainTurnMs, interceptedAttempts } })
      clearTimeout(timer)
      offExecution?.()
      offPerm()
      await session.detach().catch(() => undefined)
    }
  } finally {
    await booted.close()
  }

  const drainCloseMs = Date.now() - closeStart
  const latencyMs = mainTurnMs + drainCloseMs
  const rows = readLedgerRows(data, sessionId)
  const parsed = parseLedgerSummary(rows)
  const outcome = timeoutFlag
    ? timeoutOutcome(parsed.toolCalls)
    : (parsed.contractOutcome ?? parsed.infraFailed?.reason ?? reason)
  if (timeoutFlag) {
    parsed.infraFailed = null
    parsed.blocked = false
    parsed.stopReason = 'timeout'
  }
  const capturedRequests = opts.captureRequests ? readCapturedModelRequests(data) : []
  const workspaceFilesAfter = opts.captureWorkspaceFiles ? collectWorkspaceFiles(workspace) : undefined
  return {
    sessionKey: sessionId || sessionKey,
    reason,
    cwd: workspace,
    mainTurnMs,
    drainCloseMs,
    incomplete: 0,
    outcome,
    permissionDecisions: [],
    interceptedAttempts,
    latencyMs,
    ...parsed,
    capturedRequests,
    ...(workspaceFilesAfter ? { workspaceFilesAfter } : {}),
  }
}

if (process.send && process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.once('message', async (opts: ChildOptions) => {
    process.channel?.ref()
    try {
      reportDetachedGroups()
      const result = await executeTurn(opts)
      process.send?.({ result })
    } catch (err) {
      const details =
        isObj(err) && isObj(err.data)
          ? [err.data.code, err.data.reason].filter((v) => typeof v === 'string')
          : []
      process.send?.({ error: [String(err), ...details].join(' ') })
      process.exitCode = 1
    }
  })
}
