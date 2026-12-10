import type { AuthDep, Coord } from '@agnes/core-common/context-pipeline'
import { jcs } from '@agnes/protocol'
import type { ContextSummaryData, SourceBlock } from '@agnes/protocol/gen/context-pipeline'
import { relation, SUMMARY } from './context-batch.js'
import type { ContextToolRetention } from './context-retention.js'
import { type ContextApproval, checkPhysicalRow, privateFields } from './context-storage.js'
import type { IntegrityRow, StorageAdapter } from './storage.js'

type PhysicalEvent = { origin: Coord; digest: string }
type DependencyChange = { at: number; dep: AuthDep }

function dependencyDomain({ session, incarnation, lane }: AuthDep['origin']) {
  return JSON.stringify([session, incarnation, lane])
}

/** Last known requirement at or before this event, even after later requirements have advanced. */
function dependencyAt(changes: DependencyChange[], seq: number) {
  let lo = 0,
    hi = changes.length
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2)
    if (changes[mid]!.at <= seq) lo = mid + 1
    else hi = mid
  }
  return changes[lo - 1]?.dep
}

/** Metadata only. Re-read source bytes by sequence and compare to the digest in the selected prefix. */
export class ContextPhysicalHistory {
  private readonly events = new Map<number, PhysicalEvent>()
  private readonly incarnations = new Map<string, string>()
  private readonly laneDeps = new Map<string, Map<string, DependencyChange[]>>()
  private dependencyRoot = ''
  private readonly roots = new Map<string, string>()
  private readonly approvals = new Map<number, ContextApproval>()

  constructor(
    private readonly storage: StorageAdapter,
    private readonly key: string,
  ) {}

  record(rows: readonly IntegrityRow[], retention?: ContextToolRetention) {
    const companion = rows.find((row) => row.event.type === SUMMARY)?.event.data as
      | ContextSummaryData
      | undefined
    for (const row of rows) {
      const { event, sessionKey, integrity } = row
      if (event.type === 'session/start' && (event.data as { key?: string }).key === sessionKey) {
        this.incarnations.set(sessionKey, event.id)
        const kind = privateFields(event)?.creation?.parentAnchor?.delegationKind
        if (kind === 'spawn' || kind === 'fresh') this.dependencyRoot = event.id
        this.roots.set(event.id, this.dependencyRoot)
      }
      const incarnation = this.incarnations.get(sessionKey)
      if (!integrity || !incarnation) continue
      const lane = event.lane ?? 'main'
      const owner = { session: sessionKey, incarnation, lane }
      const origin = { ...owner, seq: event.seq, eventId: event.id }
      const laneKey = JSON.stringify([this.dependencyRoot, lane])
      let deps = this.laneDeps.get(laneKey)
      if (!deps) {
        deps = new Map()
        this.laneDeps.set(laneKey, deps)
      }
      const include = (dep: AuthDep) => {
        const k = dependencyDomain(dep.origin)
        let changes = deps.get(k)
        if (!changes) {
          changes = []
          deps.set(k, changes)
        }
        if ((changes.at(-1)?.dep.requiredSeq ?? -1) < dep.requiredSeq)
          changes.push({ at: event.seq, dep: structuredClone(dep) })
      }
      include({ origin: owner, requiredSeq: event.seq })
      const approval = privateFields(event)?.approval
      if (approval) {
        this.approvals.set(event.seq, structuredClone(approval))
        for (const e of approval.evidence) for (const dep of e.deps) include(dep)
      }
      // stage resolved sourceOffset across the entire validated batch before publishing any member.
      if (retention?.origin.seq === event.seq) for (const dep of retention.stamp.deps) include(dep)
      if (companion && (event.type === SUMMARY || event.id === companion.replaceEventId)) {
        for (const dep of companion.summary.modelBlock.deps) include(dep)
        for (const block of companion.summary.sourceBlocks) {
          const { session, incarnation, lane, seq } = block.origin
          include({ origin: { session, incarnation, lane }, requiredSeq: seq })
          for (const dep of block.deps) include(dep)
        }
      }
      this.events.set(event.seq, { origin, digest: integrity.digest })
    }
  }

  physicalEvent(seq: number) {
    return structuredClone(this.events.get(seq))
  }
  eventDependencies(origin: Coord) {
    return this.dependenciesAt(origin, [])
  }
  dependenciesAt(origin: Coord, evidence: readonly AuthDep[]) {
    const row = this.events.get(origin.seq)
    if (!row || jcs(row.origin) !== jcs(origin)) return
    const deps = new Map<string, AuthDep>()
    for (const [domain, changes] of this.laneDeps.get(
      JSON.stringify([this.roots.get(origin.incarnation), origin.lane]),
    )!) {
      const dep = dependencyAt(changes, origin.seq)
      if (dep) deps.set(domain, dep)
    }
    for (const dep of evidence) {
      const domain = dependencyDomain(dep.origin)
      if ((deps.get(domain)?.requiredSeq ?? -1) < dep.requiredSeq) deps.set(domain, dep)
    }
    return structuredClone([...deps.keys()].sort().map((domain) => deps.get(domain)!))
  }
  eventApproval(origin: Coord) {
    const row = this.events.get(origin.seq)
    if (row && jcs(row.origin) === jcs(origin)) return structuredClone(this.approvals.get(origin.seq))
  }

  async original(source: SourceBlock) {
    const { seq } = source.origin
    const seen = this.events.get(seq)
    if (!seen || jcs(seen.origin) !== jcs(source.origin) || seen.digest !== source.objectDigest)
      relation('summary source is outside the physical prefix')
    const [row] = await this.storage.scanIntegrity(this.key, { fromSeq: seq, toSeq: seq, limit: 1 })
    if (
      !row ||
      row.integrity?.digest !== seen.digest ||
      row.sessionKey !== source.origin.session ||
      row.event.seq !== seq ||
      row.event.id !== source.origin.eventId ||
      (row.event.lane ?? 'main') !== source.origin.lane ||
      typeof row.event.surfaceOp === 'object' ||
      !['user/message', 'assistant/message', 'tool/result'].includes(row.event.type)
    )
      relation('summary source is not an original message or receipt')
    checkPhysicalRow(row)
    return row
  }
}
