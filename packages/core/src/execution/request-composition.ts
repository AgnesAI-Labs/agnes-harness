import type { ContextBreakdownDiag, RequestComposition } from '@agnes/core-common/context-diagnostics'
import { normalizeCallUsage } from '@agnes/core-common/context-pipeline'
import { canonicalJson, sha256Hex, utf8 } from '@agnes/core-common/request/hash'
import type { RequestBody } from '@agnes/protocol'
import { isHarnessNote } from '@agnes/protocol'
import { bestEffort } from '../best-effort.js'
import { assemblyObservation } from '../request/assembly-snapshot.js'
import type { SendOptions } from '../request/context-send.js'
import type { PromptSection } from '../request/contribute.js'
import type { DeriveOutput } from '../request/derive.js'
import { liveContextNotes } from '../request/live-context.js'
import type { RequestMessage } from '../request/mint.js'
import type { SessionImpl } from '../step/session.js'
import { estimateTokens } from './model-tokens.js'
import type { actionBinding } from './turn/action-evidence.js'
import { disclosureIdentity } from './turn/request-offer.js'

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

const NOTICE = /^<harness kind="notice">\n([\s\S]*)\n<\/harness>$/

/** Every group must be present in the latest Core-authored live notes that survived
 * admission, including any first appearance still pending in this batch. */
function catalogInRequest(
  s: SessionImpl,
  out: DeriveOutput,
  wire: RequestBody,
  catalog: readonly PromptSection[],
) {
  if (!catalog.length) return false
  const expected = new Map(
    liveContextNotes(catalog, []).map((note) => [note.prefix, note.prefix + note.text]),
  )
  const nodes = new Map(s.d.surface.nodes().map((node) => [node.seq, node.event]))
  for (let i = wire.messages.length - 1; i >= 0; i--) {
    const msg = wire.messages[i]
    if (msg?.role !== 'user' || msg.content.length !== 1) continue
    const block = msg.content[0]
    if (block?.type !== 'text') continue
    // A notice is rendered inside its block; the row and the catalogue hold the text within it.
    const text = NOTICE.exec(block.text)?.[1]
    if (text === undefined) continue
    const prefix = text.slice(0, text.indexOf('\n') + 1)
    if (!expected.has(prefix)) continue
    const seq = out.request.messages[i]?.seq
    const source = seq ? [nodes.get(seq)] : out.notes
    const authentic = source.some(
      (e) =>
        e?.type === 'user/message' &&
        e.origin === 'system' &&
        e.trust === 'trusted' &&
        isHarnessNote((e.data as { kind?: string; content?: { text?: string }[] }).kind) &&
        (e.data as { content?: { text?: string }[] }).content?.[0]?.text === text,
    )
    if (!authentic) continue
    if (expected.get(prefix) !== text) return false
    expected.delete(prefix)
    if (!expected.size) return true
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
  if (wire.slot !== 'primary' && !assemblyObservation(out)) return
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
            (node) => node.kind === 'user' && isHarnessNote((node.event.data as { kind?: string }).kind),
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
    ['request-slot', wire.slot],
    ['attempt-coverage', wire.slot],
    ['auth-epoch', prefix.authEpoch],
    ...wire.tools.map((t) => [
      'offered-definition',
      disclosureIdentity(s.turn?.snapshot.byName.get(t.name))!,
    ]),
    ...(wire.tools.some((t) => t.name === 'run_code')
      ? (assembly.helpers ?? []).map((name) => [
          'helper-definition',
          disclosureIdentity(s.turn?.snapshot.byName.get(name))!,
        ])
      : []),
    ...assembly.deferred.map((name) => [
      'deferred-definition',
      disclosureIdentity(s.turn?.snapshot.byName.get(name))!,
    ]),
    ...(action
      ? [
          ['action-binding', action.binding],
          ['action-intent', action.intentKey],
          ['action-owner', action.owner],
          ['action-definition', action.definition ?? 'unresolved'],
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
    ['catalog', delivered ? 'in-request' : catalog.length ? 'withheld' : 'empty'],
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

type PrefixView = { epoch: string; physicalEpochs: Map<string, string> }
const captures = new WeakMap<object, Map<string, PrefixView>>()
function captureFor(s: SessionImpl, slot: string, epoch: string): PrefixView {
  const scopes = captures.get(s.envelopeCache) ?? new Map<string, PrefixView>()
  const previous = scopes.get(slot)
  if (previous?.epoch === epoch) return previous
  const capture = { epoch, physicalEpochs: new Map<string, string>() }
  scopes.set(slot, capture)
  captures.set(s.envelopeCache, scopes)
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
  const slot = out.request.model.slot
  const capture = captureFor(
    s,
    slot,
    canonicalJson([s.d.log.contextIdentity?.incarnation, s.lane, slot, assembly.plan.prefix.authEpoch]),
  )
  const turn = s.op()?.meta.turn ?? 0
  const adjacent = new Set<string>()
  const prefix = assembly.plan.prefix
  const epoch = canonicalJson([
    prefix.schemaEpoch,
    prefix.catalogHash,
    prefix.adapterCapabilitiesHash,
    prefix.route,
    prefix.model,
  ])
  type Diagnostic = NonNullable<ContextBreakdownDiag['diagnostics']>[number]
  const diagnostic = (attemptId: string, decision: string, reason: string): Diagnostic => ({
    v: 1,
    session: s.key,
    lane: s.lane,
    turn,
    step,
    stage: 'assemble',
    ticketId: null,
    requestHash: out.header.derived_hash,
    attemptId,
    sourceSeqs: [],
    decision,
    reason,
    prefixEpoch: prefix.schemaEpoch,
    generation: assembly.plan.surface.replaceGeneration,
    estimatedTokens: null,
    elapsedMs: null,
  })
  const append = (diagnostics: Diagnostic[]) =>
    s.d.log.append([
      s.ev('x/core/context-breakdown', { turn, step, sections: [], diagnostics }, { ignorable: true }),
    ])
  const writePhase = async (id: string, phase: string, hash: string) => {
    await append([diagnostic(id, 'physical-attempt', canonicalJson({ slot, phase, sentHash: hash }))])
  }
  const transport = {
    beforePhysicalSend: async (attempt: Parameters<NonNullable<SendOptions['beforePhysicalSend']>>[0]) => {
      await writePhase(attempt.attemptId, 'may_have_sent', attempt.sentHash)
      attempts.set(attempt.attemptId, attempt.sentHash)
    },
    observeTerminal: Object.assign(collect, {
      prefixScope: capture,
      observeLateUsage: collect,
      observePhysicalPrefix: (_id: string, data: unknown) => collectPhysical(data),
      observeNotSent: async (id: string, wireHash: string) => {
        const hash = attempts.get(id) ?? wireHash
        if (!hash) return
        await writePhase(id, 'not_sent', hash)
        attempts.delete(id)
      },
    }),
  }
  let closed = false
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
    if (closed) return persist([terminal.attemptId]).catch(bestEffort(s.d.logger, 'late-cache-usage'))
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
    if (!physical.has(p.attemptId)) {
      if (
        typeof p.previousAttemptId === 'string' &&
        capture.physicalEpochs.get(p.previousAttemptId) === epoch
      )
        adjacent.add(p.attemptId)
      capture.physicalEpochs.set(p.attemptId, epoch)
      // Pi retains at most eight scopes. A missing predecessor stays outside the conditional sample.
      if (capture.physicalEpochs.size > 64)
        capture.physicalEpochs.delete(capture.physicalEpochs.keys().next().value!)
    }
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
  async function persist(ids: string[]) {
    const diagnostics = ids.map((attemptId) => {
      const stats = physical.get(attemptId)
      const counts = usage.get(attemptId)
      return diagnostic(
        attemptId,
        'physical-prefix',
        canonicalJson({
          slot,
          phase: stats || counts ? 'sent' : 'may_have_sent',
          provider: counts?.provider ?? null,
          account: counts?.account ?? null,
          sentHash: attempts.get(attemptId),
          commonPrefixBytes: stats?.commonPrefixBytes ?? null,
          firstDifference: stats?.firstDifference ?? 'unknown',
          fields: stats?.fields ?? {},
          outputCapOnly: stats?.outputCapOnly ?? null,
          inputTotal: counts?.inputTotal ?? null,
          cachedRead: counts?.cachedRead ?? null,
          conditional:
            adjacent.has(attemptId) &&
            !!stats &&
            !['unknown', 'scope', 'tools'].includes(stats.firstDifference),
        }),
      )
    })
    if (diagnostics.length) await append(diagnostics)
  }
  return {
    transport,
    record() {
      closed = true
      return persist([...attempts.keys()]).catch(bestEffort(s.d.logger, 'cache-usage'))
    },
  }
}

/** Cache gate b. The denominator includes retries and discovery. Any missing usage makes
 * the corresponding headline rate unknown while leaving the observed subtotals available. */
export function cacheReadTotals(
  diagnostics: NonNullable<ContextBreakdownDiag['diagnostics']>,
  slot = 'primary',
) {
  const bucket = () => ({ attempts: 0, missing: 0, cachedRead: 0, inputTotal: 0 })
  const all = bucket()
  const sameEpoch = bucket()
  const legacyObserved = bucket()
  const ledger = new Map<string, (typeof diagnostics)[number]>()
  const observations = new Map<string, (typeof diagnostics)[number]>()
  const key = (row: (typeof diagnostics)[number]) =>
    canonicalJson([row.session, row.lane, row.turn, row.step, row.requestHash, row.attemptId])
  const requestKey = (row: (typeof diagnostics)[number]) =>
    canonicalJson([row.session, row.lane, row.turn, row.step, row.requestHash])
  const scopes = new Map(
    diagnostics.filter((row) => row.decision === 'request-slot').map((row) => [requestKey(row), row.reason]),
  )
  const assembled = new Set<string>()
  const versions = new Map<string, number>()
  const assemblies = new Map<string, number>()
  for (const row of diagnostics) {
    const request = requestKey(row)
    if (!row.attemptId && (scopes.get(request) ?? 'primary') === slot) assembled.add(request)
    if (row.decision === 'attempt-coverage' && row.reason === slot)
      versions.set(request, (versions.get(request) ?? 0) + 1)
    if (row.decision === 'auth-epoch') assemblies.set(request, (assemblies.get(request) ?? 0) + 1)
    if (!row.attemptId || !['physical-attempt', 'physical-prefix'].includes(row.decision)) continue
    let recordedSlot = 'primary'
    try {
      recordedSlot = JSON.parse(row.reason).slot ?? 'primary'
    } catch {
      /* old malformed record */
    }
    if (recordedSlot !== slot) continue
    if (row.decision === 'physical-attempt') ledger.set(key(row), row)
    if (row.decision === 'physical-prefix') observations.set(key(row), row)
  }
  for (const id of new Set([...ledger.keys(), ...observations.keys()])) {
    const entry = ledger.get(id)
    let phase: { phase?: string; sentHash?: string } = {}
    try {
      if (entry) phase = JSON.parse(entry.reason)
    } catch {
      /* malformed fences still count as uncertain */
    }
    if (phase.phase === 'not_sent') continue
    const row = observations.get(id)
    let value: {
      sentHash?: unknown
      provider?: unknown
      account?: unknown
      conditional?: unknown
      cachedRead?: unknown
      inputTotal?: unknown
    } | null
    try {
      value = row ? JSON.parse(row.reason) : null
      if (!value?.sentHash || (entry && value.sentHash !== phase.sentHash)) value = null
    } catch {
      value = null
    }
    const groups = entry ? (value?.conditional === true ? [all, sameEpoch] : [all]) : [all, legacyObserved]
    for (const group of groups) {
      group.attempts++
      if (
        typeof value?.provider !== 'string' ||
        !value.provider ||
        typeof value.account !== 'string' ||
        !value.account ||
        typeof value.cachedRead !== 'number' ||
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
  const incomplete =
    legacyObserved.attempts > 0 ||
    [...assembled].some((request) => (versions.get(request) ?? 0) < (assemblies.get(request) ?? 1))
  return {
    all: { ...result(all), ...(incomplete ? { rate: null } : {}) },
    sameEpoch: result(sameEpoch),
    legacyObserved: result(legacyObserved),
    coverage: incomplete ? 'observed-only' : 'fenced',
  }
}
