import { createHash } from 'node:crypto'
import { satisfiesApiRange } from '@agnes/extension-api'
import type {
  InstalledInventory,
  InstalledPackage,
  PackageManager,
  PackageSource,
} from '@agnes/package-manager'
import { jcs, type PackageActivationRequest, type PackageUpdateParams } from '@agnes/protocol'
import type { PackageOperationRecovery, StoredPackageOperation } from './operations.js'

type Updates = NonNullable<PackageUpdateParams['dependents']>
type UpdateTargets = NonNullable<PackageOperationRecovery['updateTargets']>
type UpdateCandidate = Parameters<
  NonNullable<Parameters<PackageManager['update']>[3]['beforeCommit']>
>[0][number]

function sourceIdentity(source: PackageSource, location?: string): string {
  return createHash('sha256')
    .update(jcs([source.type, source.ref, location ?? null]))
    .digest('hex')
}

function preparedUpdateTargets(candidates: readonly UpdateCandidate[]): UpdateTargets {
  return candidates.map(({ id, source, resolvedLocation }) => ({
    id,
    source,
    identity: sourceIdentity(source, resolvedLocation),
  }))
}

function reviewedUpdateSource(
  id: string,
  source: PackageSource,
  targets: UpdateTargets | undefined,
): PackageSource {
  return targets?.find((row) => row.id === id)?.source ?? source
}

const movingGitRef = (source: PackageSource) => source.type === 'git' && !/#[a-f0-9]{40}$/.test(source.ref)

function sourceApplied(pkg: InstalledPackage, expected: PackageSource, targets: UpdateTargets | undefined) {
  const { source, provenance } = pkg.entry
  const target = targets?.find((row) => row.id === pkg.id)
  if (target) return target.identity === sourceIdentity(source, provenance?.resolvedLocation)
  if (expected.type === 'file' || expected.type === 'path' || expected.type === 'workspace') return false
  return source.type === expected.type && source.ref === expected.ref && !movingGitRef(expected)
}

/** Replay the resolved sources after preparation, including immutable commits accepted for Git tags. */
export function reviewedUpdate(
  record: StoredPackageOperation,
  save: (targets: UpdateTargets) => Promise<unknown>,
) {
  const { params } = record.request
  const prepared = record.recovery?.updateTargets
  const id = params.id as string
  const source = params.source as PackageSource
  const dependents = params.dependents as Updates | undefined
  if (
    !prepared &&
    (record.operation.state === 'switching' || record.operation.progress >= 90) &&
    (movingGitRef(source) || dependents?.some((candidate) => movingGitRef(candidate.source)))
  )
    throw { code: 'E_PACKAGE_PREVIEW_STALE' }
  const activation = params.activation as PackageActivationRequest | undefined
  const options: Parameters<PackageManager['update']>[3] = {
    expectedIntegrity: params.expectedIntegrity as string,
    ...(activation
      ? {
          activation: {
            expectedInstalledIntegrity: activation.expectedInstalledIntegrity,
            trust: activation.trust,
          },
        }
      : {}),
    ...(dependents
      ? {
          dependents: dependents.map((candidate) => ({
            ...candidate,
            source: reviewedUpdateSource(candidate.id, candidate.source, prepared),
          })),
        }
      : {}),
    beforeCommit: async (candidates) => {
      const targets = preparedUpdateTargets(candidates)
      if (prepared) {
        if (jcs(targets) !== jcs(prepared)) throw { code: 'E_PACKAGE_PREVIEW_STALE' }
      } else await save(targets)
    },
  }
  return { id, source: reviewedUpdateSource(id, source, prepared), options }
}
export async function assertDependentBaselines(
  params: Record<string, unknown>,
  check: (params: Record<string, unknown>) => Promise<void>,
): Promise<void> {
  if (params.dependents === undefined) return
  if (!params.activation) throw { code: 'E_PACKAGE_STATE' }
  for (const dependent of params.dependents as Updates) {
    if (dependent.activation.trust.integrity !== dependent.expectedIntegrity)
      throw { code: 'E_PACKAGE_PREVIEW_STALE' }
    await check({ id: dependent.id, ...dependent.activation })
  }
}
export function reviewedUpdatesApplied(
  params: Record<string, unknown>,
  inventory: InstalledInventory,
  parent: InstalledPackage,
  targets: UpdateTargets | undefined,
): boolean {
  if (
    parent.entry.integrity !== params.expectedIntegrity ||
    !sourceApplied(parent, params.source as PackageSource, targets)
  )
    return false
  if (!params.dependents) return true
  const candidates = params.dependents as Updates
  if (new Set([parent.id, ...candidates.map((candidate) => candidate.id)]).size !== candidates.length + 1)
    return false
  return candidates.every((candidate) =>
    inventory.packages.some(
      (pkg) =>
        pkg.id === candidate.id &&
        pkg.entry.integrity === candidate.expectedIntegrity &&
        sourceApplied(pkg, candidate.source, targets) &&
        pkg.trusted &&
        !pkg.blockers.length &&
        Object.hasOwn(pkg.entry.dependencies, parent.id) &&
        satisfiesApiRange(pkg.entry.dependencies[parent.id] ?? '', parent.entry.version) &&
        pkg.capabilityHash === candidate.activation.trust.capabilityHash,
    ),
  )
}
