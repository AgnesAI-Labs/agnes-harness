import type { ContextBreakdownDiag, RequestComposition } from '@agnes/core-common/context-diagnostics'
import { normalizeCallUsage } from '@agnes/core-common/context-pipeline'
import { canonicalJson, sha256Hex, utf8 } from '@agnes/core-common/request/hash'
import type { RequestBody } from '@agnes/protocol'
import { assemblyObservation } from '../request/assembly-snapshot.js'
import type { SendOptions } from '../request/context-send.js'
import type { DeriveOutput } from '../request/derive.js'
import type { RequestMessage } from '../request/mint.js'
import type { SessionImpl } from '../step/session.js'
import { estimateTokens } from './model-tokens.js'

/** Partition the serialized provider input; never return any of its text or arguments. */
export function requestComposition(
  wire: RequestBody,
  messages: readonly RequestMessage[],
  runtimeNotes: ReadonlySet<number>,
  previousRequestSeq: number,
): RequestComposition {
  const pieces = {
    fixedPrefix: canonicalJson(wire.system) + canonicalJson(wire.tools),
    conversation: '',
    toolResultsCurrentStep: '',
    toolResultsEarlier: '',
    thinking: '',
    runtimeNotes: '',
    framing: `{"messages":[],"system":,"tools":}${','.repeat(Math.max(0, wire.messages.length - 1))}`,
  }
  const names = new Map(
    wire.messages.flatMap((message) =>
      message.role === 'assistant'
        ? (message.toolCalls ?? []).map((call) => [call.toolUseId, call.name] as const)
        : [],
    ),
  )
  let toolResultCount = 0
  let largestToolResult: RequestComposition['largestToolResult'] = null
  for (const [index, message] of wire.messages.entries()) {
    const seq = messages[index]?.seq ?? 0
    let serialized = canonicalJson(message)
    if (message.role === 'tool_result') {
      toolResultCount++
      const bytes = new TextEncoder().encode(canonicalJson(message.content)).length
      if (!largestToolResult || bytes > largestToolResult.bytes)
        largestToolResult = { bytes, tool: names.get(message.toolUseId) ?? 'unknown' }
      pieces[seq > previousRequestSeq ? 'toolResultsCurrentStep' : 'toolResultsEarlier'] += serialized
    } else {
      for (const block of message.content) {
        if (block.type !== 'thinking') continue
        const part = canonicalJson(block)
        pieces.thinking += part
        serialized = serialized.replace(part, '')
      }
      pieces[
        message.role === 'user' && (seq === 0 || runtimeNotes.has(seq)) ? 'runtimeNotes' : 'conversation'
      ] += serialized
    }
  }
  // Carry rounding across buckets. Reordering JSON fragments preserves the estimator's character
  // counts, so the parts add up exactly, including JSON framing and escaped Unicode.
  let accumulated = ''
  let total = 0
  const tokens = {} as RequestComposition['tokens']
  for (const key of Object.keys(pieces) as Array<keyof typeof pieces>) {
    accumulated += pieces[key]
    const next = estimateTokens(accumulated)
    tokens[key] = next - total
    total = next
  }
  return { tokens, total, toolResultCount, largestToolResult }
}

/** Both the built-in inference segment and custom Loop streams use the same diagnostic. */
export async function recordRequestComposition(
  s: SessionImpl,
  out: DeriveOutput,
  wire: RequestBody,
  step: number,
): Promise<void> {
  if (wire.slot !== 'primary') return
  const [previousRow] = await s.scan({
    type: ['x/core/context-breakdown', 'turn/start'],
    lane: s.lane,
    order: 'desc',
    limit: 1,
  })
  const data: ContextBreakdownDiag = {
    turn: s.op()?.meta.turn ?? 0,
    step,
    composition: requestComposition(
      wire,
      out.request.messages,
      new Set(
        s.d.surface
          .nodes()
          .filter(
            (node) =>
              node.kind === 'user' && (node.event.data as { kind?: string }).kind === 'runtime_context',
          )
          .map((node) => node.seq),
      ),
      previousRow?.seq ?? 0,
    ),
    sections: out.request.sections.map((section) => ({
      id: section.id,
      order: section.order,
      source: section.source,
      tokens: estimateTokens(section.text),
    })),
  }
  const assembly = assemblyObservation(out)
  if (!assembly) {
    await s.diag('context-breakdown', data)
    return
  }
  const { plan, previous, catalog } = assembly
  const prefix = plan.prefix
  const catalogSection = wire.sections?.find(
    (section) => section.id === 'core:deferred-tools' && section.source === 'core',
  )
  const delivered =
    !!catalogSection &&
    !!catalog &&
    catalogSection.text === catalog &&
    wire.system.includes(catalogSection.text)
  const pairs = [
    ['auth-epoch', prefix.authEpoch],
    ['adapter-capabilities', prefix.adapterCapabilitiesHash],
    ['route', prefix.route],
    ['catalog-hash', prefix.catalogHash],
    [
      'schema-epoch',
      previous?.offeredSchemaHash === out.header.tool_schema_hash ? 'stable' : 'schema-change',
    ],
    ['prompt-prefix', out.header.prompt_prefix_hash],
    ['offered-schema', out.header.tool_schema_hash],
    ['catalog', delivered ? 'in-request' : catalog ? 'withheld' : 'empty'],
    ...out.request.sections.map((section) => [
      'section',
      canonicalJson({
        id: section.id,
        source: section.source,
        version: sha256Hex(section.text),
        bytes: utf8(section.text).length,
        trust: 'trusted',
      }),
    ]),
  ] as const
  data.diagnostics = pairs.map(([decision, reason]) => ({
    v: 1,
    session: s.key,
    lane: s.lane,
    turn: data.turn!,
    step,
    stage: decision === 'catalog' ? 'disclose' : 'assemble',
    ticketId: null,
    requestHash: out.header.derived_hash,
    attemptId: null,
    sourceSeqs: [],
    decision: decision!,
    reason: reason!,
    prefixEpoch: prefix.schemaEpoch,
    generation: plan.surface.replaceGeneration,
    estimatedTokens: null,
    elapsedMs: null,
  }))
  // Both the built-in and custom loop commit notes immediately before the matching header.
  out.notes.push(s.ev('x/core/context-breakdown', data, { ignorable: true }))
}

/** Join raw provider counters and physical bytes by attempt. A failed/missing response is an
 * unknown denominator. The Core estimate never substitutes for either provider counter. */
export function observePrefixAttempts(s: SessionImpl, out: DeriveOutput, step: number) {
  const assembly = assemblyObservation(out)
  if (!assembly) return
  type Terminal = Parameters<NonNullable<SendOptions['observeTerminal']>>[0]
  const attempts = new Map<string, string>()
  const physical = new Map<
    string,
    { sentHash: string; commonPrefixBytes: number | null; firstDifference: string }
  >()
  const usage = new Map<string, ReturnType<typeof normalizeCallUsage>>()
  const transport = {
    beforePhysicalSend: async (attempt: Parameters<NonNullable<SendOptions['beforePhysicalSend']>>[0]) => {
      attempts.set(attempt.attemptId, attempt.sentHash)
    },
    observeTerminal(terminal: Terminal) {
      if (!attempts.has(terminal.attemptId)) return
      const read = 'cachedRead' in terminal ? terminal.cachedRead : null
      usage.set(
        terminal.attemptId,
        normalizeCallUsage({
          provider: terminal.provider,
          account: terminal.account,
          attemptId: terminal.attemptId,
          input: terminal.inputTotal,
          cachedRead: typeof read === 'number' && Number.isSafeInteger(read) && read >= 0 ? read : null,
          output: terminal.output,
          stage: 'generate',
          rawSemantics: 'provider total',
          disposition: 'used',
        }),
      )
      if (!('physical' in terminal) || !Array.isArray(terminal.physical)) return
      for (const p of terminal.physical) {
        if (
          !p ||
          typeof p.attemptId !== 'string' ||
          attempts.get(p.attemptId) !== p.sentHash ||
          ![
            'scope',
            'system',
            'tools',
            'messages',
            'media',
            'thinking-replay',
            'cache-breakpoint',
            'output-cap',
            'other',
            'unknown',
            'identical',
          ].includes(p.firstDifference)
        )
          continue
        physical.set(p.attemptId, {
          sentHash: p.sentHash,
          commonPrefixBytes: Number.isSafeInteger(p.commonPrefixBytes) ? p.commonPrefixBytes : null,
          firstDifference: p.firstDifference,
        })
      }
    },
  }
  return {
    transport,
    async record() {
      const { prefix } = assembly.plan
      const sameEpoch = assembly.previous?.schemaEpoch === prefix.schemaEpoch
      const diagnostics = [...attempts].map(([attemptId]) => {
        const stats = physical.get(attemptId)
        const counts = usage.get(attemptId)
        return {
          v: 1 as const,
          session: s.key,
          lane: s.lane,
          turn: s.op()?.meta.turn ?? 0,
          step,
          stage: 'assemble' as const,
          ticketId: null,
          requestHash: out.header.derived_hash,
          attemptId,
          sourceSeqs: [],
          decision: 'physical-prefix',
          reason: canonicalJson({
            sentHash: stats?.sentHash ?? null,
            commonPrefixBytes: stats?.commonPrefixBytes ?? null,
            firstDifference: stats?.firstDifference ?? 'unknown',
            inputTotal: counts?.inputTotal ?? null,
            cachedRead: counts?.cachedRead ?? null,
            conditional: sameEpoch && !!stats && stats.firstDifference !== 'unknown',
          }),
          prefixEpoch: prefix.schemaEpoch,
          generation: assembly.plan.surface.replaceGeneration,
          estimatedTokens: null,
          elapsedMs: null,
        }
      })
      if (diagnostics.length)
        await s.diag('context-breakdown', {
          turn: s.op()?.meta.turn ?? 0,
          step,
          sections: [],
          diagnostics,
        } satisfies ContextBreakdownDiag)
    },
  }
}
