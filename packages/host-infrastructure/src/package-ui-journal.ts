import {
  type AdditiveUiApproval,
  type AdditiveUiOperationOutcome,
  type PackageSource,
  validateAgainst,
  validatePackageAdminCall,
} from '@agnes/protocol'
import { AdditiveUiOperationOutcome as OperationOutcomeSchema } from '@agnes/protocol/gen/package-admin'

export type AdditiveUiGrant = Readonly<
  AdditiveUiApproval & {
    version: string
    source: PackageSource
    integrity: string
    treeIntegrity: string
    capabilityHash: string
    declarationDigest: string
    closureDigest: string
    pages: readonly string[]
  }
>

type GrantRecord = { epoch: number; grant: AdditiveUiGrant; reviewId: string; actor: string }
export type AdditiveUiOperationRecord = { id: string; reviewId: string; outcome?: AdditiveUiOperationOutcome }
type Revocation = { approvalId: string; actor: string }
type Decision = { packageId: string; id: string }
export type PackageUiApprovalJournal = {
  version: 1
  grants: GrantRecord[]
  operations: AdditiveUiOperationRecord[]
  revocations: Revocation[]
  decisions: Decision[]
}

const DIGEST = /^(?:sha256-)?[a-f0-9]{64}$/

function validGrantRecord(value: unknown): value is GrantRecord {
  if (
    !value ||
    typeof value !== 'object' ||
    !('epoch' in value) ||
    typeof value.epoch !== 'number' ||
    !Number.isSafeInteger(value.epoch) ||
    value.epoch < 0 ||
    !('reviewId' in value) ||
    typeof value.reviewId !== 'string' ||
    !('actor' in value) ||
    typeof value.actor !== 'string' ||
    !('grant' in value) ||
    !value.grant ||
    typeof value.grant !== 'object'
  )
    return false
  const grant = value.grant
  if (
    !('source' in grant) ||
    !('version' in grant) ||
    !('integrity' in grant) ||
    !('pages' in grant) ||
    !('treeIntegrity' in grant) ||
    typeof grant.treeIntegrity !== 'string' ||
    !DIGEST.test(grant.treeIntegrity) ||
    !('capabilityHash' in grant) ||
    typeof grant.capabilityHash !== 'string' ||
    !DIGEST.test(grant.capabilityHash) ||
    !('declarationDigest' in grant) ||
    typeof grant.declarationDigest !== 'string' ||
    !DIGEST.test(grant.declarationDigest) ||
    !('closureDigest' in grant) ||
    typeof grant.closureDigest !== 'string' ||
    !DIGEST.test(grant.closureDigest)
  )
    return false
  const {
    source,
    version,
    integrity,
    pages,
    treeIntegrity: _tree,
    capabilityHash: _cap,
    declarationDigest: _descriptor,
    closureDigest: _closure,
    ...approval
  } = grant
  if (!validatePackageAdminCall('_agnes/v1/additiveUi.approve', 'result', approval).ok) return false
  const { approvalId: id, packageId, rowId, moduleClientId } = approval as AdditiveUiApproval
  return validatePackageAdminCall('_agnes/v1/additiveUi.preview', 'result', {
    review: { id, packageId, rowId, moduleClientId, source, version, integrity, pages, hasStyles: false },
  }).ok
}

function validJournal(value: unknown): value is PackageUiApprovalJournal {
  if (
    !value ||
    typeof value !== 'object' ||
    !('version' in value) ||
    value.version !== 1 ||
    !('grants' in value) ||
    !Array.isArray(value.grants) ||
    !('operations' in value) ||
    !Array.isArray(value.operations) ||
    !('decisions' in value) ||
    !Array.isArray(value.decisions) ||
    !('revocations' in value) ||
    !Array.isArray(value.revocations)
  )
    return false
  const { grants, operations, decisions, revocations } = value
  return (
    grants.every(validGrantRecord) &&
    operations.every(
      (record: unknown) =>
        !!record &&
        typeof record === 'object' &&
        'id' in record &&
        typeof record.id === 'string' &&
        'reviewId' in record &&
        typeof record.reviewId === 'string' &&
        (!('outcome' in record) || validateAgainst(OperationOutcomeSchema, record.outcome).ok),
    ) &&
    revocations.every(
      (record: unknown) =>
        !!record &&
        typeof record === 'object' &&
        'approvalId' in record &&
        typeof record.approvalId === 'string' &&
        'actor' in record &&
        typeof record.actor === 'string',
    ) &&
    decisions.every(
      (record: unknown) =>
        !!record &&
        typeof record === 'object' &&
        'packageId' in record &&
        typeof record.packageId === 'string' &&
        'id' in record &&
        typeof record.id === 'string',
    ) &&
    new Set(grants.map((record) => record.grant.packageId)).size === grants.length &&
    new Set(operations.map((record) => record.id)).size === operations.length &&
    new Set(decisions.map((record) => record.packageId)).size === decisions.length &&
    grants.every(({ grant }) =>
      decisions.some(({ packageId, id }) => grant.packageId === packageId && grant.approvalId === id),
    )
  )
}

export function parsePackageUiApprovalJournal(value: unknown): PackageUiApprovalJournal {
  if (value === undefined) return { version: 1, grants: [], operations: [], revocations: [], decisions: [] }
  if (!validJournal(value)) throw new Error('Invalid additive UI approval store')
  return value
}
