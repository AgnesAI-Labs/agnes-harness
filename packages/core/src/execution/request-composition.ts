import type { ContextBreakdownDiag, RequestComposition } from '@agnes/core-common/context-diagnostics'
import { normalizeCallUsage } from '@agnes/core-common/context-pipeline'
import { canonicalJson, sha256Hex, utf8 } from '@agnes/core-common/request/hash'
import type { RequestBody } from '@agnes/protocol'
import { assemblyObservation } from '../request/assembly-snapshot.js'
import type { SendOptions } from '../request/context-send.js'
import type { DeriveOutput } from '../request/derive.js'
import { liveContextNotes } from '../request/live-context.js'
import type { RequestMessage } from '../request/mint.js'
import type { SessionImpl } from '../step/session.js'
import { estimateTokens } from './model-tokens.js'
import type { actionBinding } from './turn/action-evidence.js'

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

/** Inspect the latest effective catalog note that actually survived wire admission. Only
 * the Core-authored live-note row (including its pending first appearance) establishes delivery. */
function catalogInRequest(s: SessionImpl, out: DeriveOutput, wire: RequestBody, catalog: string) {
  if (!catalog) return false
  const [note] = liveContextNotes(
    [{ id: 'core:deferred-tools', source: 'core', order: 155, delivery: 'live-note', text: catalog }],
    [],
  )
  if (!note) return false
  const nodes = new Map(s.d.surface.nodes().map((node) => [node.seq, node.event]))
  for (let i = wire.messages.length - 1; i >= 0; i--) {
    const msg = wire.messages[i]
    if (msg?.role !== 'user' || msg.content.length !== 1) continue
    const block = msg.content[0]
    if (block?.type !== 'text' || !block.text.startsWith(note.prefix)) continue
    const seq = out.request.messages[i]?.seq
    const source = seq ? [nodes.get(seq)] : out.notes
    const authentic = source.some(
      (e) =>
        e?.type === 'user/message' &&
        e.origin === 'system' &&
        e.trust === 'trusted' &&
        (e.data as { kind?: string; content?: { text?: string }[] }).kind === 'runtime_context' &&
        (e.data as { content?: { text?: string }[] }).content?.[0]?.text === block.text,
    )
    if (authentic) return block.text === note.prefix + note.text
  }
  return false
}

/** Both the built-in inference segment and custom Loop streams use the same diagnostic. */
export async function recordRequestComposition(
  s: SessionImpl,
  out: DeriveOutput,
  wire: RequestBody,
  step: number,
  action?: ReturnType<typeof actionBinding>,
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
  const delivered = catalogInRequest(s, out, wire, catalog)
  const pairs = [
    ['auth-epoch', prefix.authEpoch],
    ...(action
      ? [
          ['action-binding', action.binding],
          ['action-intent', action.intentKey],
          ['action-outcome', action.status],
          ...(action.sourceDigest ? [['source-utf8-sha256', action.sourceDigest]] : []),
        ]
      : []),
    ['adapter-capabilities', prefix.adapterCapabilitiesHash],
    ['route', prefix.route],
    ['tool-encoding', assembly.encoding],
    ['catalog-hash', prefix.catalogHash],
    [
      'schema-epoch',
      previous?.offeredSchemaHash === out.header.tool_schema_hash ? 'stable' : 'schema-change',
    ],
    ['prompt-prefix', out.header.prompt_prefix_hash],
    ['offered-schema', out.header.tool_schema_hash],
    ['catalog', delivered ? 'in-request' : catalog ? 'withheld' : 'empty'],
    ...plan.surface.notes.map((note) => ['live-note', canonicalJson(note)]),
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

type TerminalObserver = NonNullable<SendOptions['observeTerminal']>
type PrefixSink = { terminal: TerminalObserver; physical(data: unknown): void }
const captures = new WeakMap<
  object,
  { epoch: string; pending: Map<string, PrefixSink>; observe: TerminalObserver }
>()
function captureFor(s: SessionImpl, epoch: string) {
  const previous = captures.get(s.envelopeCache)
  if (previous?.epoch === epoch) return previous
  const pending = new Map<string, PrefixSink>()
  const terminal: TerminalObserver = (t) => pending.get(t.attemptId)?.terminal(t)
  const observe = Object.assign(terminal, {
    observePhysicalPrefix: (id: string, data: unknown) => pending.get(id)?.physical(data),
  })
  const capture = { epoch, pending, observe }
  captures.set(s.envelopeCache, capture)
  return capture
}

/** Join raw provider counters and physical bytes by attempt. A failed/missing response is an
 * unknown denominator. The Core estimate never substitutes for either provider counter. */
export function observePrefixAttempts(s: SessionImpl, out: DeriveOutput, step: number) {
  const assembly = assemblyObservation(out)
  if (!assembly) return
  type Terminal = Parameters<NonNullable<SendOptions['observeTerminal']>>[0]
  const attempts = new Map<string, string>()
  const fields = [
    'scope',
    'system',
    'tools',
    'messages',
    'media',
    'thinking-replay',
    'cache-breakpoint',
    'output-cap',
    'other',
  ] as const
  const physical = new Map<
    string,
    {
      sentHash: string
      commonPrefixBytes: number | null
      firstDifference: string
      outputCapOnly: boolean
      fields: Record<string, string>
    }
  >()
  const usage = new Map<string, ReturnType<typeof normalizeCallUsage>>()
  const capture = captureFor(
    s,
    canonicalJson([s.d.log.contextIdentity?.incarnation, s.lane, assembly.plan.prefix.authEpoch]),
  )
  const transport = {
    beforePhysicalSend: async (attempt: Parameters<NonNullable<SendOptions['beforePhysicalSend']>>[0]) => {
      attempts.set(attempt.attemptId, attempt.sentHash)
      capture.pending.set(attempt.attemptId, { terminal: collect, physical: collectPhysical })
    },
    observeTerminal: capture.observe,
  }
  function collect(terminal: Terminal) {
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
    if ('physical' in terminal && Array.isArray(terminal.physical)) terminal.physical.forEach(collectPhysical)
  }
  function collectPhysical(value: unknown) {
    if (!value || typeof value !== 'object') return
    const p = value as Record<string, unknown>
    if (
      typeof p.attemptId !== 'string' ||
      typeof p.sentHash !== 'string' ||
      attempts.get(p.attemptId) !== p.sentHash ||
      typeof p.firstDifference !== 'string' ||
      ![...fields, 'unknown', 'identical'].includes(p.firstDifference)
    )
      return
    const digests = Object.entries(p.fields && typeof p.fields === 'object' ? p.fields : {}).filter(
      ([k, v]) => fields.some((f) => f === k) && typeof v === 'string' && /^[a-f0-9]{64}$/.test(v),
    )
    physical.set(p.attemptId, {
      sentHash: p.sentHash,
      commonPrefixBytes:
        typeof p.commonPrefixBytes === 'number' &&
        Number.isSafeInteger(p.commonPrefixBytes) &&
        p.commonPrefixBytes >= 0
          ? p.commonPrefixBytes
          : null,
      firstDifference: p.firstDifference,
      outputCapOnly: p.outputCapOnly === true && p.firstDifference === 'output-cap',
      fields: Object.fromEntries(digests),
    })
  }
  return {
    transport,
    async record() {
      for (const id of attempts.keys()) capture.pending.delete(id)
      const { prefix } = assembly.plan
      const previous = assembly.previous
      const sameEpoch =
        previous?.schemaEpoch === prefix.schemaEpoch &&
        previous.catalogHash === prefix.catalogHash &&
        previous.adapterCapabilitiesHash === prefix.adapterCapabilitiesHash &&
        previous.route === prefix.route &&
        previous.model === prefix.model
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
            provider: counts?.provider ?? null,
            account: counts?.account ?? null,
            sentHash: stats?.sentHash ?? null,
            commonPrefixBytes: stats?.commonPrefixBytes ?? null,
            firstDifference: stats?.firstDifference ?? 'unknown',
            fields: stats?.fields ?? {},
            outputCapOnly: stats?.outputCapOnly ?? null,
            inputTotal: counts?.inputTotal ?? null,
            cachedRead: counts?.cachedRead ?? null,
            conditional:
              sameEpoch && !!stats && !['unknown', 'scope', 'tools'].includes(stats.firstDifference),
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

/** Cache gate b. The denominator includes retries and discovery. Any missing usage makes
 * the corresponding headline rate unknown while leaving the observed subtotals available. */
export function cacheReadTotals(diagnostics: NonNullable<ContextBreakdownDiag['diagnostics']>) {
  const bucket = () => ({ attempts: 0, missing: 0, cachedRead: 0, inputTotal: 0 })
  const all = bucket()
  const sameEpoch = bucket()
  const seen = new Set<string>()
  for (const row of diagnostics) {
    if (row.decision !== 'physical-prefix' || !row.attemptId) continue
    let value: {
      provider?: unknown
      account?: unknown
      conditional?: unknown
      cachedRead?: unknown
      inputTotal?: unknown
    } | null
    try {
      value = JSON.parse(row.reason)
    } catch {
      value = null
    }
    const key = canonicalJson([value?.provider, value?.account, row.attemptId])
    if (seen.has(key)) continue
    seen.add(key)
    for (const group of value?.conditional === true ? [all, sameEpoch] : [all]) {
      group.attempts++
      if (
        typeof value?.cachedRead !== 'number' ||
        typeof value.inputTotal !== 'number' ||
        !Number.isSafeInteger(value.cachedRead) ||
        !Number.isSafeInteger(value.inputTotal) ||
        value.cachedRead < 0 ||
        value.inputTotal < value.cachedRead
      )
        group.missing++
      else {
        group.inputTotal += value.inputTotal
        group.cachedRead += value.cachedRead
      }
    }
  }
  const result = (b: typeof all) => ({
    ...b,
    rate: !b.missing && b.inputTotal > 0 ? b.cachedRead / b.inputTotal : null,
  })
  return { all: result(all), sameEpoch: result(sameEpoch) }
}
