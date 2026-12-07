import type { CompactionInput, CompactionPlan, HookPayloadMap } from '@agnes/extension-api'
import { chooseCut } from './cut.js'
import { fileDetails, type ToolCallView } from './details.js'
import { buildPrompts, structuredPrompts } from './prompts.js'

export type BeforeCompactPayload = HookPayloadMap['before_compact'] & {
  readonly toolCalls?: readonly ToolCallView[]
  readonly structuredConversation?: CompactionInput['conversation']
  readonly kernelNote?: string
}

export function buildCompactionPlan(
  payload: BeforeCompactPayload,
  config: Readonly<{ keepRecentTokens: number }>,
): CompactionPlan | null {
  const keepRecentTokens =
    payload.reason === 'overflow' ? Math.floor(config.keepRecentTokens / 2) : config.keepRecentTokens
  const cut = chooseCut(payload.getSurface(), keepRecentTokens, !!payload.structuredConversation)
  if (!cut) return null

  const hasPrevious = typeof payload.previousSummarySeq === 'number' && payload.previousSummarySeq > 0
  const conversation = payload.structuredConversation
  const from = conversation?.findIndex((n) => n.seq === cut.summarizeRange[0])
  const through = conversation?.findIndex((n) => n.seq === cut.summarizeRange[1])
  const owners =
    conversation
      ?.slice(from, (through ?? -1) + 1)
      .toReversed()
      .flatMap((n) => {
        if (n.kind !== 'user') return []
        const d = n.data as {
          kind?: string
          system?: unknown
          content?: { type: string; text?: string; reference?: unknown }[]
        }
        if (!d || d.system || d.kind === 'runtime_context' || !Array.isArray(d.content)) return []
        return d.content
          .filter((b) => b.type === 'text' && !b.reference && !b.text?.startsWith('/compact'))
          .map((b) => b.text)
      }) ?? []
  const explicit = [payload.customInstructions, ...owners].find((text) =>
    /(?:用|以)(?:简体中文|中文|英语|英文)(?:回答|写|总结|回复|生成|输出)|(?:summari[sz]e|write|respond|answer|reply) in (?:English|(?:simplified )?Chinese)/iu.test(
      text ?? '',
    ),
  )
  const language = explicit
    ? /(?:中文|Chinese)/iu.test(explicit)
      ? 'zh'
      : 'en'
    : /\p{Script=Han}/u.test(owners[0] ?? '')
      ? 'zh'
      : 'en'
  const basePrompts = conversation
    ? structuredPrompts(language, payload.customInstructions)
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

  return {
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
