import type { StructuredSummaryV1 } from '@agnes/core-common/context-pipeline'
import { CoreError } from '@agnes/core-common/types'
import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import type { RequestBody } from '@agnes/protocol'
import type { ContextSummaryData } from '@agnes/protocol/gen/context-pipeline'
import { beforeLoopModelRequest } from '../../loop/events.js'
import { attachmentSurface } from '../../request/attachment-surface.js'
import { bindWire } from '../../request/context-send.js'
import {
  type DeriveInput,
  deriveRequest,
  HOOK_CONTEXT_PREFIX,
  SKILL_LOADED_PREFIX,
  TURN_TIME_PREFIX,
} from '../../request/derive.js'
import { experienceNotes, experienceStamp, messageText, stampChanged } from '../../request/experience.js'
import { promptLanguage } from '../../request/note-language.js'
import { structuredBlocks } from '../../request/structured-history.js'
import { toProviderRequest } from '../../request/to-provider.js'
import { applyBeforeRequestPatches } from '../../request/transforms.js'
import {
  attemptProviderCount,
  calibrationFingerprint,
  calibrationRouteFingerprint,
} from '../../step/calibrate.js'
import { resolvedModelRecord } from '../../step/model-tools.js'
import type { SessionImpl } from '../../step/session.js'
import { restoreToolArgumentRecovery, toolArgumentsDisabled } from '../../step/tool-argument-recovery.js'
import { assembleRequestPrefix, estimateTokens } from './inference.js'
import { surfaceProducers } from './message-producers.js'
import { progressCheckNote } from './progress-check.js'
import { freezeRequestMedia, freezeRequestModel } from './request-freeze.js'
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
    turn: { value: s.turn && { ...s.turn } },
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
  sending = true,
) {
  const byteCap = resolvedModelRecord(s.d.provider, wire)?.inputLimits?.maxRequestBytes
  if (byteCap !== undefined && sending) {
    if (Buffer.byteLength(JSON.stringify(wire)) > byteCap)
      return budgetError('route request byte limit exceeded')
    // CountResult authenticates tokens only. The adapter's final transport encoding can be larger.
    return budgetError('route has no attested transport byte bound')
  }
  bindWire(wire, p.history, check)
  const count = await attemptProviderCount(s, wire, 0, p.signal, false)
  p.signal.throwIfAborted()
  p.history.check()
  if (count.kind !== 'counted' || count.count.tokens <= 0)
    return budgetError('route has no authorized exact payload count')
  return count.count.tokens
}

/** Freeze the same contribution, disclosure, media, runtime and note inputs used in primary assembly.
 * deriveRequest runs note deduplication and tool pairing anew for each candidate surface. */
export type PrimarySnapshot = {
  input: DeriveInput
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
export async function freezePrimary(s: SessionImpl, p: Planning): Promise<PrimarySnapshot> {
  const t = s.turn!
  const op = s.op()!
  if (!t || !op || s.d.operations.some((o) => o.slot === 'before-inference'))
    return budgetError('cannot freeze an effectful primary assembly')
  await restoreToolDisclosure(s)
  await restoreToolArgumentRecovery(s)
  const ctx = s.operationContext()
  const thinking = s.preset.model.thinking.primary
  const model = { ...ctx.model, ...(thinking === undefined ? {} : { thinking }) }
  const routeStamp = calibrationRouteFingerprint(s, model)
  const { inlineImageModel, contract, modelInput } = freezeRequestModel(s, model)
  const view = readOnlyAssembly(s)
  const prefix = await assembleRequestPrefix(
    view,
    {
      ...ctx,
      session: view,
      model,
      disclosed: ctx.disclosed.filter((name) => !toolArgumentsDisabled(s, name)),
    },
    op.meta.triggerSeq,
  )
  if (prefix.untrustedContext) return budgetError('new untrusted hook data needs a committed surface')
  const { surface, imageIndices } = await attachmentSurface(s, p.surface)
  const runtime = s.d.requestMedia
  if (
    runtime?.auxiliaryVision &&
    !modelInput.includes('image') &&
    surface.some(
      (n) =>
        n.kind === 'tool_result' &&
        (n.event.data as { content?: { type: string }[] }).content?.some((b) => b.type === 'resource_link'),
    )
  )
    return budgetError('auxiliary vision requires separate admission')
  const media = runtime
    ? await freezeRequestMedia(view, withoutAuxiliary(runtime), op, t, op.step + 1, 0, surface, modelInput)
    : undefined
  if (media && 'phase' in media) return budgetError('request media unavailable')
  const trigger = p.history.rows.get(op.meta.triggerSeq)?.event.data as { content?: unknown } | undefined
  const language = promptLanguage(messageText(trigger?.content))
  const time = turnTimeNote(s, t, language)
  const progress = await progressCheckNote(s, t, op, language)
  const experience = experienceStamp(s)
  const { preloaded, memoryRevision } = prefix
  const input: DeriveInput = {
    kind: 'turn',
    history: p.history,
    surface,
    merged: structuredClone(prefix.merged),
    disclosed: [...prefix.disclosed],
    model,
    contract,
    nonce: t.nonce,
    envelopeCache: s.envelopeCache,
    envelopeNonceFor: (seq) => s.envelopeNonceFor(seq),
    inlineImages: {
      model: inlineImageModel,
      selectedImageIndices: imageIndices,
      canRead: !!runtime && prefix.disclosed.some((d) => d.name === 'read'),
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
    routeStamp,
    experience,
    hydrated: new Map(surface.map((n) => [n.seq, n])),
    output: s.preset.model.maxTokens,
    routeOutput: inlineImageModel?.maxTokens,
  }
}

export async function primaryProjection(
  s: SessionImpl,
  p: Planning,
  surface: readonly SurfaceNode[],
  replacement?: StructuredSummaryV1,
) {
  p.primary ??= await freezePrimary(s, p)
  const frozen = p.primary
  const nodes = surface.map((n) => frozen.hydrated.get(n.seq) ?? n)
  const kept = new Set(nodes.map((n) => n.seq))
  if (
    replacement &&
    p.surface.some(
      (n) =>
        !kept.has(n.seq) &&
        (n.event.data as { content?: { attachment?: unknown; type: string }[] }).content?.some(
          (b) => b.attachment || b.type === 'resource_link',
        ),
    )
  )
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
  let derived = deriveRequest({
    ...frozen.input,
    history,
    surface: nodes,
    notes: [...(frozen.input.notes ?? []), ...experience],
    envelopeCache: replacement ? new Map(frozen.input.envelopeCache) : frozen.input.envelopeCache,
    envelopeNonceFor: (seq) =>
      seq === Number.MAX_SAFE_INTEGER ? frozen.input.nonce : frozen.input.envelopeNonceFor(seq),
  })
  if (frozen.output !== undefined)
    derived = applyBeforeRequestPatches(derived, [
      { ext: 'core:primary', patch: { maxTokens: frozen.output } },
    ])
  derived = await beforeLoopModelRequest(s, derived, 'primary', 0)
  const boundary = nodes.findLast((n) => n.masked)?.masked?.end
  const wire = toProviderRequest(derived.request, {
    sessionKey: s.key,
    derivedHash: derived.header.derived_hash,
    compactionBoundary: boundary,
  })
  const output = wire.sampling?.maxTokens ?? frozen.routeOutput
  if (!output) return budgetError('route has no effective primary output bound')
  const check = () => {
    if (calibrationRouteFingerprint(s, wire) !== frozen.routeStamp)
      return budgetError('primary route changed during projection')
    p.history.check()
  }
  check()
  const tokens = await countStructuredWire(s, p, wire, check, !!replacement)
  check()
  return {
    tokens,
    check,
    hash: calibrationFingerprint(s, wire),
    room: p.room - Math.max(0, output - p.budget!.reserve),
  }
}

export async function measureProjection(s: SessionImpl, issued: Issued, summary: StructuredSummaryV1) {
  const { p, selected } = issued
  const content = structuredBlocks(p.history, p.stamps.baseUpto, summary, s.turn!.nonce)
  const visible = content.reduce((n, b) => n + estimateTokens(b.text), 0)
  if (visible > issued.visible) return budgetError('visible summary budget exceeded')
  const before = await primaryProjection(s, p, p.surface)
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
      data: { content: [] },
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
  )
  if (after.tokens > after.room) return budgetError('primary budget exceeded')
  if (after.tokens >= before.tokens) return budgetError('replacement saves no primary tokens')
  return { ...after, before: before.tokens, visibleTokens: visible }
}
