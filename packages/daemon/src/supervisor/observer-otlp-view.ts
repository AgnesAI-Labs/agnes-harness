import { createHash } from 'node:crypto'
import { inspectJsonData, jcs } from '@agnes/protocol'
import type { createObserverUsageOwner } from './observer-usage.js'

type Page = NonNullable<Awaited<ReturnType<ReturnType<typeof createObserverUsageOwner>['canonical']>>>

/** Streams the immutable indexed changed snapshot; it never acquires source or retains old pages. */
export async function readOtlpCanonicalView(read: (cursor?: string) => Promise<Page | undefined>) {
  const first = await read()
  if (!first) return
  const header = jcs({
    cut: first.cut,
    projectionGeneration: first.projectionGeneration,
    sourceProof: first.sourceProof,
  })
  const digest = createHash('sha256').update(`{"cut":${jcs(first.cut)},"entries":[`)
  let page = first,
    cursor: string | undefined,
    nonempty = false
  for (;;) {
    if (
      !inspectJsonData(page, 1024 * 1024).ok ||
      page.entries.length > 64 ||
      jcs({
        cut: page.cut,
        projectionGeneration: page.projectionGeneration,
        sourceProof: page.sourceProof,
      }) !== header
    )
      throw Error('observerOtlpSnapshotChanged')
    for (const entry of page.entries) {
      if (nonempty) digest.update(',')
      digest.update(jcs(entry))
      nonempty = true
    }
    if (!page.cursor) break
    if (page.cursor === cursor) throw Error('observerOtlpSnapshotChanged')
    cursor = page.cursor
    const next = await read(cursor)
    if (!next) throw Error('observerOtlpSnapshotChanged')
    page = next
  }
  digest.update(']}')
  return { first, nonempty, changeDigest: digest.digest('hex') }
}
