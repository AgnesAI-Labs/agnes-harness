import type { EventEnvelope } from '@agnes/protocol'
import { expect, it } from 'vitest'
import { projectionRoots } from '../src/supervisor/artifact-projection-roots.js'
import { artifactHistoryReader } from '../src/supervisor/session-reads.js'
import { baselineCapture } from './baseline-capture-fixture.js'

it('compacts 2049 settled captures selected by later requests with verification and lane authority', async () => {
  const rows: EventEnvelope[] = []
  const identities = []
  for (let i = 0; i < 2049; i++) {
    const offset = rows.length
    const sha256 = i.toString(16).padStart(64, '0')
    const ref = { sha256, mime: 'image/png', size: 32 }
    identities.push({ ...ref, localCapture: true })
    const capture = await baselineCapture(ref, true)
    for (const row of capture) {
      row.seq += offset
      if (row.sourceEventSeqs) row.sourceEventSeqs = row.sourceEventSeqs.map((n) => n + offset)
      if (row.type === 'effect/intent') (row.data as { argsSeq: number }).argsSeq += offset
      rows.push(row)
    }
    rows.push({
      ...capture[4]!,
      seq: rows.length + 1,
      type: 'request/header',
      data: {
        derived_hash: sha256,
        prompt_prefix_hash: sha256,
        tool_schema_hash: sha256,
        parser_version: '1',
        contract_id: null,
        model: 'm',
        envelopeNonce: 'd'.repeat(32),
        media: {
          version: 1,
          selectionOrder: [0],
          route: 'native-image',
          manifest: [
            {
              nodeSeq: offset + 4,
              artifactUri: 'artifact://' + sha256,
              sha256,
              mime: ref.mime,
              width: 1,
              height: 1,
              selected: true,
            },
          ],
        },
      },
    } as EventEnvelope)
  }
  const compacted = await artifactHistoryReader(
    () => async (q) =>
      q.order === 'desc' ? rows.slice(-1) : rows.slice(q.fromSeq! - 1, q.fromSeq! - 1 + q.limit!),
  ).read('old', 'main', new AbortController().signal)
  expect((compacted as EventEnvelope[]).flatMap(projectionRoots)).toEqual(identities)
})
