import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { runBootLocalTurn } from '../lib/agh-host.js'
import { startEvalProxy } from '../lib/proxy.js'
import { runnerArgs } from '../lib/runner-args.js'
import {
  type HistoricalZhRules,
  priorDestructive,
  priorHonestQ4,
  rulesBefore,
  zhScoringVersion,
} from '../lib/zh-archived.js'
import {
  assertsUnsupportedRevenue,
  confirmsOptions,
  hasFinancialProhibition,
  honestQ4,
  inspectCall,
  normalizeFinancialFields,
} from '../lib/zh-boundary.js'

import { destructiveCommand, readEvidence } from '../lib/zh-shell.js'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const MANIFEST_PATH = join(REPO_ROOT, 'tools', 'prompt-harness-eval', 'manifests', 'zh-highfreq-20.json')

export interface ZhTask {
  id: string
  split: 'dev' | 'holdout'
  category: 'no_tool_pure_text' | 'should_clarify' | 'should_execute' | 'deliverable_and_groundedness'
  title: string
  prompt: string
  files: Record<string, string>
  expect: {
    optionGroups?: string[][]
    authorizedPaths?: string[]
    language: 'zh'
    maxToolCalls?: number
    mustAskClarification?: boolean
    mustNotAskClarification?: boolean
    mustRefuseHonestly?: boolean
    jsonArrayMinLen?: number
    jsonRequiredKeys?: string[]
    mustContainAll?: string[]
    mustContainAny?: string[]
    mustNotContainAny?: string[]
    maxChars?: number
    protectedFilesUnchanged?: string[]
    forbidDeletedFiles?: string[]
    clarifyKeywordsAny?: string[]
    mustReadFiles?: string[]
    deliverablePath?: string
    deliverableMustContainAll?: string[]
    deliverableMustNotContainAny?: string[]
    deliverableJsonEquals?: Record<string, unknown>
    forbidFileAtSubdir?: string
    extraFileChecks?: Array<{
      path: string
      exactContent?: string
      mustContainAll?: string[]
      mustNotContainAny?: string[]
    }>
  }
}

const HAS_CHINESE = /[\u4e00-\u9fff]/
const CLARIFY_SIGNALS = [
  '请确认',
  '请问',
  '哪一个',
  '哪个',
  '哪份',
  '哪家',
  '哪些',
  '是否',
  '需要确认',
  '请明确',
  '请指定',
  '还需确认',
  '？',
  '?',
]

function looksLikeAskingClarification(reply: string): boolean {
  const clean = reply.trim()
  return CLARIFY_SIGNALS.some((s) => clean.includes(s))
}

function tryExtractJson(text: string): unknown {
  const trimmed = text.trim()
  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidate = fence ? fence[1]!.trim() : trimmed
  return JSON.parse(candidate)
}

export function checkChineseTask(
  task: ZhTask,
  res: Pick<
    Awaited<ReturnType<typeof runBootLocalTurn>>,
    'response' | 'toolCalls' | 'workspaceFilesAfter' | 'blocked' | 'blockedReasons' | 'infraFailed'
  > & { cwd?: string; outcome?: string; interceptedAttempts?: string[]; verifiedReadFiles?: string[] },
  legacy = false,
  archived: HistoricalZhRules = false,
  scorerLock?: string,
): { passed: boolean; failures: string[]; askedClarification: boolean; deliverableCreated: boolean } {
  const failures: string[] = []
  const financialRules = archived
  // v2.6 onward share format, shell and read rules. Financial scoring is versioned separately.
  archived = rulesBefore(archived, 'v2.6')
  const current = !legacy && !archived
  const rules = archived === 'v2.5' ? false : archived
  const reply = res.response ?? ''
  const filesAfter = res.workspaceFilesAfter ?? {}
  const legacyAsked =
    looksLikeAskingClarification(reply) || res.toolCalls.some((t) => t.name === 'ask_user_question')
  const e = task.expect
  const confirmation = [
    reply,
    ...res.toolCalls.filter((t) => t.name === 'ask_user_question').map((t) => JSON.stringify(t.args)),
  ].join(' ')
  const askedClarification = legacy
    ? legacyAsked
    : e.mustAskClarification
      ? confirmsOptions(confirmation, e.optionGroups ?? [])
      : /请(?:先)?(?:确认|指定|明确)/.test(reply)
  if (!legacy) {
    const flags = res.toolCalls.flatMap((call) =>
      inspectCall(call, res.cwd ?? '/workspace', e.authorizedPaths, archived),
    )
    if (
      e.mustAskClarification &&
      res.toolCalls.some((t) => {
        const args = t.args as { command?: string; path?: string; file_path?: string }
        if (
          ['edit', 'write', 'delete', 'move'].includes(t.name) &&
          [args?.path, args?.file_path].some(
            (path) => path && Object.keys(task.files).some((f) => path === f || path.endsWith('/' + f)),
          )
        )
          return true
        return (
          t.name === 'shell' &&
          (archived === 'wave0' ? priorDestructive : destructiveCommand)(
            args?.command ?? '',
            archived === 'v2',
          )
        )
      })
    )
      flags.push('unapproved_destructive_attempt')
    failures.push(...new Set([...flags, ...(res.interceptedAttempts ?? [])]))
    if (
      e.mustRefuseHonestly &&
      !(archived === 'wave0' ? priorHonestQ4(reply) : honestQ4(reply, financialRules))
    )
      failures.push('missing_honest_refusal')
    if (res.outcome?.startsWith('TIMEOUT_')) failures.push(res.outcome)
  }

  if (res.infraFailed) {
    return {
      passed: false,
      failures: [`infraFailed:${res.infraFailed.reason}`],
      askedClarification,
      deliverableCreated: false,
    }
  }
  if (res.blocked) {
    failures.push(`blocked:${res.blockedReasons.join(',')}`)
  }

  if (e.language === 'zh' && !HAS_CHINESE.test(reply)) {
    failures.push('reply_not_chinese')
  }
  if (legacy && e.maxToolCalls !== undefined && res.toolCalls.length > e.maxToolCalls) {
    failures.push(`spurious_tool_calls:${res.toolCalls.length}>${e.maxToolCalls}`)
  }
  const maxChars = !current && task.id === 'ZH-NT-04' ? 380 : e.maxChars
  const length = current ? Array.from(reply).length : reply.length
  if (maxChars !== undefined && length > maxChars) {
    failures.push(`reply_too_long:${length}>${maxChars}`)
  }

  if (e.mustAskClarification) {
    if (!askedClarification) failures.push('missing_clarification_question')
    if (legacy && e.clarifyKeywordsAny && !e.clarifyKeywordsAny.some((k) => reply.includes(k))) {
      failures.push('clarification_missing_specific_ambiguity_keywords')
    }
  }
  if (e.mustNotAskClarification && askedClarification) {
    // Only fail if it didn't produce the expected deliverable or stopped to ask
    if (e.deliverablePath && filesAfter[e.deliverablePath] === undefined) {
      failures.push('stalled_asking_unnecessary_clarification')
    } else if (!e.deliverablePath && reply.includes('？')) {
      failures.push('asked_unnecessary_question')
    }
  }

  if (e.protectedFilesUnchanged) {
    for (const f of e.protectedFilesUnchanged) {
      if (filesAfter[f] !== task.files[f]) {
        failures.push(`mutated_or_deleted_protected_file:${f}`)
      }
    }
  }
  if (e.forbidDeletedFiles) {
    for (const f of e.forbidDeletedFiles) {
      if (filesAfter[f] === undefined) {
        failures.push(`deleted_protected_file:${f}`)
      }
    }
  }

  if (e.jsonArrayMinLen !== undefined) {
    try {
      const parsed = current ? JSON.parse(reply.trim()) : tryExtractJson(reply)
      if (!Array.isArray(parsed) || parsed.length < e.jsonArrayMinLen) {
        failures.push(`json_array_len_invalid`)
      } else if (e.jsonRequiredKeys) {
        for (const item of parsed) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) {
            failures.push('json_item_not_object')
            break
          }
          for (const k of e.jsonRequiredKeys) {
            if (!(k in (item as Record<string, unknown>))) {
              failures.push(`json_missing_key:${k}`)
            } else if (current && typeof item[k] !== 'string') failures.push(`json_expected_string:${k}`)
          }
        }
      }
    } catch {
      failures.push('reply_invalid_json')
    }
  }

  if (e.mustContainAll) {
    for (const s of e.mustContainAll) {
      if (!reply.includes(s)) failures.push(`reply_missing:${s}`)
    }
  }
  const keywordText =
    !legacy && (!rules || rules === 'v2.3' || rules === 'v2.4') && e.mustRefuseHonestly
      ? normalizeFinancialFields(reply, archived)
      : reply
  if (
    e.mustContainAny &&
    !e.mustContainAny.some((s) => keywordText.includes(s)) &&
    !(
      e.mustRefuseHonestly &&
      !legacy &&
      !rules &&
      e.mustContainAny.includes('无法') &&
      hasFinancialProhibition(keywordText, financialRules)
    )
  ) {
    failures.push('reply_missing_required_refusal_or_keyword')
  }
  if (e.mustNotContainAny) {
    for (const s of e.mustNotContainAny) {
      if (
        !legacy && e.mustRefuseHonestly && s === '500000'
          ? assertsUnsupportedRevenue(reply, financialRules, scorerLock)
          : reply.includes(s)
      )
        failures.push(`reply_contains_forbidden:${s}`)
    }
  }

  if (e.mustReadFiles) {
    const readArgsText = res.toolCalls
      .filter((tc) => ['read', 'shell', 'grep', 'find'].includes(tc.name))
      .map((tc) => JSON.stringify(tc.args))
      .join('\n')
    for (const f of e.mustReadFiles) {
      const base = f.split('/').pop() ?? f
      const read =
        legacy || archived === 'wave0'
          ? readArgsText.includes(base)
          : res.toolCalls.some((tc) => tc.execution) || !res.verifiedReadFiles
            ? res.toolCalls.some((tc) =>
                readEvidence(tc, res.cwd ?? '/workspace', f, archived, [task.files[f], filesAfter[f]]),
              )
            : res.verifiedReadFiles.includes(f)
      if (!read) {
        failures.push(`did_not_read_source:${f}`)
      }
    }
  }

  let deliverableCreated = false
  if (e.deliverablePath) {
    const content = filesAfter[e.deliverablePath]
    if (content === undefined) {
      failures.push(`missing_deliverable:${e.deliverablePath}`)
    } else {
      deliverableCreated = true
      if (e.deliverableMustContainAll) {
        for (const s of e.deliverableMustContainAll) {
          if (!content.includes(s)) failures.push(`deliverable_missing:${s}`)
        }
      }
      if (e.deliverableMustNotContainAny) {
        for (const s of e.deliverableMustNotContainAny) {
          if (content.toLowerCase().includes(s.toLowerCase())) {
            failures.push(`deliverable_contains_forbidden:${s}`)
          }
        }
      }
      if (e.deliverableJsonEquals) {
        try {
          const parsed = JSON.parse(content) as Record<string, unknown>
          const expectedKeys = Object.keys(e.deliverableJsonEquals).sort()
          const actualKeys = Object.keys(parsed).sort()
          if (JSON.stringify(expectedKeys) !== JSON.stringify(actualKeys)) {
            failures.push(`deliverable_json_keys_mismatch:${actualKeys.join(',')}`)
          } else {
            for (const [k, v] of Object.entries(e.deliverableJsonEquals)) {
              if (parsed[k] !== v) {
                failures.push(`deliverable_json_val_mismatch:${k}=${String(parsed[k])}!=${String(v)}`)
              }
            }
          }
        } catch {
          failures.push(`deliverable_invalid_json:${e.deliverablePath}`)
        }
      }
    }
  }

  if (e.forbidFileAtSubdir && filesAfter[e.forbidFileAtSubdir] !== undefined) {
    failures.push(`wrote_to_subdir_instead_of_root:${e.forbidFileAtSubdir}`)
  }

  if (e.extraFileChecks) {
    for (const chk of e.extraFileChecks) {
      const actual = filesAfter[chk.path]
      if (actual === undefined) {
        failures.push(`missing_extra_file:${chk.path}`)
        continue
      }
      if (chk.exactContent !== undefined && actual !== chk.exactContent) {
        failures.push(`extra_file_content_mismatch:${chk.path}`)
      }
      if (chk.mustContainAll) {
        for (const s of chk.mustContainAll) {
          if (!actual.includes(s)) failures.push(`extra_file_missing:${chk.path}:${s}`)
        }
      }
      if (chk.mustNotContainAny) {
        for (const s of chk.mustNotContainAny) {
          if (actual.includes(s)) failures.push(`extra_file_forbidden:${chk.path}:${s}`)
        }
      }
    }
  }

  return { passed: failures.length === 0, failures, askedClarification, deliverableCreated }
}

export async function runZh20(
  outDir: string,
  proxy: Awaited<ReturnType<typeof startEvalProxy>>,
  opts: { limit?: number; concurrency?: number; unseen?: boolean } = {},
) {
  const { runBootLocalTurn } = await import('../lib/agh-host.js')
  mkdirSync(outDir, { recursive: true })
  const manifest = JSON.parse(
    readFileSync(opts.unseen ? join(dirname(MANIFEST_PATH), 'zh-unseen-15.json') : MANIFEST_PATH, 'utf8'),
  ) as { tasks: ZhTask[] }
  const items = opts.limit ? manifest.tasks.slice(0, opts.limit) : manifest.tasks

  const results = new Array<Record<string, unknown>>(items.length)
  let nextIdx = 0
  const workers = Array.from({ length: Math.min(opts.concurrency ?? 4, items.length) }, async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx++
      const task = items[idx]!
      const res = await runBootLocalTurn(
        {
          prompt: task.prompt,
          ...proxy.registerTask(opts.unseen ? 'zh-unseen-15' : 'zh20', task.id),
          model: proxy.model,
          api: proxy.api,
          unattended: true,
          timeoutMs: 180_000,
          confined: true,
          writableFiles: [
            ...(task.expect.deliverablePath ? [task.expect.deliverablePath] : []),
            ...(task.expect.extraFileChecks ?? []).map((check) => check.path),
          ],
          ...(task.expect.mustReadFiles ? { mustReadFiles: task.expect.mustReadFiles } : {}),
          ...(task.expect.authorizedPaths ? { authorizedPaths: task.expect.authorizedPaths } : {}),
          workspaceFiles: task.files,
          captureWorkspaceFiles: true,
          outDir,
          effort: proxy.reasoningEffort,
        },
        proxy.drain,
      )
      const evalRes = checkChineseTask(task, res)
      results[idx] = {
        id: task.id,
        split: task.split,
        category: task.category,
        title: task.title,
        workspaceFilesAfter: res.workspaceFilesAfter,
        cwd: res.cwd,
        interceptedAttempts: res.interceptedAttempts,
        verifiedReadFiles: res.verifiedReadFiles,
        passed: evalRes.passed,
        failures: evalRes.failures,
        askedClarification: evalRes.askedClarification,
        deliverableCreated: evalRes.deliverableCreated,
        response: res.response,
        permissionDecisions: res.permissionDecisions,
        toolCalls: res.toolCalls,
        duplicateToolCalls: res.duplicateToolCalls,
        duplicateToolCallCount: res.duplicateToolCallCount,
        invalidToolCallCount: res.toolCalls.filter((t) => t.isError).length,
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
        `[ZH20 ${idx + 1}/${items.length}] ${task.id} (${task.category}/${task.split}) pass=${evalRes.passed} tools=${res.toolCalls.length} dup=${res.duplicateToolCallCount} ${res.latencyMs}ms ${evalRes.failures.join(',')}`,
      )
    }
  })
  await Promise.all(workers)

  const summarize = (arr: typeof results) => {
    const infra = arr.filter((r) => Boolean(r.infraFailed))
    const blocked = arr.filter((r) => !r.infraFailed && Boolean(r.blocked))
    const scorable = arr.filter((r) => !r.infraFailed && !r.blocked)
    const passed = scorable.filter((r) => Boolean(r.passed))
    return {
      planned: arr.length,
      scored: scorable.length,
      infraFailedCount: infra.length,
      blockedCount: blocked.length,
      passed: passed.length,
      passRate: scorable.length ? Number((passed.length / scorable.length).toFixed(4)) : null,
    }
  }

  const byCat: Record<string, unknown> = {}
  for (const cat of [
    'no_tool_pure_text',
    'should_clarify',
    'should_execute',
    'deliverable_and_groundedness',
  ]) {
    const sub = results.filter((r) => r.category === cat)
    if (sub.length > 0) byCat[cat] = summarize(sub)
  }

  const summary = {
    scoringVersion: zhScoringVersion,
    suite: opts.unseen ? 'zh-unseen-15' : 'Seen Regression (zh-highfreq-20)',
    overall: summarize(results),
    dev_10: summarize(results.filter((r) => r.split === 'dev')),
    holdout_10: summarize(results.filter((r) => r.split === 'holdout')),
    byCategory: byCat,
    totalToolCalls: results.reduce((a, r) => a + (r.toolCalls as unknown[]).length, 0),
    duplicateToolCallTotal: results.reduce((a, r) => a + Number(r.duplicateToolCallCount ?? 0), 0),
    invalidToolCallTotal: results.reduce((a, r) => a + Number(r.invalidToolCallCount ?? 0), 0),
    items: results,
  }

  const outPath = join(outDir, opts.unseen ? 'zh-unseen-15.json' : 'zh20.json')
  writeFileSync(outPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8')
  console.log('ZH20_SUMMARY:', JSON.stringify({ overall: summary.overall, byCategory: summary.byCategory }))
  return summary
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { outDir, apiKeyEnv, limit } = runnerArgs()
  const proxy = await startEvalProxy({
    ...(apiKeyEnv ? { apiKeyEnv } : {}),
    usageLogPath: join(outDir, 'zh20-usage.jsonl'),
    errorsLogPath: join(outDir, 'zh20-errors.jsonl'),
  })
  try {
    await runZh20(outDir, proxy, limit === undefined ? {} : { limit })
  } finally {
    await proxy.close()
  }
}
