import { createHash } from 'node:crypto'
import {
  type ArtifactRef,
  isSessionDeliverableTool,
  parseSessionDeliverableFiles,
  type SessionDeliverableSource,
} from '@agnes/protocol'
import type { Session } from '@agnes/sdk'
import type { FileBlock } from '../adapter.js'
import {
  MAX_CHANNEL_ATTACHMENT_BYTES,
  type ReadChannelArtifact,
  sanitizeAttachmentName,
} from '../artifact-delivery.js'

const MAX_FILES = 16
const MAX_BATCH_BYTES = 120_000_000

type SelectedFile = { name: string; ref: ArtifactRef }
type DeliverablesReader = Pick<Session, 'id' | 'deliverables' | 'readToolDetail'>
type DeliveryResult = { state: 'ready'; files: FileBlock[] } | { state: 'refused'; message: string }

const refuse = (message: string): DeliveryResult => ({ state: 'refused', message })
const unavailable = () => refuse('暂时无法读取已登记的 AGH 产物，请稍后重试。')
const sameRef = (a: ArtifactRef, b: ArtifactRef) =>
  a.sha256 === b.sha256 && a.size === b.size && a.mime === b.mime

function fullFileName(name: string): boolean {
  return name.length > 0 && name === sanitizeAttachmentName(name)
}

async function collectMatches(session: DeliverablesReader, names: readonly string[], signal: AbortSignal) {
  const requested = new Set(names)
  const candidates = new Map<number, { source: SessionDeliverableSource; files: SelectedFile[] }>()
  let afterSeq = 0
  for (;;) {
    signal.throwIfAborted()
    const page = await session.deliverables({ afterSeq })
    if (page.sessionId !== session.id || page.upto < afterSeq) throw new Error('Invalid deliverables page')
    for (const source of page.items) {
      const parsed = parseSessionDeliverableFiles(source.structured)
      const laneId = (source.structured as { laneId?: unknown } | null)?.laneId
      // The bound root's ledger scan already scopes legacy records without lane metadata to main.
      const files =
        parsed && (laneId === undefined || laneId === 'main')
          ? parsed.files.filter(({ name }) => fullFileName(name) && requested.has(name.normalize('NFC')))
          : []
      // A later result for the same call can replace or remove an earlier file name.
      if (files.length) candidates.set(source.callSeq, { source, files })
      else candidates.delete(source.callSeq)
    }
    if (page.nextAfterSeq === undefined) break
    if (page.nextAfterSeq <= afterSeq || page.nextAfterSeq !== page.upto)
      throw new Error('Invalid deliverables cursor')
    afterSeq = page.nextAfterSeq
  }

  const matches = new Map<string, { file: SelectedFile; ambiguous: boolean }>()
  for (const { source, files } of candidates.values()) {
    signal.throwIfAborted()
    const { call, result } = await session.readToolDetail(source.callSeq, source.resultSeq, { signal })
    if (
      call.toolUseId !== source.toolUseId ||
      !isSessionDeliverableTool(call.name) ||
      result?.isError !== false
    )
      continue
    for (const file of files) {
      // Generated files are already proven against the generating call's durable registration.
      // A present result's structured display metadata alone does not authorize a file.
      if (call.name === 'present' && !result.artifactRefs?.some((ref) => sameRef(ref, file.ref))) continue
      const name = file.name.normalize('NFC')
      const found = matches.get(name)
      if (!found) matches.set(name, { file, ambiguous: false })
      else if (!sameRef(found.file.ref, file.ref)) found.ambiguous = true
    }
  }
  return matches
}

/** Selects files in the authenticated bound root session after the caller verifies owner and audience. */
export async function readGroupArtifactDelivery(
  commandArguments: string,
  deps: {
    session: Pick<Session, 'id'> & Partial<Pick<Session, 'deliverables' | 'readToolDetail'>>
    readArtifact: ReadChannelArtifact
    signal: AbortSignal
  },
): Promise<DeliveryResult> {
  const names = [
    ...new Set(
      commandArguments
        .split(/\r?\n/u)
        .map((name) => name.trim().normalize('NFC'))
        .filter(Boolean),
    ),
  ]
  if (!names.length || names.length > MAX_FILES || !names.every(fullFileName))
    return refuse('请用 /deliver 指定 1 至 16 个完整文件名，每行一个。')

  const { session, readArtifact, signal } = deps
  if (!session.deliverables || !session.readToolDetail) return unavailable()
  try {
    const matches = await collectMatches(
      {
        id: session.id,
        deliverables: session.deliverables.bind(session),
        readToolDetail: session.readToolDetail.bind(session),
      },
      names,
      signal,
    )
    signal.throwIfAborted()
    const selected: SelectedFile[] = []
    let totalBytes = 0
    for (const [index, name] of names.entries()) {
      const candidate = matches.get(name)
      if (!candidate) return refuse(`找不到第 ${index + 1} 个已登记的 AGH 文件，请核对完整文件名。`)
      if (candidate.ambiguous) return refuse(`第 ${index + 1} 个文件有同名产物，请在 AGH 中改用唯一名称。`)
      const { file } = candidate
      if (file.ref.size < 1 || file.ref.size > MAX_CHANNEL_ATTACHMENT_BYTES)
        return refuse(`第 ${index + 1} 个文件超出飞书的单文件限制。`)
      totalBytes += file.ref.size
      if (totalBytes > MAX_BATCH_BYTES) return refuse('文件合计超过 120 MB，请分批发送。')
      selected.push(file)
    }

    const files: FileBlock[] = []
    for (const { name, ref } of selected) {
      signal.throwIfAborted()
      const file = await readArtifact(session.id, ref.sha256, {
        maxBytes: ref.size,
        signal,
        deliverable: { name, artifact: ref },
      })
      signal.throwIfAborted()
      if (
        !file ||
        file.name !== name ||
        file.mime !== ref.mime ||
        file.bytes.byteLength !== ref.size ||
        createHash('sha256').update(file.bytes).digest('hex') !== ref.sha256
      )
        return unavailable()
      files.push({ kind: 'file', name, mime: ref.mime, bytes: file.bytes })
    }
    return { state: 'ready', files }
  } catch {
    signal.throwIfAborted()
    return unavailable()
  }
}
