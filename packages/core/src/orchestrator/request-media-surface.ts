import { types as utilTypes } from 'node:util'
import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import type { Event } from '@agnes/core-common/types'
import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import { deliveryDigest, type RequestMediaHeader, validateRequestMedia } from '@agnes/protocol'
import { frozenInlineImages, type InlineSelection } from '../request/inline-tool-image-snapshot.js'
import {
  type LegacyCandidate,
  originalToolNode,
  pendingLegacyImages,
} from '../request/legacy-image-surface.js'
import {
  type CandidateBudget,
  fail,
  REQUEST_MEDIA_ARTIFACT_RECLAIMED,
  REQUEST_MEDIA_ARTIFACT_TOO_LARGE,
  type Rendition,
  type RequestMediaArtifactReader,
  RequestMediaSurfaceError,
  type RequestMediaSurfaceLimits,
  readDecoded,
} from './request-media-reader.js'

export {
  REQUEST_MEDIA_ARTIFACT_RECLAIMED,
  REQUEST_MEDIA_ARTIFACT_TOO_LARGE,
  type RequestMediaArtifactRead,
  type RequestMediaArtifactReader,
  RequestMediaSurfaceError,
  type RequestMediaSurfaceLimits,
} from './request-media-reader.js'

import {
  classifyToolImageRef,
  eligibleToolImage,
  isToolImageLink,
  restrictedToolImages,
  type ToolImagePolicy,
} from '../request/tool-image-policy.js'
import {
  filterPreparedNativeMedia,
  forgetVerifiedRequestMediaImage,
  isPreparedRequestMedia,
  type PreparedRequestMedia,
  prepareRequestMedia,
  READ_IMAGE_WINDOW,
  REQUEST_MEDIA_NODE_WINDOW,
  type RequestMediaCandidate,
  type RequestMediaLimits,
  requestMediaLimits,
  restoreRequestMedia,
} from './request-media.js'

const ARTIFACT_URI = /^artifact:\/\/([0-9a-f]{64})$/
const TOOL_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/

/** Extra image nodes tried, beyond the window, when reclaimed images leave window nodes empty. */
const RECLAIMED_EXTENSION_NODES = 2 * REQUEST_MEDIA_NODE_WINDOW

type ImageReference = Readonly<{
  declared: ReturnType<typeof classifyToolImageRef>
  nodeSeq: number
  blockIndex: number
  artifactUri: `artifact://${string}`
  sha256: string
  size?: number
  sourceTool: string
  sourceEventDigest: string
}>
export type LedgerPreparedRequestMedia = PreparedRequestMedia & Readonly<{ sessionKey: string }>
const ledgerPreparedMedia = new WeakMap<object, PreparedRequestMedia>()

/** Runtime authority minted only by this immutable ledger/surface bridge. */
function attestLedgerPreparedRequestMedia(
  value: PreparedRequestMedia,
  sessionKey: string,
): LedgerPreparedRequestMedia {
  if (!isPreparedRequestMedia(value)) throw new TypeError('media was not prepared by Core')
  if (typeof sessionKey !== 'string' || sessionKey.length < 1)
    throw new TypeError('ledger media session key is invalid')
  if (value.selected.some((image) => !image.sourceEventDigest))
    throw new TypeError('selected media lacks immutable ledger provenance')
  const attested = Object.freeze({ ...value, sessionKey }) as LedgerPreparedRequestMedia
  ledgerPreparedMedia.set(attested, value)
  return attested
}

export function isLedgerPreparedRequestMedia(value: unknown): value is LedgerPreparedRequestMedia {
  return !!value && typeof value === 'object' && ledgerPreparedMedia.has(value)
}

export function filterLedgerMedia(
  media: LedgerPreparedRequestMedia,
  keep: Parameters<typeof filterPreparedNativeMedia>[1],
) {
  const original = ledgerPreparedMedia.get(media)
  if (!original) throw new TypeError('Expected ledger-verified media')
  const fitted = filterPreparedNativeMedia(original, keep)
  return fitted === original ? media : attestLedgerPreparedRequestMedia(fitted, media.sessionKey)
}

function boundedIdentity(value: unknown, maximum: number, name: string): string {
  if (
    typeof value !== 'string' ||
    value.length < 1 ||
    value.length > maximum ||
    value !== value.normalize('NFC') ||
    [...value].some((character) => {
      const code = character.codePointAt(0) ?? 0
      return code <= 0x1f || code === 0x7f
    })
  )
    throw new TypeError(`${name} is invalid`)
  return value
}
function snapshotReadAuthority(
  sessionKey: unknown,
  lane: unknown,
  signal: unknown,
): Readonly<{ sessionKey: string; lane: string; signal: AbortSignal }> {
  if (
    !signal ||
    typeof signal !== 'object' ||
    utilTypes.isProxy(signal) ||
    Object.getPrototypeOf(signal) !== AbortSignal.prototype
  )
    throw new TypeError('artifact read signal is invalid')
  return Object.freeze({
    sessionKey: boundedIdentity(sessionKey, 512, 'ledger media session key'),
    lane: boundedIdentity(lane, 64, 'ledger media lane'),
    signal: signal as AbortSignal,
  })
}
function positive(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1)
    throw new TypeError(`${name} must be a positive safe integer`)
  return value
}
function surfaceLimits(input: RequestMediaSurfaceLimits): RequestMediaSurfaceLimits {
  return Object.freeze({
    maxLedgerEvents: positive(input.maxLedgerEvents, 'maxLedgerEvents'),
    maxSurfaceNodes: positive(input.maxSurfaceNodes, 'maxSurfaceNodes'),
    maxContentBlocks: positive(input.maxContentBlocks, 'maxContentBlocks'),
    maxManifestEntries: positive(input.maxManifestEntries, 'maxManifestEntries'),
    maxCandidateBytes: positive(input.maxCandidateBytes, 'maxCandidateBytes'),
    maxCandidatePixels: positive(input.maxCandidatePixels, 'maxCandidatePixels'),
  })
}
function imageSize(event: Event, sha: string) {
  const refs = (event.data as { artifactRefs?: { sha256: string; size: number }[] }).artifactRefs
  const ref = refs?.find((r) => r.sha256 === sha)
  return ref ? { size: ref.size } : {}
}
type LedgerIndex = Readonly<{ bySeq: ReadonlyMap<number, Event> }>

function snapshotLedger(events: readonly Event[], limits: RequestMediaSurfaceLimits): LedgerIndex {
  if (events.length > limits.maxLedgerEvents) fail('SURFACE_LIMIT', 'ledger exceeds maxLedgerEvents')
  const bySeq = new Map<number, Event>()
  for (const event of events) {
    if (!Number.isSafeInteger(event.seq) || event.seq < 1 || bySeq.has(event.seq))
      fail('SURFACE_INVALID', 'ledger event sequence is invalid or duplicated')
    bySeq.set(event.seq, structuredClone(event))
  }
  return Object.freeze({ bySeq })
}

function toolFromLedger(result: Event, ledger: LedgerIndex): string {
  const data = result.data
  const toolUseId =
    data && typeof data === 'object' && !Array.isArray(data)
      ? (data as Record<string, unknown>).toolUseId
      : undefined
  const calls = (result.sourceEventSeqs ?? []).flatMap((seq) => {
    const event = ledger.bySeq.get(seq)
    if (event?.type !== 'tool/call' || event.seq >= result.seq) return []
    const call = event.data as Record<string, unknown> | null
    return call?.toolUseId === toolUseId ? [call] : []
  })
  if (typeof toolUseId !== 'string' || calls.length !== 1)
    fail('SURFACE_INVALID', `tool-result ${result.seq} lacks one immutable source tool/call`)
  const name = calls[0]?.name
  if (typeof name !== 'string' || !TOOL_NAME.test(name))
    fail('SURFACE_INVALID', `tool-result ${result.seq} source tool name is invalid`)
  if (result.origin.startsWith('tool:') && result.origin.slice(5) !== name)
    fail('SURFACE_INVALID', `tool-result ${result.seq} origin disagrees with its tool/call`)
  if (result.origin !== 'system' && !result.origin.startsWith('tool:'))
    fail('SURFACE_INVALID', `tool-result ${result.seq} has invalid image provenance`)
  return name
}

/** Freeze every identity and enforce scan ceilings before the first asynchronous artifact read. */
function snapshotReferences(
  surface: readonly SurfaceNode[],
  limits: RequestMediaSurfaceLimits,
  ledger: LedgerIndex,
): readonly ImageReference[] {
  if (surface.length > limits.maxSurfaceNodes) fail('SURFACE_LIMIT', 'surface exceeds maxSurfaceNodes')
  const out: ImageReference[] = []
  const positions = new Set<string>()
  const identities = new Set<string>()
  let blocks = 0
  for (const node of surface) {
    if (node.kind !== 'tool_result') continue
    if (!Number.isSafeInteger(node.seq) || node.seq < 1 || node.event?.type !== 'tool/result')
      fail('SURFACE_INVALID', 'tool-result surface node is invalid')
    const data = node.event.data
    const content =
      data && typeof data === 'object' && !Array.isArray(data)
        ? (data as Record<string, unknown>).content
        : undefined
    if (!Array.isArray(content)) fail('SURFACE_INVALID', `tool-result ${node.seq} content is invalid`)
    blocks += content.length
    if (blocks > limits.maxContentBlocks) fail('SURFACE_LIMIT', 'surface exceeds maxContentBlocks')
    const ledgerEvent = ledger.bySeq.get(node.seq)
    if (ledgerEvent?.type !== 'tool/result' || canonicalJson(ledgerEvent) !== canonicalJson(node.event))
      fail('SURFACE_INVALID', `surface tool-result ${node.seq} is not the immutable ledger row`)
    let sourceTool: string | undefined
    for (const [blockIndex, value] of content.entries()) {
      if (!value || typeof value !== 'object' || Array.isArray(value))
        fail('SURFACE_INVALID', `tool-result ${node.seq} block ${blockIndex} is invalid`)
      const block = value as Record<string, unknown>
      // A frozen selection can only match an artifact URI, never a neighbouring inline block.
      if (!classifyToolImageRef(block)) continue
      sourceTool ??= toolFromLedger(ledgerEvent, ledger)
      const match = typeof block.uri === 'string' ? ARTIFACT_URI.exec(block.uri) : null
      if (!match) fail('INVALID_ARTIFACT_URI', 'image resource URI must contain a lowercase sha256')
      const key = `${node.seq}:${blockIndex}`
      if (positions.has(key)) fail('DUPLICATE_POSITION', `duplicate image position ${key}`)
      positions.add(key)
      const identity = `${node.seq}:${block.uri}`
      if (identities.has(identity))
        fail('DUPLICATE_POSITION', `duplicate image artifact identity ${identity}`)
      identities.add(identity)
      out.push(
        Object.freeze({
          nodeSeq: node.seq,
          blockIndex,
          declared: classifyToolImageRef(block),
          artifactUri: block.uri as `artifact://${string}`,
          sha256: match[1] as string,
          ...imageSize(node.event, match[1]!),
          sourceTool,
          sourceEventDigest: sha256Hex(canonicalJson(ledgerEvent)),
        }),
      )
      if (out.length > limits.maxManifestEntries)
        fail('MANIFEST_LIMIT', 'surface image candidates exceed maxManifestEntries')
    }
  }
  out.sort((a, b) => a.nodeSeq - b.nodeSeq || a.blockIndex - b.blockIndex)
  return Object.freeze(out)
}

export type RequestMediaToolCallLookup = (seqs: readonly number[]) => Promise<readonly Event[]>
export type RequestMediaScanTruncation = Readonly<{
  reason: 'surface-nodes' | 'content-blocks'
  scannedNodes: number
  imageNodes: number
}>
type ImageSite = Readonly<{
  declared: ReturnType<typeof classifyToolImageRef>
  blockIndex: number
  artifactUri: `artifact://${string}`
  sha256: string
}>
type ImageNode = Readonly<{
  node: SurfaceNode
  images: readonly ImageSite[]
  inline: readonly LegacyCandidate[]
}>

/**
 * Walks the surface from its newest node back, stopping at a node boundary before either ceiling
 * would be exceeded. Every node inside the scanned segment gets the full structural check; older
 * nodes are neither checked nor sent. No ledger or artifact I/O happens here.
 */
function scanNewestSegment(
  surface: readonly SurfaceNode[],
  limits: RequestMediaSurfaceLimits,
  restricted: boolean,
  onDecision: WindowCandidateInput['onImageDecision'],
  onTruncated: ((info: RequestMediaScanTruncation) => void) | undefined,
): readonly ImageNode[] {
  const found: ImageNode[] = []
  const positions = new Set<string>()
  const identities = new Set<string>()
  const resultSeqs = new Set<number>()
  let nodes = 0
  let blocks = 0
  let truncated: RequestMediaScanTruncation['reason'] | undefined
  for (let index = surface.length - 1; index >= 0; index -= 1) {
    const projected = surface[index] as SurfaceNode
    const node = originalToolNode(projected)
    if (nodes >= limits.maxSurfaceNodes) {
      // Only tool results can carry request media; dropping plain messages loses nothing to report.
      if (surface.slice(0, index + 1).some((older) => older.kind === 'tool_result'))
        truncated = 'surface-nodes'
      break
    }
    if (node.kind !== 'tool_result') {
      nodes += 1
      continue
    }
    if (!Number.isSafeInteger(node.seq) || node.seq < 1 || node.event?.type !== 'tool/result')
      fail('SURFACE_INVALID', 'tool-result surface node is invalid')
    if (resultSeqs.has(node.seq)) fail('SURFACE_INVALID', `tool-result ${node.seq} is duplicated`)
    const data = node.event.data
    const content =
      data && typeof data === 'object' && !Array.isArray(data)
        ? (data as Record<string, unknown>).content
        : undefined
    if (!Array.isArray(content)) fail('SURFACE_INVALID', `tool-result ${node.seq} content is invalid`)
    if (blocks + content.length > limits.maxContentBlocks) {
      // The newest tool result is never silently dropped: it alone exceeding the ceiling fails.
      if (resultSeqs.size === 0) fail('SURFACE_LIMIT', 'surface exceeds maxContentBlocks')
      truncated = 'content-blocks'
      break
    }
    nodes += 1
    blocks += content.length
    resultSeqs.add(node.seq)
    const images: ImageSite[] = []
    for (const [blockIndex, value] of content.entries()) {
      if (!value || typeof value !== 'object' || Array.isArray(value))
        fail('SURFACE_INVALID', `tool-result ${node.seq} block ${blockIndex} is invalid`)
      const block = value as Record<string, unknown>
      if (block.type === 'image' && node === projected)
        fail('INLINE_IMAGE_UNSUPPORTED', 'inline image has no artifact identity')
      if (!classifyToolImageRef(block)) {
        if (isToolImageLink(block)) onDecision?.('unsupported-format')
        continue
      }
      const match = typeof block.uri === 'string' ? ARTIFACT_URI.exec(block.uri) : null
      if (!match) fail('INVALID_ARTIFACT_URI', 'image resource URI must contain a lowercase sha256')
      const key = `${node.seq}:${blockIndex}`
      if (positions.has(key)) fail('DUPLICATE_POSITION', `duplicate image position ${key}`)
      positions.add(key)
      const identity = `${node.seq}:${block.uri}`
      if (identities.has(identity))
        fail('DUPLICATE_POSITION', `duplicate image artifact identity ${identity}`)
      identities.add(identity)
      if (!eligibleToolImage(block, node.event, restricted)) {
        onDecision?.('restricted-source')
        continue
      }
      images.push(
        Object.freeze({
          blockIndex,
          declared: classifyToolImageRef(block),
          artifactUri: block.uri as `artifact://${string}`,
          sha256: match[1] as string,
          ...imageSize(node.event, match[1]!),
        }),
      )
    }
    const inline = pendingLegacyImages(projected)
    if (images.length || inline.length) found.push({ node, images, inline })
  }
  if (truncated)
    onTruncated?.(Object.freeze({ reason: truncated, scannedNodes: nodes, imageNodes: found.length }))
  return found
}

/** Resolves provenance only for the window nodes, by point lookups of their source tool/call rows. */
async function windowReferences(
  window: readonly ImageNode[],
  lookupToolCalls: RequestMediaToolCallLookup,
  limits: RequestMediaSurfaceLimits,
): Promise<readonly ImageReference[]> {
  // Snapshot the result rows before the lookup await so a later drift is detected, not trusted.
  const results = window.map(({ node }) => structuredClone(node.event))
  const seqs = [...new Set(results.flatMap((event) => event.sourceEventSeqs ?? []))].sort((a, b) => a - b)
  const requested = new Set(seqs)
  if (seqs.length + results.length > limits.maxLedgerEvents)
    fail('SURFACE_LIMIT', 'window ledger rows exceed maxLedgerEvents')
  const rows = seqs.length === 0 ? [] : await lookupToolCalls(Object.freeze(seqs))
  if (!Array.isArray(rows)) fail('SURFACE_INVALID', 'tool/call lookup returned an invalid result')
  const calls = rows.filter(
    (row: Event) => !!row && typeof row === 'object' && row.type === 'tool/call' && requested.has(row.seq),
  )
  const ledger = snapshotLedger([...calls, ...results], limits)
  const out: ImageReference[] = []
  for (const { node, images } of window) {
    const ledgerEvent = ledger.bySeq.get(node.seq)
    if (ledgerEvent?.type !== 'tool/result' || canonicalJson(ledgerEvent) !== canonicalJson(node.event))
      fail('SURFACE_INVALID', `surface tool-result ${node.seq} is not the immutable ledger row`)
    const sourceTool = toolFromLedger(ledgerEvent, ledger)
    const sourceEventDigest = sha256Hex(canonicalJson(ledgerEvent))
    for (const image of images)
      out.push(Object.freeze({ nodeSeq: node.seq, ...image, sourceTool, sourceEventDigest }))
  }
  out.sort((a, b) => a.nodeSeq - b.nodeSeq || a.blockIndex - b.blockIndex)
  return Object.freeze(out)
}

type WindowCandidateInput = Readonly<{
  toolImages?: ToolImagePolicy
  onImageDecision?: (
    reason: 'unsupported-format' | 'restricted-source' | 'reclaimed' | 'outside-limits' | 'rendered',
  ) => void
  scanOnly?: boolean
  userImageBudget?: {
    remaining: number
    perMessage: number
  }
  surface: readonly SurfaceNode[]
  lookupToolCalls: RequestMediaToolCallLookup
  onScanTruncated?: (info: RequestMediaScanTruncation) => void
  render?: Rendition
  readArtifact: RequestMediaArtifactReader
  surfaceLimits: RequestMediaSurfaceLimits
  mediaLimits: RequestMediaLimits
  sessionKey: string
  lane: string
  signal: AbortSignal
}>

/**
 * Both encodings compete for the same bounded window. Only references have manifest entries.
 * Only pre-snapshot headers need to reconstruct inline choices using the old window.
 */
async function windowCandidates(
  input: Omit<WindowCandidateInput, 'lookupToolCalls'> & { lookupToolCalls?: RequestMediaToolCallLookup },
  replay?: { media: PreparedRequestMedia; used: CandidateBudget },
): Promise<readonly RequestMediaCandidate[]> {
  const readArtifact = input.readArtifact
  if (typeof readArtifact !== 'function') fail('ARTIFACT_BYTES_MISSING', 'artifact reader is unavailable')
  const scan = surfaceLimits(input.surfaceLimits)
  const media = requestMediaLimits(input.mediaLimits)
  const authority = snapshotReadAuthority(input.sessionKey, input.lane, input.signal)
  const found = scanNewestSegment(
    [...input.surface],
    scan,
    restrictedToolImages(input.toolImages, input.sessionKey),
    input.onImageDecision,
    input.onScanTruncated,
  )
  if (input.scanOnly) return []
  // A step that read files is kept whole, see `latestReadStep`; its other images share the window.
  const reads = found.some(({ node }) => node.event.origin === 'tool:read')
  // Parallel results are stored as they finish. For files read together, newest means called last.
  const calls = new Map(
    reads ? found.map(({ node }) => [node.seq, node.event.sourceEventSeqs?.[0] ?? node.seq]) : [],
  )
  const rank = (seq: number) => calls.get(seq) ?? seq
  const newestFirst = [...found].sort((a, b) => rank(b.node.seq) - rank(a.node.seq))
  const maxEntries = Math.min(scan.maxManifestEntries, media.maxManifestEntries)
  const used: CandidateBudget = replay?.used ?? { bytes: 0, pixels: 0, inspected: 0 }
  const admitted: { nodeSeq: number; sourceTool: string }[] = [...(replay?.media.selected ?? [])]
  const out: RequestMediaCandidate[] = []
  const others = reads ? undefined : input.toolImages?.nonRead
  let pixelsLeft = Math.min(media.maxSelectedPixels, others?.maxPixels ?? Infinity),
    bytesLeft = media.maxSelectedBytes
  for (const image of replay?.media.selected ?? []) {
    pixelsLeft -= image.width * image.height
    bytesLeft -= Buffer.byteLength(image.data, 'base64')
  }
  const imagesIn = (nodes: typeof newestFirst) =>
    replay ? 0 : nodes.reduce((total, { images }) => total + images.length, 0)
  let batch = newestFirst.slice(0, reads ? READ_IMAGE_WINDOW : REQUEST_MEDIA_NODE_WINDOW)
  // A manifest limit below the window's image count keeps the newest whole nodes that fit.
  while (batch.length > 1 && imagesIn(batch) > maxEntries) batch = batch.slice(0, -1)
  let next = batch.length
  let extensions = 0
  // A window node whose images were all reclaimed is replaced by the next older image node, for a
  // bounded number of nodes; K counts the surviving images plus the ones about to be read. An
  // extension that would not fit ends the extension: reclamation only ever shrinks the request.
  while (batch.length > 0) {
    if (out.length + imagesIn(batch) > maxEntries) {
      if (extensions > 0) break
      fail('MANIFEST_LIMIT', 'window image candidates exceed maxManifestEntries')
    }
    const allowed = input.userImageBudget
    const room = allowed
      ? Math.min(
          allowed.remaining,
          media.maxSelectedImages,
          Math.floor(media.maxSelectedBlocks / 2),
          others?.maxImages ?? Infinity,
        )
      : Infinity
    if (admitted.length >= room) break
    // Frozen artifacts have already been restored from the ledger. Never reselect or reread them.
    let references: readonly ImageReference[] = []
    if (!replay) {
      if (typeof input.lookupToolCalls !== 'function') throw new TypeError('tool/call lookup is unavailable')
      references = await windowReferences(
        batch.filter((e) => e.images.length),
        input.lookupToolCalls,
        scan,
      )
    }
    const ordered = allowed
      ? [...references, ...batch.flatMap((e) => e.inline)].sort(
          (a, b) => rank(b.nodeSeq) - rank(a.nodeSeq) || a.blockIndex - b.blockIndex,
        )
      : references
    for (const ref of ordered) {
      if (admitted.length >= room) break
      const policy = input.toolImages
      if (
        policy &&
        (used.inspected >= policy.maxInspections ||
          used.bytes >= scan.maxCandidateBytes ||
          used.pixels >= scan.maxCandidatePixels)
      )
        break
      if (allowed && admitted.filter((c) => c.nodeSeq === ref.nodeSeq).length >= allowed.perMessage) continue
      if (
        policy &&
        ref.sourceTool === 'computer_use' &&
        admitted.filter((c) => c.sourceTool === ref.sourceTool).length >=
          policy.capture.maxImagesPerModelRequest
      )
        continue
      const image = await readDecoded(
        ref,
        readArtifact,
        authority,
        media,
        scan,
        used,
        input.render,
        policy,
        true,
      ).catch((error: unknown): typeof REQUEST_MEDIA_ARTIFACT_RECLAIMED => {
        // One file that is gone must not cost the turn the others that were read with it.
        const others = reads && ordered.length > 1 && !authority.signal.aborted
        if (others && error instanceof RequestMediaSurfaceError && error.code === 'ARTIFACT_BYTES_MISSING')
          return REQUEST_MEDIA_ARTIFACT_RECLAIMED
        throw error
      })
      if (image === REQUEST_MEDIA_ARTIFACT_RECLAIMED || image === REQUEST_MEDIA_ARTIFACT_TOO_LARGE) {
        input.onImageDecision?.(image === REQUEST_MEDIA_ARTIFACT_RECLAIMED ? 'reclaimed' : 'outside-limits')
        continue
      }
      if (
        allowed &&
        (Math.min(image.width, image.height) < (media.minDimensionPerImage ?? 8) ||
          image.pixels > pixelsLeft ||
          image.bytes.length > bytesLeft)
      )
        continue
      pixelsLeft -= image.pixels
      bytesLeft -= image.bytes.length
      admitted.push(ref)
      if ('inline' in ref) {
        ref.deliver(image)
        continue
      }
      const digest = sha256Hex(image.bytes)
      if (digest !== ref.sha256) input.onImageDecision?.('rendered')
      const { declared: _declared, ...source } = ref
      out.push(
        Object.freeze({
          ...source,
          ...(digest === ref.sha256 ? {} : { deliverySha256: digest }),
          mime: image.mime,
          width: image.width,
          height: image.height,
          bytes: image.bytes,
        }),
      )
    }
    const emptied = batch.filter(
      ({ node }) => !admitted.some((candidate) => candidate.nodeSeq === node.seq),
    ).length
    const take = Math.min(emptied, RECLAIMED_EXTENSION_NODES - extensions)
    batch = newestFirst.slice(next, next + take)
    next += batch.length
    extensions += batch.length
  }
  return Object.freeze(out)
}

/** Window candidates handed out of Core carry no single-decode reuse: callers may mutate bytes. */
export async function requestMediaCandidatesFromSurface(
  input: WindowCandidateInput,
): Promise<readonly RequestMediaCandidate[]> {
  const candidates = await windowCandidates(input)
  for (const candidate of candidates) forgetVerifiedRequestMediaImage(candidate.bytes)
  return candidates
}

/** First-send composition: selection and wire authority share one immutable ledger snapshot. */
export async function prepareRequestMediaFromSurface(
  input: WindowCandidateInput &
    Readonly<{
      sessionKey: string
      mainModelInput: readonly ('text' | 'image')[]
      auxiliaryVisionAvailable: boolean
    }>,
): Promise<LedgerPreparedRequestMedia> {
  const sessionKey = input.sessionKey
  if (typeof sessionKey !== 'string' || sessionKey.length < 1)
    throw new TypeError('ledger media session key is invalid')
  if (!Array.isArray(input.mainModelInput)) throw new TypeError('mainModelInput must be an array')
  const mainModelInput = Object.freeze([...input.mainModelInput])
  if (mainModelInput.some((value) => value !== 'text' && value !== 'image'))
    throw new TypeError('mainModelInput contains an unsupported capability')
  const auxiliaryVisionAvailable = input.auxiliaryVisionAvailable
  if (typeof auxiliaryVisionAvailable !== 'boolean')
    throw new TypeError('auxiliaryVisionAvailable must be boolean')
  const limits = requestMediaLimits({
    ...input.mediaLimits,
    maxBytesPerImage: Math.max(1, input.mediaLimits.maxBytesPerImage),
  })
  const candidates =
    input.userImageBudget?.remaining === 0 || input.mediaLimits.maxBytesPerImage === 0
      ? []
      : await windowCandidates({
          ...(input.render ? { render: input.render } : {}),
          ...(input.userImageBudget ? { userImageBudget: input.userImageBudget } : {}),
          ...(input.toolImages ? { toolImages: input.toolImages } : {}),
          scanOnly: !!input.userImageBudget && !mainModelInput.includes('image') && !auxiliaryVisionAvailable,
          surface: input.surface,
          lookupToolCalls: input.lookupToolCalls,
          ...(input.onImageDecision ? { onImageDecision: input.onImageDecision } : {}),
          ...(input.onScanTruncated ? { onScanTruncated: input.onScanTruncated } : {}),
          readArtifact: input.readArtifact,
          surfaceLimits: input.surfaceLimits,
          mediaLimits: limits,
          sessionKey,
          lane: input.lane,
          signal: input.signal,
        })
  return attestLedgerPreparedRequestMedia(
    prepareRequestMedia({
      candidates,
      mainModelInput,
      auxiliaryVisionAvailable,
      limits,
    }),
    sessionKey,
  )
}

function snapshotHeader(header: RequestMediaHeader, maxEntries: number): RequestMediaHeader {
  if (!Array.isArray(header.manifest) || header.manifest.length > maxEntries)
    fail('MANIFEST_LIMIT', 'persisted manifest exceeds maxManifestEntries')
  const checked = validateRequestMedia(header)
  if (!checked.ok) fail('RESTORE_SOURCE_DRIFT', 'persisted media header is invalid')
  const media = checked.value.media
  const snapshot: RequestMediaHeader = {
    version: 1,
    route: media.route,
    selectionOrder: [...media.selectionOrder],
    manifest: media.manifest.map((entry) => ({ ...entry })),
  }
  for (const entry of snapshot.manifest) Object.freeze(entry)
  Object.freeze(snapshot.selectionOrder)
  Object.freeze(snapshot.manifest)
  return Object.freeze(snapshot)
}

function checkFrozenCounts(
  items: readonly { ref: ImageReference | LegacyCandidate }[],
  limits: RequestMediaLimits,
  policy: ToolImagePolicy | undefined,
  allowed: WindowCandidateInput['userImageBudget'],
) {
  if (policy && items.length > policy.maxInspections)
    fail('CANDIDATE_BUDGET', 'Frozen images exceed the inspection limit')
  if (
    items.length >
    Math.min(
      limits.maxSelectedImages,
      Math.floor(limits.maxSelectedBlocks / 2),
      allowed?.remaining ?? Infinity,
    )
  )
    fail('CANDIDATE_BUDGET', 'Frozen images exceed the current request limit')
  let screenshots = 0
  const counts = new Map<number, number>()
  for (const { ref } of items) {
    if (ref.sourceTool === 'computer_use') screenshots++
    if (policy && screenshots > policy.capture.maxImagesPerModelRequest)
      fail('CANDIDATE_BUDGET', 'Frozen screenshots exceed the current request limit')
    const count = (counts.get(ref.nodeSeq) ?? 0) + 1
    if (allowed && count > allowed.perMessage)
      fail('CANDIDATE_BUDGET', 'Frozen images exceed the per-message limit')
    counts.set(ref.nodeSeq, count)
  }
}

// Restore artifact identities from the ledger and inline pixels from their exact projected positions.
export async function restoreRequestMediaFromLedger(
  input: Readonly<{
    toolImages?: ToolImagePolicy
    inlineHistory?: Pick<WindowCandidateInput, 'surface' | 'userImageBudget'> & { frozen?: InlineSelection }
    header: RequestMediaHeader
    ledgerEvents: readonly Event[]
    render?: Rendition
    readArtifact: RequestMediaArtifactReader
    surfaceLimits: RequestMediaSurfaceLimits
    mediaLimits: RequestMediaLimits
    sessionKey: string
    lane: string
    signal: AbortSignal
  }>,
): Promise<LedgerPreparedRequestMedia> {
  const sessionKey = input.sessionKey
  if (typeof sessionKey !== 'string' || sessionKey.length < 1)
    throw new TypeError('ledger media session key is invalid')
  const readArtifact = input.readArtifact
  if (typeof readArtifact !== 'function') fail('ARTIFACT_BYTES_MISSING', 'artifact reader is unavailable')
  const scan = surfaceLimits(input.surfaceLimits)
  const media = requestMediaLimits({
    ...input.mediaLimits,
    maxBytesPerImage: Math.max(1, input.mediaLimits.maxBytesPerImage),
  })
  if (input.mediaLimits.maxBytesPerImage === 0 && input.header.selectionOrder.length)
    fail('RESTORE_SOURCE_DRIFT', 'Image delivery is disabled')
  const authority = snapshotReadAuthority(sessionKey, input.lane, input.signal)
  const ledger = snapshotLedger([...input.ledgerEvents], scan)
  const maxManifestEntries = Math.min(scan.maxManifestEntries, media.maxManifestEntries)
  const header = snapshotHeader(input.header, maxManifestEntries)
  const selectedNodeSeqs = new Set(
    header.selectionOrder.flatMap((index) => {
      const entry = header.manifest[index]
      return entry ? [entry.nodeSeq] : []
    }),
  )
  const ledgerNodes = [...selectedNodeSeqs].flatMap((seq): SurfaceNode[] => {
    const event = ledger.bySeq.get(seq)
    return event?.type === 'tool/result'
      ? [{ seq: event.seq, kind: 'tool_result', event, pinned: false }]
      : []
  })
  const references = snapshotReferences(ledgerNodes, { ...scan, maxManifestEntries }, ledger)
  const used: CandidateBudget = { bytes: 0, pixels: 0, inspected: 0 }
  const history = input.inlineHistory
  const selected = header.selectionOrder.map((manifestIndex) => {
    const entry = header.manifest[manifestIndex]
    if (!entry) fail('RESTORE_SOURCE_DRIFT', `persisted selection ${manifestIndex} is missing`)
    if (entry.elementMapDigest !== undefined)
      fail('RESTORE_SOURCE_DRIFT', 'element-map provenance is unavailable on immutable ledger rows')
    const matches = references.filter(
      (ref) => ref.nodeSeq === entry.nodeSeq && ref.artifactUri === entry.artifactUri,
    )
    if (matches.length !== 1)
      fail('RESTORE_SOURCE_DRIFT', `persisted selection ${manifestIndex} has no unique ledger image`)
    return { ref: matches[0] as ImageReference, manifestIndex, entry, digest: deliveryDigest(entry) }
  })
  if (history?.frozen?.length && (!input.mediaLimits.maxBytesPerImage || header.route === 'auxiliary-vision'))
    fail('RESTORE_SOURCE_DRIFT', 'Frozen inline images require native image delivery')
  const inline = history?.frozen ? frozenInlineImages(history.surface, history.frozen) : []
  const items = [...selected, ...inline]
  checkFrozenCounts(items, media, input.toolImages, history?.userImageBudget)
  const sources = []
  let bytesLeft = media.maxSelectedBytes
  let pixelsLeft = media.maxSelectedPixels
  for (const item of items) {
    const { ref, entry } = item
    const image = await readDecoded(
      ref,
      readArtifact,
      authority,
      media,
      scan,
      used,
      input.render,
      input.toolImages,
    )
    if (image === REQUEST_MEDIA_ARTIFACT_TOO_LARGE)
      fail('CANDIDATE_BUDGET', 'Frozen image exceeds the original budget')
    if (image === REQUEST_MEDIA_ARTIFACT_RECLAIMED)
      fail('ARTIFACT_RECLAIMED', 'Frozen image was reclaimed by retention')
    if (sha256Hex(image.bytes) !== item.digest) fail('RESTORE_SOURCE_DRIFT', 'Rendition digest changed')
    if (image.mime !== entry.mime || image.width !== entry.width || image.height !== entry.height)
      fail('RESTORE_SOURCE_DRIFT', 'Frozen image metadata changed')
    bytesLeft -= image.bytes.length
    pixelsLeft -= image.pixels
    if (inline.length && (bytesLeft < 0 || pixelsLeft < 0))
      fail('CANDIDATE_BUDGET', 'Frozen tool images exceed the aggregate delivery limit')
    if (!('manifestIndex' in item)) {
      item.ref.deliver(image)
      continue
    }
    sources.push({
      manifestIndex: item.manifestIndex,
      blockIndex: ref.blockIndex,
      bytes: image.bytes,
      sourceTool: ref.sourceTool,
      sourceEventDigest: item.ref.sourceEventDigest,
    })
  }
  const restored = restoreRequestMedia({ header, sources, limits: media })
  // Only old ledgers lack a frozen inline selection. The caller also checks their full hash.
  if (history && history.frozen === undefined && input.mediaLimits.maxBytesPerImage > 0)
    await windowCandidates({ ...input, ...history }, { media: restored, used })
  return attestLedgerPreparedRequestMedia(restored, sessionKey)
}
