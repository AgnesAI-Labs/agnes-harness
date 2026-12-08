import type { Kernel, SessionDeps, StorageAdapter } from '@agnes/core'
import { jcs, sha256Hex } from '@agnes/protocol'

type Epoch = typeof Kernel.contextHistory.authEpoch
type Source = Parameters<Epoch>[0]['sources'][number]
type Authorizer = NonNullable<SessionDeps['historyAuthorizer']>
type Ctx = Parameters<Authorizer['authorize']>[0]
type Handle = Parameters<Authorizer['authorize']>[2]
export type HistoryBinding = {
  principal: string
  workspace: string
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
export type HistoryWitness = {
  session: string
  incarnation: string
  first: number
  parent: string | null
  metadata: string | null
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
const admissions = new WeakMap<Authorizer, (scope: HistoryScope) => HistoryBinding | undefined>()
export function admitHistoryCaller(authorizer: Authorizer, scope: HistoryScope) {
  return admissions.get(authorizer)?.(scope)
}
export function snapshotHead(snapshot: Snapshot) {
  const proof = proofs.get(snapshot.snapshot)
  const domain = proof?.domains.get(snapshot.ctx.viewSession)
  const cut = domain?.witness.cut
  return cut && { cut: cut.seq, digest: cut.digest, incarnation: snapshot.ctx.viewIncarnation }
}
const renewals = new WeakMap<
  Authorizer,
  (proof: Proof, previous: Snapshot, confirm: (rows: HistoryWitness[]) => boolean) => Snapshot
>()

/** Only the original authority can attest a cut. Renew uses that proof and current call bindings. */
export function renewHistorySnapshot(
  authorizer: Authorizer,
  previous: Snapshot,
  confirm: (rows: HistoryWitness[]) => boolean,
): Snapshot {
  const proof = proofs.get(previous.snapshot)
  const renew = renewals.get(authorizer)
  if (!proof || !renew) denied()
  return renew(proof, previous, confirm)
}

function denied(): never {
  throw new Error('history authority unavailable')
}

/** The only issuer of these handles. The source is a backend capability, never request JSON. */
export function createHistoryAuthority(input: {
  storage: StorageAdapter
  epoch: Epoch
  binding(key: string): HistoryBinding | undefined
  admitView(binding: HistoryBinding): boolean
  audit?: () => boolean
}) {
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
  const observed = new Map<string, string>()
  function bindingFor(key: string) {
    const binding = input.binding(key)
    const signature = binding ? JSON.stringify([binding.ownerBindingHash, binding.workspaceBindingHash]) : ''
    if (observed.has(key) && observed.get(key) !== signature) invalidate()
    observed.set(key, signature)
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
  admissions.set(historyAuthorizer, (scope) => {
    const view = bindingFor(scope.session)
    return view && input.admitView(view) && (scope.purpose !== 'audit' || input.audit?.()) ? view : undefined
  })
  async function resolveAuthSnapshot(request: HistoryScope) {
    const q = { ...request }
    const storage = input.storage
    const port = storage.contextV2
    if (
      !port ||
      !['model-read', 'search', 'send', 'audit'].includes(q.purpose) ||
      (q.purpose === 'audit' && !input.audit?.())
    )
      denied()
    const view = bindingFor(q.session)
    if (!view || !input.admitView(view)) denied()
    const domains = await readDomains(storage, port, q, view, bindingFor)
    return issue(q, view, domains)
  }
  function issue(q: HistoryScope, view: HistoryBinding, domains: Map<string, Domain>) {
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
            const binding = bindingFor(key)
            return (
              binding &&
              binding.ownerBindingHash === domain.binding.ownerBindingHash &&
              binding.workspaceBindingHash === domain.binding.workspaceBindingHash
            )
          }) &&
          input.admitView(view) &&
          (q.purpose !== 'audit' || input.audit?.())
        )
          return true
      } catch {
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
  renewals.set(historyAuthorizer, (proof, previous, confirm) => {
    const q = proof.scope
    const view = bindingFor(q.session)
    if (
      proof.storage !== input.storage ||
      !view ||
      !input.admitView(view) ||
      view.principal !== previous.ctx.principal ||
      view.workspace !== previous.ctx.workspace ||
      (q.purpose === 'audit' && !input.audit?.())
    )
      denied()
    const domains = currentDomains(proof, view, bindingFor)
    if (!confirm([...domains.values()].map((d) => d.witness))) denied()
    return issue(q, view, domains)
  })
  return {
    resolveAuthSnapshot,
    historyAuthorizer,
    invalidate,
    refreshBindings() {
      try {
        for (const key of observed.keys()) bindingFor(key)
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
    workspace: input.workspace,
    parent: input.parent,
    forkAt: input.forkAt,
    ownerBindingHash: sha256Hex(jcs(['agh.owner/1', input.key, input.principal, input.parent, input.forkAt])),
    workspaceBindingHash: sha256Hex(
      jcs(['agh.workspace/1', input.key, input.workspace, input.root, input.revision, input.extraRoots]),
    ),
  }
}

function currentDomains(
  proof: Proof,
  view: HistoryBinding,
  bindingFor: (key: string) => HistoryBinding | undefined,
) {
  const domains = new Map<string, Domain>()
  for (const [key, old] of proof.domains) {
    const binding = bindingFor(key)
    if (
      !binding ||
      binding.parent !== old.binding.parent ||
      binding.forkAt !== old.binding.forkAt ||
      binding.workspace !== view.workspace ||
      binding.principal !== view.principal
    )
      denied()
    const parentAnchors = old.source.parentAnchors.map((anchor) => {
      const child = domains.get(anchor.child.session)?.binding
      if (!child) denied()
      return {
        ...anchor,
        ownerBindingHash: child.ownerBindingHash,
        workspaceBindingHash: child.workspaceBindingHash,
      }
    })
    domains.set(key, {
      ...old,
      binding,
      source: {
        ...old.source,
        parentAnchors,
        workspaceBindingHash: binding.workspaceBindingHash,
        ownerBindingHash: binding.ownerBindingHash,
      },
    })
  }
  return domains
}

async function readDomains(
  storage: StorageAdapter,
  port: NonNullable<StorageAdapter['contextV2']>,
  q: HistoryScope,
  view: HistoryBinding,
  bindingFor: (key: string) => HistoryBinding | undefined,
) {
  const domains = new Map<string, Domain>()
  let key = q.session,
    incarnation = q.incarnation,
    cut = q.cut
  let anchors: Source['parentAnchors'] = []
  for (;;) {
    if (domains.has(key) || domains.size >= 64) denied()
    const id = await port.inspect(key)
    let legacyStart = 0
    let physical: HistoryWitness['cut']
    if (id) {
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
        parent: edge && edge.delegationKind !== 'fresh' ? edge.parentKey : null,
        ...(physical ? { cut: physical } : {}),
      },
    })
    if (edge?.delegationKind !== 'fork') break
    if (binding.parent !== edge.parentKey || binding.forkAt !== edge.boundarySeq) denied()
    const [boundary] = await storage.scanIntegrity(edge.parentKey, {
      fromSeq: edge.boundarySeq,
      toSeq: edge.boundarySeq,
      limit: 1,
    })
    if (!boundary || boundary.event.id !== edge.boundaryEventId || (boundary.event.lane ?? 'main') !== q.lane)
      denied()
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
