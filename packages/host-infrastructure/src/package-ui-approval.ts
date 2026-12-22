import { type BigIntStats, constants, readFileSync, statSync, watch } from 'node:fs'
import { join } from 'node:path'
import { capabilityHash, type Lockfile, lockPath, readLock, readPackageUiEpoch } from '@agnes/package-manager'
import { jcs, sha256Hex } from '@agnes/protocol'
import { MAX_CONFIG_BYTES, PACKAGE_UI_APPROVALS_FILE } from './configuration-storage.js'
import { type PackageUiApprovalJournal, parsePackageUiApprovalJournal } from './package-ui-journal.js'

export { createPackageUiStorage } from './configuration-storage.js'
export {
  type AdditiveUiGrant,
  type AdditiveUiOperationRecord,
  type PackageUiApprovalJournal,
  parsePackageUiApprovalJournal,
} from './package-ui-journal.js'

export function additiveUiBindingDigest(profile: string, grant: unknown): string {
  return sha256Hex(jcs(['approved-additive', profile, grant]))
}

type Proof = { packageId: string; rowId: string; bindingDigest: string; integrity: string }
const revisionOf = ({ dev, ino, size, ctimeNs }: BigIntStats) => `${dev}:${ino}:${size}:${ctimeNs}`

/** Checks committed approval without taking the package lock. Only verified loss has a revocation code. */
export function createPackageUiApprovalAssertion(directory: string, profile: string): (proof: Proof) => void {
  const path = join(directory, PACKAGE_UI_APPROVALS_FILE)
  const lockFile = lockPath(directory)
  let revision: string | undefined
  let grants: ReadonlyMap<string, PackageUiApprovalJournal['grants'][number]> | undefined
  let lockSnapshot: { key: string; lock: Lockfile } | undefined
  const allowed = (proof: Proof): boolean | undefined => {
    try {
      const stat = statSync(path, { bigint: true })
      if (stat.size > BigInt(MAX_CONFIG_BYTES)) return
      const current = revisionOf(stat)
      if (revision !== current) {
        const snapshot = parsePackageUiApprovalJournal(
          JSON.parse(
            readFileSync(path, { encoding: 'utf8', flag: constants.O_RDONLY | constants.O_NOFOLLOW }),
          ),
        )
        grants = new Map(
          snapshot.grants.map((record) => [additiveUiBindingDigest(profile, record.grant), record]),
        )
        revision = current
      }
      const record = grants?.get(proof.bindingDigest)
      if (!record || record.grant.packageId !== proof.packageId || record.grant.rowId !== proof.rowId)
        return false
      const key = revisionOf(statSync(lockFile, { bigint: true }))
      if (!lockSnapshot || lockSnapshot.key !== key) {
        const lock = readLock(directory, { profile, agnesVersion: '0.0.0' })
        if (lock.profile !== profile || lock.resolvedProfileHash === null) return
        lockSnapshot = { key, lock }
      }
      const { packages } = lockSnapshot.lock
      const entry = Object.hasOwn(packages, proof.packageId) ? packages[proof.packageId] : undefined
      const { grant } = record
      const currentApproval =
        !!entry?.state.enabled &&
        !!entry.state.trusted &&
        entry.integrity === proof.integrity &&
        grant.integrity === entry.integrity &&
        grant.version === entry.version &&
        grant.treeIntegrity === entry.treeIntegrity &&
        grant.capabilityHash === capabilityHash(entry) &&
        jcs(grant.source) === jcs(entry.source) &&
        record.epoch === readPackageUiEpoch(directory, proof.packageId, entry)
      // A later lock publication can change which installed entry an epoch belongs to.
      if (key === revisionOf(statSync(lockFile, { bigint: true }))) return currentApproval
    } catch {
      // An unavailable snapshot cannot prove revocation.
    }
  }
  return (proof) => {
    const current = allowed(proof)
    if (current === true) return
    const error = new Error('additive-ui-stream-refused')
    throw current === false ? Object.assign(error, { code: 'ADDITIVE_UI_REVOKED' }) : error
  }
}

type StreamLease = { signal: AbortSignal; assertCurrent(): void }
export type PackageUiStreamAuthority = (proof: Proof, consumer: AbortSignal) => StreamLease

/** Recheck disk authority synchronously as well as when the watcher delivers changes. */
export function createPackageUiStreamAuthority(
  directory: string,
  profile: string,
  lifetime: AbortSignal,
): PackageUiStreamAuthority {
  const leases = new Map<string, { proof: Proof; controller: AbortController; consumers: number }>()
  const assertApproval = createPackageUiApprovalAssertion(directory, profile)
  const lockFile = lockPath(directory)
  let unavailable = false
  const assertProof = (proof: Proof) => {
    if (unavailable || lifetime.aborted) throw new Error('additive-ui-stream-refused')
    assertApproval(proof)
  }
  const reconcile = () => {
    for (const [key, { controller, proof }] of leases) {
      try {
        assertProof(proof)
      } catch {
        leases.delete(key)
        controller.abort()
      }
    }
  }
  const watcher = watch(directory, { persistent: false, signal: lifetime }, (_event, filename) => {
    if (
      filename === null ||
      filename === PACKAGE_UI_APPROVALS_FILE ||
      filename.startsWith('.agnes-additive-ui-') ||
      join(directory, filename) === lockFile
    )
      reconcile()
  })
  watcher.on('error', () => {
    unavailable = true
    reconcile()
  })
  lifetime.addEventListener(
    'abort',
    () => {
      unavailable = true
      reconcile()
    },
    { once: true },
  )
  return (proof, consumer) => {
    const assertCurrent = () => {
      consumer.throwIfAborted()
      assertProof(proof)
    }
    assertCurrent()
    let lease = leases.get(proof.bindingDigest)
    if (!lease) {
      lease = { proof, controller: new AbortController(), consumers: 0 }
      leases.set(proof.bindingDigest, lease)
    }
    const subscribed = lease
    subscribed.consumers++
    consumer.addEventListener(
      'abort',
      () => {
        if (--subscribed.consumers === 0 && leases.get(proof.bindingDigest) === subscribed)
          leases.delete(proof.bindingDigest)
      },
      { once: true },
    )
    return { signal: AbortSignal.any([consumer, subscribed.controller.signal]), assertCurrent }
  }
}
