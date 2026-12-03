import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ToolRegistry } from '@agnes/core'
import { openSession } from '@agnes/core/testkit'
import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import { type PresetView, presetDefaults } from '@agnes/core-common/step/preset'
import { createPromptOperation, defaultSystemPrompt } from '../../../packages/code/src/index.js'
import type { ToolDef } from '../../../packages/extension-api/src/index.js'
import type {
  Actor,
  InferenceEvent,
  ModelRecord,
  Provider,
  RequestBody,
  RequestMessage,
} from '../../../packages/protocol/src/index.js'
import { gatewayResult } from '../lib/gateway-result.js'
import { python } from '../lib/paths.js'
import { getAssumedPricing } from '../lib/pricing.js'
import { type EvalApiProtocol, type EvalReasoningEffort, startEvalProxy } from '../lib/proxy.js'
import { runnerArgs } from '../lib/runner-args.js'
import { readFrozenBfcl } from '../lib/version-gate.js'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

const MANIFEST_PATH = join(REPO_ROOT, 'tools', 'prompt-harness-eval', 'manifests', 'bfcl-40.jsonl')
const SCORER_PY = join(REPO_ROOT, 'tools', 'prompt-harness-eval', 'scorers', 'score-bfcl.py')

const EVAL_ACTOR: Actor = { id: 'eval-user', org: 'local', role: 'owner', deptPath: [], attrs: {} }
const HASH64 = 'a'.repeat(64)

interface BfclPreparedItem {
  id: string
  category: 'simple_python' | 'multiple' | 'parallel' | 'irrelevance'
  split: 'shared_20' | 'dev_20'
  question: Array<Array<{ role: string; content: string }>>
  openai_functions: Array<{ name: string; description: string; parameters: Record<string, unknown> }>
}

function toOpenAIMessages(system: string, messages: readonly RequestMessage[]) {
  const out: Array<Record<string, unknown>> = []
  if (system.trim().length > 0) out.push({ role: 'system', content: system })
  for (const m of messages) {
    if (m.role === 'user') {
      const text = m.content
        .filter((b): b is { type: 'text'; text: string } => b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('\n')
      out.push({ role: 'user', content: text })
    } else if (m.role === 'assistant') {
      const text = m.content
        .filter((b): b is { type: 'text'; text: string } => b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('')
      out.push({ role: 'assistant', content: text })
    }
  }
  return out
}

export function parseToolCall(name: string, rawArgs: unknown) {
  let parsedArgs: unknown = rawArgs
  try {
    parsedArgs = typeof rawArgs === 'string' ? JSON.parse(rawArgs) : null
  } catch {
    // leave raw string for Python scorer to flag
  }
  return {
    name,
    args: parsedArgs,
    argumentsValid: parsedArgs !== null && typeof parsedArgs === 'object' && !Array.isArray(parsedArgs),
    canonicalKey: `${name}:${canonicalJson(parsedArgs)}`,
  }
}

async function runSingleBfclItem(
  item: BfclPreparedItem,
  route: { proxyRunBaseUrl: string; proxyCredential: string },
  modelCfg: { model: string; api: EvalApiProtocol; reasoningEffort: EvalReasoningEffort },
): Promise<Record<string, unknown>> {
  const t0 = Date.now()
  const pricing = getAssumedPricing(modelCfg.model).perMillionTokensUsd
  const modelRec: ModelRecord = {
    id: modelCfg.model,
    name: modelCfg.model,
    api: modelCfg.api,
    route: 'default',
    baseUrl: route.proxyRunBaseUrl,
    reasoning: true,
    thinkingLevelMap: { low: 'low', medium: 'medium', high: 'high', max: 'max' },
    input: ['text'],
    cost: {
      input: pricing.uncachedInput,
      output: pricing.output,
      cacheRead: pricing.cachedInput,
      cacheWrite: 0,
    },
    contextWindow: modelCfg.model.startsWith('doubao') ? 256_000 : 1_000_000,
    maxTokens: 16_384,
    toolCallFormats: ['native'],
    thinkingReplay: 'native',
    contract_id: null,
  }

  let capturedSystemSha = ''
  let capturedSystemBytes = 0
  let capturedToolCount = 0
  let capturedToolCalls: Array<{ name: string; args: unknown; canonicalKey: string }> = []
  let capturedContent = ''
  let httpOutcome = 'completed'
  let infraFailed: { reason: string; status?: number } | null = null

  const provider: Provider = {
    models: () => [modelRec],
    async *infer(req: RequestBody, callOpts): AsyncIterable<InferenceEvent> {
      capturedSystemSha = createHash('sha256').update(req.system, 'utf8').digest('hex')
      capturedSystemBytes = Buffer.byteLength(req.system, 'utf8')
      capturedToolCount = req.tools.length

      yield {
        type: 'sent',
        stamp: {
          contract_id: req.contractId,
          parser_version: '1',
          prompt_prefix_hash: sha256Hex(req.system),
          tool_schema_hash: sha256Hex(canonicalJson(req.tools).normalize('NFC')),
          derived_hash: req.derivedHash,
          sent_hash: HASH64,
          model: { route: req.route, id: req.model },
          transforms: [],
        },
      }

      const isResponses = modelCfg.api === 'openai-responses'
      const endpoint = isResponses ? 'responses' : 'chat/completions'
      const openAiMessages = toOpenAIMessages(req.system, req.messages)
      const payload = isResponses
        ? {
            model: modelCfg.model,
            reasoning: { effort: modelCfg.reasoningEffort },
            stream: false,
            store: false,
            ...(req.system.trim().length > 0 ? { instructions: req.system } : {}),
            input: openAiMessages.filter((m) => m.role !== 'system'),
            ...(req.tools.length > 0
              ? {
                  tools: req.tools.map((t) => ({
                    type: 'function',
                    name: t.name,
                    description: t.description,
                    parameters: t.parameters,
                  })),
                }
              : {}),
          }
        : {
            model: modelCfg.model,
            reasoning_effort: modelCfg.reasoningEffort,
            stream: false,
            messages: openAiMessages,
            ...(req.tools.length > 0
              ? {
                  tools: req.tools.map((t) => ({
                    type: 'function',
                    function: {
                      name: t.name,
                      description: t.description,
                      parameters: t.parameters,
                    },
                  })),
                }
              : {}),
          }

      const res = await gatewayResult(
        `${route.proxyRunBaseUrl}/${endpoint}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer ' + route.proxyCredential },
          body: JSON.stringify(payload),
          signal: callOpts?.signal,
        },
        modelCfg.api,
      )

      if (!res.ok) {
        httpOutcome = res.outcome
        if (httpOutcome === 'UPSTREAM_TRANSPORT') infraFailed = { reason: httpOutcome, status: res.status }
        yield {
          type: 'usage',
          tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          credits: 0,
          creditSource: 'estimated',
        }
        yield { type: 'done', reason: 'stop' }
        return
      }

      const data = res.data as {
        choices?: Array<{
          message?: {
            refusal?: string
            content?: string | null
            tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>
          }
        }>
        output?: Array<{
          type?: string
          name?: string
          arguments?: string
          content?: Array<{ type?: string; text?: string; refusal?: string }>
        }>
        usage?: {
          prompt_tokens?: number
          completion_tokens?: number
          input_tokens?: number
          output_tokens?: number
          prompt_tokens_details?: { cached_tokens?: number }
          input_tokens_details?: { cached_tokens?: number }
        }
      }

      if (isResponses) {
        const outItems = data.output ?? []
        const texts: string[] = []
        capturedToolCalls = []
        for (const item of outItems) {
          if (item.type === 'function_call') {
            capturedToolCalls.push(parseToolCall(item.name ?? '', item.arguments ?? ''))
          } else if (item.type === 'message' && Array.isArray(item.content)) {
            for (const c of item.content) {
              if (c.type === 'output_text' && typeof c.text === 'string') texts.push(c.text)
              if (c.type === 'refusal' && typeof c.refusal === 'string') texts.push(c.refusal)
            }
          }
        }
        capturedContent = texts.join('')
      } else {
        const msg = data.choices?.[0]?.message
        capturedContent = msg?.content || msg?.refusal || ''
        capturedToolCalls = (msg?.tool_calls ?? []).map((tc) =>
          parseToolCall(tc.function?.name ?? '', tc.function?.arguments ?? ''),
        )
      }

      if (capturedContent) {
        yield { type: 'text_delta', delta: capturedContent }
      } else if (capturedToolCalls.length > 0) {
        // Prevent Core's empty-response retry when native tool calls are emitted without prose content.
        yield { type: 'text_delta', delta: '[bfcl-tool-calls-captured]' }
      }
      const u = data.usage
      yield {
        type: 'usage',
        tokens: {
          input: u?.prompt_tokens ?? u?.input_tokens ?? 0,
          output: u?.completion_tokens ?? u?.output_tokens ?? 0,
          cacheRead: u?.prompt_tokens_details?.cached_tokens ?? u?.input_tokens_details?.cached_tokens ?? 0,
          cacheWrite: 0,
        },
        credits: 1,
        creditSource: 'estimated',
      }
      // End cleanly after single-turn tool selection emission (BFCL AST checks single-turn calls)
      yield { type: 'done', reason: 'stop' }
    },
  }

  const basePreset = presetDefaults()
  const preset: PresetView = {
    ...basePreset,
    name: 'standard',
    disclosure: 'standard',
    permission: 'full-access',
    model: {
      ...basePreset.model,
      route: { primary: 'default' },
      id: { primary: modelCfg.model },
      promptSections: ['persona', 'environment', 'tools-available', 'coding-doctrine'],
    },
  }

  const promptOp = createPromptOperation({
    adapters: {
      shell: { description: 'zsh' },
      platform: {
        shell: () => 'posix',
        snapshot: () => ({ os: 'darwin', arch: 'arm64' }),
        capability: () => ({ level: 'full' }),
      },
    },
  })

  const registry = new ToolRegistry()
  for (const fn of item.openai_functions) {
    const toolDef: ToolDef = {
      name: fn.name,
      description: (fn.description || fn.name).slice(0, 4096),
      parameters: fn.parameters as never,
      meta: {
        isReadOnly: true,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: false,
        replay: 'idempotent',
        costHint: {},
        deferLoading: false,
        requiresApproval: 'never',
      },
      execute: async () => ({ content: [] }),
    }
    registry.add(toolDef, { source: 'bfcl', trust: 'builtin' })
  }

  const sessionKey = `bfcl-${item.id}`
  const userText = item.question[0]!.map((m) => m.content).join('\n')
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort('bfcl timeout'), 120_000)

  const { session } = await openSession({
    key: sessionKey,
    registry,
    operations: [promptOp],
    provider,
    preset,
    actor: EVAL_ACTOR,
    systemPrompt: { config: {}, provider: defaultSystemPrompt },
    cwd: '/w',
    clock: Date.now,
  })
  try {
    await session.enqueue('next-turn', { content: [{ type: 'text', text: userText }], actor: EVAL_ACTOR })
    await session.run({ until: 'turn-end', signal: ac.signal })
  } catch (err) {
    if (!infraFailed) {
      if (!ac.signal.aborted) throw err
    }
  } finally {
    clearTimeout(timer)
    await session.close().catch(() => undefined)
  }

  const counts = new Map<string, { name: string; args: unknown; count: number }>()
  for (const tc of capturedToolCalls) {
    const prev = counts.get(tc.canonicalKey)
    if (prev) prev.count += 1
    else counts.set(tc.canonicalKey, { name: tc.name, args: tc.args, count: 1 })
  }
  const duplicateToolCalls = [...counts.values()].filter((x) => x.count > 1)
  const duplicateToolCallCount = duplicateToolCalls.reduce((acc, x) => acc + (x.count - 1), 0)

  return {
    id: item.id,
    category: item.category,
    split: item.split,
    promptSystemSha256: capturedSystemSha,
    promptSystemBytes: capturedSystemBytes,
    offeredToolCount: capturedToolCount,
    outcome: httpOutcome === 'completed' && ac.signal.aborted ? 'TIMEOUT_MODEL_LATENCY' : httpOutcome,
    responseText: capturedContent,
    toolCalls: capturedToolCalls,
    duplicateToolCalls,
    duplicateToolCallCount,
    infraFailed,
    latencyMs: Date.now() - t0,
  }
}

export async function runBfcl(
  outDir: string,
  proxy: Awaited<ReturnType<typeof startEvalProxy>>,
  opts: { limit?: number; concurrency?: number } = {},
) {
  mkdirSync(outDir, { recursive: true })
  const allItems = readFrozenBfcl() as BfclPreparedItem[]
  const items = opts.limit ? allItems.slice(0, opts.limit) : allItems

  const results = new Array<Record<string, unknown>>(items.length)
  let nextIdx = 0
  const workers = Array.from({ length: Math.min(opts.concurrency ?? 4, items.length) }, async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx++
      const item = items[idx]!
      const route = proxy.registerTask('bfcl', item.id)
      const res = await runSingleBfclItem(item, route, {
        model: proxy.model,
        api: proxy.api,
        reasoningEffort: proxy.reasoningEffort,
      })
      await proxy.drain(route.proxyRunBaseUrl)
      results[idx] = res
      console.log(
        `[BFCL ${idx + 1}/${items.length}] ${item.id} (${item.category}/${item.split}) calls=${(res.toolCalls as unknown[]).length} dup=${res.duplicateToolCallCount} ${res.latencyMs}ms`,
      )
    }
  })
  await Promise.all(workers)

  const rawPath = join(outDir, 'bfcl-40-raw.json')
  const scoredPath = join(outDir, 'bfcl-40.json')
  writeFileSync(rawPath, `${JSON.stringify({ items: results }, null, 2)}\n`, 'utf8')

  const proc = spawnSync(
    python(),
    [SCORER_PY, '--input', rawPath, '--manifest', MANIFEST_PATH, '--output', scoredPath],
    { encoding: 'utf8' },
  )
  if (proc.status !== 0) throw new Error(`score-bfcl.py failed: ${proc.stderr || proc.stdout}`)
  console.log('BFCL_SCORED:', proc.stdout.trim())
  return JSON.parse(readFileSync(scoredPath, 'utf8'))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { outDir, apiKeyEnv, limit } = runnerArgs()
  const proxy = await startEvalProxy({
    ...(apiKeyEnv ? { apiKeyEnv } : {}),
    usageLogPath: join(outDir, 'bfcl-usage.jsonl'),
    errorsLogPath: join(outDir, 'bfcl-errors.jsonl'),
  })
  try {
    await runBfcl(outDir, proxy, limit === undefined ? {} : { limit })
  } finally {
    await proxy.close()
  }
}
