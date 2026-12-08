import type { PackageManager } from '@agnes/package-manager'
import { decodeRuntimeTargetArtifact, parseSnapshotPluginLocator } from '@agnes/plugin-runtime/host'
import type { PackageUpdateParams } from '@agnes/protocol'
import type { PackageActivationAdapter, PackageActivationObservation } from './handler.js'
import type { StoredPackageOperation } from './operations.js'

export type PackageActivationInput = {
  profile: string
  packageId: string
  packageIds?: readonly string[]
  operationId: string
  operation: 'enable' | 'disable' | 'update' | 'rollback' | 'remove'
  rollbackTargetDigest?: string
  signal: AbortSignal
  admission?: import('@agnes/protocol').PermissionEffectAdmission
}

type RestoreDeps = {
  manager: Pick<PackageManager, 'inventory' | 'rollback'>
  activation: Pick<PackageActivationAdapter, 'actual' | 'reconcile' | 'previousTarget'>
  markRestoring(targetIntegrity: string): Promise<void>
}

export function isRestoringUpdate(record: StoredPackageOperation): boolean {
  return record.request.kind === 'update' && record.recovery?.rollbackTargetIntegrity !== undefined
}

/** Compensate only an installed single update with a matching, previously trusted rollback target. */
export async function restoreFailedUpdate(
  deps: RestoreDeps,
  record: StoredPackageOperation,
  directory: string,
  signal: AbortSignal,
): Promise<PackageActivationObservation | undefined> {
  if (record.request.kind !== 'update') return
  const { id, activation, expectedIntegrity, dependents } = record.request.params as PackageUpdateParams
  if (!activation || dependents?.length) return
  const { profile, operationId } = record.operation
  const recovery = record.recovery?.rollbackTargetIntegrity
  try {
    const row = (await deps.manager.inventory(directory)).packages.find((pkg) => pkg.id === id)
    if (!row) return
    if (recovery && row.entry.integrity === recovery && row.enabled && row.trusted) {
      const actual = await deps.activation.actual(profile, id)
      return typeof actual === 'string' ? { actual } : (actual ?? { actual: 'unavailable' })
    }

    const target = row.verifiedRollbackTarget
    const trust = row.entry.previous?.trustDecision
    if (
      row.entry.integrity !== expectedIntegrity ||
      !target ||
      target.integrity !== activation.expectedInstalledIntegrity ||
      (recovery && target.integrity !== recovery) ||
      trust?.integrity !== target.integrity ||
      trust.capabilityHash !== target.capabilityHash
    )
      return

    const previous = deps.activation.previousTarget?.()
    if (!previous) return
    const snapshots = decodeRuntimeTargetArtifact(previous)
      .tree.rows.map((row) => parseSnapshotPluginLocator(row.plugin))
      .filter((locator) => locator?.packageId === id)
    if (!snapshots.length || snapshots.some((locator) => locator?.snapshotId !== target.integrity)) return

    if (!recovery) await deps.markRestoring(target.integrity)
    await deps.manager.rollback(directory, id, {
      expectedTargetIntegrity: target.integrity,
      activation: {
        expectedInstalledIntegrity: expectedIntegrity,
        trust: { integrity: target.integrity, capabilityHash: target.capabilityHash },
      },
    })
    const { error, ...observed } = await deps.activation.reconcile({
      profile,
      packageId: id,
      operationId,
      operation: 'rollback',
      rollbackTargetDigest: previous.digest,
      signal,
    })
    return error ? undefined : observed
  } catch {
    return undefined
  }
}
