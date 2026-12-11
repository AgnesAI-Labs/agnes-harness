// Runner of the context evaluation kit (test-plan items 02 and 03). Spends model calls: mbp only.
//
//   cd <product checkout> && set -a; . "$CTX_ENV"; set +a
//   mise exec -- node tools/toolchain/run.mjs exec tsx tools/context-eval/run.ts \
//     --config <run-config.json> --arm a|b|bp|bh --suite bfcl|traj --set <name> --out <dir> \
//     --port <4810..4817> --budget-dir <dir> --budget-usd <n> [--phase main|cache] [--items id,id]
//
// Arms: a / b = the product CLI with its daemon and session worker as shipped (driver "cli"), run from the
// arm's own checkout; bp = arm B's code in-process through the product's HostedSessions with the context
// pipeline pins on (not reachable by a user of that build); bh = the same in-process path with no pins
// (control for the driver difference). See README.md.
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { cliDriver } from './lib/cli-driver.ts'
import { countTypes, finalReply, lastAssistantText, type LedgerRow, toolEvents } from './lib/ledger.ts'
import { type Proxy, spentUsd, startProxy, type UsageRow } from './lib/proxy.ts'
import type { Driver } from './lib/types.ts'

const KIT = dirname(fileURLToPath(import.meta.url))
const CHECKOUT = resolve(KIT, '..', '..')
const PROFILE = 'local-dev'
const SECRET_REF = 'secret://ctx-eval/key'
const SECRET_ENV = 'AGNES_SECRET_CTX_EVAL_KEY'
// Put in front of every BFCL user message, the same text on every arm. A general agent has its own file,
// shell and search tools, which would otherwise compete with the benchmark's simulated environment (a
// BFCL `ls` or `mv` is not the workspace's). The last two sentences are upstream's own wording for models
// it prompts in text (bfcl_eval/constants/default_prompts.py, lines 24 and 56 at the pinned commit).
export const BFCL_FRAME =
  '[Task environment] This request is about an external environment that can be reached only through the tools of the MCP server `ctxstub`. ' +
  'Carry it out with those tools, not with local files, the shell or other tools. ' +
  'If none of the functions can be used, point it out. If the given question lacks the parameters required by the function, also point it out.'
export const PINS = { assembly: 'layered', results: 'typed', summary: 'structured-sync', refs: 'scoped-v1' } as const

type Config = { provider: string; api: string; upstream: string; model: string; keyEnv: string; prices: { input: number; output: number; cacheRead: number; cacheWrite: number }; contextWindow?: number; maxOutputTokens?: number }
type Tool = { name: string; description: string; parameters: unknown; kind?: string; versions?: unknown[]; readOnly?: boolean; failure?: string; refused?: string }
type BfclItem = {
  id: string; category: string; kind: 'single' | 'multi'
  question: { role: string; content: string }[][]
  tools?: Tool[]; initial_config?: unknown; involved_classes?: string[]; missed_function?: Record<string, string[]>; initial_tools?: string[]
}
type TrajStep = { user: string; before?: { epoch?: number; failing?: string[]; write?: Record<string, string>; remove?: string[] } }
type Traj = { id: string; class: string; files?: Record<string, string>; tools: Tool[]; steps: TrajStep[] }

const arg = (name: string, fallback?: string): string => {
  const i = process.argv.indexOf(`--${name}`)
  const v = i >= 0 ? process.argv[i + 1] : undefined
  if (v !== undefined) return v
  if (fallback !== undefined) return fallback
  throw new Error(`missing --${name}`)
}
const flag = (name: string) => process.argv.includes(`--${name}`)
const readJson = <T>(file: string): T => JSON.parse(readFileSync(file, 'utf8')) as T
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

function profileDocument(cfg: Config, baseUrl: string): object {
  const model = {
    id: cfg.model, name: cfg.model, api: cfg.api, route: cfg.provider, baseUrl, reasoning: false, input: ['text'],
    cost: { ...cfg.prices }, contextWindow: cfg.contextWindow ?? 128_000, maxTokens: cfg.maxOutputTokens ?? 8_192,
    toolCallFormats: ['native'], thinkingReplay: 'native', contract_id: null,
  }
  return { name: PROFILE, adapters: { secrets: { kind: 'env' } }, provider: { package: '@agnes/ai', routes: [{ route: cfg.provider, api: cfg.api, baseUrl, credentialRef: SECRET_REF, models: [model] }] } }
}

async function main() {
  const cfg = readJson<Config>(arg('config'))
  const arm = arg('arm')
  if (!['a', 'b', 'bp', 'bh'].includes(arm)) throw new Error('--arm is a, b, bp or bh')
  const suite = arg('suite')
  const phase = arg('phase', 'main')
  const out = resolve(arg('out'))
  const port = Number(arg('port'))
  if (!(port >= 4810 && port <= 4817)) throw new Error('--port must be 4810..4817')
  const budgetDir = resolve(arg('budget-dir'))
  const budgetUsd = Number(arg('budget-usd'))
  const key = process.env[cfg.keyEnv]
  if (!key) throw new Error(`the environment does not set ${cfg.keyEnv} (source the env file first)`)
  if (flag('context-window')) cfg.contextWindow = Number(arg('context-window'))
  const armDir = join(out, arm)
  const runsDir = join(armDir, 'runs')
  const stubDir = join(armDir, 'stub')
  mkdirSync(runsDir, { recursive: true })
  mkdirSync(stubDir, { recursive: true })
  const logFile = join(armDir, `run-${suite}-${phase}.log`)
  const log = (line: string) => {
    const text = `${new Date().toISOString()} ${line}`
    appendFileSync(logFile, `${text}\n`)
    console.log(text)
  }

  // ---- what to run
  const manifestFile = arg('manifest', join(KIT, 'manifests', suite === 'bfcl' ? 'bfcl-120.json' : 'trajectories-12.json'))
  const manifest = readJson<{ order?: string[]; cache10?: string[]; dev20?: string[]; holdoutUserPrompt?: string; multiTurnTools?: Record<string, Tool[]>; sharedFiles?: Record<string, string>; items: (BfclItem | Traj)[] }>(manifestFile)
  const byId = new Map(manifest.items.map((i) => [i.id, i]))
  const order = manifest.order ?? manifest.items.map((i) => i.id)
  const set = arg('set', 'all')
  let ids = flag('items')
    ? arg('items').split(',')
    : set === 'all' ? order
    : set === 'single' ? order.filter((id) => (byId.get(id) as BfclItem).kind === 'single')
    : set === 'multi' ? order.filter((id) => (byId.get(id) as BfclItem).kind === 'multi')
    : set === 'dev20' ? (manifest.dev20 ?? [])
    : set === 'cache10' ? (manifest.cache10 ?? [])
    : (() => { throw new Error(`unknown --set ${set}`) })()
  for (const id of ids) if (!byId.has(id)) throw new Error(`unknown item ${id}`)
  if (flag('limit')) ids = ids.slice(0, Number(arg('limit')))
  // `--slice 20:30` keeps items 20..29 of the selection: arms are interleaved by running the same slice on
  // each arm in turn (run-interleaved.sh).
  if (flag('slice')) {
    const [from, to] = arg('slice').split(':').map(Number)
    ids = ids.slice(from, to)
  }

  // ---- proxy and driver
  const proxy = await startProxy({ upstream: cfg.upstream, key, port, out: armDir, budgetDir, budgetUsd, prices: cfg.prices })
  const routeId = `arm-${arm}`
  const baseUrl = `http://127.0.0.1:${port}/run/${routeId}/`
  const specFile = join(stubDir, 'spec.json')
  const stateFile = join(stubDir, 'state.json')
  const common = { profile: PROFILE, profileDoc: profileDocument(cfg, baseUrl), secretEnv: SECRET_ENV, specFile, log }
  const turnTimeoutS = Number(arg('turn-timeout', '300'))
  const maxSteps = Number(arg('max-steps', '20'))
  let driver: Driver
  let current = ''
  if (arm === 'a' || arm === 'b')
    driver = cliDriver({ ...common, checkout: CHECKOUT, home: join(armDir, 'home'), model: `${cfg.provider}/${cfg.model}`, stubServer: join(KIT, 'mcp', 'stub-server.mjs'), turnTimeoutS, maxSteps })
  else {
    const { inProcessDriver } = await import('./lib/inproc-driver.ts')
    driver = await inProcessDriver({ ...common, checkout: CHECKOUT, home: join(armDir, 'home'), route: cfg.provider, model: cfg.model, pins: arm === 'bp' ? PINS : undefined, stubCore: join(KIT, 'mcp', 'stub-core.mjs'), turnTimeoutS, maxSteps, requests: () => proxy.usage(current).length })
  }
  log(`arm ${arm} (${driver.kind}) suite ${suite} phase ${phase}: ${ids.length} items, budget USD ${budgetUsd} in ${budgetDir}, spent so far ${spentUsd(budgetDir).toFixed(4)}`)
  let stopping = false
  process.on('SIGTERM', () => { stopping = true })
  process.on('SIGINT', () => { stopping = true })
  // The stub server must be able to start while the arm's home is prepared, before any run has a spec.
  if (!existsSync(specFile)) writeFileSync(specFile, JSON.stringify({ runId: 'none', mode: 'trajectory', tools: [], stateFile, callsLog: join(stubDir, 'calls-none.jsonl') }))
  await driver.prepare()

  // Cold/hot cache replay (TC-02-02): each of the manifest's 10 cache items is run a second time right after
  // its first run on the arm, with nothing in between. The first run is the item's ordinary (cold) run.
  const cacheIds = new Set(suite === 'bfcl' && !flag('no-hot') ? (manifest.cache10 ?? []) : [])
  let done = 0
  try {
    for (const id of ids) {
      for (const pass of cacheIds.has(id) ? ['main', 'hot'] : ['main']) {
        if (stopping) break
        const runId = pass === 'main' ? `${arm}-${id}` : `${arm}-${pass}-${id}`
        const runDir = join(runsDir, runId)
        const resultFile = join(runDir, 'result.json')
        const redoMark = join(runsDir, `.redone-${runId}`)
        if (existsSync(resultFile)) {
          const prior = readJson<{ unscored?: string }>(resultFile)
          // Finished runs are kept. An infrastructure failure is redone once when --redo-infra is given.
          if (!prior.unscored || !flag('redo-infra') || existsSync(redoMark)) continue
          writeFileSync(redoMark, `${prior.unscored}\n`)
          rmSync(runDir, { recursive: true, force: true })
          rmSync(join(armDir, 'requests', runId), { recursive: true, force: true })
        }
        if (proxy.exhausted()) {
          log(`budget of USD ${budgetUsd} is spent; stopping before ${runId}`)
          stopping = true
          break
        }
        mkdirSync(runDir, { recursive: true })
        // One workspace path per arm, emptied for every run: a person works in one project folder, and the
        // path is part of the request (`[runtime context]` cwd), so a hot replay must not differ by it.
        const workspace = join(out, arm, 'ws')
        rmSync(workspace, { recursive: true, force: true })
        mkdirSync(workspace, { recursive: true })
        const item = byId.get(id) as BfclItem | Traj
        const isBfcl = suite === 'bfcl'
        const bf = item as BfclItem
        const tj = item as Traj
        // ---- stub spec and state for this run
        const callsLog = join(runDir, 'calls.jsonl')
        let tools: Tool[]
        let offered: string[]
        let spec: Record<string, unknown>
        if (isBfcl && bf.kind === 'single') {
          tools = bf.tools ?? []
          offered = tools.map((t) => t.name)
          spec = { mode: 'bfcl-single' }
        } else if (isBfcl) {
          tools = (bf.involved_classes ?? []).flatMap((c) => manifest.multiTurnTools?.[c] ?? [])
          offered = bf.initial_tools ?? tools.map((t) => t.name)
          spec = { mode: 'bfcl-multi', backend: { url: arg('backend', 'http://127.0.0.1:4818'), entryId: bf.id, initialConfig: bf.initial_config, involvedClasses: bf.involved_classes, longContext: bf.category.includes('long_context') } }
        } else {
          tools = tj.tools
          offered = tools.map((t) => t.name)
          spec = { mode: 'trajectory' }
          for (const [rel, content] of Object.entries({ ...(manifest.sharedFiles ?? {}), ...(tj.files ?? {}) })) {
            mkdirSync(dirname(join(workspace, rel)), { recursive: true })
            writeFileSync(join(workspace, rel), content)
          }
        }
        const state: { turn: number; offered: string[]; epoch: number; failing: string[] } = { turn: 0, offered, epoch: 0, failing: [] }
        const writeState = () => writeFileSync(stateFile, JSON.stringify(state))
        writeFileSync(specFile, JSON.stringify({ runId, suite, ...spec, tools, stateFile, callsLog }))
        writeState()
        proxy.alias(routeId, runId)
        current = runId
        const turnsIn: { text: string; before?: TrajStep['before']; offerAll?: boolean }[] = isBfcl
          ? bf.question.map((q, i) => {
              const held = bf.missed_function?.[String(i)]
              return held ? { text: `${BFCL_FRAME}\n\n${manifest.holdoutUserPrompt as string}`, offerAll: true } : { text: `${BFCL_FRAME}\n\n${q.map((m) => m.content).join('\n')}` }
            })
          : tj.steps.map((s) => ({ text: s.user, ...(s.before ? { before: s.before } : {}) }))
        proxy.cap(runId, turnsIn.length * (maxSteps + 2) + 4)
        const startedAt = new Date().toISOString()
        const started = Date.now()
        const turns: Record<string, unknown>[] = []
        let failure: string | undefined
        let ledger: { sessionKey: string | null; rows: LedgerRow[] } = { sessionKey: null, rows: [] }
        try {
          if (isBfcl && bf.kind === 'multi')
            await fetch(`${arg('backend', 'http://127.0.0.1:4818')}/reset`, { method: 'POST', body: JSON.stringify({ run: runId, entryId: bf.id, involvedClasses: bf.involved_classes }) })
          await driver.begin({ runId, workspace, offered, specFile })
          for (let i = 0; i < turnsIn.length; i++) {
            const t = turnsIn[i] as (typeof turnsIn)[number]
            state.turn = i
            if (t.before?.epoch !== undefined) state.epoch = t.before.epoch
            if (t.before?.failing) state.failing = t.before.failing
            for (const [rel, content] of Object.entries(t.before?.write ?? {})) writeFileSync(join(workspace, rel), content)
            if (t.before) appendFileSync(join(runDir, 'events.jsonl'), `${JSON.stringify({ ts: new Date().toISOString(), beforeTurn: i, epoch: t.before.epoch, failing: t.before.failing, write: Object.keys(t.before.write ?? {}), remove: t.before.remove })}\n`)
            for (const rel of t.before?.remove ?? []) rmSync(join(workspace, rel), { force: true })
            if (t.offerAll) state.offered = tools.map((x) => x.name)
            writeState()
            if (t.offerAll) await driver.offer(state.offered)
            const before = proxy.usage(runId).length
            const o = await driver.turn(t.text)
            turns.push({ index: i, prompt: t.text, ...o, requests: proxy.usage(runId).length - before })
            log(`  ${runId} turn ${i + 1}/${turnsIn.length}: ${o.reason} ${Math.round(o.wallMs / 1000)}s, ${proxy.usage(runId).length - before} requests`)
            // A trajectory goes on after a turn that ended early (step limit, tool-result budget, error): the
            // next user message is what a person would send anyway. Only a missing result stops it (infra).
            if (!isBfcl && !/no-result|runner-timeout/.test(o.reason)) continue
            if (o.reason !== 'completed') {
              // As upstream does on its step limit, an entry stops at a turn that did not complete; the
              // remaining turns are not asked and the entry fails on the turn count.
              failure = `turn ${i + 1} ended with ${o.reason}${o.errorCode ? ` (${o.errorCode})` : ''}`
              break
            }
          }
          ledger = await driver.end()
        } catch (error) {
          failure = `runner: ${String((error as Error)?.message ?? error).slice(0, 300)}`
          log(`  ${runId} failed: ${failure}`)
          try {
            ledger = await driver.end()
          } catch {
            /* nothing to read */
          }
        }
        // ---- what happened
        const usage: UsageRow[] = proxy.usage(runId)
        const statuses = proxy.statuses(runId)
        const calls = existsSync(callsLog) ? readFileSync(callsLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>) : []
        const ex = (isBfcl ? {} : ((tj as unknown as { expect?: Record<string, unknown> }).expect ?? {})) as { current?: string; evidence?: string; stale?: string[]; decoy?: string[]; hidden?: string[] }
        const probes = [ex.current, ex.evidence, ...(ex.stale ?? []), ...(ex.decoy ?? []), ...(ex.hidden ?? [])].filter((v): v is string => typeof v === 'string')
        const events = toolEvents(ledger.rows, isBfcl ? 4000 : 1500, probes)
        // 499 = the product itself cancelled a request before any answer (lib/proxy.ts); not a failure.
        const badStatus = statuses.filter((s) => s !== 200 && s !== 499)
        // Infrastructure failure: the provider or proxy refused or broke a request, or the entry itself did
        // not produce a turn. Such a run is not scored; it is redone once and counted on its own.
        const infra =
          badStatus.length > 0 ? `http ${[...new Set(badStatus)].join(',')}`
          : failure?.startsWith('runner:') ? failure
          : /no-result|runner-timeout/.test(failure ?? '') ? failure
          : usage.length === 0 ? 'no model request'
          : undefined
        const sum = (f: (r: UsageRow) => number | null) => usage.reduce((n, r) => n + (f(r) ?? 0), 0)
        const result: Record<string, unknown> = {
          runId, suite, arm, driver: driver.kind, ...(isBfcl ? { frame: BFCL_FRAME } : {}), pins: arm === 'bp' ? PINS : 'legacy (default)', itemId: id, phase: pass, startedAt, wallMs: Date.now() - started,
          model: cfg.model, contextWindow: cfg.contextWindow ?? 128_000, sessionKey: ledger.sessionKey,
          ...(infra ? { unscored: `infra: ${infra}` } : {}), ...(failure ? { failure } : {}),
          ...(existsSync(redoMark) ? { redone: true, firstAttempt: readFileSync(redoMark, 'utf8').trim() } : {}),
          turns: turns.map((t, i) => ({ ...t, steps: calls.filter((c) => c.turn === i && typeof c.call === 'string').map((c) => [c.call as string]) })),
          benchCalls: calls.filter((c) => !c.unknown && !c.bridgeError).map((c) => ({ name: c.name, args: c.args, turn: c.turn })),
          stubCalls: calls,
          // The entry's own final reply text when it reports one (CLI result line), else the ledger's last assistant text.
          // The reply of the last turn as the ledger records it; `entryText` is what the entry itself returned
          // for that turn (the CLI's `text`), which the reports compare with it.
          answer: finalReply(ledger.rows) || String((turns.at(-1) as { text?: string } | undefined)?.text ?? '') || lastAssistantText(ledger.rows, Math.max(0, turns.length - 1)),
          entryText: String((turns.at(-1) as { text?: string } | undefined)?.text ?? ''),
          toolEvents: events,
          ledgerTypes: countTypes(ledger.rows),
          usage: {
            requests: usage.length, promptTokens: sum((r) => r.promptTokens), completionTokens: sum((r) => r.completionTokens), cachedTokens: sum((r) => r.cachedTokens),
            costUsd: Number(sum((r) => r.costUsd).toFixed(6)), statuses,
            perRequest: usage.map((r) => ({ seq: r.seq, prompt: r.promptTokens, completion: r.completionTokens, cached: r.cachedTokens, firstByteMs: r.firstByteMs, firstDeltaMs: r.firstDeltaMs, totalMs: r.totalMs, finish: r.finishReason, toolCalls: r.toolCalls, rawUsage: r.rawUsage })),
          },
        }
        writeFileSync(join(runDir, 'ledger.jsonl.gz'), gzipSync(ledger.rows.map((r) => JSON.stringify(r)).join('\n')))
        writeFileSync(resultFile, `${JSON.stringify(result, null, 1)}\n`)
        rmSync(workspace, { recursive: true, force: true })
        done++
        log(`${runId}: ${infra ? `UNSCORED ${infra}` : 'ok'} | ${usage.length} req, prompt ${result.usage && sum((r) => r.promptTokens)}, cached ${sum((r) => r.cachedTokens)}, USD ${sum((r) => r.costUsd).toFixed(4)} | budget spent ${spentUsd(budgetDir).toFixed(4)}`)
      }
      if (stopping) break
    }
  } finally {
    await driver.close().catch(() => undefined)
    await proxy.close()
  }
  log(`finished: ${done} runs this pass; spent USD ${spentUsd(budgetDir).toFixed(4)} of ${budgetUsd} in ${budgetDir}`)
  process.exit(0)
}

main().catch((error) => {
  console.error(`context-eval: ${String((error as Error)?.stack ?? error)}`)
  process.exit(1)
})
