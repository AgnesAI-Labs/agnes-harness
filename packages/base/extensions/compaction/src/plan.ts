import type { CompactionInput, CompactionPlan, HookPayloadMap } from '@agnes/extension-api'
import { activeOpening, chooseCut, planningSurface } from './cut.js'
import { fileDetails, type ToolCallView } from './details.js'
import { buildPrompts, structuredPrompts } from './prompts.js'

export type BeforeCompactPayload = HookPayloadMap['before_compact'] & {
  readonly toolCalls?: readonly ToolCallView[]
  readonly structuredConversation?: CompactionInput['conversation']
  readonly summaryLanguageFor?: (range: readonly [number, number]) => 'zh' | 'en' | undefined
  readonly kernelNote?: string
}

export function buildCompactionPlan(
  payload: BeforeCompactPayload,
  config: Readonly<{ keepRecentTokens: number }>,
): CompactionPlan | null {
  const keepRecentTokens =
    payload.reason === 'overflow' ? Math.floor(config.keepRecentTokens / 2) : config.keepRecentTokens
  const conversation = payload.structuredConversation
  const opening = conversation && activeOpening(conversation)
  const surface = planningSurface(payload.getSurface(), conversation, opening)
  let cut = chooseCut(surface, keepRecentTokens, !!conversation, opening)
  // The tail target can land inside the first completed turn, leaving only a prior
  // summary or nothing to compact. Core checks the exact cost before any dispatch.
  if (
    !cut &&
    (opening !== undefined || payload.summaryLanguageFor !== undefined) &&
    payload.reason !== 'requested'
  )
    cut = chooseCut(surface, 0, !!conversation, opening)
  if (!cut) return null

  const prevSeq =
    typeof payload.previousSummarySeq === 'number' && payload.previousSummarySeq > 0
      ? payload.previousSummarySeq
      : undefined
  const startIdx = surface.findIndex((n) => n.seq === cut.summarizeRange[0])
  const endIdx = surface.findIndex((n) => n.seq === cut.summarizeRange[1])
  const prevIdx = prevSeq === undefined ? -1 : surface.findIndex((n) => n.seq === prevSeq)
  const hasPrevious = prevSeq !== undefined && (startIdx === 0 || (prevIdx >= startIdx && prevIdx <= endIdx))
  const language = payload.summaryLanguageFor?.(cut.summarizeRange)
  const basePrompts = conversation
    ? language
      ? structuredPrompts(language, payload.customInstructions)
      : { system: payload.customInstructions ?? '', history: '[n]' }
    : buildPrompts({
        hasPrevious,
        hasPrefix: cut.turnPrefixRange !== undefined,
        inProgressTail: cut.inProgressTail === true,
        ...(payload.customInstructions ? { customInstructions: payload.customInstructions } : {}),
      })
  const prompts = payload.kernelNote
    ? {
        ...basePrompts,
        system: `${basePrompts.system}\n\n${conversation && language === 'zh' ? '需保留的运行状态：' : 'Runtime state to preserve in Critical context:'}\n${payload.kernelNote}`,
      }
    : basePrompts

  // Core can shorten this cut during unpaid feasibility search. Preserve both localized
  // templates so that the surviving range, including its own owner language, selects the prompt.
  const localized = conversation && {
    zh: structuredPrompts('zh', payload.customInstructions),
    en: structuredPrompts('en', payload.customInstructions),
  }
  if (localized && payload.kernelNote) {
    localized.zh.system += '\n\n需保留的运行状态：\n' + payload.kernelNote
    localized.en.system += '\n\nRuntime state to preserve:\n' + payload.kernelNote
  }
  return {
    ...(localized ? { localized } : {}),
    keepFromSeq: cut.keepFromSeq,
    summarizeRange: cut.summarizeRange,
    ...(cut.turnPrefixRange ? { turnPrefixRange: cut.turnPrefixRange } : {}),
    ...(hasPrevious ? { previousSummarySeq: payload.previousSummarySeq } : {}),
    prompts,
    // Matches prime-agent's own ratio (0.8 * reserveTokens) rather than a flat constant: the summary
    // request's output cap scales with how much headroom compaction is trying to free up, so a reasoning
    // model doesn't burn the whole budget on thinking before it can write the summary text itself.
    maxTokens: Math.max(1, Math.floor(0.8 * payload.reserveTokens)),
    details: fileDetails(payload.toolCalls ?? []),
    ...(payload.customInstructions ? { customInstructions: payload.customInstructions } : {}),
  }
}
