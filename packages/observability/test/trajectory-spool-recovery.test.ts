import { createHash } from 'node:crypto'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { jcs, sha256Hex } from '@agnes/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import { createIngestManifest } from '../src/ingest-contract.js'
import { readTrajectoryTransition } from '../src/trajectory-spool-recovery.js'
import { draft, stored } from '../src/trajectory-spool-values.js'
import { usageChainBytes } from '../src/usage-chain.js'
import type { CatalogPrefix } from '../src/usage-checkpoint-contract.js'

// This is a forward-only admitted prefix-reader contract, not a private page/call-count assertion.
const stream = vi.hoisted(() => ({ last: 0 }))
vi.mock('../src/usage-journal.js', async (original) => {
  const actual = await original<typeof import('../src/usage-journal.js')>()
  return {
    ...actual,
    readUsageFile: (...args: Parameters<typeof actual.readUsageFile>) => {
      const segment = /catalog-v1-([0-9]{10})\.jsonl$/.exec(args[0])
      if (segment && args[1] === 1024 * 1024 && args[2] === true) {
        const number = Number(segment[1])
        if (number <= stream.last) throw Error('authenticated prefix reader rewound')
        stream.last = number
      }
      return actual.readUsageFile(...args)
    },
  }
})
const roots: string[] = []
afterEach(async () => {
  stream.last = 0
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
async function fixture(rollover: boolean) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'trajectory-prefix-'))
  roots.push(directory)
  const namespace = 'a'.repeat(64),
    id = '11111111-1111-4111-8111-111111111111',
    intentId = '22222222-2222-4222-8222-222222222222'
  const grant = {
    channel: 'trajectory' as const,
    destinationId: 'synthetic',
    streamId: 'stream',
    epoch: 1,
    grantCut: 5,
    policyRevision: 1,
    rulesDigest: 'a'.repeat(64),
    rulesEventSeq: 1,
    continuityId: '33333333-3333-4333-8333-333333333333',
  }
  const selected = draft({
    version: 1,
    kind: 'draft',
    intentId,
    sessionId: 's'.repeat(1024),
    grant,
    grantDigest: sha256Hex(jcs(grant)),
    fromSeq: 6,
    target: {
      seq: 69,
      integrityDigest: 'c'.repeat(64),
      fixedSourceCut: 69,
      fixedSourceDigest: 'c'.repeat(64),
      grantDigest: sha256Hex(jcs(grant)),
      rulesDigest: grant.rulesDigest,
      policyContextDigest: 'b'.repeat(64),
      ownerGeneration: 1,
    },
    policyContextDigest: 'b'.repeat(64),
    retentionReason: 'r'.repeat(1024),
    firstPreparedAt: '2023-11-14T22:13:20.000Z',
  })
  const frame0 = createIngestManifest({
    version: 'agh-observer-ingest/1',
    channel: 'trajectory',
    destinationId: grant.destinationId,
    streamId: grant.streamId,
    epoch: grant.epoch,
    rulesDigest: grant.rulesDigest,
    firstPreparedAt: selected.firstPreparedAt,
    fromSeq: 6,
    toSeq: 69,
    sourceDigest: 'c'.repeat(64),
    payloadDigest: 'e'.repeat(64),
    frameIndex: 0,
    frameCount: 32,
    frameDigest: 'd'.repeat(64),
  })
  const final = stored({
    version: 1,
    kind: 'batch',
    intentId,
    sessionId: selected.sessionId,
    grant,
    grantDigest: selected.grantDigest,
    frame0,
    policyContextDigest: selected.policyContextDigest,
    retentionReason: selected.retentionReason,
    sourceCount: 64,
    payloadBytes: 8 * 1024 * 1024,
    frameDigests: Array.from({ length: 32 }, () => 'd'.repeat(64)),
  })
  const segments: Buffer[][] = [[]]
  let sequence = 0,
    digest = '0'.repeat(64),
    segment = 1,
    endOffset = 0
  const append = (payload: unknown): CatalogPrefix => {
    const bytes = usageChainBytes(payload, sequence + 1, digest, true)
    if (endOffset + bytes.length > 1024 * 1024) {
      segment++
      endOffset = 0
      segments.push([])
    }
    segments[segment - 1]?.push(bytes)
    endOffset += bytes.length
    sequence++
    digest = hash(bytes)
    return { id, sequence, digest, segment, endOffset }
  }
  append({ kind: 'enrollment', namespace, journalId: id })
  const payload = { kind: 'transaction', changes: [{ key: `m|${intentId}`, value: selected }] }
  let previous = append(payload)
  if (rollover)
    while (endOffset + usageChainBytes(payload, sequence + 1, digest, true).length <= 1024 * 1024)
      previous = append(payload)
  const manifestDigest = sha256Hex(jcs(final)),
    q = `q|${selected.grantDigest}|0000000000000006|${intentId}`
  const next = append({
    kind: 'transaction',
    changes: [
      { key: `m|${intentId}`, value: final },
      { key: `b|${final.frame0.batchId}`, value: { intentId, manifestDigest } },
      { key: q, value: { intentId, manifestDigest, state: 'staged' } },
    ],
  })
  for (let at = 0; at < segments.length; at++)
    await writeFile(
      join(directory, `catalog-v1-${String(at + 1).padStart(10, '0')}.jsonl`),
      Buffer.concat(segments[at] ?? []),
      { mode: 0o600 },
    )
  const input = {
    directory,
    namespace,
    outside: previous,
    pending: { previous, next },
    quota: 16 * 1024 * 1024,
    signal: new AbortController().signal,
  }
  return { input, selected, final, next, previous, q }
}
it.each([false, true])(
  'authenticates ONE forward prior prefix with at most three retained values across rollover=%s',
  async (rollover) => {
    const f = await fixture(rollover),
      transition = await readTrajectoryTransition(f.input)
    expect(f.next.segment).toBe(rollover ? 2 : 1)
    expect(transition?.prior.size).toBe(3)
    expect(transition?.prior.get(`m|${f.selected.intentId}`)).toEqual(f.selected)
    expect(transition?.prior.get(`b|${f.final.frame0.batchId}`)).toBeUndefined()
    expect(transition?.prior.get(f.q)).toBeUndefined()
  },
)
it('rejects a valid known candidate when its requested prior values were not authenticated through the committed prefix', async () => {
  const f = await fixture(false),
    file = join(f.input.directory, 'catalog-v1-0000000001.jsonl')
  const bytes = await readFile(file, 'utf8')
  await writeFile(file, bytes.replace('2023-11-14T22:13:20.000Z', '2023-11-14T22:13:21.000Z'))
  await expect(readTrajectoryTransition(f.input)).rejects.toThrow()
})
