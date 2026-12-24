import type { EventInput, Seq } from '@agnes/core-common/types'
import { scanAll } from '@agnes/core-ledger/log/scan-pages'
import type { PreparedRequestMedia } from '../../orchestrator/request-media.js'
import type { SessionImpl } from '../../step/session.js'

const TYPE = 'x/core/tool-image-label'
const ARTIFACT = 'artifact://'

/**
 * Rows stating the line a request puts beside each tool image it carries, word for word. The line is
 * made with the request and is not part of the tool result's row. One row per image, written with the
 * first request that carries it; which later requests still do is in their headers' media.
 */
export async function toolImageLabelRows(
  s: SessionImpl,
  media: PreparedRequestMedia | undefined,
): Promise<EventInput[]> {
  const images = media?.header.route === 'native-image' ? media.selected : []
  if (images.length === 0) return []
  const fromSeq = Math.min(...images.map((image) => image.nodeSeq)) as Seq
  const rows = await scanAll((q) => s.d.log.scan(q), { type: TYPE, lane: s.lane, fromSeq, toSeq: s.lastSeq })
  const written = new Set(rows.map((row) => (row.data as { text?: unknown }).text))
  return images
    .filter((image) => {
      if (written.has(image.untrustedLabel)) return false
      written.add(image.untrustedLabel)
      return true
    })
    .map((image) => {
      const sha256 = image.artifactUri.slice(ARTIFACT.length)
      const data = { toolResultSeq: image.nodeSeq, sha256, text: image.untrustedLabel }
      return s.ev(TYPE, data, { ignorable: true })
    })
}
