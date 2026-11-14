import type { quantileBounds } from './histogram.js'
import { PrivateTail } from './private-stream.js'
import type { OwnedIdentity, OwnedProcess } from './processes.js'
import { type Boundary, cpuNormalizer, type Offset, type Point, validPoint } from './window-math.js'
export type WindowEntry = {
  owned: OwnedProcess
  owner: OwnedIdentity
  generation: string
  reader: PrivateTail
  role: 'product' | 'fixture'
  admittedSeq: number
  late: boolean
  ackMask: number
  begin?: Boundary
  end?: Boundary
  offset?: Offset
  offsetBad: boolean
  last?: Point
  exported: boolean
  bracket?: ReturnType<typeof quantileBounds>
}
export const probePoint = (row: Record<string, unknown>): Point | undefined =>
  validPoint(row as Point) ? (row as Point) : undefined
/** Re-read sealed evidence in bounded scans. Only the shared parser buffer and scalar bounds live. */
export function summarizeSource(
  e: WindowEntry,
  cuts: { T0: number; T1: number },
  buffer: Buffer,
  gap: (reason: string) => void,
) {
  const outside = e.late && e.owner.beforeSpawnMs > cuts.T1
  if (e.late && !outside) gap('late-admission-boundary-gap')
  const sealed = e.reader.sealed()
  e.reader.close()
  const expected = e.reader.identityKey()
  if (outside)
    return { sealed, boundaries: true, summary: { generation: e.generation, outsideWindow: true, sealed } }
  if (!expected) {
    gap('missing-source-inode')
    return { sealed: false, boundaries: false, summary: { generation: e.generation, sealed: false } }
  }
  const reader = new PrivateTail({
    path: e.reader.options.path,
    maxBytes: 67108864,
    maxRecordBytes: 65536,
    expected,
  })
  const closed = e.owned.closed(),
    fold = cpuNormalizer(
      {
        ...(e.begin ? { begin: e.begin } : {}),
        ...(e.end ? { end: e.end } : {}),
        beforeSpawnMs: e.owner.beforeSpawnMs,
        ...(closed ? { closedMs: closed.observedMs } : {}),
        ...(!e.offsetBad && e.offset ? { offset: e.offset } : {}),
      },
      cuts,
    )
  while (true) {
    const before = reader.cursor()
    const r = reader.scan(buffer, (row) => {
      const p = probePoint(row)
      if (p) fold.observe(p)
      else if (row.kind !== 'footer') fold.invalidate()
    })
    if (r.status !== 'ok') {
      gap('normalization-stream')
      fold.invalidate()
      break
    }
    if (reader.cursor() === before) break
  }
  const normal = fold.finish()
  reader.close()
  if (normal.gaps.includes('invalid-counter-stream')) gap('invalid-normalization')
  const boundaries =
    !!e.begin && !!e.end && e.exported && e.begin.receivedMs <= cuts.T0 && e.end.sentMs >= cuts.T1
  if (!boundaries) gap('foreground-cuts-not-bracketed')
  return {
    sealed,
    boundaries,
    summary: { generation: e.generation, role: e.role, sealed, cpu: normal, bracketP99: e.bracket ?? null },
  }
}
