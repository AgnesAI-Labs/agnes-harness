import type { ArtifactRef, ChannelCapabilities, ChannelManifest } from '@agnes/protocol'
import type { Block, ChannelMessage, FileBlock } from './adapter.js'

/** Hard runtime upper bound when a channel declares its attachment limit. */
export const MAX_CHANNEL_ATTACHMENT_BYTES = 30_000_000
const DEFAULT_CHANNEL_ATTACHMENT_BYTES = 20 * 1024 * 1024

const SHA256_RE = /^[0-9a-f]{64}$/
const MIME_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,127}$/
const MIME_WILDCARD_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/\*$/

function stripUnsafeNameChars(raw: string): string {
  let out = ''
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0
    if (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      (code >= 0x200b && code <= 0x200f) ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2060 && code <= 0x2069) ||
      code === 0xfeff
    ) {
      continue
    }
    out += ch
  }
  return out
}

export type AttachmentLimits = Pick<
  ChannelManifest['limits'],
  'maxAttachmentBytes' | 'allowedAttachmentMimes'
>

export type ReadChannelArtifactResult = {
  name: string
  mime: string
  bytes: Uint8Array
}

export type ReadChannelArtifact = (
  sessionId: string,
  sha256: string,
  opts: { maxBytes: number; signal: AbortSignal; deliverable?: { name: string; artifact: ArtifactRef } },
) => Promise<ReadChannelArtifactResult | null>

export type PendingChannelArtifact = Readonly<{
  sha256: string
  size?: number
  mime: string
  name: string
  deliverable?: true
}>

type Log = {
  warn(message: string, meta?: Record<string, unknown>): void
}

const pendingArtifacts = new WeakMap<FileBlock, PendingChannelArtifact>()

/** Associates internal artifact identity with a projected FileBlock without adding properties to it. */
export function attachPendingArtifact(block: FileBlock, artifact: PendingChannelArtifact): FileBlock {
  pendingArtifacts.set(block, Object.freeze({ ...artifact }))
  return block
}

export function pendingArtifactOf(block: FileBlock): PendingChannelArtifact | undefined {
  return pendingArtifacts.get(block)
}

export function effectiveMaxAttachmentBytes(manifestMax?: number): number {
  if (manifestMax === undefined) return DEFAULT_CHANNEL_ATTACHMENT_BYTES
  if (typeof manifestMax !== 'number' || !Number.isFinite(manifestMax) || manifestMax < 1) return 0
  return Math.min(Math.floor(manifestMax), MAX_CHANNEL_ATTACHMENT_BYTES)
}

export function normalizeAttachmentMime(raw: string): string | null {
  if (typeof raw !== 'string') return null
  const base = raw.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  return MIME_RE.test(base) ? base : null
}

export function isAllowedAttachmentMime(mime: string, allowed?: readonly string[]): boolean {
  const normalized = normalizeAttachmentMime(mime)
  if (!normalized) return false
  if (!allowed || allowed.length === 0) return true
  const slash = normalized.indexOf('/')
  const type = normalized.slice(0, slash)
  for (const rawPattern of allowed) {
    if (typeof rawPattern !== 'string') continue
    const pattern = rawPattern.trim().toLowerCase()
    if (pattern === normalized) return true
    if (MIME_WILDCARD_RE.test(pattern) && pattern === `${type}/*`) return true
  }
  return false
}

export function sanitizeAttachmentName(raw: string): string {
  const stripped = typeof raw === 'string' ? stripUnsafeNameChars(raw).trim() : ''
  const segments = stripped.split(/[/\\]+/).filter((segment) => segment.length > 0)
  const last = (segments.at(-1) ?? '').replace(/^[A-Za-z]:/, '').trim()
  if (!last || last === '.' || last === '..') return 'attachment'
  return last.slice(0, 256)
}

export function attachmentFallbackText(name: string): string {
  return `${sanitizeAttachmentName(name)} (请在 AGH 中查看)`
}

function safeWarn(log: Log, message: string, meta?: Record<string, unknown>): void {
  try {
    log.warn(message, meta)
  } catch {
    // Diagnostics must never fail outbound delivery.
  }
}

async function hydrateFileBlock(input: {
  sessionId: string
  block: FileBlock
  pending: PendingChannelArtifact
  caps: ChannelCapabilities
  limits: AttachmentLimits
  readArtifact?: ReadChannelArtifact
  signal: AbortSignal
  log: Log
}): Promise<{ block: Block; degraded: boolean }> {
  const { sessionId, block, pending, caps, limits, readArtifact, signal, log } = input
  const fallbackName = sanitizeAttachmentName(pending.name || block.name)
  const fallback = (): { block: Block; degraded: boolean } => ({
    block: { kind: 'text', markdown: attachmentFallbackText(fallbackName) },
    degraded: true,
  })
  if (!caps.attachment) return { block, degraded: false }
  if (!readArtifact) {
    if (
      block.url !== undefined &&
      (!limits.allowedAttachmentMimes?.length ||
        isAllowedAttachmentMime(block.mime, limits.allowedAttachmentMimes))
    ) {
      return {
        block: {
          kind: 'file',
          name: fallbackName,
          mime: normalizeAttachmentMime(block.mime) ?? block.mime,
          url: block.url,
        },
        degraded: false,
      }
    }
    return fallback()
  }
  const maxBytes = effectiveMaxAttachmentBytes(limits.maxAttachmentBytes)
  if (
    maxBytes < 1 ||
    !SHA256_RE.test(pending.sha256) ||
    (pending.size !== undefined &&
      (!Number.isSafeInteger(pending.size) || pending.size < 0 || pending.size > maxBytes)) ||
    !isAllowedAttachmentMime(pending.mime, limits.allowedAttachmentMimes)
  ) {
    return fallback()
  }
  let loaded: ReadChannelArtifactResult | null = null
  try {
    loaded = await readArtifact(sessionId, pending.sha256, {
      maxBytes,
      signal,
      ...(pending.deliverable && pending.size !== undefined
        ? {
            deliverable: {
              name: pending.name,
              artifact: { sha256: pending.sha256, size: pending.size, mime: pending.mime },
            },
          }
        : {}),
    })
  } catch {
    safeWarn(log, 'channel outbound artifact read failed', { sessionId })
    loaded = null
  }
  if (signal.aborted) return fallback()
  if (!loaded || !(loaded.bytes instanceof Uint8Array) || loaded.bytes.byteLength > maxBytes) {
    return fallback()
  }
  const mime = typeof loaded.mime === 'string' ? normalizeAttachmentMime(loaded.mime) : null
  if (!mime || !isAllowedAttachmentMime(mime, limits.allowedAttachmentMimes)) {
    return fallback()
  }
  const cleanName = sanitizeAttachmentName(
    typeof loaded.name === 'string' && loaded.name.trim().length > 0 ? loaded.name : fallbackName,
  )
  return {
    block: {
      kind: 'file',
      name: cleanName,
      mime,
      bytes: new Uint8Array(loaded.bytes),
    },
    degraded: false,
  }
}

export async function hydrateOutboundMessage(input: {
  sessionId: string
  message: ChannelMessage
  caps: ChannelCapabilities
  limits: AttachmentLimits
  readArtifact?: ReadChannelArtifact
  signal: AbortSignal
  log: Log
}): Promise<{ message: ChannelMessage; degradedAttachment: boolean }> {
  const hasPending = input.message.blocks.some(
    (block) => block.kind === 'file' && pendingArtifactOf(block) !== undefined,
  )
  if (!hasPending) return { message: input.message, degradedAttachment: false }
  const blocks: Block[] = []
  let degradedAttachment = false
  for (const block of input.message.blocks) {
    if (block.kind !== 'file') {
      blocks.push(block)
      continue
    }
    const pending = pendingArtifactOf(block)
    if (!pending) {
      blocks.push(block)
      continue
    }
    const result = await hydrateFileBlock({
      sessionId: input.sessionId,
      block,
      pending,
      caps: input.caps,
      limits: input.limits,
      ...(input.readArtifact ? { readArtifact: input.readArtifact } : {}),
      signal: input.signal,
      log: input.log,
    })
    if (result.degraded) degradedAttachment = true
    blocks.push(result.block)
  }
  return { message: { ...input.message, blocks }, degradedAttachment }
}
