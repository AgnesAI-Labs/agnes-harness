// LongMemEval judge for evaluation item #24: the official judge prompt (LongMemEval
// src/evaluation/evaluate_qa.py, get_anscheck_prompt, copied below unchanged; MIT, Copyright (c) 2024 Di Wu)
// with the official call settings (one user message, n 1, temperature 0, max_tokens 10, label = "yes" in
// the lower-cased reply). Deviation: the official judge model (gpt-4o-2024-08-06) is not reachable; the judge
// config names the model used instead, and any extra body fields it needs (for a reasoning model,
// `reasoning_effort: "none"` so that temperature 0 is accepted). Calls go through the usage proxy, so the
// judge's tokens are logged in <out>/judge-usage.jsonl, apart from the agent's.
//
// Usage: node tools/toolchain/run.mjs exec tsx tools/knowledge-eval/judge.ts --config <judge-config.json> \
//          --material <material folder> --out <run output folder>
// Writes <out>/judge-longmemeval.jsonl, one line per judged run; runs already judged are skipped. Runs left
// unscored by run.ts (infrastructure, timeout, blocked) are not judged.

import { appendFileSync, existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { type Item, type RunResult, readJsonl, unscoredReason } from './run.js'

export type JudgeConfig = {
  upstream: string
  model: string
  keyEnv: string
  proxyPort: number
  /** Assumed prices, per 1M tokens, for the report only. */
  prices: { input: number; output: number; cacheRead: number; cacheWrite: number }
  extraBody?: Record<string, unknown>
}

/** LongMemEval's get_anscheck_prompt, verbatim. */
export function anscheckPrompt(task: string, question: string, answer: string, response: string, abstention: boolean): string {
  if (abstention)
    return `I will give you an unanswerable question, an explanation, and a response from a model. Please answer yes if the model correctly identifies the question as unanswerable. The model could say that the information is incomplete, or some other information is given but the asked information is not.\n\nQuestion: ${question}\n\nExplanation: ${answer}\n\nModel Response: ${response}\n\nDoes the model correctly identify the question as unanswerable? Answer yes or no only.`
  if (['single-session-user', 'single-session-assistant', 'multi-session'].includes(task))
    return `I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response is equivalent to the correct answer or contains all the intermediate steps to get the correct answer, you should also answer yes. If the response only contains a subset of the information required by the answer, answer no. \n\nQuestion: ${question}\n\nCorrect Answer: ${answer}\n\nModel Response: ${response}\n\nIs the model response correct? Answer yes or no only.`
  if (task === 'temporal-reasoning')
    return `I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response is equivalent to the correct answer or contains all the intermediate steps to get the correct answer, you should also answer yes. If the response only contains a subset of the information required by the answer, answer no. In addition, do not penalize off-by-one errors for the number of days. If the question asks for the number of days/weeks/months, etc., and the model makes off-by-one errors (e.g., predicting 19 days when the answer is 18), the model's response is still correct. \n\nQuestion: ${question}\n\nCorrect Answer: ${answer}\n\nModel Response: ${response}\n\nIs the model response correct? Answer yes or no only.`
  if (task === 'knowledge-update')
    return `I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response contains some previous information along with an updated answer, the response should be considered as correct as long as the updated answer is the required answer.\n\nQuestion: ${question}\n\nCorrect Answer: ${answer}\n\nModel Response: ${response}\n\nIs the model response correct? Answer yes or no only.`
  if (task === 'single-session-preference')
    return `I will give you a question, a rubric for desired personalized response, and a response from a model. Please answer yes if the response satisfies the desired response. Otherwise, answer no. The model does not need to reflect all the points in the rubric. The response is correct as long as it recalls and utilizes the user's personal information correctly.\n\nQuestion: ${question}\n\nRubric: ${answer}\n\nModel Response: ${response}\n\nIs the model response correct? Answer yes or no only.`
  throw new Error(`no judge prompt for ${task}`)
}

/** Every run result in an output folder. */
export function readResults(out: string): RunResult[] {
  return readdirSync(out, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(out, d.name, 'result.json')))
    .map((d) => JSON.parse(readFileSync(join(out, d.name, 'result.json'), 'utf8')) as RunResult)
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: { config: { type: 'string' }, material: { type: 'string' }, out: { type: 'string' } },
  })
  if (!values.config || !values.material || !values.out) throw new Error('--config, --material and --out are required')
  const cfg = JSON.parse(readFileSync(values.config, 'utf8')) as JudgeConfig
  const key = process.env[cfg.keyEnv]?.trim()
  if (!key) throw new Error(`environment variable ${cfg.keyEnv} is not set`)
  const out = resolve(values.out)
  const items = new Map(readJsonl<Item>(join(resolve(values.material), 'items.jsonl')).map((i) => [i.id, i]))
  const file = join(out, 'judge-longmemeval.jsonl')
  const done = new Set(readJsonl<{ runId: string; proxyId: string }>(file).map((r) => `${r.runId}|${r.proxyId}`))
  const { startUsageProxy } = await import('../rsi-eval/usage-proxy.js')
  const proxy = await startUsageProxy({
    upstream: cfg.upstream,
    port: cfg.proxyPort,
    logFile: join(out, 'judge-usage.jsonl'),
    redact: [key],
  })
  try {
    for (const result of readResults(out)) {
      if (result.benchmark !== 'longmemeval' || unscoredReason(result) !== undefined) continue
      if (done.has(`${result.runId}|${result.proxyId}`)) continue
      const item = items.get(result.itemId)
      if (!item) throw new Error(`run ${result.runId} names unknown item ${result.itemId}`)
      const prompt = anscheckPrompt(
        item.questionType ?? '',
        item.question,
        String(item.answer),
        result.answer,
        item.id.endsWith('_abs'),
      )
      const body = {
        model: cfg.model,
        messages: [{ role: 'user', content: prompt }],
        n: 1,
        temperature: 0,
        max_tokens: 10,
        ...(cfg.extraBody ?? {}),
      }
      let raw = ''
      for (let attempt = 0; ; attempt++) {
        const res = await fetch(`http://127.0.0.1:${cfg.proxyPort}/run/judge-${result.runId}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
          body: JSON.stringify(body),
        })
        if (res.ok) {
          const json = (await res.json()) as { choices?: { message?: { content?: string } }[] }
          raw = (json.choices?.[0]?.message?.content ?? '').trim()
          break
        }
        if (attempt >= 4) throw new Error(`judge call for ${result.runId} failed with HTTP ${res.status}`)
        await new Promise((wake) => setTimeout(wake, 2000 * 2 ** attempt))
      }
      const label = raw.toLowerCase().includes('yes')
      appendFileSync(
        file,
        `${JSON.stringify({ runId: result.runId, proxyId: result.proxyId, itemId: result.itemId, judgeModel: cfg.model, raw, label })}\n`,
      )
      console.error(`judged ${result.runId}: ${label ? 'yes' : 'no'}`)
    }
  } finally {
    await proxy.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  })
}
