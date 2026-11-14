import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { jcs, sha256Hex } from '@agnes/protocol'
import { expect } from 'vitest'
import type {
  OriginalReconstructionGate,
  RebuildPrepared,
  TrajectoryStored,
} from '../src/trajectory-spool-contract.js'
import { fixture, selection } from './trajectory-spool-fixture.js'
export async function lostCatalog(
  count = 2,
  make?: (
    f: Awaited<ReturnType<typeof fixture>>,
    index: number,
  ) => Promise<Awaited<ReturnType<typeof selection>>>,
) {
  const f = await fixture(),
    store = await f.open(),
    signal = f.options.signal
  const originals: Array<{ source: Awaited<ReturnType<typeof selection>>; batch: TrajectoryStored }> = []
  f.owner.verifyPrepared = async () => {}
  for (let index = 0; index < count; index++) {
    f.now = 1700000000000 + index * 1000
    const source = await (make ? make(f, index) : selection(f, 6 + index, index + 1)),
      batch = await store.stage(source.admission, source.open, signal)
    await store.markPrepared(batch, Symbol('actual synthetic original source preparation'), signal)
    originals.push({ source, batch })
  }
  const old = (await store.recover(signal)).head
  await store.close()
  f.firstEver = false
  await rm(join(f.options.directory, 'catalog'), { recursive: true, force: true })
  const items = originals.map(
    ({ batch, source }, index): RebuildPrepared => ({
      sessionId: batch.sessionId,
      grant: batch.grant,
      frame0: batch.frame0,
      policyContextDigest: batch.policyContextDigest,
      retentionReason: `reconstruction/${batch.frame0.batchId}`,
      target: {
        ...source.admission.target,
        fixedSourceCut: Math.max(99 + index * 10, source.admission.target.seq),
        fixedSourceDigest: 'c'.repeat(64),
      },
      preparedSource: {
        seq: Math.max(100 + index * 10, source.admission.target.seq + 1),
        digest: 'd'.repeat(64),
        prefixCut: Math.max(99 + index * 10, source.admission.target.seq),
        prefixDigest: 'c'.repeat(64),
      },
    }),
  )
  f.owner.verifyPrepared = async (value) => {
    if (!originals.some(({ batch }) => jcs(batch.frame0) === jcs(value.frame0)))
      throw Error('original source preparation missing')
  }
  let released = false
  const gate: OriginalReconstructionGate = {
    signal: new AbortController().signal,
    assertCurrent() {},
    async reconstructionPage({ head, cursor }) {
      const index = cursor
        ? items.findIndex((item) => item.preparedSource.seq === cursor.after.preparedSeq) + 1
        : 0
      const item = items[index]
      return {
        version: 1,
        items: item ? [item] : [],
        complete: index >= items.length - 1,
        ...(item
          ? {
              cursor: {
                version: 1,
                namespace: head.namespace,
                enrollmentId: head.enrollmentId,
                continuityId: head.continuityId,
                catalogId: head.catalog.id,
                after: {
                  sessionKey: sha256Hex(item.sessionId),
                  preparedSeq: item.preparedSource.seq,
                  grantDigest: sha256Hex(jcs(item.grant)),
                  batchId: item.frame0.batchId,
                },
              },
            }
          : {}),
      }
    },
    async verifyReconstructionPrepared(item) {
      expect(items.find((value) => value.frame0.batchId === item.frame0.batchId)).toEqual(item)
    },
    async openReconstructionBatch(item) {
      const original = originals.find((value) => value.batch.frame0.batchId === item.frame0.batchId)
      if (!original) throw Error('original source missing')
      return original.source.openAt(item.target)
    },
    async finishReconstruction() {},
    async close() {
      released = true
    },
  }
  f.owner.beginReconstruction = async ({ head, mode }) => {
    expect(head).toMatchObject({
      enrollmentId: old.enrollmentId,
      continuityId: old.continuityId,
      unpreparedCount: 0,
      intentId: null,
      maxObservedAt: old.maxObservedAt,
    })
    expect(['replace-absent', 'resume-intent']).toContain(mode)
    return gate
  }
  return {
    f,
    old,
    originals,
    items,
    gate,
    get released() {
      return released
    },
  }
}
export async function phase(f: Awaited<ReturnType<typeof fixture>>) {
  const lines = (await readFile(join(f.options.directory, 'control', 'control-v1-0000000001.jsonl'), 'utf8'))
    .trimEnd()
    .split('\n')
  return JSON.parse(lines.at(-1) as string).value.phase
}
