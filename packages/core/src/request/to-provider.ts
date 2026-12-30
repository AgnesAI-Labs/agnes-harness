import { CoreError } from '@agnes/core-common/types'
import { processReceipt } from '@agnes/core-effects/effects/tool-dispatch'
import {
  SLOT_NAMES,
  validateAgainst,
  type RequestBody as WireBody,
  type RequestMessage as WireMessage,
} from '@agnes/protocol'
import { RequestBody as WireSchema } from '@agnes/protocol/gen/model'
import { inheritDelegatedModelMessages, markHighResolutionToolImage } from '@agnes/protocol/input-author'
import {
  auxiliaryVisionSettledForProvider,
  requestMediaForProvider,
  requestMemoryRevision,
} from './derive.js'
import { frameLabel } from './inline-images.js'
import { legacyImageIndex, legacyImageLabel } from './legacy-image-surface.js'
import { isLedgerRequest, type LedgerRequest, type RequestMessage } from './mint.js'
import type { FrameCandidate } from './transient-computer-frames.js'

type ProviderMediaBlock =
  | Readonly<{ type: 'text'; text: string }>
  | Readonly<{ type: 'image'; data: string; mimeType: string }>

type MediaPair = { index: number; blocks: ProviderMediaBlock[] }

// This evidence stays in process. A copied wire, extra occurrence or replaced block cannot
// turn arbitrary inline pixels into an exemption from the artifact manifest check.
const legacyWires = new WeakMap<
  WireBody,
  { session: string; hash: string; images: readonly (object | undefined)[] }
>()
export function isVerifiedInlineToolImage(wire: WireBody, ordinal: number, block: object) {
  const proof = legacyWires.get(wire)
  return (
    proof?.session === wire.sessionKey && proof.hash === wire.derivedHash && proof.images[ordinal] === block
  )
}

/**
 * The one conversion from the request core derives to the request the model seam takes.
 *
 * They are deliberately different shapes. Core's carries the ordered prompt sections and the
 * envelope nonce, because those are what a later derivation compares and what the ledger's header
 * stamps; the wire shape has already flattened the sections into one `system` string and replaced
 * the nonce with the hash of the whole body. Nothing about the model's view is decided here — this
 * only moves an already-derived body into the vocabulary the provider speaks, which is why it sits
 * at the call site of `infer` and not inside `deriveRequest`.
 *
 * Section boundaries and sources survive as passive adapter metadata alongside the flattened
 * system text. Adapters decide their wire encoding; local request capture can retain both shapes.
 * Unknown slots and orphaned tool results remain errors.
 */
export function toProviderRequest(
  req: LedgerRequest,
  o: { sessionKey: string; derivedHash: string; compactionBoundary?: number | undefined },
): WireBody {
  if (!isLedgerRequest(req)) throw new CoreError('E_ENVELOPE', 'provider request was not minted by Core')
  const requestMedia = requestMediaForProvider(req, o.sessionKey, o.derivedHash)
  const memoryRevision = requestMemoryRevision(req)
  // Auxiliary media is consumed by the Core-owned image-slot effect before the primary request is
  // dispatched. Until that effect has replaced it with an attested untrusted-text bridge, sending
  // these bytes here would violate capability pre-routing and expose images to a text-only model.
  if (
    requestMedia?.header.route === 'auxiliary-vision' &&
    !auxiliaryVisionSettledForProvider(req, o.sessionKey, o.derivedHash)
  )
    throw new CoreError('E_ENVELOPE', 'auxiliary request media requires Core image-slot settlement')
  const mediaBySeq = new Map<number, MediaPair[]>()
  for (const image of requestMedia?.header.route === 'native-image' ? requestMedia.selected : []) {
    const blocks = mediaBySeq.get(image.nodeSeq) ?? []
    const pixels = { type: 'image' as const, data: image.data, mimeType: image.mimeType }
    if (image.sourceTool !== 'computer_use' && Math.max(image.width, image.height) > 1456)
      markHighResolutionToolImage(pixels)
    blocks.push({ index: image.blockIndex, blocks: [{ type: 'text', text: image.untrustedLabel }, pixels] })
    mediaBySeq.set(image.nodeSeq, blocks)
  }
  // Not silently rewritten to 'primary': the slot decides which model answers and which budget the
  // spend lands on, so substituting one the caller did not choose sends the turn somewhere the
  // ledger says it did not go.
  if (!(SLOT_NAMES as readonly string[]).includes(req.model.slot))
    throw new CoreError('E_ENVELOPE', `slot ${req.model.slot} is not one the wire names`, {
      slot: req.model.slot,
    })
  const params = req.samplingParams ?? {}
  if (
    Object.keys(params).some((key) => key !== 'temperature' && key !== 'thinking') ||
    (req.metadata !== undefined && Object.keys(req.metadata).length > 0)
  )
    throw new CoreError('E_ENVELOPE', 'hook patch has no supported provider wire mapping')
  const sampling = {
    ...params,
    ...(req.maxTokens !== undefined ? { maxTokens: req.maxTokens } : {}),
  }
  const body = {
    kind: req.kind === 'summary' ? 'summary' : 'inference',
    sessionKey: o.sessionKey,
    slot: req.model.slot as WireBody['slot'],
    route: req.model.route,
    model: req.model.model,
    contractId: req.contractId,
    derivedHash: o.derivedHash,
    // Joined with a blank line rather than concatenated: the sections are separate instructions and
    // the ledger keeps them apart, so the flattening must not run two of them into one paragraph.
    // `prompt_prefix_hash` hashes this same join, so the stamp covers the bytes that ship.
    ...(o.compactionBoundary !== undefined || memoryRevision !== undefined
      ? {
          traceContext: {
            ...(o.compactionBoundary === undefined ? {} : { compactionBoundary: o.compactionBoundary }),
            ...(memoryRevision === undefined ? {} : { memoryRevision }),
          },
        }
      : {}),
    sections: req.sections.map((section) => ({ ...section })),
    system: req.sections.map((s) => s.text).join('\n\n'),
    messages: req.messages.map((message) => {
      const media = mediaBySeq.get(message.seq) ?? []
      if (media.length > 0) mediaBySeq.delete(message.seq)
      return toWireMessage(message, media, o.sessionKey)
    }),
    tools: req.tools.map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters as WireBody['tools'][number]['parameters'],
    })),
    ...(req.requestOnlyMessages ? { requestOnlyMessages: req.requestOnlyMessages } : {}),
    ...(Object.keys(sampling).length ? { sampling } : {}),
  }
  if (mediaBySeq.size > 0)
    throw new CoreError('E_ENVELOPE', 'request media has no matching tool-result message')
  const checked = validateAgainst<WireBody>(WireSchema, body)
  if (!checked.ok) throw new CoreError('E_ENVELOPE', 'derived request does not match provider wire schema')
  inheritDelegatedModelMessages(req.messages, checked.value.messages)
  const images = checked.value.messages.flatMap((m) =>
    m.content.flatMap((b) =>
      b.type === 'image'
        ? [m.role === 'tool_result' && legacyImageIndex(b) !== undefined ? Object.freeze(b) : undefined]
        : [],
    ),
  )
  if (images.some(Boolean))
    legacyWires.set(checked.value, { session: o.sessionKey, hash: o.derivedHash, images })
  return checked.value
}

function toWireMessage(m: RequestMessage, media: readonly MediaPair[], session: string): WireMessage {
  if (m.role === 'tool') {
    // Core carries one tool result per message; the wire shape names the call on the message
    // itself, and the text — envelope and all — becomes its single content block.
    const first = m.content[0]
    // Refused rather than defaulted to `toolUseId: ''`: an empty id names no call, and a model
    // shown a result that answers nothing is worse than a turn that stops with a reason.
    if (first?.type !== 'tool_result')
      throw new CoreError('E_ENVELOPE', 'tool message without a tool_result block', { seq: m.seq })
    const legacy = m.content.slice(1).map((b): MediaPair => {
      const index = b.type === 'image' ? legacyImageIndex(b, session, m.seq) : undefined
      if (b.type !== 'image' || index === undefined)
        throw new CoreError('E_ENVELOPE', 'tool-result content lacks provider media authority', {
          seq: m.seq,
        })
      return { index, blocks: [{ type: 'text', text: legacyImageLabel }, b] }
    })
    const pairs = legacy.length ? [...media, ...legacy].sort((a, b) => a.index - b.index) : media
    return {
      role: 'tool_result',
      toolUseId: first.toolUseId,
      content: [{ type: 'text', text: first.text }, ...pairs.flatMap((pair) => pair.blocks)],
      isError: first.isError,
      ...processReceipt(first),
    }
  }
  if (m.role === 'assistant') {
    if (media.length > 0)
      throw new CoreError('E_ENVELOPE', 'request media targets a non-tool message', { seq: m.seq })
    return {
      role: 'assistant',
      content: m.content.filter((b) => b.type === 'text' || b.type === 'thinking').map((b) => ({ ...b })),
      ...(m.toolCalls?.length
        ? {
            toolCalls: m.toolCalls.map((c) => ({
              toolUseId: c.toolUseId,
              name: c.name,
              args: c.args as WireBody['tools'][number]['parameters'],
              // The ordinal the id was minted from, not this array's index: the two agree only
              // while a turn has a single assistant message that asked for tools.
              ordinal: c.ordinal,
            })),
          }
        : {}),
    }
  }
  if (media.length > 0)
    throw new CoreError('E_ENVELOPE', 'request media targets a non-tool message', { seq: m.seq })
  return {
    role: 'user',
    content: m.content
      .filter((b) => b.type === 'text' || b.type === 'image')
      .map((b) => (b.type === 'text' ? { type: 'text' as const, text: b.text } : { ...b })),
  }
}

const frameBudgets = new WeakMap<WireBody, number>()
export const isFrameBudgetWire = (wire: WireBody) => frameBudgets.has(wire)
export const onlyFrameImages = (wire: WireBody, images: number) =>
  images > 0 && frameBudgets.get(wire) === images

// Local budget fallback only. Never give a counter, trace or hook the private pixels.
// Preserve each original inline proof at its shifted ordinal and account for the
// exact Base64 length without encoding (or consuming) the frame.
export function frameBudgetWire(wire: WireBody, frames: readonly FrameCandidate[]) {
  if (!frames.length) return wire
  const remaining = new Map(frames.map((c) => [c.toolUseId, c]))
  const images: (object | undefined)[] = []
  let ordinal = 0
  const messages = wire.messages.map((m) => {
    for (const b of m.content)
      if (b.type === 'image') images.push(isVerifiedInlineToolImage(wire, ordinal++, b) ? b : undefined)
    if (m.role !== 'tool_result' || m.isError) return m
    const c = remaining.get(m.toolUseId)
    if (!c) return m
    remaining.delete(m.toolUseId)
    const placeholder = Object.freeze({
      type: 'image' as const,
      mimeType: 'image/png',
      data: 'A'.repeat(4 * Math.ceil(c.bytes / 3)),
    })
    images.push(placeholder)
    return { ...m, content: [...m.content, { type: 'text' as const, text: frameLabel }, placeholder] }
  })
  if (remaining.size) throw new CoreError('E_ENVELOPE', 'Computer frame lacks its tool result')
  const copy = { ...wire, messages }
  frameBudgets.set(copy, frames.length)
  legacyWires.set(copy, { session: wire.sessionKey, hash: wire.derivedHash, images })
  return copy
}
