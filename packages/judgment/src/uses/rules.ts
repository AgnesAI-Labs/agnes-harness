import { type PluginContextFacets, redactSecrets } from '@agnes/extension-api'
import { resolveRulesConfig } from '../config.js'
import { deadlineScope, within } from '../deadline.js'
import { cooperate, preparation } from '../preparation.js'
import { type JudgmentRequest, object } from '../questions.js'
import type { JudgmentRuntime } from '../runtime.js'
import { redactedRanges } from './redacted-range.js'
import { resultTextSteps } from './result-text.js'
import { argumentWindow, secretEvidence } from './rules-evidence.js'
import { rulesGate } from './rules-gate.js'
import questions from './rules-questions.json' with { type: 'json' }
import { createRulesProjection, digest } from './rules-taint.js'

export function registerRuleChecks(
  plugin: PluginContextFacets,
  runtime: JudgmentRuntime,
  config: unknown,
): () => void {
  const lifetime = new AbortController()
  const owner = AbortSignal.any([plugin.self.signal, lifetime.signal])
  const projection = plugin.projections.register(createRulesProjection())
  const gate = resolveRulesConfig(config).enforceOnToolCall
    ? plugin.hooks.register('tool_call', rulesGate(runtime, config, owner), { timeoutMs: 3500 })
    : undefined
  const result = plugin.hooks.register(
    'tool_result',
    async (payload, ctx) => {
      const cfg = resolveRulesConfig(config)
      const rules = cfg.items.filter((rule) => rule.tools.includes(payload.name))
      if (!cfg.enabled || !ctx.sideCall || !rules.length) return {}
      const end = Date.now() + cfg.budgetMs - 50
      const scope = deadlineScope(AbortSignal.any([owner, ctx.signal]), end - Date.now())
      try {
        if (scope.signal.aborted) return {}
        const prep = preparation(scope.signal, end)
        const content = (payload.originalResult ?? payload.result).content
        const size = content.reduce((n, block) => n + (block.type === 'text' ? block.text.length + 1 : 0), 0)
        await prep.step(size >= 65536)
        const { raw, edits, source, sourceEdits, displayOnly } = await cooperate(
          resultTextSteps(content),
          prep,
        )
        const details = payload.originalResult?.details
        const page =
          payload.builtinReadPage && object(details) && Array.isArray(details.pageEvidence)
            ? details.pageEvidence.filter(
                (f): f is NonNullable<Parameters<typeof secretEvidence>[2]>[number] =>
                  object(f) &&
                  typeof f.kind === 'string' &&
                  typeof f.count === 'number' &&
                  f.count > 0 &&
                  Number.isSafeInteger(f.count) &&
                  typeof f.length === 'number' &&
                  ['field', 'spaced', 'example', 'material'].every((k) => typeof f[k] === 'boolean'),
              )
            : []
        const redaction = secretEvidence(source, sourceEdits, page, { text: raw, edits: displayOnly })
        prep.check()
        const args = await argumentWindow(payload.args, prep, false, payload.authenticationArgs)
        const judge = await within(
          runtime.judge({ ...ctx, signal: scope.signal }, { nativeOnly: true }),
          scope.signal,
        )
        if (!judge) return {}
        const request: JudgmentRequest = {
          state: {
            tool: redactSecrets(payload.name),
            args: args.text,
            result: redactSecrets(
              redactedRanges(raw, edits)(Math.max(0, raw.length - 8000), raw.length, 8000),
            ),
            argsTruncated: args.truncated,
            redaction,
            rules: Object.fromEntries(rules.map((r, i) => ['r' + i, redactSecrets(r.text)])),
          },
          questions: Object.fromEntries(
            rules.map((_, i) => [
              'r' + i,
              { type: 'noul', instructions: questions.tool_result + ' Evaluate rule r' + i + '.' },
            ]),
          ),
        }
        const outcome = await within(
          judge.judge('judgment.rules', request, {
            attemptMs: cfg.budgetMs,
            totalMs: end - Date.now(),
            signal: scope.signal,
            idPrefix:
              'rules:' +
              digest(JSON.stringify([ctx.session.key, ctx.session.lane, payload.toolUseId, request])),
            retry: 'once',
            allowSplit: false,
          }),
          scope.signal,
        )
        if (
          scope.signal.aborted ||
          outcome.status !== 'ok' ||
          outcome.backend !== 'native' ||
          !outcome.probabilityAvailable
        )
          return {}
        const ruleIds = rules
          .filter((_, i) => {
            const a = outcome.answers['r' + i]
            return (
              a?.type === 'noul' && Number.isFinite(a.noul) && a.noul >= cfg.resultThreshold && a.noul <= 1
            )
          })
          .map((r) => r.id)
        return ruleIds.length
          ? {
              reminder: {
                reasonCode: 'rule_violation',
                ruleIds,
                secretRedacted: redaction.hasHighConfidenceSecret,
              },
            }
          : {}
      } catch {
        return {}
      } finally {
        scope.close()
      }
    },
    { timeoutMs: 3500 },
  )
  return () => {
    lifetime.abort()
    result()
    gate?.()
    projection()
  }
}
