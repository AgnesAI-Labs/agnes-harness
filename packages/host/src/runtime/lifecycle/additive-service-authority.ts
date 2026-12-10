import { join } from 'node:path'
import { agnesHome } from '@agnes/host-common/paths'
import type { ServiceDispatchGuard } from '@agnes/host-extensions/ext-host/service-invocation'
import { createPackageUiApprovalAssertion } from '@agnes/host-infrastructure/package-ui-approval'
import { rpcError } from '@agnes/protocol'
import type { Host } from './host.js'
import { hostInspectionSource } from './host-facade.js'

/** Server-only attestation from a fresh, exact browser roster row, not a service RPC parameter. */
export type AdditiveServiceProof = Readonly<{
  profile: string
  packageId: string
  rowId: string
  bindingDigest: string
  integrity: string
  extension: string
  service: string
  backendRows: readonly string[]
}>

export type AdditiveServiceAdmission = Readonly<{
  proof: AdditiveServiceProof
  revalidate(): Promise<void>
}>

const assertions = new WeakMap<
  Host,
  { directory: string; assertCurrent: ReturnType<typeof createPackageUiApprovalAssertion> }
>()

/** Runs synchronously at the Host's dispatch point, after ordinary principal and service checks. */
export function additiveServiceGuard(
  host: Host,
  proof: unknown,
  directory = join(agnesHome(process.env), 'profiles', host.profile.name),
): ServiceDispatchGuard {
  return (entry, source) => {
    if (
      source !== 'client-web' ||
      !proof ||
      typeof proof !== 'object' ||
      !('profile' in proof) ||
      proof.profile !== host.profile.name ||
      !('packageId' in proof) ||
      proof.packageId !== entry.packageId ||
      !('integrity' in proof) ||
      proof.integrity !== entry.integrity ||
      !('extension' in proof) ||
      proof.extension !== entry.owner ||
      !('service' in proof) ||
      proof.service !== entry.capability.name ||
      !('rowId' in proof) ||
      typeof proof.rowId !== 'string' ||
      !('bindingDigest' in proof) ||
      typeof proof.bindingDigest !== 'string' ||
      !('backendRows' in proof) ||
      !Array.isArray(proof.backendRows) ||
      proof.backendRows.length === 0
    )
      throw rpcError('CAPABILITY_DENIED')
    try {
      const report = hostInspectionSource(host).ordinaryConvergence()
      if (
        report.ok &&
        proof.backendRows.every((id: unknown) =>
          report.rows.some((row) => row.id === id && row.state === 'active'),
        )
      ) {
        let assertion = assertions.get(host)
        if (assertion?.directory !== directory) {
          assertion = {
            directory,
            assertCurrent: createPackageUiApprovalAssertion(directory, host.profile.name),
          }
          assertions.set(host, assertion)
        }
        assertion.assertCurrent({
          packageId: entry.packageId,
          integrity: entry.integrity,
          rowId: proof.rowId,
          bindingDigest: proof.bindingDigest,
        })
        return
      }
    } catch {
      // Unavailable runtime or approval evidence cannot authorize dispatch.
    }
    throw rpcError('CAPABILITY_DENIED')
  }
}
