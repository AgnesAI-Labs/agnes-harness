import type {
  AuthDep,
  CallerCtx,
  ContextPipelinePins,
  Coord,
  HistoryReadAuthorizer,
  VerifiedAuthSnapshot,
} from '@agnes/core-common/context-pipeline'
import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import { CoreError, type Event, type Seq } from '@agnes/core-common/types'
import type { HostToolDispatchInput } from '@agnes/core-effects/effects/tool-dispatch'
import { readContextEvents, type readContextPrefix } from '@agnes/core-ledger'
import { scanPages } from '@agnes/core-ledger/log/scan-pages'
import { computeSurface } from '@agnes/core-ledger/project/surface'
import type { Provider } from '@agnes/protocol'
import { bundledHistoryTool } from '@agnes/protocol/bundled-history-tool'
import type { ContextSummaryData } from '@agnes/protocol/gen/context-pipeline'
import type { ContextArtifactPort } from '../execution/turn/context-artifact-approval.js'
import { modelVisibleTool } from '../step/model-tools.js'
import type { SessionImpl } from '../step/session.js'
import { receiptFreshness } from './context-freshness.js'
import { selectRenderEpoch } from './context-send.js'
import { historyArtifacts } from './history-artifacts.js'

type Send = NonNullable<Parameters<Provider['infer']>[1]['beforePhysicalSend']>
type Purpose = 'model-read' | 'send' | 'search'
export type Snapshot = {
  ctx: CallerCtx
  snapshot: VerifiedAuthSnapshot
  /** Synchronous invalidation check on the Host-owned snapshot, including binding changes. */
  current(): boolean
  /** Re-read Host binding evidence outside the writer lock, at read and physical send boundaries. */
  refresh?(): boolean
  /** Additional origins of material read via Host, including scoped ref reads. */
  deps: readonly AuthDep[]
}
export interface ContextPorts {
  bindHistoryTool?(
    log: SessionImpl['d']['log'],
    lane: string,
    name: string,
    signal: AbortSignal,
  ): Pick<import('@agnes/extension-api').ToolContext, 'refReader' | 'authorizeHistory'>
  contextPipeline?: ContextPipelinePins
  historyAuthorizer?: HistoryReadAuthorizer
  onHistoryAuthorizationChanged?: (invalidate: () => void) => () => void
  resolveAuthSnapshot?: (input: {
    session: string
    incarnation: string
    lane: string
    purpose: CallerCtx['purpose']
    cut: number
  }) => Promise<Snapshot>
  beforePhysicalSend?: Send
  /** A Host transport calls authorize immediately before each physical dispatch, including retries. */
  dispatchContextTool?: (
    input: HostToolDispatchInput,
    authorize: () => Promise<() => void>,
    preInvokeDenied?: () => boolean,
  ) => Promise<unknown>
  contextArtifactApproval?: ContextArtifactPort
  contextRecall?: boolean
  sideCallQuota?: (
    attempt: Parameters<Send>[0] & { effectId: string; logicalId: string; segment: number },
  ) => Promise<void | (() => void)>
}

export function denied(): never {
  throw new CoreError('E_ENVELOPE', 'context history authority is unavailable or changed')
}
export function unionDeps(...sets: Iterable<AuthDep>[]): AuthDep[] {
  const max = new Map<string, AuthDep>()
  for (const set of sets)
    for (const dep of set) {
      const key = canonicalJson(dep.origin)
      if ((max.get(key)?.requiredSeq ?? -1) < dep.requiredSeq)
        max.set(key, { origin: { ...dep.origin }, requiredSeq: dep.requiredSeq })
    }
  return [...max.values()]
}

export type PhysicalRow = { event: Event; origin: Coord; structured: boolean }
function* surfaceDependencies(
  prefix: Awaited<ReturnType<typeof readContextPrefix>>,
  rows: ReadonlyMap<number, PhysicalRow>,
  lane: string,
) {
  const surface = computeSurface(
    Array.from(rows.values(), (row) => row.event),
    { lane },
  )
  for (const node of surface) {
    const required = prefix.eventDependencies(rows.get(node.seq)!.origin)
    if (!required) denied()
    yield* required
  }
}

/** The ledger stores a prefix even for a spawn. Model history crosses fork edges only. */
async function scopedHistoryOwners(log: SessionImpl['d']['log']) {
  const identity = log.contextIdentity!
  const owners = new Map([[log.key, identity.incarnation]])
  let edge = identity.metadata.parentAnchor
  while (edge?.delegationKind === 'fork') {
    if (owners.has(edge.parentKey)) denied()
    owners.set(edge.parentKey, edge.parentIncarnation)
    const parent = await log.storage.contextV2!.inspect(edge.parentKey)
    if (parent && parent.incarnation !== edge.parentIncarnation) denied()
    edge = parent?.metadata.parentAnchor
  }
  return owners
}

/** Rendering a citation never grants the read. Host checks the caller and source again on each page. */
export function contextRecallEnabled(s: SessionImpl) {
  if (s.d.contextRecall !== undefined) return s.d.contextRecall
  if (!s.d.bindHistoryTool || s.d.log.contextIdentity?.metadata.contextPipeline.refs !== 'scoped-v1')
    return false
  const available = (name: string) => {
    const def = s.turn?.snapshot.byName.get(name)
    return def && modelVisibleTool(def, false) ? def : undefined
  }
  const reader = available('session_ref_read')
  if (
    !reader ||
    !bundledHistoryTool(reader.source.source, reader.source.trust, reader.packageIdentity, reader.name)
  )
    return false
  if (s.preset.disclosure === 'code' && !available('run_code')) return false
  if (reader.meta.deferLoading !== true) return true
  const describe = available('tool_describe')
  return !!describe && describe.meta.deferLoading !== true
}

export type ContextHistory = NonNullable<Awaited<ReturnType<typeof freezeContextHistory>>>
export async function freezeContextHistory(s: SessionImpl, cut: Seq = s.lastSeq) {
  const identity = s.d.log.contextIdentity
  if (!identity && !s.d.resolveAuthSnapshot) return
  const authorizer = s.d.historyAuthorizer
  const resolve = s.d.resolveAuthSnapshot
  if (!authorizer || !resolve) denied()
  const view = (incarnation: string) => ({ session: s.key, incarnation, lane: s.lane, cut })
  const snapshot = async (purpose: Purpose, incarnation: string) => {
    const snap = await resolve({ ...view(incarnation), purpose })
    const c = snap.ctx
    if (
      c.viewSession !== s.key ||
      c.viewIncarnation !== incarnation ||
      c.lane !== s.lane ||
      c.purpose !== purpose ||
      !snap.current()
    )
      denied()
    return snap
  }
  const capture = (incarnation: string) =>
    Promise.all([snapshot('model-read', incarnation), snapshot('send', incarnation)])
  const initial = identity && (await capture(identity.incarnation))
  await s.d.log.fullVerified()
  const verified = identity && (await readContextEvents(s.d.log, cut, s.ac.signal))
  const prefix = verified?.prefix
  if (prefix && prefix.identity.incarnation !== identity?.incarnation) denied()
  const scopedOwners = identity && (await scopedHistoryOwners(s.d.log))
  const rows = new Map<number, PhysicalRow>()
  const summaries = new Map<number, ContextSummaryData>()
  let owner: { session: string; incarnation: string } | undefined
  let structured = false
  let dependencies: AuthDep[] = []
  const origins = new Map<string, AuthDep>()
  const pages = verified?.pages ?? scanPages((q) => s.scan(q), { toSeq: cut })
  for await (const page of pages)
    for (const event of page) {
      if (event.type === 'session/start') {
        const data = event.data as { key: string; contextPipeline?: ContextPipelinePins }
        owner = { session: data.key, incarnation: event.id }
        structured = !!data.contextPipeline && data.contextPipeline.summary !== 'legacy'
      }
      if (!owner) denied()
      if (scopedOwners && scopedOwners.get(owner.session) !== owner.incarnation) continue
      const lane = event.lane ?? 'main'
      if (lane !== s.lane) continue
      const origin = { ...owner, lane, seq: event.seq, eventId: event.id }
      const row = { origin, event, structured }
      rows.set(event.seq, row)
      origins.set(canonicalJson([owner.session, owner.incarnation, lane]), {
        origin: { ...owner, lane },
        requiredSeq: event.seq,
      })
      if (event.type === 'x/core/context-summary') {
        const data = event.data as ContextSummaryData
        const seq = s.d.log.contextReplaceSeq(owner.incarnation, lane, data.ticketId)
        const previous = seq === undefined ? undefined : rows.get(seq)
        if (
          !previous ||
          previous.event.type !== 'assistant/message' ||
          typeof previous.event.surfaceOp !== 'object' ||
          previous.event.id !== data.replaceEventId ||
          summaries.has(previous.event.seq) ||
          owner.incarnation !== previous.origin.incarnation ||
          event.origin !== 'system' ||
          event.trust !== 'trusted'
        )
          denied()
        summaries.set(previous.event.seq, data)
        dependencies = unionDeps(
          dependencies,
          data.summary.modelBlock.deps,
          ...data.summary.sourceBlocks.map((b) => b.deps),
        )
      }
    }
  const incarnation = identity?.incarnation ?? owner?.incarnation
  if (!incarnation) denied()
  const [read, send] = initial ?? (await capture(incarnation))
  // The initial permission model authorizes only self and inherited prefixes. An indivisible
  // answer, reasoning, tool argument, or subsequent receipt can depend on any earlier input.
  // Carry the whole physical prefix per owner. It is monotone across turns and replay and
  // therefore preserves those dependencies even after the source disappears from the surface.
  const bounds = [...origins.values()]
  const covered = (dep: AuthDep) =>
    bounds.some(
      (bound) =>
        canonicalJson(bound.origin) === canonicalJson(dep.origin) && bound.requiredSeq >= dep.requiredSeq,
    )
  if (!unionDeps(dependencies, read.deps, send.deps).every(covered)) denied()
  const deps = prefix ? unionDeps(bounds, surfaceDependencies(prefix, rows, s.lane)) : bounds
  const authorize = (snap: Snapshot) => {
    const result = authorizer.authorize(snap.ctx, deps, snap.snapshot)
    if (!result.allow || !snap.current()) denied()
    return result.authEpoch
  }
  if (read.refresh?.() === false || send.refresh?.() === false) denied()
  const authEpoch = authorize(read)
  const sendEpoch = authorize(send)
  const generation = selectRenderEpoch(s.envelopeCache, authEpoch, sendEpoch)
  s.contextWriter.observeAuthority(authEpoch, () => generation.current() && read.current() && send.current())
  // Locators are optional. Once selected, protect them through count and every
  // physical send with the search authority in addition to the model-read and send proofs.
  const searches: { proof: Snapshot; epoch: string; current: () => boolean }[] = []
  async function searchLocations<T>(current: () => boolean, lookup: () => T | undefined) {
    let proof: Snapshot
    let epoch: string
    try {
      proof = await snapshot('search', incarnation!)
      if (
        proof.ctx.principal !== read.ctx.principal ||
        proof.ctx.workspace !== read.ctx.workspace ||
        proof.ctx.workspaceBindingHash !== read.ctx.workspaceBindingHash ||
        !proof.deps.every(covered) ||
        proof.refresh?.() === false ||
        !current()
      )
        return
      epoch = authorize(proof)
    } catch {
      s.ac.signal.throwIfAborted()
      return
    }
    check()
    const result = lookup()
    if (!result) return
    searches.push({ proof, epoch, current })
    liveCheck()
    return result
  }
  function check() {
    try {
      if (
        !generation.current() ||
        !read.current() ||
        !send.current() ||
        authorize(read) !== authEpoch ||
        authorize(send) !== sendEpoch ||
        searches.some((entry) => !entry.current() || authorize(entry.proof) !== entry.epoch)
      )
        denied()
    } catch (error) {
      generation.invalidate()
      throw error
    }
  }
  const liveCheck = () => {
    if (
      read.refresh?.() === false ||
      send.refresh?.() === false ||
      searches.some((entry) => entry.proof.refresh?.() === false)
    )
      denied()
    check()
  }
  const recheck = async () => {
    try {
      const fresh = await snapshot('send', incarnation!)
      if (!fresh.deps.every(covered) || authorize(fresh) !== sendEpoch) denied()
      if (searches.length) {
        const confirmed = await snapshot('search', incarnation!)
        if (!confirmed.deps.every(covered)) denied()
        const confirmedEpoch = authorize(confirmed)
        if (searches.some((entry) => confirmedEpoch !== entry.epoch)) denied()
      }
      check()
      return liveCheck
    } catch (err) {
      generation.invalidate()
      throw err
    }
  }
  const beforeSend: Send = async (attempt) => {
    const hostCheck = await s.d.beforePhysicalSend?.(attempt)
    await recheck()
    return () => {
      hostCheck?.()
      liveCheck()
    }
  }
  const recall = contextRecallEnabled(s)
  const rendererPolicyHash = sha256Hex(canonicalJson(['agh.summary/1', recall]))
  const history = {
    ...view(incarnation),
    assembly: identity?.metadata.contextPipeline.assembly,
    rows,
    summaries,
    toolArtifacts: historyArtifacts(rows, prefix, recall, s.d.clock()),
    searchLocations,
    deps,
    recall,
    rendererPolicyHash,
    ...receiptFreshness(s, rows),
    checkReplayRead(original: readonly AuthDep[]) {
      // A late or compacted response can carry private receipt dependencies that
      // are absent from today's visible surface. The physical lane prefix is monotone.
      const last = Array.from(rows.values()).at(-1)
      const physical = last && prefix?.eventDependencies(last.origin)
      if (!physical) denied()
      const result = authorizer.authorize(read.ctx, unionDeps(physical, original), read.snapshot)
      if (!result.allow || result.authEpoch !== authEpoch || read.refresh?.() === false) denied()
      check()
    },
    consumer: s.envelopeCache,
    authEpoch,
    currentEpoch: generation.current,
    check,
    recheck,
    beforeSend,
  }
  return history
}
