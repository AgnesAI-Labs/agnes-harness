import type { Kernel, SessionDeps, StorageAdapter } from '@agnes/core'
import { sqliteHistoryNode, type sqliteHistoryRows } from '@agnes/host-infrastructure/adapters/storage-sqlite'
import { jcs, sha256Hex } from '@agnes/protocol'

type Epoch = typeof Kernel.contextHistory.authEpoch
type Source = Parameters<Epoch>[0]['sources'][number]
type Authorizer = NonNullable<SessionDeps['historyAuthorizer']>
type Ctx = Parameters<Authorizer['authorize']>[0]
type Handle = Parameters<Authorizer['authorize']>[2]
export type HistoryBinding = {
  principal: string
  workspace: string
  revision: number
  ownerBindingHash: string
  workspaceBindingHash: string
  parent: string | null
  forkAt: number | null
}
export type HistoryScope = {
  session: string
  incarnation: string
  lane: string
  cut: number
  purpose: Ctx['purpose']
}
type Reserve = (bytes: number) => boolean
// Cover fixed-size SQLite results for the page checks and the binding/ledger checks per domain.
// Variable-size witnesses, binding values and payloads reserve their measured bytes separately.
const pageMetadataBytes = 2048
const domainMetadataBytes = 512
type HistoryNodeReader = ReturnType<typeof sqliteHistoryRows>['node']
export type HistoryWitness = {
  session: string
  incarnation: string
  first: number
  parent: string | null
  metadata: string | null
  verifiedRows: NonNullable<HistoryWitness['cut']>[] | undefined
  headers: ReturnType<HistoryNodeReader>['headers'] | undefined
  cut?: { session: string; seq: number; eventId: string; digest: string }
}
type Domain = {
  source: Source
  first: number
  last: number
  binding: HistoryBinding
  witness: HistoryWitness
}
type Snapshot = Awaited<ReturnType<NonNullable<SessionDeps['resolveAuthSnapshot']>>>
type Proof = { storage: StorageAdapter; scope: HistoryScope; domains: Map<string, Domain> }
const proofs = new WeakMap<Handle, Proof>()
type PeerResolver = (
  caller: Snapshot,
  target: HistoryScope,
  reserve?: Reserve,
  confirm?: (rows: HistoryWitness[]) => boolean,
) => Promise<Snapshot | undefined>
const peers = new WeakMap<Authorizer, PeerResolver>()

export async function peerHistorySnapshot(
  authorizer: Authorizer,
  caller: Snapshot,
  target: HistoryScope,
  reserve?: Reserve,
  confirm?: (rows: HistoryWitness[]) => boolean,
): Promise<Snapshot | undefined> {
  return peers.get(authorizer)?.(caller, target, reserve, confirm)
}

const metered = new WeakMap<
  Authorizer,
  (scope: HistoryScope, confirm: (rows: HistoryWitness[]) => boolean, reserve: Reserve) => Promise<Snapshot>
>()
export function pageHistorySnapshot(
  authorizer: Authorizer,
  scope: HistoryScope,
  confirm: (rows: HistoryWitness[]) => boolean,
  reserve: Reserve,
): Promise<Snapshot> {
  const resolve = metered.get(authorizer)
  if (!resolve) denied()
  return resolve(scope, confirm, reserve)
}
export function snapshotHead(snapshot: Snapshot) {
  const proof = proofs.get(snapshot.snapshot)
  const domain = proof?.domains.get(snapshot.ctx.viewSession)
  const cut = domain?.witness.cut
  return cut && { cut: cut.seq, digest: cut.digest, incarnation: snapshot.ctx.viewIncarnation }
}
const renewals = new WeakMap<
  Authorizer,
  (
    proof: Proof,
    previous: Snapshot,
    confirm: (rows: HistoryWitness[]) => boolean,
    reserve: Reserve,
    reserveStatus: Reserve,
    incarnation: string,
  ) => Snapshot
>()

/** Only the original authority can attest a cut. Renew uses that proof and current call bindings. */
export function renewHistorySnapshot(
  authorizer: Authorizer,
  previous: Snapshot,
  confirm: (rows: HistoryWitness[]) => boolean,
  reserve: Reserve,
  reserveStatus: Reserve,
  incarnation: string,
): Snapshot {
  const proof = proofs.get(previous.snapshot)
  const renew = renewals.get(authorizer)
  if (!proof || !renew) denied()
  return renew(proof, previous, confirm, reserve, reserveStatus, incarnation)
}

function denied(): never {
  throw new Error('history authority unavailable')
}

export type HistoryAuthority = {
  resolveAuthSnapshot(scope: HistoryScope): Promise<Snapshot & { refresh(): boolean }>
  historyAuthorizer: Authorizer
  invalidate(): void
  refreshBindings(): void
  onHistoryAuthorizationChanged(listener: () => void): () => void
}

/** The only issuer of these handles. The source is a backend capability, never request JSON. */
export function createHistoryAuthority(input: {
  storage: StorageAdapter
  epoch: Epoch
  readHistoryNode?: HistoryNodeReader
  binding(key: string, reserve?: Reserve): HistoryBinding | undefined
  bindingStatus?(domains: readonly (readonly [string, HistoryBinding])[]): 'same' | 'denied' | 'changed'
  bindingState?(key: string, prior: HistoryBinding, reserve?: Reserve): 'same' | 'denied' | 'changed'
  admitView(binding: HistoryBinding): boolean
  audit?: () => boolean
}): HistoryAuthority {
  const witnesses = new WeakMap<
    Handle,
    {
      ctx: Ctx
      domains: Map<string, Domain>
      version: number
    }
  >()
  const listeners = new Set<() => void>()
  let generation = 0
  const invalidate = () => {
    generation++
    for (const fn of listeners) fn()
  }
  const observed = new Map<string, HistoryBinding | undefined>()
  function bindingFor(key: string, reserve?: Reserve) {
    const binding = input.binding(key, reserve)
    const prior = observed.get(key)
    if (
      observed.has(key) &&
      (prior?.ownerBindingHash !== binding?.ownerBindingHash ||
        prior?.workspaceBindingHash !== binding?.workspaceBindingHash)
    )
      invalidate()
    observed.set(key, binding)
    return binding
  }
  const historyAuthorizer: Authorizer = {
    authorize(ctx, deps, handle) {
      const proof = witnesses.get(handle)
      if (!proof || !Array.isArray(deps) || ctx !== proof.ctx || proof.version !== generation)
        return { allow: false }
      const self = proof.domains.get(ctx.viewSession)!
      const sources = Array.from(proof.domains.values(), (domain) => domain.source)
      for (const dep of deps) {
        if (!dep?.origin) return { allow: false }
        const domain = proof.domains.get(dep.origin.session)
        if (
          !domain ||
          dep.origin.incarnation !== domain.source.origin.incarnation ||
          dep.origin.lane !== ctx.lane ||
          !Number.isSafeInteger(dep.requiredSeq) ||
          dep.requiredSeq < domain.first ||
          dep.requiredSeq > domain.last
        )
          return { allow: false }
      }
      return {
        allow: true,
        authEpoch: input.epoch({ caller: ctx, viewOwnerBindingHash: self.binding.ownerBindingHash, sources }),
      }
    },
  }
  async function resolveAuthSnapshot(
    request: HistoryScope,
    reserve?: Reserve,
    confirm?: (rows: HistoryWitness[]) => boolean,
    admit = input.admitView,
  ): Promise<Snapshot & { refresh(): boolean }> {
    const q = { ...request }
    const storage = input.storage
    const port = storage.contextV2
    if (
      !port ||
      !['model-read', 'search', 'send', 'audit'].includes(q.purpose) ||
      (q.purpose === 'audit' && !input.audit?.())
    )
      denied()
    const node = reserve && (input.readHistoryNode ?? sqliteHistoryNode(port))
    if (reserve && !node) throw new Error('storage has no metered history reader')
    const view = bindingFor(q.session, reserve)
    if (!view || !admit(view)) denied()
    if (reserve && !reserve(pageMetadataBytes)) throw new Error('history read budget exhausted')
    const domains = await readDomains(
      storage,
      port,
      q,
      view,
      (key) => (key === q.session ? view : bindingFor(key, reserve)),
      node && reserve
        ? (key, cut) => {
            if (!reserve(domainMetadataBytes)) throw new Error('history read budget exhausted')
            return node(key, cut, reserve)
          }
        : undefined,
    )
    if (confirm && !confirm(Array.from(domains.values(), (d) => d.witness))) denied()
    return issue(q, view, domains, reserve, admit)
  }
  metered.set(historyAuthorizer, (scope, confirm, reserve) => resolveAuthSnapshot(scope, reserve, confirm))
  peers.set(historyAuthorizer, async (caller, target, reserve, confirm) => {
    const proof = proofs.get(caller.snapshot)
    const self = proof?.domains.get(caller.ctx.viewSession)
    if (
      !historyAuthorizer.authorize(caller.ctx, [], caller.snapshot).allow ||
      !self ||
      self.source.delegationKind !== 'root' ||
      !self.binding.principal ||
      !self.binding.workspace ||
      !caller.current() ||
      caller.refresh?.() === false ||
      target.lane !== caller.ctx.lane ||
      target.purpose !== caller.ctx.purpose ||
      !['search', 'model-read'].includes(target.purpose)
    )
      return
    const admit = (peer: HistoryBinding) =>
      peer.parent === null &&
      peer.principal === self.binding.principal &&
      peer.workspace === self.binding.workspace &&
      caller.current() &&
      caller.refresh?.() !== false
    const binding = bindingFor(target.session, reserve)
    if (!binding || !admit(binding)) return
    const snap = await resolveAuthSnapshot(target, reserve, confirm, admit)
    if (proofs.get(snap.snapshot)?.domains.get(target.session)?.source.delegationKind !== 'root') return
    return snap
  })
  function issue(
    q: HistoryScope,
    view: HistoryBinding,
    domains: Map<string, Domain>,
    reserve?: Reserve,
    admit = input.admitView,
  ) {
    const ctx: Ctx = Object.freeze({
      principal: view.principal,
      workspace: view.workspace,
      workspaceBindingHash: view.workspaceBindingHash,
      viewSession: q.session,
      viewIncarnation: q.incarnation,
      lane: q.lane,
      purpose: q.purpose,
    })
    const version = generation
    const current = () => version === generation
    const refresh = () => {
      if (!current()) return false
      try {
        if (
          [...domains].every(([key, domain]) => {
            if (reserve && input.bindingState)
              return input.bindingState(key, domain.binding, reserve) === 'same'
            const binding = bindingFor(key, reserve)
            return (
              binding &&
              binding.ownerBindingHash === domain.binding.ownerBindingHash &&
              binding.workspaceBindingHash === domain.binding.workspaceBindingHash
            )
          }) &&
          admit(view) &&
          (q.purpose !== 'audit' || input.audit?.())
        )
          return true
      } catch (error) {
        if (error instanceof Error && error.message === 'history read budget exhausted') throw error
        /* A missing proof invalidates every consumer of this generation. */
      }
      if (current()) invalidate()
      return false
    }
    if (
      !refresh() ||
      domains.get(q.session)?.binding.workspaceBindingHash !== view.workspaceBindingHash ||
      domains.get(q.session)?.binding.ownerBindingHash !== view.ownerBindingHash
    )
      denied()
    const snapshot = Object.freeze({}) as Handle
    witnesses.set(snapshot, { ctx, domains, version })
    proofs.set(snapshot, { storage: input.storage, scope: q, domains })
    return { ctx, snapshot, current, refresh, deps: [] }
  }
  renewals.set(historyAuthorizer, (proof, previous, confirm, reserve, reserveStatus, incarnation) => {
    const q = proof.scope
    // Only fixed-size identity decisions run when the intent cannot fund another attempt.
    const funded = reserve(pageMetadataBytes + domainMetadataBytes * proof.domains.size)
    const domains = proof.domains
    const view = domains.get(q.session)!.binding
    if (
      proof.storage !== input.storage ||
      !input.admitView(view) ||
      (q.purpose === 'audit' && !input.audit?.())
    )
      denied()
    if (!funded && !reserveStatus(16 * domains.size)) throw new Error('history cursor exhausted')
    if (input.bindingStatus) {
      const status = input.bindingStatus(Array.from(domains, ([key, d]) => [key, d.binding] as const))
      if (status === 'denied') denied()
      if (status === 'changed' || q.incarnation !== incarnation)
        throw new Error('history binding version changed')
      if (!funded) throw new Error('history read budget exhausted')
    }
    let changed = false
    for (const [key, domain] of domains) {
      const prior = domain.binding
      if (input.bindingState) {
        const state = input.bindingState(key, prior, reserve)
        if (state === 'denied') denied()
        changed ||= state === 'changed'
      } else {
        const binding = bindingFor(key, reserve)
        if (
          !binding ||
          binding.parent !== prior.parent ||
          binding.forkAt !== prior.forkAt ||
          binding.workspace !== previous.ctx.workspace ||
          binding.principal !== previous.ctx.principal ||
          (key === q.session && !input.admitView(binding))
        )
          denied()
        changed ||=
          binding.ownerBindingHash !== prior.ownerBindingHash ||
          binding.workspaceBindingHash !== prior.workspaceBindingHash
      }
    }
    if (changed || q.incarnation !== incarnation) throw new Error('history binding version changed')
    if (!funded) throw new Error('history read budget exhausted')
    if (!confirm([...domains.values()].map((d) => d.witness))) denied()
    return issue(q, view, domains, reserve)
  })
  return {
    resolveAuthSnapshot: (scope: HistoryScope) => resolveAuthSnapshot(scope),
    historyAuthorizer,
    invalidate,
    refreshBindings() {
      try {
        for (const [key, prior] of observed) {
          if (!prior || input.bindingState?.(key, prior) !== 'same') bindingFor(key)
        }
      } catch {
        invalidate()
      }
    },
    onHistoryAuthorizationChanged(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

export function historyBinding(input: {
  key: string
  principal: string
  workspace: string
  root: string
  revision: number
  extraRoots: readonly string[]
  parent: string | null
  forkAt: number | null
}): HistoryBinding {
  return {
    principal: input.principal,
    revision: input.revision,
    workspace: input.workspace,
    parent: input.parent,
    forkAt: input.forkAt,
    ownerBindingHash: sha256Hex(jcs(['agh.owner/1', input.key, input.principal, input.parent, input.forkAt])),
    workspaceBindingHash: sha256Hex(
      jcs(['agh.workspace/1', input.key, input.workspace, input.root, input.revision, input.extraRoots]),
    ),
  }
}

async function readDomains(
  storage: StorageAdapter,
  port: NonNullable<StorageAdapter['contextV2']>,
  q: HistoryScope,
  view: HistoryBinding,
  bindingFor: (key: string) => HistoryBinding | undefined,
  readNode?: (key: string, cut: number) => ReturnType<HistoryNodeReader>,
) {
  const domains = new Map<string, Domain>()
  let key = q.session,
    incarnation = q.incarnation,
    cut = q.cut
  let anchors: Source['parentAnchors'] = []
  for (;;) {
    if (domains.has(key) || domains.size >= 64) denied()
    const node = readNode?.(key, cut)
    const id = node ? node.identity : await port.inspect(key)
    let legacyStart = 0
    let physical: HistoryWitness['cut']
    if (node) {
      if (node.incarnation !== incarnation || (!id && !anchors.length)) denied()
      physical = node.cut
      legacyStart = node.first
    } else if (id) {
      const { identity, origin, digest } = await port.boundary(key, cut)
      if (origin) physical = { session: origin.session, seq: origin.seq, eventId: origin.eventId, digest }
      if (id.incarnation !== incarnation || identity.incarnation !== incarnation) denied()
    } else {
      // inspect(child) has verified a physical v1 parent's creation and immutable cut.
      // A v1 parent carries no immutable grandparent anchor, so only its own rows qualify.
      if (!anchors.length) denied()
      const [start] = await storage.scan(key, { type: 'session/start', order: 'desc', limit: 1 })
      if (!start || start.id !== incarnation || (start.data as { key?: string })?.key !== key) denied()
      legacyStart = start.seq
    }
    const binding = bindingFor(key)
    if (!binding || binding.workspace !== view.workspace || binding.principal !== view.principal) denied()
    const edge = id?.metadata.parentAnchor
    const origin = { session: key, incarnation, lane: q.lane }
    const source: Source = {
      origin,
      delegationKind: edge?.delegationKind ?? 'root',
      parentAnchors: anchors,
      ownerBindingHash: binding.ownerBindingHash,
      workspaceBindingHash: binding.workspaceBindingHash,
    }
    const first = edge && edge.delegationKind !== 'fresh' ? edge.boundarySeq + 1 : legacyStart || 1
    domains.set(key, {
      source,
      first,
      last: cut,
      binding,
      witness: {
        session: key,
        incarnation,
        first,
        metadata: id ? jcs(id.metadata) : null,
        parent: node
          ? node.parent
          : edge && edge.delegationKind !== 'fresh'
            ? edge.parentKey
            : binding.parent,
        verifiedRows: node?.verifiedRows,
        headers: node?.headers,
        ...(physical ? { cut: physical } : {}),
      },
    })
    if (edge?.delegationKind !== 'fork') break
    if (binding.parent !== edge.parentKey || binding.forkAt !== edge.boundarySeq) denied()
    const parentCut = node?.parentCut ?? (await readForkCut(storage, edge.parentKey, edge.boundarySeq))
    if (!parentCut || parentCut.eventId !== edge.boundaryEventId || parentCut.lane !== q.lane) denied()
    anchors = [
      ...anchors,
      {
        child: origin,
        delegationKind: edge.delegationKind,
        parentCut: {
          session: edge.parentKey,
          incarnation: edge.parentIncarnation,
          lane: q.lane,
          seq: edge.boundarySeq,
          eventId: edge.boundaryEventId,
        },
        ownerBindingHash: binding.ownerBindingHash,
        workspaceBindingHash: binding.workspaceBindingHash,
      },
    ]
    key = edge.parentKey
    incarnation = edge.parentIncarnation
    cut = Math.min(cut, edge.boundarySeq)
  }
  return domains
}

async function readForkCut(storage: StorageAdapter, session: string, seq: number) {
  const [row] = await storage.scanIntegrity(session, { fromSeq: seq, toSeq: seq, limit: 1 })
  return row?.integrity && { eventId: row.event.id, lane: row.event.lane ?? 'main' }
}
