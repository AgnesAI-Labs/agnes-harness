import type { StructuredSummaryV1 } from '@agnes/core-common/context-pipeline'
import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import { type OpStatePhase, withPhase } from '@agnes/core-common/step/op-state'
import { CoreError } from '@agnes/core-common/types'
import { isImageResource } from '@agnes/core-effects/effects/tool-result'
import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import type { ContentBlock, RequestBody } from '@agnes/protocol'
import type { ContextSummaryData } from '@agnes/protocol/gen/context-pipeline'
import { planDisclosure } from '../../request/assembly-snapshot.js'
import { attachmentSurface } from '../../request/attachment-surface.js'
import { freezeContextHistory } from '../../request/context-history.js'
import { bindWire } from '../../request/context-send.js'
import type { Merged, PromptSection } from '../../request/contribute.js'
import {
  type DeriveInput,
  deriveRequest,
  HOOK_CONTEXT_PREFIX,
  remintRequestWithMaxTokens,
  SKILL_LOADED_PREFIX,
  TURN_TIME_PREFIX,
} from '../../request/derive.js'
import { renderDurableSections } from '../../request/durable-context.js'
import { wrapNoteData } from '../../request/envelope.js'
import { experienceNotes, experienceStamp, messageText, stampChanged } from '../../request/experience.js'
import { historyLocationNote } from '../../request/history-locations.js'
import { checkRequestBytes, fundedOutputLimit, primaryOutputLimit } from '../../request/model-limits.js'
import { promptLanguage } from '../../request/note-language.js'
import { projectionStamp, projectionSurfaceStamp } from '../../request/projected-primary.js'
import { pendingHookData, REQUEST_HOOK_DATA_HEADER } from '../../request/render-history.js'
import { structuredBlocks } from '../../request/structured-history.js'
import { toProviderRequest } from '../../request/to-provider.js'
import { approvalGrantView } from '../../step/approval-grant-view.js'
import {
  attemptProviderCount,
  calibrationFingerprint,
  calibrationRouteFingerprint,
} from '../../step/calibrate.js'
import { resolvedModelRecord } from '../../step/model-tools.js'
import { identityContext, identityRequest, type SessionImpl } from '../../step/session.js'
import { activeSessionRules, prepareSessionRules } from '../../step/session-rules.js'
import { restoreToolArgumentRecovery } from '../../step/tool-argument-recovery.js'
import { turnView } from '../../step/turn-view.js'
import {
  assembleRequestPrefix,
  estimateTokens,
  preparePrimaryHookContext,
  resolveModel,
  turnLanguage,
} from './inference.js'
import { surfaceProducers } from './message-producers.js'
import { progressCheckNote } from './progress-check.js'
import { freezeRequestMedia, freezeRequestModel } from './request-freeze.js'
import { selectRequestTools } from './request-tools.js'
import type { Issued, Planning } from './structured-compaction.js'
import { restoreToolDisclosure } from './tool-disclosure.js'
import { turnTimeNote } from './turn-limits.js'

const budgetError = (why: string): never => {
  throw new CoreError('E_BUDGET', why)
}

// Prefix assembly normally memoizes into the live turn and can append memory diagnostics.
// Speculation may use its read path, but only the foreground may establish new ledger facts.
export function readOnlyAssembly(s: SessionImpl): SessionImpl {
  const refuse = () => budgetError('projection requires a foreground ledger write')
  const log = new Proxy(s.d.log, {
    get(target, key) {
      if (key === 'append') return refuse
      const value = Reflect.get(target, key, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  const view = Object.create(s) as SessionImpl
  Object.defineProperties(view, {
    d: { value: { ...s.d, log } },
    turn: { value: s.turn && turnView(s.turn) },
    append: { value: refuse },
    transition: { value: refuse },
    endTurn: { value: refuse },
    diag: { value: refuse },
  })
  return view
}

export async function countStructuredWire(
  s: SessionImpl,
  p: Planning,
  wire: RequestBody,
  check?: () => void,
  purpose: 'send' | 'baseline' = 'send',
) {
  if (purpose === 'send') checkRequestBytes(s.d.provider, wire, resolvedModelRecord(s.d.provider, wire))
  bindWire(wire, p.history, check)
  const count = await attemptProviderCount(s, wire, 0, p.signal, false)
  p.signal.throwIfAborted()
  p.history.check()
  if (count.kind !== 'counted' || count.count.tokens <= 0)
    return budgetError('route has no authorized exact payload count')
  return count.count
}

/** Freeze the same contribution, disclosure, media, runtime and note inputs used in primary assembly.
 * deriveRequest runs note deduplication and tool pairing anew for each candidate surface. */
type SessionRules = readonly { text: string }[]
export type PrimarySnapshot = {
  freshness(
    visible: readonly SurfaceNode[],
    history: Planning['history'],
    merged?: Merged,
  ): ReturnType<typeof planDisclosure>
  /** The permission and session-rule notes for one surface, with the grants frozen here. */
  durable(rules: SessionRules, visible: readonly SurfaceNode[]): PromptSection[]
  input: DeriveInput
  checkContext(): void
  routeStamp: string
  hydrated: Map<number, SurfaceNode>
  output: number | undefined
  experience: ReturnType<typeof experienceStamp>
  routeOutput: number | undefined
}
function withoutAuxiliary({
  auxiliaryVision: _auxiliary,
  ...runtime
}: NonNullable<SessionImpl['d']['requestMedia']>) {
  return runtime
}
export function checkProjectionHooks(s: SessionImpl) {
  const hooks = s.hooks
  const hasHooks =
    hooks.hasRequestTransform?.() ??
    (hooks.beforeRequest !== identityRequest || hooks.context !== identityContext || !!hooks.refreshContext)
  if (
    s.d.operations.some((o) => o.slot === 'before-inference' || (o.contribute && o.replay !== 'safe')) ||
    hasHooks ||
    (s.turn?.preload === undefined && !!s.currentRuntimePromptPreloader()) ||
    s.loopEvents.hasHandlers?.('before_model_request') !== false
  )
    budgetError('cannot preview an effectful primary request')
}
export function inferenceAssembly(s: SessionImpl, surface: readonly SurfaceNode[]) {
  checkProjectionHooks(s)
  const op = s.op()
  if (!op) return budgetError('primary projection needs an active operation')
  const next = op.phase.kind === 'compaction' ? (op.phase.resumeAfter as OpStatePhase) : op.phase
  const state = structuredClone(
    withPhase(
      op,
      next.kind === 'inference' ? next : { kind: 'inference', gen: { status: 'ready', attempt: 0 } },
    ),
  )
  const view = readOnlyAssembly(s)
  const hooks = s.hooks
  const frozen = hooks.freezeContext?.()
  if (!frozen && hooks.context !== identityContext) return budgetError('cannot freeze primary hook context')
  const checkContext = () => {
    if (s.hooks !== hooks) return budgetError('primary hooks changed')
    frozen?.check()
  }
  const projectionHooks = { context: frozen?.context ?? identityContext }
  const prefix = view.turn?.prefix
  if (prefix && view.turn) {
    delete view.turn.prefix
    if (prefix.hooks === hooks) view.turn.prefix = { ...prefix, hooks: projectionHooks }
  }
  Object.defineProperties(view, {
    hooks: { value: projectionHooks },
    op: { value: () => state },
    surface: { value: () => surface },
  })
  const { decisions: _decisions, ...ctx } = view.operationContext()
  const thinking = s.preset.model.thinking.primary
  const model = { ...ctx.model, ...(thinking === undefined ? {} : { thinking }) }
  const { agnesVersion, clock, cwd, extraDirectories, runtime } = s.d
  const facts = {
    agnesVersion,
    clock,
    cwd,
    extraDirectories: extraDirectories && [...extraDirectories],
    runtime: Object.freeze({ enforcement: () => runtime.enforcement() }),
  }
  // Contributions receive a snapshot of the same visible conversation. A contribution
  // needing another live session capability must wait for foreground inference.
  const snapshot = new Proxy({} as SessionImpl, {
    get(_target, key) {
      if (key === 'op') return () => structuredClone(state)
      if (key === 'surface')
        return () =>
          structuredClone(surface).map((node) =>
            node.seq !== Number.MAX_SAFE_INTEGER
              ? node
              : new Proxy(node, {
                  get(target, property) {
                    if (property === 'kind' || property === 'pinned' || property === 'masked')
                      return target[property]
                    return budgetError('contribution needs the uncommitted replacement event')
                  },
                }),
          )
      if (key === 'key' || key === 'lane') return view[key]
      if (key === 'd') return structuredPromptFacts(facts)
      return budgetError('operation contribution requires live session state')
    },
    set: () => budgetError('operation contribution requires a session write'),
  })
  return {
    view,
    checkContext,
    ctx: {
      ...ctx,
      ...selectRequestTools(s, s.computerUseAllowed(model)),
      model,
      preset: structuredClone(ctx.preset),
      state,
      session: snapshot,
    },
  }
}

// Contribution-only operations may render request facts, without the live dependency bundle.
function structuredPromptFacts<T extends object>(facts: T): T {
  return new Proxy(Object.freeze(facts), {
    get(target, key) {
      if (!Object.hasOwn(target, key))
        return budgetError('operation contribution requires live session state')
      return Reflect.get(target, key)
    },
  })
}

export async function prepareProjectionContext(s: SessionImpl) {
  if (!s.hooks.hasContextHooks?.() && !s.d.memory) return 0
  const { nonce } = s.turn!
  const history = await freezeContextHistory(s)
  await restoreToolDisclosure(s, history)
  await restoreToolArgumentRecovery(s)
  const { ctx } = inferenceAssembly(s, s.surface())
  const text = await preparePrimaryHookContext(s, { ...ctx, session: s }, history)
  const data = pendingHookData(s.surface(), text)
  return data ? estimateTokens(REQUEST_HOOK_DATA_HEADER) + estimateTokens(wrapNoteData(nonce, data, 0)) : 0
}

// A plain tool archive renders as a text locator and cannot occupy an image slot.
// Use the media collector's image test, including a name overriding a text MIME type.
function hasMediaReference(node: SurfaceNode) {
  return (node.event.data as { content?: ContentBlock[] }).content?.some(
    (block) =>
      block.type === 'resource_link' &&
      (node.kind !== 'tool_result' ||
        block.attachment ||
        isImageResource(block) ||
        !block.mimeType?.startsWith('text/')),
  )
}

export async function freezePrimary(
  s: SessionImpl,
  p: Planning,
  candidate: readonly SurfaceNode[],
): Promise<PrimarySnapshot> {
  const t = s.turn!
  const op = s.op()!
  if (!t || !op) return budgetError('cannot freeze an effectful primary assembly')
  await restoreToolDisclosure(s)
  await restoreToolArgumentRecovery(s)
  const { view, ctx, checkContext } = inferenceAssembly(s, candidate)
  const { model } = ctx
  const routeStamp = calibrationRouteFingerprint(s, model)
  const { inlineImageModel, contract, modelInput } = freezeRequestModel(s, model)
  const noteLanguage = await turnLanguage(view, view.turn!, op.meta.triggerSeq)
  const grants = await approvalGrantView(view, ctx.disclosed)
  const durable = (rules: SessionRules, visible: readonly SurfaceNode[]) =>
    renderDurableSections(grants, rules, visible, noteLanguage)
  const prefix = await assembleRequestPrefix(
    view,
    ctx,
    op.meta.triggerSeq,
    p.history,
    'projection',
    durable(await activeSessionRules(s), candidate),
  )
  const disclosure = (visible: readonly SurfaceNode[], history = p.history, merged = prefix.merged) =>
    planDisclosure(
      s,
      ctx,
      history,
      merged,
      inlineImageModel,
      prefix.catalogSections,
      prefix.memoryRevision,
      visible.map((n) => n.seq),
    )
  const assembly = disclosure(candidate)
  const offered = assembly
    ? assembly.plan.offered.map((name) => ctx.snapshot.byName.get(name)!)
    : prefix.disclosed
  const { surface, imageIndices, requiredImageSeqs } = await attachmentSurface(s, p.surface)
  const runtime = s.d.requestMedia
  if (
    runtime?.auxiliaryVision &&
    !modelInput.includes('image') &&
    surface.some((n) => n.kind === 'tool_result' && hasMediaReference(n))
  )
    return budgetError('auxiliary vision requires separate admission')
  const media = runtime
    ? await freezeRequestMedia(
        view,
        withoutAuxiliary(runtime),
        ctx.state,
        t,
        op.step + 1,
        ctx.state.phase.kind === 'inference' ? ctx.state.phase.gen.attempt : 0,
        surface,
        modelInput,
        inlineImageModel,
        requiredImageSeqs,
      )
    : undefined
  if (media && 'phase' in media) return budgetError('request media unavailable')
  const trigger = p.history.rows.get(op.meta.triggerSeq)?.event.data as { content?: unknown } | undefined
  const language = promptLanguage(messageText(trigger?.content))
  const time = turnTimeNote(s, t, language)
  const progress = await progressCheckNote(view, t, ctx.state, language)
  const experience = experienceStamp(s)
  const { preloaded, memoryRevision } = prefix
  const input: DeriveInput = {
    kind: 'turn',
    history: p.history,
    surface,
    merged: structuredClone(prefix.merged),
    disclosed: [...offered],
    hookData: prefix.untrustedContext,
    model,
    contract,
    nonce: t.nonce,
    envelopeCache: s.envelopeCache,
    envelopeNonceFor: (seq) => s.envelopeNonceFor(seq),
    inlineImages: {
      model: inlineImageModel,
      selectedImageIndices: imageIndices,
      ...(requiredImageSeqs ? { requiredImageSeqs } : {}),
      canRead: !!runtime && offered.some((d) => d.name === 'read'),
    },
    toolCalls: p.budget!.calls,
    producers: await surfaceProducers(s, surface),
    ...(memoryRevision === undefined ? {} : { memoryRevision }),
    ...(s.d.systemPrompt ? { systemPrompt: s.d.systemPrompt } : {}),
    ...(media?.requestMedia ? { media: media.requestMedia, mediaSessionKey: s.key } : {}),
    ...(time ? { requestNotes: [{ prefix: TURN_TIME_PREFIX, text: time }] } : {}),
    notes: [
      { prefix: HOOK_CONTEXT_PREFIX, text: prefix.additionalContext, dedup: { kind: 'latest' } },
      ...(progress ? [progress] : []),
      ...(preloaded
        ? [
            {
              prefix: SKILL_LOADED_PREFIX,
              text: preloaded.key + '\n' + preloaded.note,
              dedup: { kind: 'present' as const, key: preloaded.key },
            },
          ]
        : []),
    ],
  }
  return {
    input,
    freshness: disclosure,
    durable,
    checkContext,
    routeStamp,
    experience,
    hydrated: new Map(surface.map((n) => [n.seq, n])),
    output: primaryOutputLimit(s.preset.model.maxTokens, inlineImageModel),
    routeOutput: inlineImageModel?.maxTokens,
  }
}

export async function renderPrimaryProjection(
  s: SessionImpl,
  p: Planning,
  surface: readonly SurfaceNode[],
  replacement?: StructuredSummaryV1,
  rules?: SessionRules,
) {
  p.primary ??= await freezePrimary(s, p, p.surface)
  const frozen =
    replacement && s.d.operations.some((o) => o.contribute) ? await freezePrimary(s, p, surface) : p.primary
  const nodes = surface.map((n) => frozen.hydrated.get(n.seq) ?? n)
  const kept = new Set(nodes.map((n) => n.seq))
  if (replacement && p.surface.some((n) => !kept.has(n.seq) && hasMediaReference(n)))
    return budgetError('cut could change media selection')
  let history = p.history
  if (replacement) {
    const node = nodes.find((n) => n.seq === Number.MAX_SAFE_INTEGER)!
    const origin = {
      session: s.key,
      incarnation: history.incarnation,
      lane: s.lane,
      seq: node.seq,
      eventId: node.event.id,
    }
    const companion = {
      ticketId: 'projection',
      replaceEventId: node.event.id,
      summary: replacement as unknown as ContextSummaryData['summary'],
    }
    history = {
      ...history,
      rows: new Map(history.rows).set(node.seq, { origin, event: node.event, structured: true }),
      summaries: new Map(history.summaries).set(node.seq, companion),
    }
  }
  const experience = await experienceNotes(s, nodes, frozen.experience)
  if (stampChanged(frozen.experience, s)) return budgetError('primary experience changed during projection')
  // The cut can admit or withdraw session rules. Project the notes the replaced surface will carry.
  const merged = rules
    ? {
        ...frozen.input.merged,
        sections: [
          ...frozen.input.merged.sections.filter(
            (x) => x.source !== 'core' || !['core:permissions', 'core:session-rules'].includes(x.id),
          ),
          ...frozen.durable(rules, nodes),
        ].sort((a, b) => a.order - b.order),
      }
    : frozen.input.merged
  const assembly = frozen.freshness(nodes, history, merged)
  const location =
    assembly &&
    (await historyLocationNote(
      s,
      history,
      nodes,
      s.op()!.meta.triggerSeq,
      assembly.plan.offered,
      assembly.deferred,
    ))
  let derived = deriveRequest({
    ...frozen.input,
    merged,
    history,
    surface: nodes,
    requestNotes: [...(frozen.input.requestNotes ?? []), ...(location ? [location] : [])],
    notes: [...(assembly ? [assembly.freshness] : []), ...(frozen.input.notes ?? []), ...experience],
    envelopeCache: replacement ? new Map(frozen.input.envelopeCache) : frozen.input.envelopeCache,
    envelopeNonceFor: (seq) =>
      seq === Number.MAX_SAFE_INTEGER ? frozen.input.nonce : frozen.input.envelopeNonceFor(seq),
  })
  if (frozen.output !== undefined) {
    const { request, derivedHash } = remintRequestWithMaxTokens(derived.request, derived.media, frozen.output)
    derived = { ...derived, request, header: { ...derived.header, derived_hash: derivedHash } }
  }
  const boundary = nodes.findLast((n) => n.masked)?.masked?.end
  const wire = toProviderRequest(derived.request, {
    sessionKey: s.key,
    derivedHash: derived.header.derived_hash,
    compactionBoundary: boundary,
  })
  const output = fundedOutputLimit(s.d.provider, wire, frozen.routeOutput)
  if (!Number.isSafeInteger(output) || output <= 0 || output > (frozen.routeOutput ?? 0))
    return budgetError('route has no effective primary output bound')
  const check = () => {
    checkProjectionHooks(s)
    frozen.checkContext()
    if (calibrationRouteFingerprint(s, wire) !== frozen.routeStamp)
      return budgetError('primary route changed during projection')
    p.history.check()
  }
  check()

  return {
    wire,
    stamp: projectionStamp(wire),
    surfaceStamp: projectionSurfaceStamp(nodes, Number.MAX_SAFE_INTEGER),
    output,
    routeFingerprint: frozen.routeStamp,
    check,
    hash: calibrationFingerprint(s, wire),
    room: p.room - Math.max(0, output - p.budget!.reserve),
  }
}

export async function primaryProjection(
  s: SessionImpl,
  p: Planning,
  surface: readonly SurfaceNode[],
  replacement?: StructuredSummaryV1,
  purpose: 'send' | 'baseline' = 'send',
  rules?: SessionRules,
) {
  const projection = await renderPrimaryProjection(s, p, surface, replacement, rules)
  const { tokens, modelSnapshot, source } = await countStructuredWire(
    s,
    p,
    projection.wire,
    projection.check,
    purpose,
  )
  projection.check()
  return { ...projection, tokens, modelSnapshot, source }
}

// Only provider.count sees this authorized text-only probe. Framing for the whole request
// stays in count.tokens; the separately attested block count uses the selected route's tokenizer.
export async function countContent(
  s: SessionImpl,
  p: Planning,
  slot: 'primary' | 'compaction',
  content: { type: 'text'; text: string }[],
) {
  const target = resolveModel(s, slot)
  const body = {
    kind: slot === 'primary' ? ('inference' as const) : ('summary' as const),
    slot,
    ...target,
    sessionKey: s.key,
    contractId: (s.d.contractForModel?.(target) ?? s.d.contract).contract_id,
    system: '',
    tools: [],
    messages: [{ role: 'assistant' as const, content }],
  }
  const wire = { ...body, derivedHash: sha256Hex(canonicalJson(body)) }
  const reading = await countStructuredWire(s, p, wire, undefined, 'baseline')
  const tokens = reading.contentTokens?.[slot === 'primary' ? 'input' : 'output']
  if (!reading.modelSnapshot || tokens === undefined || !Number.isSafeInteger(tokens) || tokens < 1)
    return budgetError('route has no attested text content count')
  return {
    tokens,
    modelSnapshot: reading.modelSnapshot,
    routeFingerprint: calibrationRouteFingerprint(s, wire),
  }
}

/** After a cut had to shrink, the first feasible midpoint can leave the
 * primary close to the threshold. Estimate one more closed turn boundary
 * within that same interval. Citation density only guides the probe. */
export function largerProjectionCut(
  issued: Issued,
  capacity: number,
  cuts: readonly [number, number][],
  mid: number,
  hi: number,
  closed: () => ReadonlySet<number | undefined>,
) {
  const { p, projectedSavings } = issued
  if (!projectedSavings || !p.budget || projectedSavings >= p.budget.reserve || mid >= hi) return
  const limit = Math.min(Math.ceil((mid + hi) / 2), Math.floor((mid + 1) * capacity) - 1)
  if (limit <= mid) return
  const ends = closed()
  for (let i = limit; i > mid; i--) {
    const cut = cuts[i]!
    if (cut[0] !== cuts[mid]![0]) return
    if (ends.has(p.surface[cut[1]]!.seq) && p.surface[cut[1] + 1]?.kind === 'user') return cut
  }
}

export async function measureProjection(
  s: SessionImpl,
  issued: Issued,
  summary: StructuredSummaryV1,
  minimum = false,
) {
  const { p, selected } = issued
  const content = structuredBlocks(p.history, p.stamps.baseUpto, summary, s.turn!.nonce)
  const visible = await countContent(s, p, 'primary', content)
  // The minimum and independent replacements must fit the planner's allowance.
  // After a funded threshold request, evaluate the finished summary or Core's
  // cited fallback against the full primary wire, including its coverage notice.
  const completed = issued.requestHash || issued.excerpt === 'threshold-recovery'
  if ((minimum || !completed) && visible.tokens > issued.visible)
    throw new CoreError('E_BUDGET', 'visible summary budget exceeded', {
      cut: 'shorter',
      // Only the preflight minimum can release the threshold reserve. A finished
      // candidate (including its optional table) still follows normal adoption.
      ...(minimum && !issued.requestHash ? { recovery: 'visible-minimum' } : {}),
    })
  const before = await primaryProjection(s, p, p.surface, undefined, 'baseline')
  const { after: rules, event: evidence } = await prepareSessionRules(
    s,
    p.surface.filter((n) => selected.has(n.seq)),
  )
  p.signal.throwIfAborted()
  const start = p.surface.findIndex((n) => selected.has(n.seq))
  const first = p.surface[start]!
  const placeholder: SurfaceNode = {
    kind: 'summary',
    pinned: false,
    seq: Number.MAX_SAFE_INTEGER,
    masked: {
      start: issued.plan.ticket.range.startSeq,
      end: issued.plan.ticket.range.endSeq,
      sourceEventSeqs: [...selected],
    },
    event: {
      ...first.event,
      seq: Number.MAX_SAFE_INTEGER,
      type: 'assistant/message',
      origin: 'system',
      trust: 'trusted',
      data: { content: [{ type: 'text', text: summary.modelBlock.text }], stopReason: 'end_turn' },
    },
  }
  const after = await primaryProjection(
    s,
    p,
    [
      ...p.surface.slice(0, start),
      placeholder,
      ...p.surface.slice(start).filter((n) => !selected.has(n.seq)),
    ],
    summary,
    'send',
    rules,
  )
  if (after.tokens > after.room)
    throw new CoreError('E_BUDGET', 'primary budget exceeded', { recovery: 'primary-window' })
  if (visible.modelSnapshot !== before.modelSnapshot || before.modelSnapshot !== after.modelSnapshot)
    return budgetError('primary token counts lack a common model snapshot')
  if (after.tokens >= before.tokens)
    throw new CoreError('E_BUDGET', 'replacement saves no primary tokens', {
      cut: 'longer',
      recovery: 'projection',
    })
  return {
    ...after,
    before: before.tokens,
    modelSnapshot: visible.modelSnapshot,
    evidence,
  }
}
