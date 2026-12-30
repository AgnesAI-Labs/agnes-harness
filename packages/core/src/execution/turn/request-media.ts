import { canonicalJson } from '@agnes/core-common/request/hash'
import type { OpStateObj } from '@agnes/core-common/step/op-state'
import { CoreError, type Event } from '@agnes/core-common/types'
import { scanAll } from '@agnes/core-ledger/log/scan-pages'
import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import type { ToolDef } from '@agnes/extension-api'
import type { ModelRecord } from '@agnes/protocol'
import { userImagePolicy } from '@agnes/protocol-validation'
import { sessionIdentity } from '../../loop/scope.js'
import {
  auxiliaryVisionModel,
  runAuxiliaryVisionAssembly,
} from '../../orchestrator/auxiliary-vision-assembly.js'
import {
  loadAuxiliaryVisionPreflight,
  persistAuxiliaryVisionPreflight,
  verifyAuxiliaryVisionPreflightMedia,
} from '../../orchestrator/request-media-preflight.js'
import {
  type LedgerPreparedRequestMedia,
  prepareRequestMediaFromSurface,
  type RequestMediaScanTruncation,
  restoreRequestMediaFromLedger,
} from '../../orchestrator/request-media-surface.js'
import { toolDeliveryPolicy, toolMediaLimits } from '../../request/attachment-image-policy.js'
import {
  type AuxiliaryVisionDerivedText,
  prepareAuxiliaryVisionDerivedText,
} from '../../request/auxiliary-vision-derived-text.js'
import type { RequestHeaderData } from '../../request/derive.js'
import { renderImage } from '../../request/image-rendition.js'
import { inlineImageMediaSurface, toolImageBudget } from '../../request/inline-images.js'
import { originalToolNode, pendingLegacyImages } from '../../request/legacy-image-surface.js'
import { restrictedToolImages } from '../../request/tool-image-policy.js'
import { computerFrameRoute, computerFrames } from '../../request/transient-computer-frames.js'
import type { SessionImpl } from '../../step/session.js'
import { currentActionTool } from './computer-action.js'

/** Truncation reasons already reported per session in this process: one diagnostic row each. */
const reportedMediaWindows = new WeakMap<object, Set<RequestMediaScanTruncation['reason']>>()

async function reportMediaWindow(
  s: SessionImpl,
  info: RequestMediaScanTruncation | undefined,
): Promise<void> {
  if (!info) return
  const reported = reportedMediaWindows.get(sessionIdentity(s)) ?? new Set()
  reportedMediaWindows.set(sessionIdentity(s), reported)
  if (reported.has(info.reason)) return
  reported.add(info.reason)
  await s.diag('request-media-window', { ...info })
}

export async function mediaLedgerForHeader(s: SessionImpl, header: NonNullable<RequestHeaderData['media']>) {
  const resultSeqs = new Set(
    header.selectionOrder.flatMap((index) => {
      const entry = header.manifest[index]
      return entry ? [entry.nodeSeq] : []
    }),
  )
  if (resultSeqs.size === 0) return []
  const results = (
    await scanAll((q) => s.d.log.scan(q), {
      fromSeq: Math.min(...resultSeqs),
      toSeq: Math.max(...resultSeqs),
      type: 'tool/result',
      lane: s.lane,
    })
  ).filter((event) => resultSeqs.has(event.seq))
  const sources = new Set(results.flatMap((event) => event.sourceEventSeqs ?? []))
  const calls =
    sources.size === 0
      ? []
      : (
          await scanAll((q) => s.d.log.scan(q), {
            fromSeq: Math.min(...sources),
            toSeq: Math.max(...sources),
            type: 'tool/call',
            lane: s.lane,
          })
        ).filter((event) => sources.has(event.seq))
  return [...calls, ...results].sort((a, b) => a.seq - b.seq)
}

function auxiliaryAxSomText(events: readonly Event[], media: LedgerPreparedRequestMedia): string {
  const selected = new Set(media.selected.map((image) => image.nodeSeq))
  let text = ''
  for (const event of events) {
    if (!selected.has(event.seq) || event.type !== 'tool/result') continue
    const data = event.data as { content?: unknown }
    if (!Array.isArray(data.content)) continue
    for (const block of data.content) {
      if (!block || typeof block !== 'object' || Array.isArray(block)) continue
      const descriptor = Object.getOwnPropertyDescriptor(block, 'text')
      const type = Object.getOwnPropertyDescriptor(block, 'type')
      if (type?.value !== 'text' || typeof descriptor?.value !== 'string') continue
      const remaining = 262_144 - text.length
      if (remaining <= 0) return text
      text += `${text ? '\n' : ''}${descriptor.value.slice(0, remaining)}`
    }
  }
  return text
}

type Turn = NonNullable<SessionImpl['turn']>
type MediaRuntime = NonNullable<SessionImpl['d']['requestMedia']>
type Prefix = NonNullable<Turn['lastPrefix']>
export type FrameOffer = Readonly<{ key: string; tools: ReadonlyMap<string, string> }>

// Keep the selecting request's destination in memory only. A later capture may still have
// a live grant even though the model, endpoint or tool view changed since that request.
const sentOffers = new WeakMap<Prefix, FrameOffer>()

export function frameOffer(s: SessionImpl, offered: readonly ToolDef[]): FrameOffer | undefined {
  if (!s.d.requestMedia?.toolImages) return
  const tools = new Map<string, string>()
  for (const view of offered) {
    const source = currentActionTool(s, view.name)
    if (source?.tool.meta.isOpenWorld !== true) continue
    const { tool } = source
    // The text projection replaces the model schema without changing the execution schema.
    if ((view.modelParameters ?? view.parameters) === (tool.modelParameters ?? tool.parameters))
      tools.set(view.name, source.binding)
  }
  if (!tools.size) return
  const route = computerFrameRoute(s)
  if (route) return { key: route.key, tools }
}

export function recordFrameOffer(prefix: Prefix, offer: FrameOffer | undefined) {
  if (offer) sentOffers.set(prefix, offer)
  return prefix
}

export function transientToolImages(
  s: SessionImpl,
  surface: readonly SurfaceNode[],
  model: Prefix['model'],
  offer: FrameOffer | undefined,
) {
  const runtime = s.d.requestMedia
  const prefix = s.turn?.lastPrefix
  const previous = prefix && sentOffers.get(prefix)
  if (
    !runtime?.toolImages ||
    !offer ||
    !previous ||
    previous.key !== offer.key ||
    prefix.model.route !== model.route ||
    prefix.model.model !== model.model
  )
    return {}
  const turn = s.op()?.meta.turn
  const frames = []
  const origins = new Set<string>()
  for (const frame of computerFrames(s).candidates(surface)) {
    const call = s.state.toolCalls.get(frame.toolUseId)
    const result = surface.find((node) => node.seq === frame.seq)?.event
    if (!call || call.turn !== turn || call.lane !== s.lane || !result) continue
    const binding = offer.tools.get(call.name)
    if (
      !binding ||
      previous.tools.get(call.name) !== binding ||
      currentActionTool(s, call.name)?.binding !== binding ||
      result.type !== 'tool/result' ||
      result.origin !== `tool:${call.name}` ||
      result.trust !== 'untrusted' ||
      (result.lane ?? 'main') !== s.lane ||
      result.sourceEventSeqs?.length !== 1 ||
      result.sourceEventSeqs[0] !== call.seq
    )
      continue
    frames.push(frame)
    origins.add(result.origin)
  }
  if (!frames.length) return {}
  return {
    computer: {
      frames,
      limits: runtime.mediaLimits,
      nonRead: runtime.toolImages.nonRead,
      maxCaptures: runtime.toolImages.capture.maxImagesPerModelRequest,
      captureSeqs: new Set(surface.filter((n) => origins.has(n.event.origin)).map((n) => n.seq)),
    },
  }
}

function mediaRoute(
  s: SessionImpl,
  runtime: MediaRuntime,
  primary: ModelRecord | undefined,
  frozen: RequestHeaderData['media'],
) {
  const native = userImagePolicy(primary)
  const useNative = frozen ? frozen.route === 'native-image' : native.supported && native.maxCount > 0
  const auxiliary =
    !useNative && (!frozen || frozen.route === 'auxiliary-vision')
      ? auxiliaryVisionModel(s, runtime.auxiliaryVision?.productionAdmission)
      : undefined
  const model = useNative ? primary : auxiliary
  const mediaLimits = toolMediaLimits(model, runtime.mediaLimits)
  const auxLimits = auxiliary && runtime.auxiliaryVision?.imageLimits
  if (auxLimits) {
    for (const key of Object.keys(auxLimits) as (keyof typeof auxLimits)[])
      mediaLimits[key] = Math.min(mediaLimits[key], auxLimits[key])
  }
  const policy = runtime.toolImages
  const ordinary = toolDeliveryPolicy(model, mediaLimits, useNative && policy?.highResolution === true)
  const inline = policy?.highResolution ? toolDeliveryPolicy(model, mediaLimits, false) : ordinary
  const screenshot = toolDeliveryPolicy(model, mediaLimits, false, policy?.capture)
  return {
    model,
    useNative,
    auxiliaryVisionAvailable: !!auxiliary && userImagePolicy(auxiliary).supported,
    common: {
      sessionKey: s.key,
      lane: s.lane,
      signal: s.ac.signal,
      ...(policy ? { toolImages: policy } : {}),
      readArtifact: runtime.readArtifact,
      surfaceLimits: runtime.surfaceLimits,
      mediaLimits,
      render: (
        bytes: Uint8Array,
        mimeType: string,
        signal: AbortSignal,
        source: string,
        onNativeWork: (settled: Promise<void>) => void,
        storage: 'artifact' | 'inline',
      ) => {
        const limits = source === 'computer_use' ? screenshot : storage === 'inline' ? inline : ordinary
        return renderImage(s, { bytes, mimeType }, { ...limits, onNativeWork }, signal)
      },
    },
  }
}

async function verifyRetryHeader(s: SessionImpl, op: OpStateObj, t: Turn, attempt: number) {
  const range = { fromSeq: op.meta.triggerSeq, toSeq: s.lastSeq, lane: s.lane, order: 'desc' as const }
  const [header] = await s.d.log.scan({ ...range, type: 'request/header', limit: 1 })
  const steps = await s.d.log.scan({ ...range, type: 'step/start', limit: attempt })
  if (
    !header ||
    !t.lastHeader ||
    t.lastHeaderSeq !== header.seq ||
    canonicalJson(t.lastHeader) !== canonicalJson(header.data) ||
    steps.length !== attempt ||
    steps.some((row, i) => {
      const start = row.data as { turn: number; step: number }
      return start.turn !== op.meta.turn || start.step !== op.step - i
    })
  )
    throw new CoreError('E_ENVELOPE', 'Retry media does not match the accepted turn and step')
}

export async function prepareTurnMedia(
  s: SessionImpl,
  op: OpStateObj,
  t: Turn,
  {
    step,
    attempt,
    surface,
    requiredImageSeqs,
    inlineImageModel,
    modelInput,
  }: {
    step: number
    attempt: number
    surface: readonly SurfaceNode[]
    requiredImageSeqs: ReadonlySet<number> | undefined
    inlineImageModel: ModelRecord | undefined
    modelInput: readonly ('text' | 'image')[]
  },
  mediaRuntime = s.d.requestMedia,
): Promise<{
  requestMedia: LedgerPreparedRequestMedia | undefined
  auxiliaryVision: AuxiliaryVisionDerivedText | undefined
}> {
  let requestMedia: LedgerPreparedRequestMedia | undefined
  let auxiliaryVision: AuxiliaryVisionDerivedText | undefined
  if (attempt > 0 && (mediaRuntime || t.lastHeader?.media)) await verifyRetryHeader(s, op, t, attempt)
  if (!mediaRuntime && attempt > 0 && t.lastHeader?.media)
    throw new CoreError('E_ENVELOPE', 'Retry requires the original media service')
  if (mediaRuntime) {
    const preflightBinding = {
      sessionKey: s.key,
      lane: s.lane,
      turn: op.meta.turn,
      // A primary retry advances the program-counter step, but it belongs to the same durable
      // media preflight. Subtracting its attempt recovers the first-send logical step; a later
      // tool round starts at attempt zero and therefore cannot collide with this authority.
      step: step - attempt,
      attempt: 0,
      triggerSeq: op.meta.triggerSeq,
    }
    let mediaLedger: Event[]
    const durablePreflight = await loadAuxiliaryVisionPreflight(s, preflightBinding)
    const persistedMedia = durablePreflight?.header ?? (attempt > 0 ? t.lastHeader?.media : undefined)
    if (
      durablePreflight &&
      attempt > 0 &&
      t.lastHeader &&
      (!t.lastHeader.media || canonicalJson(durablePreflight.header) !== canonicalJson(t.lastHeader.media))
    )
      throw new CoreError('E_ENVELOPE', 'Auxiliary preflight conflicts with the retry header')
    if (attempt > 0 && t.lastHeader && !persistedMedia) return { requestMedia, auxiliaryVision }
    // The artifact header may be text-only when the primary request carries inline pixels.
    const frozen = attempt > 0 ? t.lastHeader?.inlineToolImages : undefined
    const replayInline =
      persistedMedia &&
      (frozen !== undefined ? frozen.length > 0 : surface.some((n) => pendingLegacyImages(n).length))
    const { common, model, useNative, auxiliaryVisionAvailable } = mediaRoute(
      s,
      mediaRuntime,
      inlineImageModel,
      replayInline && persistedMedia.route === 'text-only' ? undefined : persistedMedia,
    )
    const history = () => ({
      surface: inlineImageMediaSurface(
        surface,
        requiredImageSeqs,
        restrictedToolImages(mediaRuntime.toolImages, s.key),
      ),
      ...toolImageBudget(surface, requiredImageSeqs, model),
    })
    if (persistedMedia) {
      mediaLedger = await mediaLedgerForHeader(s, persistedMedia)
      requestMedia = await restoreRequestMediaFromLedger({
        header: persistedMedia,
        ledgerEvents: mediaLedger,
        ...(replayInline ? { inlineHistory: { ...history(), ...(frozen ? { frozen } : {}) } } : {}),
        ...common,
      })
      if (durablePreflight)
        verifyAuxiliaryVisionPreflightMedia(durablePreflight, requestMedia, preflightBinding)
    } else {
      mediaLedger = surface
        .filter((node) => node.kind === 'tool_result')
        .map((node) => originalToolNode(node).event)
      const decisions: Record<string, number> = {}
      let truncation: RequestMediaScanTruncation | undefined
      try {
        requestMedia = await prepareRequestMediaFromSurface({
          ...common,
          ...history(),
          lookupToolCalls: async (seqs) => {
            const rows = await Promise.all(
              seqs.map((seq) =>
                s.d.log.scan({ fromSeq: seq, toSeq: seq, type: 'tool/call', lane: s.lane, limit: 1 }),
              ),
            )
            return rows.flat()
          },
          onImageDecision: (reason) => {
            decisions[reason] = (decisions[reason] ?? 0) + 1
          },
          onScanTruncated: (info) => {
            truncation = info
          },
          mainModelInput: useNative ? modelInput : ['text'],
          auxiliaryVisionAvailable,
        })
      } finally {
        // Advisory only: it must never replace the preflight's own outcome or error.
        await reportMediaWindow(s, truncation).catch(() => undefined)
        if (mediaRuntime.toolImages && Object.keys(decisions).length && !s.ac.signal.aborted)
          await s.diag('request-media-images', decisions).catch(() => undefined)
      }
    }
    if (requestMedia.header.route === 'auxiliary-vision') {
      const auxiliary = mediaRuntime.auxiliaryVision
      if (!auxiliary) throw new CoreError('E_ENVELOPE', 'auxiliary request media lacks a fitted Core caller')
      const preflight =
        durablePreflight ?? (await persistAuxiliaryVisionPreflight(s, preflightBinding, requestMedia))
      const outcome = await runAuxiliaryVisionAssembly({
        session: s,
        media: requestMedia,
        ...(auxiliary.productionAdmission ? { productionAdmission: auxiliary.productionAdmission } : {}),
        effectId: preflight.effectId,
        axSomText: auxiliaryAxSomText(mediaLedger, requestMedia),
        timeoutMs: auxiliary.timeoutMs,
        imageLimits: auxiliary.imageLimits,
        maxOutputTokens: auxiliary.maxOutputTokens,
        signal: s.ac.signal,
        ...(auxiliary.transformImage ? { transformImage: auxiliary.transformImage } : {}),
      })
      auxiliaryVision = prepareAuxiliaryVisionDerivedText({
        sessionKey: s.key,
        lane: s.lane,
        media: requestMedia,
        terminalOutcome: outcome,
      })
    }
  }
  return { requestMedia, auxiliaryVision }
}
