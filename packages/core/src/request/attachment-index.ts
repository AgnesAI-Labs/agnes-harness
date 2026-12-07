import { scanPages } from '@agnes/core-ledger/log/scan-pages'
import {
  type ArtifactRef,
  AttachmentError,
  type ContentBlock,
  storedAttachment,
  uploadedAttachment,
} from '@agnes/protocol'
import { validateStoredAttachment } from '@agnes/protocol-validation'
import type { SessionImpl } from '../step/session.js'

export const attachmentIdentity = (ref: ArtifactRef) => JSON.stringify([ref.sha256, ref.size, ref.mime])
type FileEntry = Readonly<{ seq: number; index: number; name: string; mimeType: string }>
type TurnRange = { start: number; end: number; parent?: number }
type Snapshot = Readonly<{
  turns: ReadonlyMap<number, TurnRange>
  openTurn?: number
  pendingInput?: number
  through: number
  omittedThrough: number
  refs: ReadonlyMap<string, ArtifactRef>
  files: readonly FileEntry[]
  images: readonly Readonly<{ seq: number; index: number; identity?: string }>[]
}>
const indexes = new WeakMap<SessionImpl, { snapshot?: Snapshot; tail: Promise<unknown> }>()

/** Rebuildable projection of the verified owning log. Never persisted or accepted from a client.
 * Session identity includes the immutable fork prefix and lane; only appended ranges are scanned.
 * Publication swaps a complete snapshot, so aborted/corrupt scans cannot advance its watermark.
 */
export async function attachmentIndex(session: SessionImpl, maxEntries = 100_000): Promise<Snapshot> {
  let state = indexes.get(session)
  if (!state) {
    state = { tail: Promise.resolve() }
    indexes.set(session, state)
  }
  const current = state
  const end = session.lastSeq
  const work = current.tail
    .catch(() => undefined)
    .then(async () => {
      const previous = current.snapshot
      if (previous?.through === end) return previous
      const base = previous && previous.through < end ? previous : undefined
      let omittedThrough = base?.omittedThrough ?? 0
      const refs = new Map(base?.refs)
      const files = [...(base?.files ?? [])]
      const turns = new Map(base?.turns)
      let openTurn = base?.openTurn
      let pendingInput = base?.pendingInput
      const images = [...(base?.images ?? [])]
      for await (const page of scanPages(
        (query) => session.d.log.scan(query),
        {
          lane: session.lane,
          fromSeq: (base?.through ?? 0) + 1,
          toSeq: end,
        },
        100,
      )) {
        for (const row of page) {
          if (row.type === 'turn/start') {
            const { turn, continues } = row.data as { turn: number; continues?: { turn: number } }
            openTurn = turn
            turns.set(
              turn,
              Object.freeze({
                start: pendingInput ?? row.seq,
                end: Infinity,
                ...(continues ? { parent: continues.turn } : {}),
              }),
            )
          }
          if (row.type === 'turn/end' && openTurn !== undefined) {
            const range = turns.get(openTurn)
            if (
              range &&
              ((images.at(-1)?.seq ?? 0) >= range.start ||
                (range.parent !== undefined && turns.has(range.parent)))
            )
              turns.set(openTurn, Object.freeze({ ...range, end: row.seq }))
            else turns.delete(openTurn)
            openTurn = undefined
          }
          if (row.type === 'user/message') pendingInput ??= row.seq
          else if (row.type !== 'x/core/input-delivered-by') pendingInput = undefined
          if (row.type === 'request/header') {
            const cut = (row.data as { attachmentImagesOmittedThrough?: number })
              .attachmentImagesOmittedThrough
            if (cut !== undefined) {
              if (!Number.isSafeInteger(cut) || cut < 0 || cut >= row.seq) throw new Error('ATTACHMENT_DATA')
              omittedThrough = Math.max(omittedThrough, cut)
            }
          }
          if (row.type !== 'user/message') continue
          const blocks = (row.data as { content?: ContentBlock[] }).content ?? []
          let index = 0,
            imageIndex = 0
          for (const block of blocks) {
            if (block.type === 'image' || (storedAttachment(block) && block.attachment.image))
              images.push(
                Object.freeze({
                  seq: row.seq,
                  index: ++imageIndex,
                  ...(storedAttachment(block)
                    ? { identity: attachmentIdentity(block.attachment.artifact) }
                    : {}),
                }),
              )
            if (storedAttachment(block)) {
              validateStoredAttachment(block)
              for (const ref of [block.attachment.artifact, block.attachment.thumbnail])
                if (ref) refs.set(attachmentIdentity(ref), Object.freeze({ ...ref }))
            }
            if (
              block.type === 'file' ||
              (storedAttachment(block) && !block.attachment.image) ||
              (block.type === 'resource_link' &&
                uploadedAttachment(block.uri) &&
                block.name &&
                block.mimeType)
            ) {
              index++
              files.push(
                Object.freeze({
                  seq: row.seq,
                  index,
                  name: block.name ?? 'attachment',
                  mimeType: block.mimeType ?? 'application/octet-stream',
                }),
              )
            }
            if (refs.size > maxEntries || files.length > maxEntries || images.length > maxEntries)
              throw new AttachmentError('ATTACHMENT_QUOTA')
          }
        }
        if (turns.size > maxEntries) throw new AttachmentError('ATTACHMENT_QUOTA')
      }
      // Bounded metadata, no original bytes or message text. Refuse rather than silently authorize
      // from an incomplete cache; normal per-session original quotas bound much larger byte sets.

      const snapshot: Snapshot = {
        turns,
        ...(openTurn === undefined ? {} : { openTurn }),
        ...(pendingInput === undefined ? {} : { pendingInput }),
        through: end,
        omittedThrough,
        refs,
        files: Object.freeze(files),
        images: Object.freeze(images),
      }
      current.snapshot = snapshot
      return snapshot
    })
  current.tail = work
  const snapshot = await work
  return { ...snapshot, refs: new Map(snapshot.refs), turns: new Map(snapshot.turns) }
}
