import type { EventInput } from '@agnes/core-common/types'
import type { PreparedRequestMedia } from '../../orchestrator/request-media.js'
import { SUMMARY_BRIDGE_TEXT } from '../../request/close-tool-results.js'
import { frameLabel } from '../../request/inline-images.js'
import { legacyImageLabel } from '../../request/legacy-image-surface.js'
import type { LedgerRequest } from '../../request/mint.js'
import { FILE_REFERENCE_NOTICE } from '../../request/render-history.js'
import type { SessionImpl } from '../../step/session.js'

const TYPE = 'x/core/request-text'
/** What a tool result says about an image it names and this request does not carry. */
const IMAGE_NOTE = /\[image omitted: [^\]\n]*\]$|\[no image artifact:[^\]\n]*\]|\[tool image omitted\]/g
/** What stands in a user message for an image or file its sender attached. */
const ATTACHMENT_LABEL =
  /^\[(?:image (?:session-image:\/\/\d+\/\d+;|original saved )|attachment session-file:\/\/\d+\/\d+;)[^\n]*\](?=\n|$)/

function requestTexts(
  request: LedgerRequest,
  media: PreparedRequestMedia | undefined,
  frames: number,
): string[] {
  const texts = new Set((media?.selected ?? []).map((image) => image.untrustedLabel))
  const written = request.messages.length - (request.requestOnlyMessages ?? 0)
  for (const [index, message] of request.messages.entries()) {
    const [first, ...rest] = message.content
    if (message.role === 'tool' && first?.type === 'tool_result') {
      for (const [note] of first.text.matchAll(IMAGE_NOTE)) texts.add(note)
      if (first.text.includes(FILE_REFERENCE_NOTICE)) texts.add(FILE_REFERENCE_NOTICE)
      if (rest.some((block) => block.type === 'image')) texts.add(legacyImageLabel)
    } else if (index >= written)
      for (const block of message.content) if (block.type === 'text') texts.add(block.text)
    if (index < written && message.role === 'user')
      for (const block of message.content) {
        const label = block.type === 'text' && ATTACHMENT_LABEL.exec(block.text)
        if (label) texts.add(label[0])
      }
    if (message.seq === 0 && first?.type === 'text' && first.text === SUMMARY_BRIDGE_TEXT)
      texts.add(first.text)
  }
  if (frames > 0) texts.add(frameLabel)
  return [...texts]
}

/**
 * Some of what a request tells the model is made with the request and is part of no message in the
 * ledger: the line beside each image, the label of an attached file, a note only this request
 * carries. This row states those texts word for word. It is written with the first request that
 * carries them and again only when they change, so a long run of requests with the same images adds
 * one row.
 */
export async function requestTextRows(
  s: SessionImpl,
  request: LedgerRequest,
  media: PreparedRequestMedia | undefined,
  frames: number,
): Promise<EventInput[]> {
  const texts = requestTexts(request, media, frames)
  const [last] = await s.d.log.scan({ type: TYPE, lane: s.lane, order: 'desc', limit: 1 })
  const before = (last?.data as { texts: string[] } | undefined)?.texts ?? []
  if (JSON.stringify(before) === JSON.stringify(texts)) return []
  return [s.ev(TYPE, { texts }, { ignorable: true })]
}
