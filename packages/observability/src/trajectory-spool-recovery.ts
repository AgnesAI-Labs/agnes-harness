import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { jcs } from '@agnes/protocol'
import { parseIngestJson } from './ingest-contract.js'
import { closed, draft, hex, prefix, same, snapshot, stored, uuid } from './trajectory-spool-values.js'
import { usageChainRow } from './usage-chain.js'
import type { CatalogPrefix, ControlChange, PreparedCatalog } from './usage-checkpoint-contract.js'
import { isMissing, readUsageFile, readUsageLocation, usageDigest, usageFailure } from './usage-journal.js'

export type TrajectoryTransition = Readonly<{
  previous: CatalogPrefix
  next: CatalogPrefix
  changes: readonly ControlChange[]
  prior: ReadonlyMap<string, unknown>
  pending: boolean
}>
function unknown(): never {
  throw usageFailure('replayWindowUnknown')
}
const keyIntent = (key: string) => {
  if (key.startsWith('m|') && uuid(key.slice(2))) return key.slice(2)
  const q = /^q\|[a-f0-9]{64}\|[0-9]{16}\|([a-f0-9-]{36})$/.exec(key)
  return q && uuid(q[1]) ? q[1] : undefined
}
function mutations(value: unknown): readonly ControlChange[] {
  closed(value, 'changes,kind')
  const payload = value as { kind: string; changes: ControlChange[] }
  if (
    payload.kind !== 'transaction' ||
    !Array.isArray(payload.changes) ||
    payload.changes.length < 1 ||
    payload.changes.length > 3
  )
    unknown()
  const keys = new Set<string>()
  for (const change of payload.changes) {
    closed(change, 'key,value')
    const { key, value } = change
    if (typeof key !== 'string' || keys.has(key)) unknown()
    keys.add(key)
    const intent = keyIntent(key)
    if (key.startsWith('m|')) {
      if (!intent) unknown()
      if (value !== null) {
        const manifest = (value as { kind: string })?.kind === 'draft' ? draft(value) : stored(value)
        if (manifest.intentId !== intent) unknown()
      }
    } else if (key.startsWith('b|')) {
      if (!hex(key.slice(2))) unknown()
      if (value !== null) {
        closed(value, 'intentId,manifestDigest')
        const ref = value as { intentId: string; manifestDigest: string }
        if (!uuid(ref.intentId) || !hex(ref.manifestDigest)) unknown()
      }
    } else if (intent) {
      if (value !== null) {
        closed(value, 'intentId,manifestDigest,state')
        const ref = value as { intentId: string; manifestDigest: string; state: string }
        if (
          ref.intentId !== intent ||
          !hex(ref.manifestDigest) ||
          !['staged', 'prepared'].includes(ref.state)
        )
          unknown()
      }
    } else unknown()
  }
  return payload.changes
}
type Slot = {
  version: 1
  namespace: string
  previous: CatalogPrefix | null
  next: CatalogPrefix
  state: 'candidate' | 'published'
}

/** One latest known operation only. Never use numeric.recover to read a shorter physical prefix. */
export async function readTrajectoryTransition(input: {
  directory: string
  namespace: string
  outside: CatalogPrefix
  pending: PreparedCatalog | undefined
  quota: number
  signal: AbortSignal
}): Promise<TrajectoryTransition | undefined> {
  const { directory, namespace, quota, signal } = input
  const outside = prefix(input.outside, quota)
  let previous: CatalogPrefix | null, next: CatalogPrefix
  if (input.pending) {
    if (!same(input.pending.previous, outside)) unknown()
    previous = outside
    next = prefix(input.pending.next, quota)
  } else {
    let active: Slot | undefined
    for (const name of [
      'publication-a.json',
      'publication-b.json',
      'publication-a.json.tmp',
      'publication-b.json.tmp',
    ]) {
      signal.throwIfAborted()
      let bytes: Buffer
      try {
        bytes = readUsageFile(join(directory, name), 16384)
      } catch (error) {
        if (isMissing(error)) continue
        throw error
      }
      const slot = snapshot<Slot>(bytes, 16384)
      closed(slot, 'namespace,next,previous,state,version')
      if (
        slot.version !== 1 ||
        slot.namespace !== namespace ||
        !['candidate', 'published'].includes(slot.state) ||
        bytes.toString('utf8') !== `${jcs(slot)}\n`
      )
        unknown()
      prefix(slot.next, quota)
      if (slot.previous !== null) prefix(slot.previous, quota)
      if (
        slot.next.sequence !== (slot.previous?.sequence ?? 0) + 1 ||
        (slot.previous && slot.next.id !== slot.previous.id)
      )
        unknown()
      if (same(slot.next, outside)) {
        if (active && !same(active.previous, slot.previous)) unknown()
        active = slot
      }
    }
    if (!active) unknown()
    previous = active.previous
    next = active.next
  }
  if (next.sequence !== (previous?.sequence ?? 0) + 1 || (previous && next.id !== previous.id)) unknown()
  if (
    previous
      ? next.segment !== previous.segment && next.segment !== previous.segment + 1
      : next.segment !== 1 || next.sequence !== 1
  )
    unknown()
  const offset = previous && previous.segment === next.segment ? previous.endOffset : 0
  const length = next.endOffset - offset
  if (
    length < 1 ||
    length > 32768 ||
    (previous && next.segment !== previous.segment && previous.endOffset <= 1024 * 1024 - 32768)
  )
    unknown()
  const path = (segment: number) => join(directory, `catalog-v1-${String(segment).padStart(10, '0')}.jsonl`)
  if (lstatSync(path(next.segment)).size !== next.endOffset) unknown()
  const bytes = readUsageLocation({ file: path(next.segment), offset, length })
  const row = usageChainRow(parseIngestJson(bytes, 32768), next.sequence, previous?.digest ?? '0'.repeat(64))
  if (
    usageDigest(bytes) !== next.digest ||
    new TextDecoder('utf-8', { fatal: true }).decode(bytes) !== `${jcs(row)}\n`
  )
    unknown()
  if (!previous) {
    closed(row.payload, 'journalId,kind,namespace')
    const header = row.payload as { kind: string; namespace: string; journalId: string }
    if (header.kind !== 'enrollment' || header.namespace !== namespace || header.journalId !== next.id)
      unknown()
    return undefined
  }
  const changes = mutations(row.payload)
  // Published non-retirement records need no prior-state recovery pass or source promotion.
  if (!input.pending && !changes.every((change) => change.value === null)) return undefined
  const wanted = new Set(changes.map((change) => change.key))
  if (changes.length === 1 && changes[0]?.key.startsWith('q|')) {
    const intent = keyIntent(changes[0].key)
    if (!intent) unknown()
    wanted.add(`m|${intent}`)
  }
  if (wanted.size > 3) unknown()
  const prior = new Map<string, unknown>([...wanted].map((key) => [key, undefined]))
  let sequence = 0,
    digest = '0'.repeat(64),
    catalogId = '',
    lastOffset = 0,
    yielded = performance.now()
  for (let segment = 1; segment <= previous.segment; segment++) {
    signal.throwIfAborted()
    const segmentBytes = readUsageFile(path(segment), 1024 * 1024, true)
    const end = segment === previous.segment ? previous.endOffset : segmentBytes.length
    if (segmentBytes.length < end || (segment < previous.segment && end <= 1024 * 1024 - 32768)) unknown()
    if (
      segment === previous.segment &&
      segmentBytes.length !== (next.segment === segment ? next.endOffset : end)
    )
      unknown()
    let at = 0
    while (at < end) {
      signal.throwIfAborted()
      const finish = segmentBytes.indexOf(10, at) + 1
      if (finish <= at || finish > end || finish - at > 32768) unknown()
      const record = segmentBytes.subarray(at, finish)
      const value = usageChainRow(parseIngestJson(record, 32768), sequence + 1, digest)
      if (record.toString('utf8') !== `${jcs(value)}\n`) unknown()
      sequence = value.sequence
      digest = usageDigest(record)
      if (sequence === 1) {
        closed(value.payload, 'journalId,kind,namespace')
        const header = value.payload as { kind: string; namespace: string; journalId: string }
        if (header.kind !== 'enrollment' || header.namespace !== namespace || !uuid(header.journalId))
          unknown()
        catalogId = header.journalId
      } else
        for (const change of mutations(value.payload))
          if (wanted.has(change.key)) prior.set(change.key, change.value)
      at = finish
      if (performance.now() - yielded >= 5) {
        await new Promise<void>((resolve) => setImmediate(resolve))
        yielded = performance.now()
      }
    }
    lastOffset = end
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  if (
    sequence !== previous.sequence ||
    digest !== previous.digest ||
    catalogId !== previous.id ||
    lastOffset !== previous.endOffset
  )
    unknown()
  return { previous, next, changes, prior, pending: input.pending !== undefined }
}
