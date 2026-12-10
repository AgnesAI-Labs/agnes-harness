import type { ToolContext } from '@agnes/extension-api'
import {
  AttachmentError,
  type ContentBlock,
  IncrementalSha256,
  sha256Hex,
  storedAttachment,
  uploadedAttachment,
} from '@agnes/protocol'
import { decodeAttachmentData, USER_MESSAGE_ATTACHMENT_LIMITS } from '@agnes/protocol-validation'
import type { SessionImpl } from '../step/session.js'
import { attachmentIndex } from './attachment-index.js'
import { attachmentOperation } from './attachment-operation.js'

type UserFile = Extract<ContentBlock, { type: 'file' | 'resource_link' }> & { name: string; mimeType: string }
const filesOf = (data: unknown): UserFile[] =>
  ((data as { content?: ContentBlock[] })?.content ?? []).filter(
    (block): block is UserFile =>
      block.type === 'file' ||
      (storedAttachment(block) && !block.attachment.image) ||
      (block.type === 'resource_link' &&
        !!uploadedAttachment(block.uri) &&
        typeof block.name === 'string' &&
        typeof block.mimeType === 'string'),
  )

/** Immutable log lookup, bounded to the active lane and the sequence visible at call start. */
export const readSessionAttachment = async (
  session: SessionImpl,
  input: { path: string; offset?: number; limit?: number; maxBytes?: number },
  signal: AbortSignal,
): ReturnType<NonNullable<ToolContext['session']['readAttachment']>> => {
  const checkAbort = () => {
    if (signal.aborted) throw new Error('Attachment read cancelled.')
  }
  checkAbort()
  if (input.path === 'session-file://list') {
    const offset = input.offset ?? 1
    const limit = Math.min(input.limit ?? 20, 100)
    const maxBytes = Math.max(2048, Math.min(input.maxBytes ?? 16384, 32768))
    if (
      !Number.isSafeInteger(offset) ||
      offset < 1 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      !Number.isSafeInteger(maxBytes)
    )
      throw new Error('Invalid attachment list offset or limit.')
    const lines: string[] = []
    let used = 200
    let ordinal = offset - 1
    const indexed = await attachmentOperation(attachmentIndex(session), signal)
    for (const file of indexed.files.slice(offset - 1, offset + limit)) {
      checkAbort()
      ordinal++
      const line = `${ordinal}. session-file://${file.seq}/${file.index} ${JSON.stringify(file.name)} (${file.mimeType})`
      const cost = new TextEncoder().encode(line).byteLength + 1
      if (lines.length === limit || used + cost > maxBytes) {
        lines.push(`[read session-file://list with offset=${ordinal} to continue]`)
        break
      }
      lines.push(line)
      used += cost
    }
    return {
      name: 'Attachments',
      mimeType: 'text/plain',
      bytes: new TextEncoder().encode(lines.join('\n') || 'No attachments at this offset.'),
    }
  }
  const original = await lookupOriginal(session, input.path, signal)
  checkAbort()
  if (!original) return undefined
  const { file, seq } = original
  const maxBytes = input.maxBytes ?? USER_MESSAGE_ATTACHMENT_LIMITS.maxAggregateBytes
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new AttachmentError('ATTACHMENT_DATA')
  if (storedAttachment(file)) {
    if (file.attachment.artifact.size > maxBytes) throw new AttachmentError('ATTACHMENT_TOO_LARGE')
    let bytes: Uint8Array
    try {
      bytes = await attachmentOperation(session.d.runtime.artifactGet(file.attachment.artifact), signal)
    } catch (error) {
      checkAbort()
      throw error instanceof AttachmentError ? error : new AttachmentError('ATTACHMENT_UNAVAILABLE')
    }
    checkAbort()
    if (
      bytes.length !== file.attachment.artifact.size ||
      new IncrementalSha256().update(bytes).digest() !== file.attachment.artifact.sha256
    )
      throw new AttachmentError('ATTACHMENT_HASH_MISMATCH')
    return { name: file.name, mimeType: file.mimeType, bytes }
  }
  if (file.type === 'resource_link') {
    const ref = uploadedAttachment(file.uri)
    const port = session.d.workspaceInvocation
    if (!ref || !port || !uploadOwner(session, seq, ref.session))
      throw new Error('Uploaded attachment workspace is unavailable.')
    const invoke = async (view: Parameters<Parameters<typeof port.run>[0]>[0]) => {
      checkAbort()
      // Existing document parsers are bounded. Large originals remain available to workspace
      // tools, which can read ranges without allocating the entire upload.
      if (ref.size > USER_MESSAGE_ATTACHMENT_LIMITS.maxAggregateBytes && input.maxBytes === undefined)
        throw new Error(
          `Attachment exceeds the document reader byte limit. Read ranges from ${ref.path} with workspace tools.`,
        )
      const requested = input.maxBytes ?? USER_MESSAGE_ATTACHMENT_LIMITS.maxAggregateBytes
      if (!Number.isSafeInteger(requested) || requested < 0) throw new Error('Invalid attachment byte limit.')
      if (ref.size > requested || ref.size > USER_MESSAGE_ATTACHMENT_LIMITS.maxAggregateBytes)
        throw new AttachmentError('ATTACHMENT_TOO_LARGE')
      const limit = ref.size + 1
      // Host maps FsOps reads to the adapter's byte mode; offset is zero-based here.
      const bytes = await view.fs().read(ref.path, { offset: 0, limit })
      checkAbort()
      if (bytes.length !== ref.size || new IncrementalSha256().update(bytes).digest() !== ref.sha256)
        throw new AttachmentError('ATTACHMENT_HASH_MISMATCH')
      return { name: file.name ?? 'attachment', mimeType: file.mimeType ?? 'application/octet-stream', bytes }
    }
    return session.d.workspacePublication
      ? session.d.workspacePublication.workspace(() => ({ port, handler: invoke }))
      : port.run(invoke)
  }
  if (file.type !== 'file' && file.type !== 'image') return undefined
  return {
    name: file.type === 'file' ? file.name : 'image',
    mimeType: file.mimeType,
    bytes: decodeAttachmentData(
      file.type === 'image' || file.type === 'file' ? file.data : '',
      maxBytes || 1,
    ),
  }
}

async function lookupOriginal(session: SessionImpl, path: string, signal: AbortSignal) {
  const match = /^session-(file|image):\/\/([1-9][0-9]*)\/([1-9][0-9]*)$/u.exec(path)
  const seq = Number(match?.[2])
  const index = Number(match?.[3])
  if (!match || !Number.isSafeInteger(seq) || seq > session.lastSeq || !Number.isSafeInteger(index))
    return undefined
  const rows = await attachmentOperation(
    session.d.log.scan({
      fromSeq: seq,
      toSeq: seq,
      type: 'user/message',
      lane: session.lane,
      limit: 1,
    }),
    signal,
  )
  signal.throwIfAborted()
  const content = (rows[0]?.data as { content?: ContentBlock[] } | undefined)?.content ?? []
  const file = (
    match[1] === 'image'
      ? content.filter(
          (block) => block.type === 'image' || (storedAttachment(block) && block.attachment.image),
        )
      : filesOf(rows[0]?.data)
  )[index - 1]
  return file ? { file, seq } : undefined
}

/** Inspect only the named immutable row and the backing provider's metadata before semantic review. */
export async function admitOriginal(
  session: SessionImpl,
  path: string,
  copying: boolean,
  signal: AbortSignal,
) {
  signal.throwIfAborted()
  if (path.endsWith('://list')) return !copying
  if (path.length > 4096) return false
  const images = path.startsWith('session-image://')
  const paths = images
    ? path
        .slice('session-image://'.length)
        .split(',')
        .map((id) => 'session-image://' + id)
    : [path]
  if (paths.length > (copying ? 1 : 100) || new Set(paths).size !== paths.length) return false
  for (const locator of paths) {
    const original = await lookupOriginal(session, locator, signal)
    if (!original) return false
    const { file, seq } = original
    if (storedAttachment(file)) {
      if (
        file.attachment.artifact.size > USER_MESSAGE_ATTACHMENT_LIMITS.maxAggregateBytes ||
        !(await session.d.runtime.artifactAvailable(file.attachment.artifact))
      )
        return false
    } else if (file.type === 'resource_link') {
      const ref = uploadedAttachment(file.uri)
      if (
        !ref ||
        !uploadOwner(session, seq, ref.session) ||
        ref.size > USER_MESSAGE_ATTACHMENT_LIMITS.maxAggregateBytes
      )
        return false
      const stat = await session.d.workspaceInvocation?.run((view) => view.fs().stat(ref.path))
      if (stat?.kind !== 'file' || stat.size !== ref.size) return false
    }
    signal.throwIfAborted()
  }
  return true
}
function uploadOwner(session: SessionImpl, seq: number, owner: string) {
  return (
    owner === sha256Hex(session.key) ||
    !!(
      session.d.log.parent &&
      seq <= session.d.log.parent.boundarySeq &&
      owner === sha256Hex(session.d.log.parent.key)
    )
  )
}
