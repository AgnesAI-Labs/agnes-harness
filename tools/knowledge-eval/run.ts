// End-to-end runner for evaluation item #24 (knowledge base: evidence, updates, corrections).
//
// COST WARNING: every item is a full unattended agent turn on a real model.
//
// One run = one item of the material folder (prepare.py materialize), one arm, one repetition, in a fresh
// AGH home and a fresh throwaway workspace. The host is embedded through `bootLocal --standalone` (as
// tools/rsi-eval/agh/launch.ts does), preset `standard`, permission `full-access`, unattended; memory is left
// at its default (off) and no other feature is switched on. Model traffic goes through the usage proxy
// (tools/rsi-eval/usage-proxy.ts) at /run/<runId>/ so tokens and cost are recorded per run.
//
// Arms. An arm decides only how the source material reaches the agent and the one sentence of the prompt
// that says where it is (`ARMS` below); the question text, the rest of the instruction, the model and the
// scoring are the same. Arm A (`a`, no knowledge base) copies `<material>/<item>/workspace/` into the
// workspace as plain files. Arm B (`b`) leaves the workspace empty: before boot it installs and enables the
// plugin with the CLI itself (`agh plugins add file:./bundled-plugins/knowledge --yes` against the item's home,
// served by that home's daemon, which is stopped again) and writes the item's material into the knowledge
// plugin's library file of that workspace (kb-load.ts; chain items copy the replayed snapshot given by --kb);
// after boot it checks the plugin is enabled and active in the embedded host, before the session is created;
// after the run it checks that the plugin's private directory holds only the preloaded files. Its material
// sentence comes from prompts-arm-b.json.
//
// Usage, from the repository root (after install and the native builds, see AGENTS.md):
//
//   export RSI_EVAL_API_KEY=...       # the variable the run config names as keyEnv
//   node tools/toolchain/run.mjs exec tsx tools/knowledge-eval/run.ts --config <run-config.json> \
//     --material <material folder> --out <output folder> [--arm a] [--rep 1] [--items id,id] \
//     [--limit n] [--shard i/n] [--budget-usd 10] [--timeout-ms 900000] [--max-requests 100] [--kb <dir>]
//
// Results: <out>/<runId>/result.json (answer, end reason, tool calls, cost) and transcript.json (every
// assistant text and tool call with a short preview of its result). A finished run is skipped when the
// command is started again; a run ended by the infrastructure (infraFromLedger / infraFromStatuses) or
// blocked by the host's verifier is noted in <out>/redo.jsonl and redone once on the next start, under a
// new proxy id, so what the failed attempt spent is kept apart. Unscored is not zero: judge.ts and
// score.py leave such runs out and count them.

import { execFile } from 'node:child_process'
import {
  appendFileSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import type { LedgerRow } from '../rsi-eval/agh/run-agh.js'
import { blockedReasons } from '../rsi-eval/blocked.js'
import { infraFromLedger, infraFromStatuses } from '../rsi-eval/infra.js'
import type { UsageRow } from '../rsi-eval/types.js'
import { loadBenchmark } from './kb-load.js'
import {
  type Knowledge,
  loadKnowledge,
  otherWorkspace,
  PACKAGE_ID,
  PRODUCT,
  preparedLibrary,
} from './kb-store.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const execFileP = promisify(execFile)
const PACKAGES = join(HERE, '..', '..', 'packages')
const CLI = join(PACKAGES, 'cli')
const KNOWLEDGE_REF = 'file:./bundled-plugins/knowledge'
const INSTALL_ATTEMPTS = 3
const PROFILE = 'local-dev'
const SECRET_REF = 'secret://knowledge-eval/key'
const SECRET_ENV = 'AGNES_SECRET_KNOWLEDGE_EVAL_KEY'

// ------------------------------------------------------------------ pure parts

export type RunConfig = {
  provider: string
  api: string
  upstream: string
  model: string
  keyEnv: string
  prices: { input: number; output: number; cacheRead: number; cacheWrite: number }
  proxyPort: number
  contextWindow?: number
  maxOutputTokens?: number
}

export type Item = {
  id: string
  benchmark: 'longmemeval' | 'memoryagentbench' | 'chains'
  stratum: string
  question: string
  answer: string | string[]
  material: string
  /** A key of prompts.json: longmemeval, memoryagentbench (prepare.py) or chainsZh, chainsEn (chains.py). */
  promptTemplate: string
  promptFields: Record<string, string>
  abstention?: boolean
  questionType?: string
}

export type Prompts = Record<string, string>

export type ArmInput = {
  item: Item
  materialDir: string
  workspace: string
  home: string
  /** The home's data directory, where plugin state lives. */
  dataDir: string
  /** kb-load.ts output for chain items (arm b). */
  kb?: string
}

/** What arm b reads from the embedded host to check the plugin is part of it. */
export type BootedHost = {
  profile: { packages: { id: string; enabled: boolean }[] }
  pluginGenerationStatus?(): Promise<{ plugins: { id: string; state: string }[] } | undefined>
}

export type Arm = {
  name: string
  /** The sentence that says where the material is, per benchmark (`{material}` in the prompt template). */
  materialSentence: (item: Item, prompts: Prompts) => string
  /** Puts the item's material where the agent can reach it, before the host boots. */
  prepare: (input: ArmInput) => Promise<void>
  /** Runs once the host is up, before the session is created. */
  afterBoot?: (input: { client: unknown; host: unknown }) => Promise<void>
  /** Checks the home after the run, before the workspace is removed; returns a problem or undefined. */
  afterRun?: (input: ArmInput) => Promise<string | undefined>
}

let knowledge: Promise<Knowledge | undefined> | undefined
async function knowledgeModules(): Promise<Knowledge> {
  knowledge ??= loadKnowledge()
  const k = await knowledge
  if (!k) throw new Error(`knowledge plugin not present in ${PRODUCT}`)
  return k
}

type KbIndex = { snapshots: Record<string, { decoys: string[] }> }
const kbIndex = (kb: string) => JSON.parse(readFileSync(join(kb, 'index.json'), 'utf8')) as KbIndex

/** The library files arm b writes for one item: its workspace's, then other workspaces' (chain decoys). */
export function armBFiles(k: Pick<Knowledge, 'library'>, input: ArmInput, workspaceRoot: string) {
  const own = {
    from: input.kb ? join(input.kb, `${input.item.material}.db`) : undefined,
    to: k.library(input.dataDir, workspaceRoot),
  }
  if (input.item.benchmark !== 'chains') return [own]
  if (!input.kb) throw new Error('arm b chain items need --kb <kb-load.ts output>')
  const decoys = kbIndex(input.kb).snapshots[input.item.material]?.decoys
  if (!decoys) throw new Error(`no snapshot for ${input.item.material} in ${input.kb}`)
  const kb = input.kb
  return [
    own,
    ...decoys.map((ws) => ({
      from: join(kb, 'decoys', `${ws}.db`),
      to: k.library(input.dataDir, otherWorkspace(ws)),
    })),
  ]
}

/**
 * `agh plugins add file:./bundled-plugins/knowledge --yes` with the CLI itself, against the item's home, before
 * the host boots. Package administration is served by the daemon only (an embedded `bootLocal` host registers
 * no `_agnes/v1/packages.*` method), so the command starts the home's daemon, which installs, trusts and
 * enables the package; the daemon is stopped again, and the embedded host then loads the installed package
 * the way it loads every installed, enabled one. Needs the CLI's local build (`--filter @agnes/cli build:local`).
 */
async function installKnowledgePlugin(home: string, cwd: string): Promise<void> {
  const agh = (...args: string[]) => {
    // The profile goes in the environment: a leading `--profile` makes the CLI read the rest as a prompt.
    const run = execFileP(process.execPath, [join(PRODUCT, 'agnes.mjs'), ...args], {
      cwd,
      env: { ...process.env, AGH_HOME: home, AGNES_PROFILE: PROFILE },
      timeout: 240_000,
      maxBuffer: 4 * 1024 * 1024,
    })
    // An open stdin is read as text to append to a prompt; the commands here take none.
    run.child.stdin?.end()
    return run
  }
  // On a loaded machine the daemon can miss its readiness deadline or fail a step; the same command is
  // tried again (a second run finds the package installed and finishes trusting and enabling it).
  let said = ''
  for (let attempt = 1; attempt <= INSTALL_ATTEMPTS; attempt++) {
    try {
      const { stdout, stderr } = await agh('plugins', 'add', KNOWLEDGE_REF, '--yes')
      said = `${stdout}${stderr}`
    } catch (e) {
      const out = e as { stdout?: string; stderr?: string; message?: string }
      said = `agh plugins add failed: ${`${out.stdout ?? ''}${out.stderr ?? ''}`.slice(-400) || out.message}`
    } finally {
      await agh('daemon', 'stop').catch(() => undefined)
    }
    if (/desired enabled; actual running; trusted true|already installed, trusted and running/.test(said))
      return
    console.error(`knowledge plugin install attempt ${attempt}/${INSTALL_ATTEMPTS}: ${said.slice(-300)}`)
  }
  throw new Error(`${PACKAGE_ID} is not enabled and running after install: ${said.slice(-400)}`)
}

/** The embedded host must have the installed plugin enabled and active in its current generation. */
async function checkKnowledgePlugin(host: unknown): Promise<void> {
  const h = host as BootedHost | undefined
  const row = h?.profile.packages.find((p) => p.id === PACKAGE_ID)
  const state = (await h?.pluginGenerationStatus?.())?.plugins.find((p) => p.id === PACKAGE_ID)?.state
  if (!row?.enabled || state !== 'active')
    throw new Error(
      `${PACKAGE_ID} is not enabled and active in the host: enabled=${row?.enabled} state=${state}`,
    )
}

/** What the plugin's private directory may hold after a run: the preloaded files and their WAL companions. */
export function unexpectedState(names: readonly string[], preloaded: readonly string[]): string[] {
  const allowed = new Set(preloaded.flatMap((name) => [name, `${name}-wal`, `${name}-shm`]))
  return [...names.filter((name) => !allowed.has(name)), ...preloaded.filter((name) => !names.includes(name))]
}

const promptsArmB = () =>
  JSON.parse(readFileSync(join(HERE, 'prompts-arm-b.json'), 'utf8')) as Record<string, string>

export const ARMS: Record<string, Arm> = {
  a: {
    name: 'a',
    materialSentence: (item, prompts) => {
      const sentence = prompts[`${item.promptTemplate}MaterialArmA`]
      if (!sentence) throw new Error(`no arm A material sentence for ${item.promptTemplate}`)
      return sentence
    },
    prepare: async ({ item, materialDir, workspace }) => {
      cpSync(join(materialDir, item.material, 'workspace'), workspace, { recursive: true })
    },
  },
  b: {
    name: 'b',
    materialSentence: (item) => {
      const sentence = promptsArmB()[`${item.promptTemplate}MaterialArmB`]
      if (!sentence) throw new Error(`no arm B material sentence for ${item.promptTemplate}`)
      return sentence
    },
    prepare: async (input) => {
      await installKnowledgePlugin(input.home, input.workspace)
      const k = await knowledgeModules()
      const files = armBFiles(k, input, realpathSync(input.workspace))
      preparedLibrary(k, input.dataDir, input.workspace)
      if (input.item.benchmark === 'chains') {
        for (const { from, to } of files) if (from) copyFileSync(from, to)
        return
      }
      const store = k.open(files[0]?.to as string)
      try {
        loadBenchmark(store, join(input.materialDir, input.item.material, 'workspace'))
      } finally {
        store.close()
      }
    },
    afterBoot: async ({ host }) => checkKnowledgePlugin(host),
    afterRun: async (input) => {
      const k = await knowledgeModules()
      const preloaded = armBFiles(k, input, realpathSync(input.workspace)).map((f) => basename(f.to))
      const stateDir = k.stateDir(input.dataDir)
      const odd = unexpectedState(existsSync(stateDir) ? readdirSync(stateDir) : [], preloaded)
      return odd.length
        ? `knowledge library: unexpected or missing files in the plugin directory: ${odd.join(', ')}`
        : undefined
    },
  },
}

/** The prompt of one item: the benchmark's template with the arm's material sentence and the item's fields. */
export function buildPrompt(item: Item, prompts: Prompts, arm: Arm): string {
  const template = prompts[item.promptTemplate]
  if (!template) throw new Error(`no prompt template ${item.promptTemplate}`)
  const fields: Record<string, string> = {
    ...item.promptFields,
    material: arm.materialSentence(item, prompts),
  }
  return template.replace(/\{(\w+)\}/g, (whole, name: string) => {
    const value = fields[name]
    if (value === undefined) throw new Error(`prompt field ${name} missing for ${item.id}`)
    return value
  })
}

export const runIdOf = (arm: string, item: string, rep: number): string =>
  `${arm}-r${rep}-${item.replace(/[^A-Za-z0-9_-]/g, '_')}`

export const proxyIdOf = (runId: string, attempt: number): string =>
  attempt === 0 ? runId : `${runId}~a${attempt}`

/** Which items a shard `i/n` (1-based) takes: every n-th item from position i-1. */
export function shardOf<T>(items: T[], shard: string | undefined): T[] {
  if (!shard) return items
  const m = /^(\d+)\/(\d+)$/.exec(shard)
  if (!m) throw new Error(`--shard must be i/n, got ${shard}`)
  const i = Number(m[1])
  const n = Number(m[2])
  if (i < 1 || i > n) throw new Error(`--shard ${shard} is out of range`)
  return items.filter((_, index) => index % n === i - 1)
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

export function textFromBlocks(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((b): b is Record<string, unknown> => isObj(b) && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text as string)
    .join('')
}

export type ToolCallSummary = {
  name: string
  args: unknown
  isError?: boolean
  preview?: string
  resultChars?: number
}

/** What a session's main lane says: the texts, the tool calls, how the turn ended, compactions. */
export function summarizeLedger(rows: LedgerRow[]) {
  const main = rows.filter((r) => r.lane === null || r.lane === '' || r.lane === 'main')
  const texts: string[] = []
  const textAt = new Map<number, string>()
  let lastAssistantSeq: number | undefined
  const calls: ToolCallSummary[] = []
  const byId = new Map<string, ToolCallSummary>()
  let endReason = 'none'
  let compactions = 0
  for (const row of main) {
    const d = isObj(row.data) ? row.data : {}
    if (row.type === 'assistant/message') {
      const text = textFromBlocks(d.content)
      if (text.trim()) {
        texts.push(text)
        textAt.set(row.seq, text)
      }
    } else if (row.type === 'tool/call') {
      const call: ToolCallSummary = { name: String(d.name ?? ''), args: d.args ?? {} }
      calls.push(call)
      if (typeof d.toolUseId === 'string') byId.set(d.toolUseId, call)
    } else if (row.type === 'tool/result') {
      const call = typeof d.toolUseId === 'string' ? byId.get(d.toolUseId) : undefined
      if (call) {
        const text = textFromBlocks(d.content)
        call.isError = Boolean(d.isError)
        call.preview = text.slice(0, 400)
        call.resultChars = text.length
      }
    } else if (row.type === 'x/core/compaction-end') compactions += 1
    else if (row.type === 'turn/end') {
      endReason = String(d.reason ?? 'unknown')
      if (typeof d.lastAssistantSeq === 'number') lastAssistantSeq = d.lastAssistantSeq
    }
  }
  // The turn end names the reply; a compaction can write its summary as an assistant message after it.
  const named = lastAssistantSeq === undefined ? undefined : textAt.get(lastAssistantSeq)
  return { answer: named ?? texts.at(-1) ?? '', texts, calls, endReason, compactions }
}

/** Cost of the usage rows of a set of proxy ids, priced by the run config. */
export function usageCost(rows: UsageRow[], ids: Set<string>, prices: RunConfig['prices']) {
  const t = { requests: 0, unknown: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 }
  for (const row of rows) {
    if (!ids.has(row.runId)) continue
    t.requests += 1
    if (row.usage === 'unknown') t.unknown += 1
    t.input += row.input ?? 0
    t.output += row.output ?? 0
    t.cacheRead += row.cacheRead ?? 0
    t.cacheWrite += row.cacheWrite ?? 0
  }
  t.costUsd =
    (t.input * prices.input +
      t.output * prices.output +
      t.cacheRead * prices.cacheRead +
      t.cacheWrite * prices.cacheWrite) /
    1_000_000
  return t
}

export function readJsonl<T>(file: string): T[] {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as T)
}

/** Every usage row in the output folder (one log per shard). */
export function allUsage(out: string): UsageRow[] {
  if (!existsSync(out)) return []
  return readdirSync(out)
    .filter((name) => /^usage.*\.jsonl$/.test(name))
    .flatMap((name) => readJsonl<UsageRow>(join(out, name)))
}

export function profileDocument(cfg: RunConfig, baseUrl: string): object {
  return {
    name: PROFILE,
    adapters: { secrets: { kind: 'env' } },
    provider: {
      package: '@agnes/ai',
      routes: [
        {
          route: cfg.provider,
          api: cfg.api,
          baseUrl,
          credentialRef: SECRET_REF,
          models: [
            {
              id: cfg.model,
              name: cfg.model,
              api: cfg.api,
              route: cfg.provider,
              baseUrl,
              reasoning: false,
              input: ['text'],
              cost: { ...cfg.prices },
              contextWindow: cfg.contextWindow ?? 128_000,
              maxTokens: cfg.maxOutputTokens ?? 8_192,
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

// ------------------------------------------------------------------ one run

export type RunResult = {
  runId: string
  proxyId: string
  arm: string
  rep: number
  itemId: string
  benchmark: string
  stratum: string
  prompt: string
  answer: string
  endReason: string
  timedOut: boolean
  capped: boolean
  infraFailed?: { reason: string; status?: number }
  blocked?: string[]
  error?: string
  toolCalls: number
  toolNames: Record<string, number>
  compactions: number
  ms: number
  usage: ReturnType<typeof usageCost>
}

type Proxy = Awaited<ReturnType<typeof import('../rsi-eval/usage-proxy.js').startUsageProxy>>

type SdkSession = {
  id: string
  setModel(input: { slot: 'primary'; route: string; model: string }): Promise<unknown>
  onPermissionRequest(handler: () => Promise<{ verdict: 'allowed-once' }>): () => void
  attach(options: { filter: { acpUpdates: boolean } }): Promise<unknown>
  prompt(text: string, options: { signal: AbortSignal; unattended: boolean }): Promise<{ reason: string }>
  detach(): Promise<unknown>
}
type Booted = {
  client: {
    workspace: { add(path: string): Promise<unknown> }
    createSession(options: {
      cwd: string
      sessionKey: string
      preset: string
      permission: string
    }): Promise<SdkSession>
  }
  host?: {
    profile: { dataDir: string }
    kernel: { get(key: string): { close(): Promise<void> } | undefined }
  }
  close(): Promise<void>
}

async function runOne(input: {
  item: Item
  prompts: Prompts
  arm: Arm
  rep: number
  attempt: number
  cfg: RunConfig
  materialDir: string
  out: string
  workBase: string
  proxy: Proxy
  usageLog: string
  timeoutMs: number
  maxRequests: number
  kb?: string
}): Promise<RunResult> {
  const { item, arm, cfg, proxy } = input
  const runId = runIdOf(arm.name, item.id, input.rep)
  const proxyId = proxyIdOf(runId, input.attempt)
  const runDir = join(input.out, runId)
  mkdirSync(runDir, { recursive: true })
  const home = join(runDir, input.attempt === 0 ? 'home' : `home~a${input.attempt}`)
  const workspace = mkdtempSync(join(input.workBase, 'kb24-'))
  const prompt = buildPrompt(item, input.prompts, arm)
  const started = Date.now()
  let timedOut = false
  let capped = false
  let endReason = 'none'
  let error: string | undefined
  let rows: LedgerRow[] = []

  const hostModule = await import('@agnes/host')
  const { prepareHome, readLedger } = await import('../rsi-eval/agh/launch.js')
  const baseUrl = `http://127.0.0.1:${cfg.proxyPort}/run/${proxyId}/`
  const prepared = await prepareHome(
    {
      home,
      profile: PROFILE,
      profileDocument: profileDocument(cfg, baseUrl),
      refinement: undefined,
      env: process.env,
    },
    hostModule,
  )
  const armInput: ArmInput = {
    item,
    materialDir: input.materialDir,
    workspace,
    home,
    dataDir: prepared.data,
    ...(input.kb ? { kb: input.kb } : {}),
  }
  let armProblem: string | undefined
  await arm.prepare(armInput)

  const { bootLocal } = (await import(pathToFileURL(join(CLI, 'src', 'boot', 'local.ts')).href)) as {
    bootLocal(args: unknown, deps: object): Promise<Booted>
  }
  const { parseArgs: cliArgs } = (await import(pathToFileURL(join(CLI, 'src', 'args.ts')).href)) as {
    parseArgs(argv: string[]): unknown
  }
  const agnesVersion = (JSON.parse(readFileSync(join(CLI, 'package.json'), 'utf8')) as { version: string })
    .version
  const savedHome = process.env.AGH_HOME
  process.env.AGH_HOME = home
  let sessionId: string | undefined
  try {
    const booted = await bootLocal(
      cliArgs([
        '--profile',
        PROFILE,
        '--cwd',
        workspace,
        '--standalone',
        '--preset',
        'standard',
        '--permission',
        'full-access',
      ]),
      { env: process.env, home, cwd: workspace, agnesVersion, log: () => {} },
    )
    try {
      if (booted.host?.profile.dataDir !== prepared.data)
        throw new Error(`the host does not use ${prepared.data}`)
      await booted.client.workspace.add(workspace)
      await arm.afterBoot?.({ client: booted.client, host: booted.host })
      const session = await booted.client.createSession({
        cwd: workspace,
        sessionKey: proxyId,
        preset: 'standard',
        permission: 'full-access',
      })
      sessionId = session.id
      await session.setModel({ slot: 'primary', route: cfg.provider, model: cfg.model })
      const offPermission = session.onPermissionRequest(async () => ({ verdict: 'allowed-once' }))
      await session.attach({ filter: { acpUpdates: false } })
      const ac = new AbortController()
      const timer = setTimeout(() => {
        timedOut = true
        ac.abort('timeout')
      }, input.timeoutMs)
      proxy.limit(proxyId, input.maxRequests, () => {
        capped = true
        ac.abort('request cap')
      })
      try {
        endReason = (await session.prompt(prompt, { signal: ac.signal, unattended: true })).reason
      } catch (e) {
        endReason = timedOut ? 'timeout' : capped ? 'capped' : 'error'
        if (!timedOut && !capped) error = e instanceof Error ? e.message : String(e)
      } finally {
        clearTimeout(timer)
        proxy.unlimit(proxyId)
        offPermission()
        await booted.host?.kernel
          .get(session.id)
          ?.close()
          .catch(() => undefined)
        await session.detach().catch(() => undefined)
      }
    } finally {
      await booted.close()
    }
  } catch (e) {
    error ??= e instanceof Error ? e.message : String(e)
  } finally {
    if (savedHome === undefined) delete process.env.AGH_HOME
    else process.env.AGH_HOME = savedHome
    armProblem = await arm
      .afterRun?.(armInput)
      .catch((e) => `arm check: ${e instanceof Error ? e.message : String(e)}`)
    await prepared.close()
    rmSync(hostModule.cacheDir(home), { recursive: true, force: true })
    rmSync(workspace, { recursive: true, force: true })
  }
  if (sessionId) {
    try {
      rows = readLedger(prepared.data, sessionId)
    } catch (e) {
      error ??= `ledger: ${e instanceof Error ? e.message : String(e)}`
    }
  }
  const summary = summarizeLedger(rows)
  const infra =
    (armProblem ? { session: 0, reason: armProblem } : undefined) ??
    infraFromLedger(rows) ??
    (summary.endReason === 'completed' ? undefined : infraFromStatuses(proxy.statuses(proxyId)))
  const blocked = infra ? undefined : blockedReasons(rows)
  const toolNames: Record<string, number> = {}
  for (const call of summary.calls) toolNames[call.name] = (toolNames[call.name] ?? 0) + 1
  const result: RunResult = {
    runId,
    proxyId,
    arm: arm.name,
    rep: input.rep,
    itemId: item.id,
    benchmark: item.benchmark,
    stratum: item.stratum,
    prompt,
    answer: summary.answer,
    endReason: summary.endReason !== 'none' ? summary.endReason : endReason,
    timedOut,
    capped,
    ...(infra
      ? { infraFailed: { reason: infra.reason, ...(infra.status ? { status: infra.status } : {}) } }
      : {}),
    ...(blocked ? { blocked } : {}),
    ...(error ? { error } : {}),
    toolCalls: summary.calls.length,
    toolNames,
    compactions: summary.compactions,
    ms: Date.now() - started,
    usage: usageCost(readJsonl<UsageRow>(input.usageLog), new Set([proxyId]), cfg.prices),
  }
  writeFileSync(
    join(runDir, input.attempt === 0 ? 'transcript.json' : `transcript~a${input.attempt}.json`),
    `${JSON.stringify({ prompt, texts: summary.texts, calls: summary.calls }, null, 1)}\n`,
  )
  writeFileSync(join(runDir, 'result.json'), `${JSON.stringify(result, null, 2)}\n`)
  return result
}

/**
 * Runs the infrastructure ended (gateway failure, timeout, a host that crashed or was blocked by its verifier):
 * redone once, and left unscored (not zero) when the redo ends the same way.
 */
export const unscoredReason = (r: RunResult): string | undefined =>
  r.infraFailed
    ? `infra: ${r.infraFailed.reason}`
    : r.timedOut
      ? 'timeout'
      : r.blocked
        ? `blocked: ${r.blocked.join(',')}`
        : r.error !== undefined && r.endReason !== 'completed'
          ? `host error: ${r.error.slice(0, 200)}`
          : undefined
const needsRedo = (r: RunResult | undefined): boolean => r !== undefined && unscoredReason(r) !== undefined

// ------------------------------------------------------------------ CLI

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      config: { type: 'string' },
      material: { type: 'string' },
      out: { type: 'string' },
      arm: { type: 'string', default: 'a' },
      rep: { type: 'string', default: '1' },
      items: { type: 'string' },
      limit: { type: 'string' },
      shard: { type: 'string' },
      'budget-usd': { type: 'string', default: '10' },
      'timeout-ms': { type: 'string', default: '900000' },
      'max-requests': { type: 'string', default: '100' },
      'work-base': { type: 'string' },
      kb: { type: 'string' },
    },
  })
  if (!values.config || !values.material || !values.out)
    throw new Error('--config, --material and --out are required')
  const cfg = JSON.parse(readFileSync(values.config, 'utf8')) as RunConfig
  const key = process.env[cfg.keyEnv]?.trim()
  if (!key) throw new Error(`environment variable ${cfg.keyEnv} (run config keyEnv) is not set`)
  const arm = ARMS[values.arm ?? 'a']
  if (!arm) throw new Error(`unknown arm ${values.arm}; known: ${Object.keys(ARMS).join(', ')}`)
  const materialDir = resolve(values.material)
  const out = resolve(values.out)
  const rep = Number(values.rep)
  const budget = Number(values['budget-usd'])
  const prompts = JSON.parse(readFileSync(join(materialDir, 'prompts.json'), 'utf8')) as Prompts
  let items = readJsonl<Item>(join(materialDir, 'items.jsonl'))
  if (values.items) {
    const wanted = values.items.split(',')
    const missing = wanted.filter((id) => !items.some((i) => i.id === id))
    if (missing.length > 0) throw new Error(`unknown items: ${missing.join(', ')}`)
    items = items.filter((i) => wanted.includes(i.id))
  }
  items = shardOf(items, values.shard)
  if (values.limit) items = items.slice(0, Number(values.limit))
  mkdirSync(out, { recursive: true })
  const workBase = resolve(values['work-base'] ?? join(out, '..', 'work'))
  mkdirSync(workBase, { recursive: true })
  const shardTag = values.shard ? values.shard.replace('/', 'of') : 'all'
  const usageLog = join(out, `usage-${shardTag}.jsonl`)

  const { startUsageProxy } = await import('../rsi-eval/usage-proxy.js')
  const proxy = await startUsageProxy({
    upstream: cfg.upstream,
    port: cfg.proxyPort,
    logFile: usageLog,
    redact: [key],
  })
  process.env[SECRET_ENV] = key
  try {
    for (const item of items) {
      const rows = allUsage(out)
      const spent = usageCost(rows, new Set(rows.map((r) => r.runId)), cfg.prices).costUsd
      if (spent >= budget) {
        console.error(`STOPPED: $${spent.toFixed(2)} spent in ${out}, the budget is $${budget}`)
        process.exitCode = 4
        break
      }
      const runId = runIdOf(arm.name, item.id, rep)
      const resultFile = join(out, runId, 'result.json')
      const previous = existsSync(resultFile)
        ? (JSON.parse(readFileSync(resultFile, 'utf8')) as RunResult)
        : undefined
      const redone = readJsonl<{ runId: string }>(join(out, 'redo.jsonl')).filter(
        (r) => r.runId === runId,
      ).length
      if (previous && !(needsRedo(previous) && redone === 0)) {
        console.error(`skipped ${runId} (done)`)
        continue
      }
      if (previous) appendFileSync(join(out, 'redo.jsonl'), `${JSON.stringify({ runId, previous })}\n`)
      const result = await runOne({
        item,
        prompts,
        arm,
        rep,
        attempt: previous ? 1 : 0,
        cfg,
        materialDir,
        out,
        workBase,
        proxy,
        usageLog,
        timeoutMs: Number(values['timeout-ms']),
        maxRequests: Number(values['max-requests']),
        ...(values.kb ? { kb: resolve(values.kb) } : {}),
      })
      const flag = result.infraFailed
        ? ` INFRA(${result.infraFailed.reason})`
        : result.blocked
          ? ` BLOCKED(${result.blocked.join(',')})`
          : result.error
            ? ` ERROR(${result.error.slice(0, 120)})`
            : ''
      console.error(
        `ran ${runId} end=${result.endReason}${result.timedOut ? ' TIMEOUT' : ''}${result.capped ? ' CAPPED' : ''}${flag} tools=${result.toolCalls} reqs=${result.usage.requests} $${result.usage.costUsd.toFixed(4)} ${Math.round(result.ms / 1000)}s`,
      )
    }
  } finally {
    delete process.env[SECRET_ENV]
    await proxy.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  })
}
