// Real-model plumbing of the kit: the run config, the local usage proxy (tools/rsi-eval/usage-proxy.ts,
// one URL prefix per run so tokens and cost are recorded per run), the shared budget ledger and the
// hard stop. The key is read from the environment variable the run config names; it is never printed,
// logged or put on a command line.
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ModelMode, RunConfig } from './root.ts'

export type UsageRow = {
  ts: string
  runId: string
  status: number
  model: string | null
  input: number | null
  output: number | null
  cacheRead: number | null
  cacheWrite: number | null
  usage: 'reported' | 'unknown'
}
export type Usage = {
  requests: number
  unknown: number
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number }
  costUsd: number
  statuses: Record<string, number>
}
type Proxy = Awaited<ReturnType<typeof import('../../rsi-eval/usage-proxy.ts').startUsageProxy>>

export function loadRunConfig(file: string): RunConfig {
  const cfg = JSON.parse(readFileSync(file, 'utf8')) as RunConfig
  for (const key of ['provider', 'api', 'upstream', 'model', 'keyEnv', 'prices'] as const)
    if (cfg[key] === undefined) throw new Error(`run config ${file} has no ${key}`)
  return cfg
}

function rowsOf(file: string): UsageRow[] {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as UsageRow]
      } catch {
        return []
      }
    })
}

/**
 * Tokens and cost of a set of usage rows, priced as tools/rsi-eval/usage-proxy.ts `summarizeUsage` does.
 * The proxy already splits the provider's prompt tokens: `input` is the uncached part, `cacheRead` the
 * cached part. A row whose usage the provider did not report counts as a request with zero tokens
 * (`unknown`); the report states how many there were.
 */
export function usageOf(rows: UsageRow[], prices: RunConfig['prices']): Usage {
  const out: Usage = {
    requests: 0,
    unknown: 0,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    costUsd: 0,
    statuses: {},
  }
  for (const row of rows) {
    out.requests++
    if (row.usage === 'unknown') out.unknown++
    out.statuses[String(row.status)] = (out.statuses[String(row.status)] ?? 0) + 1
    out.tokens.input += row.input ?? 0
    out.tokens.output += row.output ?? 0
    out.tokens.cacheRead += row.cacheRead ?? 0
    out.tokens.cacheWrite += row.cacheWrite ?? 0
  }
  const { input, output, cacheRead, cacheWrite } = out.tokens
  out.costUsd =
    (input * prices.input + output * prices.output + cacheRead * prices.cacheRead + cacheWrite * prices.cacheWrite) /
    1_000_000
  return out
}

/** Every usage row under the shared usage directory (all phases, both arms, smoke included). */
export function allUsageRows(usageDir: string): UsageRow[] {
  if (!existsSync(usageDir)) return []
  return readdirSync(usageDir)
    .filter((name) => name.endsWith('.usage.jsonl'))
    .sort()
    .flatMap((name) => rowsOf(join(usageDir, name)))
}

export class Budget {
  constructor(
    readonly usageDir: string,
    readonly prices: RunConfig['prices'],
    readonly limitUsd: number,
  ) {}

  spent(): number {
    return usageOf(allUsageRows(this.usageDir), this.prices).costUsd
  }

  /** True when one more run of at most `worstCaseUsd` still fits under the limit. */
  allows(worstCaseUsd: number): { ok: boolean; spent: number } {
    const spent = this.spent()
    return { ok: spent + worstCaseUsd <= this.limitUsd, spent }
  }
}

export type Model = {
  cfg: RunConfig
  proxy: Proxy
  port: number
  usageLog: string
  budget: Budget
  /** The profile route for one run: every request of that run is logged under `runId`. */
  mode(runId: string): ModelMode
  usage(runId: string): Usage
  close(): Promise<void>
}

/**
 * Starts the usage proxy on `port` (4840–4849 for this kit) and returns the handles a runner needs.
 * `tag` names this process's usage file inside the shared usage directory.
 */
export async function startModel(input: {
  configFile: string
  port: number
  usageDir: string
  tag: string
  budgetUsd: number
}): Promise<Model> {
  if (input.port < 4840 || input.port > 4849) throw new Error('market-eval proxy ports are 4840–4849')
  const cfg = loadRunConfig(input.configFile)
  const key = process.env[cfg.keyEnv]?.trim()
  if (!key) throw new Error(`the environment variable ${cfg.keyEnv} (run config keyEnv) is not set`)
  mkdirSync(input.usageDir, { recursive: true })
  const usageLog = join(input.usageDir, `${input.tag}.usage.jsonl`)
  const { startUsageProxy } = await import('../../rsi-eval/usage-proxy.ts')
  const proxy = await startUsageProxy({
    upstream: cfg.upstream,
    port: input.port,
    logFile: usageLog,
    errorLogFile: join(input.usageDir, `${input.tag}.errors.jsonl`),
    redact: [key],
  })
  const budget = new Budget(input.usageDir, cfg.prices, input.budgetUsd)
  return {
    cfg,
    proxy,
    port: input.port,
    usageLog,
    budget,
    mode: (runId) => ({ kind: 'real', cfg, baseUrl: `http://127.0.0.1:${input.port}/run/${runId}/` }),
    usage: (runId) => usageOf(rowsOf(usageLog).filter((r) => r.runId === runId), cfg.prices),
    close: () => proxy.close(),
  }
}
