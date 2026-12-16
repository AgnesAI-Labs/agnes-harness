import { canonicalJson } from '@agnes/core-common/request/hash'
import type { OpStateObj } from '@agnes/core-common/step/op-state'
import { CoreError, type Event } from '@agnes/core-common/types'
import { scanAll } from '@agnes/core-ledger/log/scan-pages'
import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import type { ModelRecord } from '@agnes/protocol'
import { resolveImageDeliveryLimits } from '@agnes/protocol-validation'
import { sessionIdentity } from '../../loop/scope.js'
import {
  auxiliaryVisionAvailableForSession,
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
import {
  keptImageDelivery,
  keptImageLimits,
  toolMediaLimits,
  withinKeptImageBudget,
} from '../../request/attachment-image-policy.js'
import {
  type AuxiliaryVisionDerivedText,
  prepareAuxiliaryVisionDerivedText,
} from '../../request/auxiliary-vision-derived-text.js'
import type { RequestHeaderData } from '../../request/derive.js'
import { renderImage } from '../../request/image-rendition.js'
import { inlineImageMediaSurface, toolImageBudget } from '../../request/inline-images.js'
import { originalToolNode } from '../../request/legacy-image-surface.js'
import { finishAborted } from '../../step/control.js'
import { type ModelInput, requestModelInput } from '../../step/model-tools.js'
import type { SessionImpl, StepOutcome, TurnMemory } from '../../step/session.js'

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

export function freezeRequestModel(s: SessionImpl, target: { route: string; model: string }) {
  // Computer Use depends on the primary model seeing each returned screenshot itself. An
  // auxiliary image model cannot safely steer the primary model's next pointer/keyboard action,
  // so withhold the tool unless this exact primary model advertises native image input. Unknown,
  // duplicate, or malformed catalogue entries resolve to text-only and therefore fail closed.
  const input = requestModelInput(s.d.provider, target)
  // Freeze the selected model's contract before asynchronous contribution hooks can run.
  const contract = Object.freeze({ ...(s.d.contractForModel?.(target) ?? s.d.contract) })
  return { ...input, contract }
}

export async function freezeRequestMedia(
  s: SessionImpl,
  mediaRuntime: NonNullable<SessionImpl['d']['requestMedia']>,
  op: OpStateObj,
  t: TurnMemory,
  step: number,
  attempt: number,
  surface: readonly SurfaceNode[],
  modelInput: ModelInput,
  inlineImageModel: ModelRecord | undefined,
  requiredImageSeqs: ReadonlySet<number> | undefined,
): Promise<
  | { requestMedia: LedgerPreparedRequestMedia; auxiliaryVision: AuxiliaryVisionDerivedText | undefined }
  | StepOutcome
> {
  let requestMedia: LedgerPreparedRequestMedia
  let auxiliaryVision: AuxiliaryVisionDerivedText | undefined
  const keep = s.preset.model.imageHistory === 'keep'
  const base = toolMediaLimits(inlineImageModel, mediaRuntime.mediaLimits)
  const { media: mediaLimits, surface: surfaceLimits } = keep
    ? keptImageLimits(base, mediaRuntime.surfaceLimits)
    : { media: base, surface: mediaRuntime.surfaceLimits }
  const standard = resolveImageDeliveryLimits(inlineImageModel, 'tool')
  const delivery = keep ? keptImageDelivery(standard) : standard
  const render = (bytes: Uint8Array, mimeType: string, signal: AbortSignal) =>
    renderImage(s, { bytes, mimeType }, delivery, signal)
  // What decides a rendition besides the source bytes: the session scope it is made in and the limits.
  const renderKey = canonicalJson([s.key, s.lane, delivery])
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
  let durablePreflight: Awaited<ReturnType<typeof loadAuxiliaryVisionPreflight>>
  let mediaLedger: Event[]
  try {
    durablePreflight = await loadAuxiliaryVisionPreflight(s, preflightBinding)
    const persistedMedia = durablePreflight?.header ?? (attempt > 0 ? t.lastHeader?.media : undefined)
    if (persistedMedia) {
      mediaLedger = await mediaLedgerForHeader(s, persistedMedia)
      requestMedia = await restoreRequestMediaFromLedger({
        header: persistedMedia,
        ledgerEvents: mediaLedger,
        readArtifact: mediaRuntime.readArtifact,
        render,
        renderKey,
        surfaceLimits,
        mediaLimits,
        sessionKey: s.key,
        lane: s.lane,
        signal: s.ac.signal,
      })
      if (durablePreflight)
        verifyAuxiliaryVisionPreflightMedia(durablePreflight, requestMedia, preflightBinding)
    } else {
      mediaLedger = surface
        .filter((node) => node.kind === 'tool_result')
        .map((node) => originalToolNode(node).event)
      let truncation: RequestMediaScanTruncation | undefined
      try {
        requestMedia = await prepareRequestMediaFromSurface({
          sessionKey: s.key,
          surface: inlineImageMediaSurface(
            keep ? withinKeptImageBudget(surface, inlineImageModel) : surface,
            requiredImageSeqs,
            keep,
          ),
          ...toolImageBudget(surface, requiredImageSeqs, inlineImageModel, keep),
          lookupToolCalls: async (seqs) => {
            const rows = await Promise.all(
              seqs.map((seq) =>
                s.d.log.scan({ fromSeq: seq, toSeq: seq, type: 'tool/call', lane: s.lane, limit: 1 }),
              ),
            )
            return rows.flat()
          },
          onScanTruncated: (info) => {
            truncation = info
          },
          readArtifact: mediaRuntime.readArtifact,
          render,
          renderKey,
          surfaceLimits,
          mediaLimits,
          lane: s.lane,
          signal: s.ac.signal,
          mainModelInput: modelInput,
          auxiliaryVisionAvailable: auxiliaryVisionAvailableForSession(
            s,
            mediaRuntime.auxiliaryVision?.productionAdmission,
          ),
        })
      } finally {
        // Advisory only: it must never replace the preflight's own outcome or error.
        await reportMediaWindow(s, truncation).catch(() => undefined)
      }
    }
  } catch (error) {
    if (!s.ac.signal.aborted) throw error
    return finishAborted(s)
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
  return { requestMedia, auxiliaryVision }
}
