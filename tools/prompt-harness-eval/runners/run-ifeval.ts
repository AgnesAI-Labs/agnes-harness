import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { textTurn } from '../lib/control.js'
import { python } from '../lib/paths.js'
import { startEvalProxy } from '../lib/proxy.js'
import { runnerArgs } from '../lib/runner-args.js'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const MANIFEST_PATH = join(REPO_ROOT, 'tools', 'prompt-harness-eval', 'manifests', 'ifeval-40.jsonl')
const SCORER_PY = join(REPO_ROOT, 'tools', 'prompt-harness-eval', 'scorers', 'score-ifeval.py')

interface IfevalEntry {
  key: number
  split: 'shared_20' | 'dev_20'
  prompt: string
  instruction_id_list: string[]
  kwargs: unknown[]
}

export async function runIfeval(
  outDir: string,
  proxy: Awaited<ReturnType<typeof startEvalProxy>>,
  opts: { limit?: number; concurrency?: number; system?: string; keys?: string[] } = {},
) {
  mkdirSync(outDir, { recursive: true })
  const allItems: IfevalEntry[] = readFileSync(MANIFEST_PATH, 'utf8')
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as IfevalEntry)
  const selected = opts.keys ? allItems.filter((item) => opts.keys?.includes(String(item.key))) : allItems
  const items = opts.limit ? selected.slice(0, opts.limit) : selected

  const results = new Array<Record<string, unknown>>(items.length)
  let nextIdx = 0
  const workers = Array.from({ length: Math.min(opts.concurrency ?? 4, items.length) }, async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx++
      const item = items[idx]!
      const res = await textTurn(
        {
          prompt: item.prompt,
          ...proxy.registerTask('ifeval', String(item.key)),
          model: proxy.model,
          api: proxy.api,
          unattended: true,
          timeoutMs: 180_000,
          outDir,
          effort: proxy.reasoningEffort,
        },
        proxy,
        opts.system,
      )
      results[idx] = {
        key: item.key,
        split: item.split,
        prompt: item.prompt,
        response: res.response,
        permissionDecisions: res.permissionDecisions,
        toolCalls: res.toolCalls,
        duplicateToolCalls: res.duplicateToolCalls,
        duplicateToolCallCount: res.duplicateToolCallCount,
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
        `[IFEval ${idx + 1}/${items.length}] key=${item.key} split=${item.split} tools=${res.toolCalls.length} stop=${res.stopReason} ${res.latencyMs}ms`,
      )
    }
  })
  await Promise.all(workers)

  const rawPath = join(outDir, 'ifeval-40-raw.json')
  const scoredPath = join(outDir, 'ifeval-40.json')
  writeFileSync(rawPath, `${JSON.stringify({ items: results }, null, 2)}\n`, 'utf8')

  const proc = spawnSync(
    python(),
    [SCORER_PY, '--input', rawPath, '--manifest', MANIFEST_PATH, '--output', scoredPath],
    { encoding: 'utf8' },
  )
  if (proc.status !== 0) throw new Error(`score-ifeval.py failed: ${proc.stderr || proc.stdout}`)
  console.log('IFEVAL_SCORED:', proc.stdout.trim())
  return JSON.parse(readFileSync(scoredPath, 'utf8'))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { outDir, apiKeyEnv, limit } = runnerArgs()
  const proxy = await startEvalProxy({
    ...(apiKeyEnv ? { apiKeyEnv } : {}),
    usageLogPath: join(outDir, 'ifeval-usage.jsonl'),
    errorsLogPath: join(outDir, 'ifeval-errors.jsonl'),
  })
  try {
    await runIfeval(outDir, proxy, limit === undefined ? {} : { limit })
  } finally {
    await proxy.close()
  }
}
