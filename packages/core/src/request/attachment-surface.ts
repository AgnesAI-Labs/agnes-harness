import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import {
  AttachmentError,
  type ContentBlock,
  IncrementalSha256,
  type ModelRecord,
  type StoredAttachment,
  storedAttachment,
} from '@agnes/protocol'
import {
  decodeAttachmentData,
  decodeOriginalImage,
  decodeSafeImageBytes,
  NativeRenditionRequired,
  resolveImageDeliveryLimits,
  SafeImageError,
  USER_IMAGE_ORIGINAL_LIMITS,
  USER_MESSAGE_IMAGE_LIMITS,
} from '@agnes/protocol-validation'
import { resolveModel } from '../step/inference.js'
import { resolvedModelRecord } from '../step/model-tools.js'
import type { SessionImpl } from '../step/session.js'
import type { attachmentImagePolicy } from './attachment-image-policy.js'
import { attachmentIdentity, attachmentIndex } from './attachment-index.js'
import { attachmentOperation } from './attachment-operation.js'

import { pixelOnlyPng, renderImage } from './image-rendition.js'
import {
  batchImageReads,
  inlineImageMediaSurface,
  markUserImageNode,
  replayingReadImages,
} from './inline-images.js'
import { sanitizeToolRows } from './legacy-image-surface.js'

const isUserImage = (block: ContentBlock) =>
  block.type === 'image' || (storedAttachment(block) && !!block.attachment.image)

async function requiredImageAnchors(
  session: SessionImpl,
  surface: readonly SurfaceNode[],
  indexed: Awaited<ReturnType<typeof attachmentIndex>>,
) {
  const op = session.op()
  const start = op?.meta.lane === session.lane ? op.meta.triggerSeq : Infinity
  const images = indexed.images
  function firstAt(seq: number) {
    let lo = 0,
      hi = images.length
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2)
      if (images[mid]!.seq < seq) lo = mid + 1
      else hi = mid
    }
    return lo
  }
  let first = firstAt(start),
    last = Infinity
  if (op && start !== Infinity && first === images.length) {
    let turn = op.meta.turn
    for (;;) {
      const parent = indexed.turns.get(turn)?.parent
      if (parent === undefined) break
      if (parent >= turn) throw new AttachmentError('ATTACHMENT_DATA')
      const range = indexed.turns.get(parent)
      if (!range) break
      first = firstAt(range.start)
      last = range.end
      if (images[first] && images[first]!.seq <= last) break
      turn = parent
    }
  }
  const identities = new Map<number, (string | undefined)[]>()
  for (let i = first; i < images.length; i++) {
    const image = images[i]!
    if (image.seq > last) break
    const at = identities.get(image.seq) ?? []
    at.push(image.identity)
    identities.set(image.seq, at)
  }
  const required = new Set(identities.keys())
  const shown = new Map(surface.filter((node) => node.kind === 'user').map((node) => [node.seq, node]))
  const anchors: SurfaceNode[] = []
  for (const seq of required) {
    const node = shown.get(seq)
    if (node) {
      const content = (node.event.data as { content: ContentBlock[] }).content
      const actual = content
        .filter(isUserImage)
        .map((block) => (storedAttachment(block) ? attachmentIdentity(block.attachment.artifact) : undefined))
      const expected = identities.get(seq)!
      if (actual.length !== expected.length || actual.some((id, i) => id !== expected[i]))
        throw new AttachmentError('ATTACHMENT_NOT_AUTHORIZED')
      continue
    }
    const [event] = await session.d.log.scan({
      fromSeq: seq,
      toSeq: seq,
      type: 'user/message',
      lane: session.lane,
      limit: 1,
    })
    if (!event) throw new AttachmentError('ATTACHMENT_MISSING')
    const content = (event.data as { content: ContentBlock[] }).content.filter(isUserImage)
    anchors.push({ seq, kind: 'user', pinned: true, event: { ...event, data: { content } } })
  }
  if (!anchors.length) return { required, surface }
  const restored: SurfaceNode[] = []
  let next = 0
  for (const node of surface) {
    while (next < anchors.length && anchors[next]!.seq <= (node.masked?.end ?? node.seq))
      restored.push(anchors[next++]!)
    restored.push(node)
  }
  return { required, surface: restored.concat(anchors.slice(next)) }
}

/** Original references stay immutable. Only transient provider input receives selected renditions.
 * Omission removes an oldest whole-message prefix, in half-window steps where possible. Its watermark
 * travels with request/header, so a model change, cache eviction or restart cannot revive old pixels.
 */
export async function attachmentSurface(
  session: SessionImpl,
  surface: readonly SurfaceNode[],
  choice?: { model: ModelRecord | undefined; history: 'ledger' | 'explicit' | 'summary' },
): Promise<{
  omittedThrough?: number
  surface: SurfaceNode[]
  imageIndices: ReadonlyMap<number, readonly number[]>
  requiredImageSeqs?: ReadonlySet<number>
}> {
  const imageIndices = new Map<number, number[]>()
  const realHistory = choice?.history !== 'explicit'
  if (
    choice?.history === 'summary' &&
    !surface.some((n) => (n.event.data as { content?: ContentBlock[] }).content?.some(isUserImage))
  )
    return { surface: [...surface], imageIndices }
  const indexed = realHistory ? await attachmentIndex(session) : undefined
  let cut = indexed?.omittedThrough ?? -Infinity
  const model = choice
    ? choice.model
    : resolvedModelRecord(session.d.provider, resolveModel(session, 'primary'))
  const policy = resolveImageDeliveryLimits(model, 'user')
  const limits = model?.inputLimits?.images
  const cap = policy.maxBytes > 0 && model?.input.includes('image') ? (limits?.maxPerRequest ?? 8) : 0
  const perMessage = limits?.maxPerMessage ?? 50
  const anchored =
    indexed && choice?.history !== 'summary'
      ? await requiredImageAnchors(session, surface, indexed)
      : {
          surface,
          required: new Set(
            choice?.history === 'explicit' ? surface.filter((n) => n.kind === 'user').map((n) => n.seq) : [],
          ),
        }
  const required = anchored.required
  const isCurrent = (seq: number) => required.has(seq)
  surface = anchored.surface
  const nodes = surface.filter(
    (n) => n.kind === 'user' && (n.event.data as { content?: ContentBlock[] }).content?.some(isUserImage),
  )
  const positions = new Map(indexed?.images.map((image) => [`${image.seq}/${image.index}`, image.identity]))
  const history = new Map<string, Promise<Awaited<ReturnType<typeof deliveryImage>>>>()
  const counts = (node: SurfaceNode) =>
    ((node.event.data as { content?: ContentBlock[] }).content ?? []).filter(isUserImage).length
  const fresh = nodes.filter((n) => isCurrent(n.seq))
  const freshCount = fresh.reduce((n, row) => n + counts(row), 0)
  if (freshCount && !policy.maxBytes) throw new AttachmentError('ATTACHMENT_BYTES')
  if (fresh.some((n) => counts(n) > perMessage) || freshCount > cap)
    throw new AttachmentError('ATTACHMENT_COUNT')
  if (nodes.length) {
    const inlineNodes = nodes.filter((n) =>
      (n.event.data as { content: ContentBlock[] }).content.some((b) => b.type === 'image'),
    )
    if (inlineNodes.length > 3 && realHistory) cut = Math.max(cut, inlineNodes[inlineNodes.length - 4]!.seq)
    const candidates = nodes.filter((n) => n.seq > cut || isCurrent(n.seq))
    let count = candidates.reduce((n, row) => n + counts(row), 0)
    const step = Math.max(1, Math.ceil(cap / 2))
    const roundedCap = Math.max(0, cap - Math.max(0, Math.ceil((count - cap) / step) * step - (count - cap)))
    let prefixCount = 0
    for (const node of candidates) {
      if (isCurrent(node.seq)) continue
      prefixCount += counts(node)
      if (count > roundedCap || counts(node) > perMessage) {
        cut = node.seq
        count -= prefixCount
        prefixCount = 0
      }
    }
  }
  const retainedUserImages = nodes.reduce(
    (n, row) => n + (row.seq > cut || isCurrent(row.seq) ? counts(row) : 0),
    0,
  )
  const mediaLimits = session.d.requestMedia?.mediaLimits
  const batchReads = batchImageReads(session.preset.name, model)
  const slots = Math.max(
    0,
    cap - (batchReads && replayingReadImages(surface) ? retainedUserImages : freshCount),
  )
  const maxToolImages = mediaLimits
    ? Math.min(slots, mediaLimits.maxSelectedImages, Math.floor(mediaLimits.maxSelectedBlocks / 2))
    : slots
  const maxMultiReadImages = Math.min(maxToolImages, Math.max(0, cap - retainedUserImages))
  surface = await sanitizeToolRows(
    session,
    surface,
    model,
    batchReads ? maxToolImages : slots,
    session.d.requestMedia && cap && choice?.history !== 'summary'
      ? () =>
          inlineImageMediaSurface(anchored.surface, required, maxToolImages, maxMultiReadImages, batchReads)
      : undefined,
  )
  if (!nodes.length) return { surface: [...surface], imageIndices, requiredImageSeqs: required }
  let bytesUsed = 0,
    pixelsUsed = 0
  const hydrated = new Map<SurfaceNode, ContentBlock[]>()
  // Newest first reserves the budget for the current turn before historical data.
  const newest = [...nodes].reverse()
  for (const node of [
    ...newest.filter((n) => isCurrent(n.seq)),
    ...newest.filter((n) => !isCurrent(n.seq)),
  ]) {
    const current = isCurrent(node.seq)
    if (node.seq <= cut && !current) continue
    const content: ContentBlock[] = []
    const indices: number[] = []
    let index = 0,
      nodeBytes = 0,
      nodePixels = 0
    for (const block of (node.event.data as { content?: ContentBlock[] }).content ?? []) {
      if (block.type === 'image') {
        index++
        const original = decodeAttachmentData(block.data, USER_IMAGE_ORIGINAL_LIMITS.maxBytesPerImage)
        const image = await renderImage(
          session,
          { bytes: original, mimeType: block.mimeType },
          { ...policy, minDimension: current ? policy.minDimension : 1 },
          session.ac.signal,
        ).catch((error: unknown) => {
          if (!current && error instanceof NativeRenditionRequired) return undefined
          throw error
        })
        if (!image) {
          content.push({
            type: 'text',
            text: `[image session-image://${node.seq}/${index}; rendition unavailable.]`,
          })
          continue
        }
        if (Math.min(image.width, image.height) < policy.minDimension) {
          content.push({
            type: 'text',
            text: `[image session-image://${node.seq}/${index}; original below this model's minimum image dimensions.]`,
          })
          continue
        }
        nodeBytes += image.bytes.length
        nodePixels += image.pixels
        content.push({
          type: 'image',
          data: Buffer.from(image.bytes).toString('base64'),
          mimeType: image.mime,
        })
        indices.push(index)
        continue
      }
      if (!storedAttachment(block) || !block.attachment.image) {
        content.push(block)
        continue
      }
      index++
      try {
        const id = attachmentIdentity(block.attachment.artifact)
        if (positions.get(`${node.seq}/${index}`) !== id)
          throw new AttachmentError('ATTACHMENT_NOT_AUTHORIZED')
        let lookup = current ? undefined : history.get(id)
        if (!lookup) {
          lookup = deliveryImage(session, block, policy, current)
          if (!current) history.set(id, lookup)
        }
        const image = await lookup
        if (
          image.originalWidth !== block.attachment.image.width ||
          image.originalHeight !== block.attachment.image.height
        )
          throw new AttachmentError('ATTACHMENT_DATA')
        nodeBytes += image.bytes
        nodePixels += image.pixels
        content.push(image.content)
        indices.push(index)
      } catch (failure) {
        session.ac.signal.throwIfAborted()
        const error =
          failure instanceof SafeImageError
            ? new AttachmentError(
                failure.code === 'PIXEL_LIMIT'
                  ? 'ATTACHMENT_PIXELS'
                  : failure.code === 'BYTE_LIMIT'
                    ? 'ATTACHMENT_BYTES'
                    : 'ATTACHMENT_DATA',
              )
            : failure
        // Corrupt bytes or authority failures stay fatal. Only absent historical originals degrade.
        session.d.logger.warn('attachment image lookup failed', {
          lane: session.lane,
          seq: node.seq,
          index,
          current,
          code: error instanceof AttachmentError ? error.code : 'ATTACHMENT_DATA',
        })
        if (!current && error instanceof HistoricalImageMinimum) {
          content.push({
            type: 'text',
            text: `[image session-image://${node.seq}/${index}; original below this model's minimum image dimensions. Do not infer unseen details.]`,
          })
          continue
        }
        if (current || !(error instanceof AttachmentError) || error.code !== 'ATTACHMENT_MISSING') throw error
        content.push({
          type: 'text',
          text: `[image session-image://${node.seq}/${index}; original missing. Do not infer unseen details.]`,
        })
      }
    }
    if (
      bytesUsed + nodeBytes > USER_MESSAGE_IMAGE_LIMITS.maxAggregateBytes ||
      pixelsUsed + nodePixels > USER_MESSAGE_IMAGE_LIMITS.maxAggregatePixels
    ) {
      if (current) throw new AttachmentError('ATTACHMENT_BYTES')
      cut = Math.max(cut, node.seq)
    } else {
      bytesUsed += nodeBytes
      pixelsUsed += nodePixels
      hydrated.set(node, content)
      imageIndices.set(node.seq, indices)
    }
  }

  const projected = surface.map((node) => {
    if (node.kind !== 'user') return node
    const data = node.event.data as { content?: ContentBlock[] }
    let index = 0
    const content = node.seq > cut || isCurrent(node.seq) ? hydrated.get(node) : undefined
    const hadImages = counts(node) > 0
    const next: SurfaceNode = {
      ...node,
      event: {
        ...node.event,
        data: {
          ...data,
          content:
            content ??
            (data.content ?? []).map((block) => {
              if (!isUserImage(block)) return block
              index++
              return {
                type: 'text',
                text: `[image session-image://${node.seq}/${index}; original not included. Use read to inspect the original. Do not infer unseen details.]`,
              }
            }),
        },
      },
    }
    return hadImages ? markUserImageNode(next) : next
  })
  for (const seq of imageIndices.keys()) if (seq <= cut && !isCurrent(seq)) imageIndices.delete(seq)
  return {
    surface: projected,
    imageIndices,
    requiredImageSeqs: required,
    ...(realHistory && cut > 0 ? { omittedThrough: cut } : {}),
  }
}
class HistoricalImageMinimum extends AttachmentError {}

async function deliveryImage(
  session: SessionImpl,
  block: StoredAttachment,
  policy: ReturnType<typeof attachmentImagePolicy>,
  current: boolean,
) {
  const original = block.attachment.artifact
  const read = async (ref: typeof original) => {
    if (ref.size > USER_IMAGE_ORIGINAL_LIMITS.maxBytesPerImage) throw new AttachmentError('ATTACHMENT_BYTES')
    const bytes = await attachmentOperation(session.d.runtime.artifactGet(ref), session.ac.signal).catch(
      (error) => {
        session.ac.signal.throwIfAborted()
        if (error instanceof AttachmentError) throw error
        throw new AttachmentError(
          (error as { code?: string } | null)?.code === 'ENOENT'
            ? 'ATTACHMENT_MISSING'
            : 'ATTACHMENT_UNAVAILABLE',
        )
      },
    )
    if (bytes.length !== ref.size || new IncrementalSha256().update(bytes).digest() !== ref.sha256)
      throw new AttachmentError('ATTACHMENT_HASH_MISMATCH')
    return bytes
  }
  let bytes = await read(original)
  const checked = await decodeOriginalImage(
    { bytes, mimeType: block.mimeType },
    USER_IMAGE_ORIGINAL_LIMITS,
    session.ac.signal,
  )
  if (checked.width !== block.attachment.image?.width || checked.height !== block.attachment.image.height)
    throw new AttachmentError('ATTACHMENT_DATA')
  const store = session.d.runtime.attachmentStore()
  if (store?.imageVersion) {
    const version = await attachmentOperation(
      store.imageVersion(
        { sessionKey: session.key, lane: session.lane },
        original,
        current ? policy : { ...policy, minDimension: 1 },
        session.ac.signal,
      ),
      session.ac.signal,
    )
    if (version.artifact.mime !== original.mime) throw new AttachmentError('ATTACHMENT_HASH_MISMATCH')
    bytes = await read(version.artifact).catch((error) => {
      if (error instanceof AttachmentError && error.code === 'ATTACHMENT_MISSING')
        throw new AttachmentError('ATTACHMENT_UNAVAILABLE')
      throw error
    })
  } else bytes = await pixelOnlyPng(checked, session.ac.signal)
  const image = decodeSafeImageBytes(
    { bytes, mimeType: block.mimeType },
    {
      ...USER_MESSAGE_IMAGE_LIMITS,
      minDimensionPerImage: 1,
      maxBytesPerImage: policy.maxBytes,
    },
  )
  if (Math.min(image.width, image.height) < policy.minDimension)
    throw new HistoricalImageMinimum('ATTACHMENT_PIXELS')
  if (image.width > policy.maxWidth || image.height > policy.maxHeight)
    throw new AttachmentError('ATTACHMENT_PIXELS')
  return {
    originalWidth: checked.width,
    originalHeight: checked.height,
    pixels: image.pixels,
    bytes: bytes.length,
    content: { type: 'image' as const, data: Buffer.from(bytes).toString('base64'), mimeType: image.mime },
  }
}
