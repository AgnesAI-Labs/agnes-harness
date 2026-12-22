import { randomUUID } from 'node:crypto'
import { clientModuleRowIdForContribution } from '@agnes/daemon-foundation/composite-desired'
import {
  type AdditiveUiGrant,
  createPackageUiStorage,
  type PackageUiApprovalJournal as Journal,
  type AdditiveUiOperationRecord as OperationRecord,
  parsePackageUiApprovalJournal,
  readLock,
  withLock,
} from '@agnes/host'
import {
  capabilityHash,
  type InstalledInventory,
  type InstalledPackage,
  type LockEntry,
  type PackageManager,
  readPackageUiEpoch,
} from '@agnes/package-manager'
import {
  type AdditiveUiApproval,
  type AdditiveUiOperationOutcome,
  type AdditiveUiReview,
  type ApplicationTemplate,
  jcs,
  type PackageContributionSummary,
  type PackagePreview,
  type PackageSource,
  rpcError,
  sha256Hex,
} from '@agnes/protocol'
import { additiveUiClientClosure } from './client-module-snapshots.js'
import type { PackageActivationObservation } from './handler.js'
import type { StoredPackageOperation } from './operations.js'
import type { PackageAdminAuthority } from './permissions.js'

const REVIEW_LIFETIME = 10 * 60_000
const MAX_REVIEWS = 256
const MAX_RECEIPTS = 1024
const AUTHORED_FIELDS = new Set([
  'id',
  'entry',
  'styles',
  'lifetime',
  'supportsAdditiveUi',
  'homeEntries',
  'assets',
  'requiresBackendRows',
  'services',
  'streams',
  'publicConfig',
  'handoffs',
])
const SHA256 = /^(?:sha256-)?[a-f0-9]{64}$/
const VERIFIED_INTEGRITY = /^(?:sha256-[a-f0-9]{64}|sha512-[A-Za-z0-9+/]{86}==)$/

type Identity = Omit<AdditiveUiGrant, 'approvalId' | 'approvedAt'>

export type { AdditiveUiGrant } from '@agnes/host'
export type AdditiveUiObservation =
  | { kind: 'available'; profile: string; approvals: readonly AdditiveUiGrant[]; current(): Promise<boolean> }
  | { kind: 'unavailable' }

export type AdditiveUiActiveTarget = Pick<Identity, 'packageId' | 'rowId' | 'integrity'> & {
  backendRowId: string
  requiredBackendRows: readonly string[]
}
type Candidate = Identity & AdditiveUiActiveTarget & Pick<AdditiveUiReview, 'hasStyles' | 'handoffs'>
type IssuedReview = {
  id: string
  candidate: Candidate
  kind: 'candidate' | 'active'
  profile: string
  directory: string
  principalId: string
  clientId: string
  commandId: string
  inspection?: string
  expires: number
  epoch: number
  approvalId: string | null
  installedIdentity: string | null
  confirmed?: string
  consumedBy?: string
}

type AdminIdentity = { profile: string; clientId: string; commandId: string }
type ApprovalOptions = {
  manager: PackageManager
  clock: () => string
  actual(profile: string, packageId: string): Promise<PackageActivationObservation | undefined>
  activeTarget(profile: string, target: AdditiveUiActiveTarget): boolean | Promise<boolean>
}

const exact = (left: unknown, right: unknown) => jcs(left) === jcs(right)
const identity = (value: Candidate): Identity => {
  const {
    hasStyles: _,
    handoffs: _handoffs,
    backendRowId: _owner,
    requiredBackendRows: _dependencies,
    ...identity
  } = value
  return identity
}
const approval = ({
  approvalId,
  approvedAt,
  packageId,
  moduleClientId,
  rowId,
}: AdditiveUiGrant): AdditiveUiApproval => ({ approvalId, approvedAt, packageId, moduleClientId, rowId })

function fixedSource(source: LockEntry['source'], sourceKind: string | undefined): PackageSource | undefined {
  const { type, ref } = source
  switch (type) {
    case 'npm':
      return ref.startsWith('npm:') ? { type, ref } : undefined
    case 'git':
      return /#[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(ref) ? { type, ref } : undefined
    case 'url':
    case 'file':
      return sourceKind === 'tarball' ? { type, ref } : undefined
    default:
      return undefined
  }
}

type ClientPart = Extract<PackageContributionSummary, { kind: 'client' }>
type ContributionClient = {
  part: PackageContributionSummary
  client: NonNullable<Extract<PackageContributionSummary, { client?: unknown }>['client']>
}

function validateDeclaredClient(
  id: string,
  owner: ContributionClient,
  clients: readonly ContributionClient[],
  declaredPages?: readonly string[],
) {
  const { part, client } = owner
  if (part.kind !== 'client' || !('authoredClientFields' in part)) return undefined
  const authored = part.authoredClientFields
  const homeIds = client.homeEntries?.map((entry) => entry.id) ?? []
  const uniqueHomeIds = new Set(homeIds)
  if (
    client.lifetime !== 'profile' ||
    client.supportsAdditiveUi !== true ||
    !client.id ||
    !authored ||
    !authored.includes('id') ||
    !authored.includes('lifetime') ||
    authored.some((field) => !AUTHORED_FIELDS.has(field)) ||
    clients.filter((other) => other.client.id === client.id).length !== 1 ||
    !homeIds.length ||
    homeIds.some((page) => !page) ||
    uniqueHomeIds.size !== homeIds.length ||
    clients.some(
      (other) => other !== owner && other.client.homeEntries?.some((entry) => uniqueHomeIds.has(entry.id)),
    )
  )
    return undefined
  const pages = declaredPages ? [...declaredPages] : homeIds
  if (declaredPages && (homeIds.length !== pages.length || !pages.every((page) => uniqueHomeIds.has(page))))
    return undefined
  return {
    part: part satisfies ClientPart,
    client,
    pages,
    rowId: clientModuleRowIdForContribution(id, part.id, clients.length, client.id),
    moduleClientId: client.id,
  }
}

function declaredClient(input: {
  id: string
  application?: ApplicationTemplate | undefined
  contributions: readonly PackageContributionSummary[]
}) {
  const { id, application } = input
  const clients: ContributionClient[] = input.contributions.flatMap((part) =>
    'client' in part && part.client ? [{ part, client: part.client }] : [],
  )
  if (application === undefined) {
    const owners = clients.filter(
      ({ part, client }) => part.kind === 'client' && client.supportsAdditiveUi === true,
    )
    const owner = owners[0]
    if (owners.length !== 1 || !owner) return undefined
    return validateDeclaredClient(id, owner, clients)
  }
  const presentation = application.presentation
  const nav = presentation?.navigation
  if (
    !presentation ||
    !nav?.entries?.length ||
    Object.keys(application).some((key) => key !== 'id' && key !== 'presentation') ||
    Object.keys(presentation).some((key) => key !== 'navigation') ||
    Object.keys(nav).some((key) => key !== 'entries')
  )
    return undefined
  const prefix = `${id}#`
  const pages = nav.entries.map((entry) => (entry.startsWith(prefix) ? entry.slice(prefix.length) : ''))
  if (pages.some((page) => !page) || new Set(pages).size !== pages.length) return undefined
  const owners = clients.filter(({ client }) => client.homeEntries?.some((entry) => pages.includes(entry.id)))
  const owner = owners[0]
  if (owners.length !== 1 || !owner) return undefined
  return validateDeclaredClient(id, owner, clients, pages)
}

export function declaredAdditiveBackend(row: InstalledPackage, rowId: string): readonly string[] | undefined {
  const declared = declaredClient({
    id: row.id,
    contributions: row.contributions,
    application: row.entry.application,
  })
  if (declared?.rowId === rowId) return [declared.part.rowId, ...(declared.client.requiresBackendRows ?? [])]
}

export function declaredAdditiveHandoffs(row: InstalledPackage, rowId: string) {
  const declared = declaredClient({
    id: row.id,
    contributions: row.contributions,
    application: row.entry.application,
  })
  if (declared?.rowId === rowId && declared.part.authoredClientFields?.includes('handoffs'))
    return declared.client.handoffs
}

async function inspectCandidate(input: {
  directory: string
  id: string
  application?: ApplicationTemplate | undefined
  contributions: readonly PackageContributionSummary[]
  source: LockEntry['source']
  sourceKind?: string | undefined
  version: string
  integrity: string
  treeIntegrity?: string | undefined
  capabilityHash?: string | undefined
}): Promise<Candidate | undefined> {
  const { directory, id: packageId, sourceKind, version, integrity, treeIntegrity, capabilityHash } = input
  const source = fixedSource(input.source, sourceKind)
  if (
    !source ||
    !VERIFIED_INTEGRITY.test(integrity) ||
    !treeIntegrity ||
    !SHA256.test(treeIntegrity) ||
    !capabilityHash ||
    !SHA256.test(capabilityHash)
  )
    return
  const declared = declaredClient(input)
  if (!declared) return
  const { part, client, pages, rowId, moduleClientId } = declared
  const closureDigest = await additiveUiClientClosure(directory, part.path, client)
  if (closureDigest === undefined) return
  return {
    packageId,
    rowId,
    moduleClientId,
    pages,
    source,
    version,
    integrity,
    treeIntegrity,
    capabilityHash,
    declarationDigest: sha256Hex(jcs(client)),
    closureDigest,
    hasStyles: (client.styles?.length ?? 0) > 0,
    backendRowId: part.rowId,
    requiredBackendRows: client.requiresBackendRows ?? [],
    ...(client.handoffs === undefined ? {} : { handoffs: client.handoffs }),
  }
}

function matchesEntry(candidate: Identity, entry: LockEntry | null): boolean {
  return (
    entry !== null &&
    entry.version === candidate.version &&
    entry.integrity === candidate.integrity &&
    entry.treeIntegrity === candidate.treeIntegrity &&
    exact(entry.source, candidate.source)
  )
}

function matchesInventory(candidate: Identity, row: InstalledPackage | undefined): row is InstalledPackage {
  return (
    row?.enabled === true &&
    row.trusted &&
    !row.blockers.length &&
    row.capabilityHash === candidate.capabilityHash &&
    matchesEntry(candidate, row.entry) &&
    row.contributions.some(
      (part) =>
        part.kind === 'client' &&
        'client' in part &&
        part.client.id === candidate.moduleClientId &&
        sha256Hex(jcs(part.client)) === candidate.declarationDigest,
    )
  )
}

function installedIdentity(entry: LockEntry | null): string | null {
  return entry
    ? sha256Hex(jcs([entry.source, entry.version, entry.integrity, entry.treeIntegrity ?? null]))
    : null
}

function entryFor(directory: string, profile: string, packageId: string): LockEntry | null {
  const lock = readLock(directory, { profile, agnesVersion: '0.0.0' })
  if (lock.profile !== profile) throw new Error('Additive UI profile mismatch')
  const { packages } = lock
  return Object.hasOwn(packages, packageId) ? (packages[packageId] ?? null) : null
}

async function readJournal(directory: string): Promise<Journal> {
  return parsePackageUiApprovalJournal(await createPackageUiStorage(directory).read())
}

function stale(): never {
  throw rpcError('SEMANTIC_REJECTED', { reason: 'ADDITIVE_UI_REVIEW_STALE' })
}

export class AdditiveUi {
  private readonly inspections = new Map<string, Candidate>()
  private readonly reviews = new Map<string, IssuedReview>()
  private readonly failedOperations = new Map<string, string>()

  constructor(private readonly options: ApprovalOptions) {}

  async recordInspection(
    id: string,
    input: { directory: string; preview: PackagePreview; treeIntegrity: string },
  ) {
    const { preview } = input
    if (preview.blockers.length) return
    const candidate = await inspectCandidate({
      ...preview,
      directory: input.directory,
      treeIntegrity: input.treeIntegrity,
      sourceKind: preview.provenance.sourceKind,
    }).catch(() => undefined)
    if (candidate) {
      if (this.inspections.size >= MAX_REVIEWS)
        this.inspections.delete(this.inspections.keys().next().value ?? '')
      this.inspections.set(id, candidate)
    }
  }

  hasInspection(id: string): boolean {
    return this.inspections.has(id)
  }

  eligibleInstalled(row: InstalledPackage, actual: PackageActivationObservation): boolean {
    return (
      row.enabled &&
      row.trusted &&
      !row.blockers.length &&
      !!row.directory &&
      !!row.entry.treeIntegrity &&
      !!fixedSource(row.entry.source, row.entry.provenance?.sourceKind) &&
      this.running(row.entry, actual) &&
      declaredClient({ id: row.id, contributions: row.contributions, application: row.entry.application }) !==
        undefined
    )
  }

  async preview(
    params: AdminIdentity & { packageId: string; inspectOperationId?: string },
    authority: PackageAdminAuthority,
    directory: string,
  ): Promise<{ review?: AdditiveUiReview }> {
    const { profile, packageId, inspectOperationId } = params
    const kind = inspectOperationId ? 'candidate' : 'active'
    const row =
      kind === 'active'
        ? (await this.options.manager.inventory(directory, { fresh: true })).packages.find(
            (item) => item.id === packageId,
          )
        : undefined
    const candidate = inspectOperationId
      ? this.inspections.get(inspectOperationId)
      : await this.inspectInstalled(row)
    if (!candidate || candidate.packageId !== packageId) return {}
    return withLock(directory, async () => {
      const now = Date.parse(this.options.clock())
      for (const [id, review] of this.reviews) if (review.expires <= now) this.reviews.delete(id)
      const previous = [...this.reviews.values()].find(
        (review) =>
          review.profile === profile &&
          review.principalId === authority.principalId &&
          review.clientId === params.clientId &&
          review.commandId === params.commandId,
      )
      if (previous) {
        if (previous.inspection !== inspectOperationId || !exact(previous.candidate, candidate)) stale()
        return { review: this.projectReview(previous) }
      }
      if (this.reviews.size >= MAX_REVIEWS) stale()
      const entry = entryFor(directory, profile, packageId)
      if (kind === 'active' && (!row || !exact(row.entry, entry) || !(await this.active(profile, candidate))))
        return {}
      const saved = await readJournal(directory)
      const track = !saved.grants.some((record) => record.grant.packageId === packageId)
      const review: IssuedReview = {
        id: randomUUID(),
        candidate,
        kind,
        profile,
        directory,
        principalId: authority.principalId,
        clientId: params.clientId,
        commandId: params.commandId,
        ...(inspectOperationId ? { inspection: inspectOperationId } : {}),
        expires: now + REVIEW_LIFETIME,
        epoch: readPackageUiEpoch(directory, packageId, entry, track),
        approvalId: saved.decisions.find((record) => record.packageId === packageId)?.id ?? null,
        installedIdentity: installedIdentity(entry),
      }
      this.reviews.set(review.id, review)
      return { review: this.projectReview(review) }
    })
  }

  async confirm(
    params: AdminIdentity & { reviewId: string },
    authority: PackageAdminAuthority,
    directory: string,
  ) {
    return withLock(directory, async () => {
      const review = this.boundReview(params, authority.principalId)
      if (review.kind !== 'candidate') stale()
      if (review.confirmed) {
        if (review.confirmed !== params.commandId) stale()
        return { reviewId: review.id }
      }
      const entry = entryFor(directory, review.profile, review.candidate.packageId)
      if (review.installedIdentity !== installedIdentity(entry)) stale()
      this.assertCurrentReview(review, await readJournal(directory), entry, review.epoch)
      review.confirmed = params.commandId
      return { reviewId: review.id }
    })
  }

  async approve(
    params: AdminIdentity & { reviewId: string },
    authority: PackageAdminAuthority,
    directory: string,
  ) {
    const journal = await readJournal(directory)
    const actor = sha256Hex(jcs([authority.principalId, params.clientId, params.commandId]))
    const existing = journal.grants.find(
      (record) => record.reviewId === params.reviewId && record.actor === actor,
    )
    if (existing) return approval(existing.grant)
    const review = this.boundReview(params, authority.principalId)
    if (review.kind !== 'active') stale()
    return this.commit(review, actor, review.epoch)
  }

  async list(profile: string, directory: string): Promise<{ approvals: AdditiveUiApproval[] }> {
    const saved = await readJournal(directory)
    return {
      approvals: saved.grants
        .filter(({ grant, epoch }) => {
          const entry = entryFor(directory, profile, grant.packageId)
          return matchesEntry(grant, entry) && readPackageUiEpoch(directory, grant.packageId, entry) === epoch
        })
        .map((record) => approval(record.grant)),
    }
  }

  async revoke(
    params: AdminIdentity & { approvalId: string },
    authority: PackageAdminAuthority,
    directory: string,
  ) {
    return withLock(directory, async () => {
      const journal = await readJournal(directory)
      const actor = sha256Hex(jcs([authority.principalId, params.clientId, params.commandId]))
      const replay = journal.revocations.find((record) => record.actor === actor)
      if (replay) {
        if (replay.approvalId !== params.approvalId) stale()
        return { revoked: true }
      }
      const chosen = journal.grants.find((record) => record.grant.approvalId === params.approvalId)
      if (!chosen) return { revoked: false }
      journal.grants = journal.grants.filter((record) => record !== chosen)
      journal.decisions = journal.decisions.filter((record) => record.packageId !== chosen.grant.packageId)
      journal.decisions.push({ packageId: chosen.grant.packageId, id: randomUUID() })
      journal.revocations = [
        ...journal.revocations.slice(1 - MAX_RECEIPTS),
        { approvalId: params.approvalId, actor },
      ]
      await createPackageUiStorage(directory).write(journal)
      return { revoked: true, packageId: chosen.grant.packageId }
    })
  }

  async observe(
    profile: string,
    directory: string,
    inventory: InstalledInventory,
  ): Promise<AdditiveUiObservation> {
    try {
      if (inventory.profile !== profile) return { kind: 'unavailable' }
      const snapshot = await readJournal(directory)
      const grants: Journal['grants'] = []
      for (const record of snapshot.grants) {
        const { grant, epoch } = record
        const entry = entryFor(directory, profile, grant.packageId)
        if (
          !matchesEntry(grant, entry) ||
          !entry?.state.enabled ||
          entry.state.trusted === null ||
          capabilityHash(entry) !== grant.capabilityHash ||
          readPackageUiEpoch(directory, grant.packageId, entry) !== epoch
        )
          continue
        // A durable grant can outlive an unreadable source. Inventory failure is not revocation.
        const row = inventory.packages.find((item) => item.id === grant.packageId)
        if (!matchesInventory(grant, row) || !exact(row.entry, entry)) return { kind: 'unavailable' }
        grants.push(record)
      }
      return {
        kind: 'available',
        profile,
        approvals: grants.map((record) => record.grant),
        current: async () => {
          const next = await readJournal(directory)
          return (
            exact(snapshot.grants, next.grants) &&
            grants.every(({ grant, epoch }) => {
              const entry = entryFor(directory, profile, grant.packageId)
              return (
                matchesEntry(grant, entry) &&
                !!entry?.state.enabled &&
                entry.state.trusted !== null &&
                capabilityHash(entry) === grant.capabilityHash &&
                readPackageUiEpoch(directory, grant.packageId, entry) === epoch
              )
            })
          )
        },
      }
    } catch {
      return { kind: 'unavailable' }
    }
  }

  async bindOperation(directory: string, operationId: string, reviewId: string): Promise<void> {
    await withLock(directory, async () => {
      const saved = await readJournal(directory)
      const bound = saved.operations.find((record) => record.id === operationId)
      if (bound) {
        if (bound.reviewId !== reviewId) stale()
        return
      }
      saved.operations = [...saved.operations.slice(1 - MAX_RECEIPTS), { id: operationId, reviewId }]
      await createPackageUiStorage(directory).write(saved)
    })
  }

  async operation(directory: string, id: string): Promise<OperationRecord | undefined> {
    const reviewId = this.failedOperations.get(id)
    if (reviewId)
      return { id, reviewId, outcome: { status: 'unapproved', reason: 'ADDITIVE_UI_STORE_UNAVAILABLE' } }
    return (await readJournal(directory)).operations.find((record) => record.id === id)
  }

  async claim(
    directory: string,
    record: StoredPackageOperation,
    reviewId: string,
  ): Promise<IssuedReview | undefined> {
    const { operation, identity: owner, request } = record
    const { profile, operationId } = operation
    const { kind, params } = request
    try {
      return await withLock(directory, async () => {
        const review = this.boundReview({ profile, clientId: owner.clientId, reviewId }, owner.principalId)
        const { candidate } = review
        if (
          review.kind !== 'candidate' ||
          !review.confirmed ||
          (review.consumedBy && review.consumedBy !== operationId) ||
          params.id !== candidate.packageId
        )
          return
        const entry = entryFor(directory, profile, candidate.packageId)
        this.assertCurrentReview(review, await readJournal(directory), entry, review.epoch)
        const valid =
          kind === 'enable'
            ? matchesEntry(candidate, entry) && params.expectedInstalledIntegrity === candidate.integrity
            : kind === 'update' &&
              review.installedIdentity === installedIdentity(entry) &&
              params.activation !== undefined &&
              params.expectedIntegrity === candidate.integrity
        if (!valid) return
        review.consumedBy = operationId
        return review
      })
    } catch {
      return undefined
    }
  }

  async finish(
    directory: string,
    operationId: string,
    reviewId: string,
    review: IssuedReview | undefined,
    kind: StoredPackageOperation['request']['kind'] | undefined,
  ): Promise<void> {
    if (review && (kind === 'enable' || kind === 'update')) {
      try {
        const { candidate } = review
        const updateChangesIdentity =
          kind === 'update' &&
          review.installedIdentity !==
            sha256Hex(
              jcs([candidate.source, candidate.version, candidate.integrity, candidate.treeIntegrity]),
            )
        await this.commit(review, operationId, review.epoch + (updateChangesIdentity ? 1 : 0), operationId)
        return
      } catch {
        /* The ordinary package operation is already committed. */
      }
    }
    try {
      await withLock(directory, async () => {
        const saved = await readJournal(directory)
        const record = saved.operations.find((item) => item.id === operationId && item.reviewId === reviewId)
        if (!record || record.outcome) return
        record.outcome = { status: 'unapproved', reason: 'ADDITIVE_UI_REVIEW_NOT_APPLIED' }
        await createPackageUiStorage(directory).write(saved)
      })
    } catch {
      this.markUnavailable(operationId, reviewId)
    }
  }

  markUnavailable(operationId: string, reviewId: string): void {
    if (this.failedOperations.size >= MAX_RECEIPTS)
      this.failedOperations.delete(this.failedOperations.keys().next().value ?? '')
    this.failedOperations.set(operationId, reviewId)
  }

  failedOutcome(operationId: string): AdditiveUiOperationOutcome | undefined {
    return this.failedOperations.has(operationId)
      ? { status: 'unapproved', reason: 'ADDITIVE_UI_STORE_UNAVAILABLE' }
      : undefined
  }

  private async inspectInstalled(row: InstalledPackage | undefined) {
    if (!row?.enabled || !row.trusted || row.blockers.length || !row.directory) return
    const { application, source, provenance, version, integrity, treeIntegrity } = row.entry
    return inspectCandidate({
      directory: row.directory,
      id: row.id,
      contributions: row.contributions,
      application,
      source,
      sourceKind: provenance?.sourceKind,
      version,
      integrity,
      treeIntegrity,
      capabilityHash: row.capabilityHash,
    }).catch(() => undefined)
  }

  private boundReview(
    params: { profile: string; clientId: string; reviewId: string },
    principalId: string,
  ): IssuedReview {
    const review = this.reviews.get(params.reviewId)
    if (
      !review ||
      review.expires <= Date.parse(this.options.clock()) ||
      review.profile !== params.profile ||
      review.clientId !== params.clientId ||
      review.principalId !== principalId
    )
      stale()
    return review
  }

  private assertCurrentReview(
    review: IssuedReview,
    journal: Journal,
    entry: LockEntry | null,
    epoch: number,
  ): void {
    const { packageId } = review.candidate
    if (
      review.expires <= Date.parse(this.options.clock()) ||
      (journal.decisions.find((record) => record.packageId === packageId)?.id ?? null) !==
        review.approvalId ||
      readPackageUiEpoch(review.directory, packageId, entry) !== epoch
    )
      stale()
  }

  private projectReview({ id, candidate }: IssuedReview): AdditiveUiReview {
    const { packageId, version, source, rowId, moduleClientId, integrity, pages, hasStyles, handoffs } =
      candidate
    return {
      id,
      packageId,
      version,
      source,
      rowId,
      moduleClientId,
      integrity,
      pages: [...pages],
      hasStyles,
      ...(handoffs === undefined ? {} : { handoffs }),
    }
  }

  private running(
    identity: Pick<Identity, 'version' | 'integrity'>,
    actual: PackageActivationObservation | undefined,
  ): boolean {
    return (
      actual?.actual === 'running' &&
      actual.actualVersion === identity.version &&
      actual.actualIntegrity === identity.integrity
    )
  }

  private async active(profile: string, candidate: Candidate): Promise<boolean> {
    return (
      this.running(candidate, await this.options.actual(profile, candidate.packageId)) &&
      this.options.activeTarget(profile, candidate)
    )
  }

  private async commit(
    review: IssuedReview,
    actor: string,
    epoch: number,
    operationId?: string,
  ): Promise<AdditiveUiApproval> {
    const { directory, profile, candidate } = review
    const inventory = await this.options.manager.inventory(directory, { fresh: true })
    const row = inventory.packages.find((item) => item.id === candidate.packageId)
    const installed = await this.inspectInstalled(row)
    if (!matchesInventory(candidate, row) || !installed || !exact(installed, candidate)) stale()
    return withLock(directory, async () => {
      const saved = await readJournal(directory)
      const existing = saved.grants.find((record) => record.reviewId === review.id && record.actor === actor)
      if (existing) return approval(existing.grant)
      const current = entryFor(directory, profile, candidate.packageId)
      this.assertCurrentReview(review, saved, current, epoch)
      if (!exact(current, row.entry) || !(await this.active(profile, candidate))) stale()
      const grant = { ...identity(candidate), approvalId: randomUUID(), approvedAt: this.options.clock() }
      const result = approval(grant)
      if (operationId !== undefined) {
        const operation = saved.operations.find(
          (record) => record.id === operationId && record.reviewId === review.id,
        )
        if (!operation || operation.outcome) stale()
        operation.outcome = { status: 'approved', approval: result }
      }
      saved.grants = saved.grants.filter((record) => record.grant.packageId !== candidate.packageId)
      saved.grants.push({ epoch, grant, reviewId: review.id, actor })
      saved.decisions = saved.decisions.filter((record) => record.packageId !== candidate.packageId)
      saved.decisions.push({ packageId: candidate.packageId, id: grant.approvalId })
      await createPackageUiStorage(directory).write(saved)
      return result
    })
  }
}
