import type { Distribution, DistributionTrust, VerifiedDistribution } from '@agnes/cua/distribution'
import type {
  Change,
  ChangeContext,
  InstallationStatus,
  PlatformInstallation,
  Ref,
} from '@agnes/cua-contract'

export interface Release {
  build: string
  sequence: number
  digest: string
  sha256: string
}

export interface Operation {
  operationId: Ref
  installationId: Ref
  owner: Ref
  requestId: Ref
  expectedRevision: number
  change: Change
  release: Release | null
  owners: readonly Ref[]
}

export interface Journal extends Operation {
  phase: 'prepared' | 'staged' | 'switching' | 'activated' | 'healthy' | 'restored' | 'removing' | 'committed'
  candidate?: Ref
  previous?: Ref
}

export interface InstallationRecord {
  installationId: Ref
  revision: number
  owners: readonly Ref[]
  // Retain the high water mark even after the last owner uninstalls.
  highWater: Release | null
  current: Ref | null
  journal: Journal | null
  last: Operation | null
}

export interface LockedStore {
  read(): Promise<InstallationRecord>
  /** Atomic durable compare-and-swap. Resolve only after syncing the journal. */
  save(expectedRevision: number, next: InstallationRecord): Promise<void>
}

export interface InstallerOptions {
  /** Bound to the local authenticated profile. Store is scoped by OS user, product and channel. */
  owner: Ref
  store: {
    locked<T>(fn: (store: LockedStore) => Promise<T>): Promise<T>
    /** Fence the previous writer before recovering a journal from another process. */
    fenceAbandoned(journal: Journal): Promise<boolean>
  }
  /** Read the immutable bundled triplet and trust pins from the verified Host release. */
  distribution(signal: AbortSignal): Promise<{ input: Distribution; trust: DistributionTrust } | null>
  /** Stage only the supplied bytes. Verify refs against persisted manifest and OS ownership. */
  createInstallation(distribution?: VerifiedDistribution, operation?: Operation): PlatformInstallation
  /** Check local authority and consume any single-use confirmation, bound to the full operation.
   * For rollback require signed authorization of this exact earlier archive and new sequence. */
  authorize(operation: Operation, proof: Ref | undefined, signal: AbortSignal): Promise<boolean>
  /** Outside the installation lock. Validate storage, revoke admissions, drain and invalidate
   * plans. For shared uninstall, disable and revoke only this profile. Never restart old tasks. */
  drain(operation: Operation, signal: AbortSignal): Promise<Ref | null>
  /** Under lock: recheck the ticket, all affected owners, leases and storage compatibility. */
  maintenanceValid(operation: Operation, ticket: Ref, status: InstallationStatus): Promise<boolean>
  /** Prove quiescence and resolve the durable platform undo record after interrupted activation.
   * Return null only with proof no switch occurred. Throw on ambiguity or unsafe restore. */
  resolveRestore(journal: Journal): Promise<Ref | null>
  /** Idempotent cleanup of this operation's private files and maintenance ticket only. */
  cleanup(journal: Journal): Promise<void>
  audit(event: { change: Change; revision: number; result: string }): void | Promise<void>
}

export class Refusal extends Error {}
export function insist(condition: unknown, code: string): asserts condition {
  if (!condition) throw new Refusal(code)
}
export function validRef(ref: unknown): ref is Ref {
  return typeof ref === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:+@-]{0,255}$/u.test(ref)
}

export function sameRequest(operation: Operation, ctx: ChangeContext, change: Change) {
  return (
    operation.owner === ctx.owner &&
    operation.requestId === ctx.requestId &&
    operation.expectedRevision === ctx.expectedRevision &&
    operation.change === change
  )
}

export async function reconcile(options: InstallerOptions, store: LockedStore, record: InstallationRecord) {
  const journal = record.journal
  if (!journal) return
  insist(
    journal.installationId === record.installationId &&
      validRef(journal.operationId) &&
      validRef(journal.owner) &&
      validRef(journal.requestId) &&
      journal.expectedRevision + (journal.phase === 'committed' ? 1 : 0) === record.revision,
    'RECOVERY_REQUIRED',
  )
  // A partially removed installation needs another confirmed uninstall, never a restore.
  insist(journal.phase !== 'removing', 'REMOVAL_PENDING')
  if (journal.phase === 'switching' || journal.phase === 'activated' || journal.phase === 'healthy') {
    insist(
      validRef(journal.candidate) && journal.candidate !== record.current && journal.change !== 'uninstall',
      'RECOVERY_REQUIRED',
    )
    const previous = await options.resolveRestore(journal)
    if (previous !== null) {
      insist(validRef(previous) && (!journal.previous || journal.previous === previous), 'RECOVERY_REQUIRED')
      await options.createInstallation().restore(previous, new AbortController().signal)
    } else insist(journal.phase === 'switching', 'RECOVERY_REQUIRED')
    await store.save(record.revision, { ...record, journal: { ...journal, phase: 'restored' } })
  } else insist(['committed', 'prepared', 'staged', 'restored'].includes(journal.phase), 'RECOVERY_REQUIRED')
  await options.cleanup(journal)
  await store.save(record.revision, { ...record, journal: null })
}
