import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { textTurn } from '../lib/control.js'
import { cachePath, python } from '../lib/paths.js'
import { startEvalProxy } from '../lib/proxy.js'
import { runnerArgs } from '../lib/runner-args.js'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const MANIFEST_PATH = join(REPO_ROOT, 'tools', 'prompt-harness-eval', 'manifests', 'longbench-10.jsonl')
const promptMapPath = () => cachePath('repos', 'LongBench', 'LongBench', 'config', 'dataset2prompt.json')
const SCORER_PY = join(REPO_ROOT, 'tools', 'prompt-harness-eval', 'scorers', 'score-longbench.py')

interface LongBenchEntry {
  _id: string
  dataset: string
  input: string
  context: string
  answers: string[]
  length?: number
}

export function formatPrompt(template: string, context: string, input: string) {
  return template.replace(/\{context\}|\{input\}/g, (key) => (key === '{context}' ? context : input))
}

export async function runLongBench(
  outDir: string,
  proxy: Awaited<ReturnType<typeof startEvalProxy>>,
  opts: { limit?: number; concurrency?: number; system?: string; keys?: string[] } = {},
) {
  mkdirSync(outDir, { recursive: true })
  const templates = JSON.parse(readFileSync(promptMapPath(), 'utf8')) as Record<string, string>
  const allItems: LongBenchEntry[] = readFileSync(MANIFEST_PATH, 'utf8')
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as LongBenchEntry)
  const items = opts.limit ? allItems.slice(0, opts.limit) : allItems

  const results = new Array<Record<string, unknown>>(items.length)
  let nextIdx = 0
  const workers = Array.from({ length: Math.min(opts.concurrency ?? 3, items.length) }, async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx++
      const item = items[idx]!
      const tmpl = templates[item.dataset]
      if (!tmpl) throw new Error(`Missing LongBench prompt template for ${item.dataset}`)
      const formattedPrompt = formatPrompt(tmpl, item.context, item.input)
      const res = await textTurn(
        {
          prompt: formattedPrompt,
          ...proxy.registerTask('longbench', `${item.dataset}_${item._id}`),
          model: proxy.model,
          api: proxy.api,
          unattended: true,
          timeoutMs: 240_000,
          outDir,
          effort: proxy.reasoningEffort,
        },
        proxy,
        opts.system,
      )
      results[idx] = {
        _id: item._id,
        dataset: item.dataset,
        contextChars: item.context.length,
        response: res.response,
        answers: item.answers,
        permissionDecisions: res.permissionDecisions,
        toolCalls: res.toolCalls,
        duplicateToolCalls: res.duplicateToolCalls,
        duplicateToolCallCount: res.duplicateToolCallCount,
        compactionCount: res.compactionCount,
        contextBreakdowns: res.contextBreakdowns,
        stopReason: res.stopReason,
        blocked: res.blocked,
        blockedReasons: res.blockedReasons,
        infraFailed: res.infraFailed,
        mainTurnMs: res.mainTurnMs,
        drainCloseMs: res.drainCloseMs,
        incomplete: res.incomplete,
        outcome: res.outcome,
        latencyMs: res.latencyMs,
        ledgerCostSummary: res.ledgerCostSummary,
      }
      console.log(
        `[LongBench ${idx + 1}/${items.length}] ds=${item.dataset} id=${item._id.slice(0, 10)} ctx=${item.context.length} tools=${res.toolCalls.length} stop=${res.stopReason} ${res.latencyMs}ms`,
      )
    }
  })
  await Promise.all(workers)

  const rawPath = join(outDir, 'longbench-10-raw.json')
  const scoredPath = join(outDir, 'longbench-10.json')
  writeFileSync(rawPath, `${JSON.stringify({ items: results }, null, 2)}\n`, 'utf8')

  const proc = spawnSync(
    python(),
    [SCORER_PY, '--input', rawPath, '--manifest', MANIFEST_PATH, '--output', scoredPath],
    { encoding: 'utf8' },
  )
  if (proc.status !== 0) throw new Error(`score-longbench.py failed: ${proc.stderr || proc.stdout}`)
  console.log('LONGBENCH_SCORED:', proc.stdout.trim())
  return JSON.parse(readFileSync(scoredPath, 'utf8'))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { outDir, apiKeyEnv, limit } = runnerArgs()
  const proxy = await startEvalProxy({
    ...(apiKeyEnv ? { apiKeyEnv } : {}),
    usageLogPath: join(outDir, 'longbench-usage.jsonl'),
    errorsLogPath: join(outDir, 'longbench-errors.jsonl'),
  })
  try {
    await runLongBench(outDir, proxy, limit === undefined ? {} : { limit })
  } finally {
    await proxy.close()
  }
}
