// LongMemEval judge for evaluation item 06: the official judge prompt (LongMemEval
// src/evaluation/evaluate_qa.py, get_anscheck_prompt, commit 9e0b455f, copied below unchanged; MIT,
// Copyright (c) 2024 Di Wu; same port as tools/knowledge-eval/judge.ts) with the official call settings
// (one user message, n 1, temperature 0, max_tokens 10, label = "yes" in the lower-cased reply).
// Deviation: the official judge model (gpt-4o-2024-08-06) is not reachable from the run machine; the run
// config's model judges (see README). Calls go through the kit's budget proxy under run ids `judge-...`,
// so they are counted in the item's budget and reported apart from the agent's.
//
// A reasoning model spends `max_tokens 10` on reasoning and returns an empty reply: `--extra-body` adds
// request fields (for example '{"reasoning_effort":"none"}'), `--max-tokens` raises the limit. An empty
// reply is never a label: the row is written with `label: null` and the answer is judged again next time.
//
// Usage: node --import tsx tools/compact-ref-eval/judge.ts --config <run-config.json> --material <material> \
//          --out <out> --usage <usage dir> [--port 4836] [--budget-usd 3.9] [--max-tokens 10]
//          [--extra-body <json>] [--limit n]
// Appends <out>/judge.jsonl, one line per judged answer; answers already judged are skipped. An answer the
// infrastructure ended (`infra`) is not judged.

import { appendFileSync, existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import type { RunConfig } from './lib/driver.js'
import { readJsonl, startBudgetProxy } from './lib/proxy.js'
import { type AnswerResult, type Item, PASSES } from './run.js'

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

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      config: { type: 'string' },
      material: { type: 'string' },
      out: { type: 'string' },
      usage: { type: 'string' },
      port: { type: 'string', default: '4836' },
      'budget-usd': { type: 'string', default: '3.9' },
      'max-tokens': { type: 'string', default: '10' },
      'extra-body': { type: 'string' },
      limit: { type: 'string' },
    },
  })
  if (!values.config || !values.material || !values.out || !values.usage)
    throw new Error('--config, --material, --out and --usage are required')
  const maxTokens = Number(values['max-tokens'])
  const extraBody = values['extra-body'] ? (JSON.parse(values['extra-body']) as Record<string, unknown>) : {}
  let left = values.limit ? Number(values.limit) : Number.POSITIVE_INFINITY
  const cfg = JSON.parse(readFileSync(values.config, 'utf8')) as RunConfig
  const port = Number(values.port)
  if (port < 4830 || port + 1 > 4839) throw new Error('this kit may use ports 4830-4839 only')
  const key = process.env[cfg.keyEnv]?.trim()
  if (!key) throw new Error(`environment variable ${cfg.keyEnv} is not set`)
  const out = resolve(values.out)
  const material = resolve(values.material)
  const items = new Map(readJsonl<Item>(join(material, 'items.jsonl')).map((i) => [i.id, i]))
  const file = join(out, 'judge.jsonl')
  const done = new Set(readJsonl<{ proxyId: string; label: boolean | null }>(file).filter((r) => typeof r.label === 'boolean' && (r as { raw?: string }).raw !== '').map((r) => r.proxyId))
  const proxy = await startBudgetProxy({
    upstream: cfg.upstream,
    port,
    innerPort: port + 1,
    usageDir: resolve(values.usage),
    tag: `judge-${Date.now().toString(36)}`,
    budgetUsd: Number(values['budget-usd']),
    prices: cfg.prices,
    redact: [key],
  })
  try {
    for (const config of readdirSync(out, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort()) {
      for (const qid of readdirSync(join(out, config)).sort()) {
        const item = items.get(qid)
        if (!item) continue
        for (const pass of PASSES) {
          const path = join(out, config, qid, `answer-${pass}.json`)
          if (!existsSync(path)) continue
          const result = JSON.parse(readFileSync(path, 'utf8')) as AnswerResult
          if (result.infra || done.has(result.proxyId)) continue
          if (left-- <= 0) return
          const reference = (JSON.parse(readFileSync(join(material, qid, 'key.json'), 'utf8')) as { answer: unknown }).answer
          const prompt = anscheckPrompt(item.questionType, item.question, String(reference), result.answer, item.abstention)
          const body = { model: cfg.model, messages: [{ role: 'user', content: prompt }], n: 1, temperature: 0, max_tokens: maxTokens, ...extraBody }
          let raw = ''
          for (let attempt = 0; ; attempt++) {
            const res = await fetch(`http://127.0.0.1:${port}/run/judge-${result.proxyId}/chat/completions`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
              body: JSON.stringify(body),
            })
            if (res.ok) {
              const json = (await res.json()) as { choices?: { message?: { content?: string } }[] }
              raw = (json.choices?.[0]?.message?.content ?? '').trim()
              break
            }
            if (res.status === 402) throw new Error('the budget is spent; judging stopped')
            if (attempt >= 4) throw new Error(`judge call for ${result.proxyId} failed with HTTP ${res.status}`)
            await new Promise((wake) => setTimeout(wake, 2000 * 2 ** attempt))
          }
          const label = raw ? raw.toLowerCase().includes('yes') : null
          appendFileSync(file, `${JSON.stringify({ config, questionId: qid, pass, proxyId: result.proxyId, judgeModel: cfg.model, maxTokens, extraBody, raw: raw.slice(0, 200), label })}\n`)
          console.error(`judged ${config} ${qid} ${pass}: ${label === null ? 'EMPTY REPLY (not a label)' : label ? 'yes' : 'no'}`)
        }
      }
    }
  } finally {
    await proxy.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then(
    () => process.exit(0),
    (error) => {
      console.error(error instanceof Error ? error.message : error)
      process.exit(1)
    },
  )
}
