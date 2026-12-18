import type { RuntimeConvergenceRow } from '@agnes/plugin-runtime/host'
import {
  HostDependencyMissing,
  type HostPublicationReport,
  type MissingServicesByRow,
  recordPublicationCause,
} from '../lifecycle/host-facade.js'
import type { CompositionContainer } from './composition-selection.js'

const waitingForServices = /^waiting for services?: /

function checkConvergence(report: unknown): void {
  if (!report || typeof report !== 'object' || !('ok' in report) || report.ok !== false) return
  const rows =
    'rows' in report && Array.isArray(report.rows) ? (report.rows as readonly RuntimeConvergenceRow[]) : []
  const waiting = rows.filter((row) => row.state !== 'active' && row.state !== 'disabled')
  if (
    waiting.length &&
    waiting.every((row) => row.state === 'pending' && waitingForServices.test(row.reason ?? ''))
  ) {
    throw new HostDependencyMissing(
      waiting.map((row) => [row.id, (row.reason ?? '').replace(waitingForServices, '').split(', ')]),
    )
  }
  throw new Error('Container did not converge; inspect ordinaryConvergence for row failures')
}

export async function publishToCompositions(
  containers: Iterable<CompositionContainer>,
  operation: HostPublicationReport['operation'],
  apply: (container: CompositionContainer) => Promise<unknown>,
): Promise<{ report: HostPublicationReport; failure: unknown }> {
  const results: HostPublicationReport['containers'][number][] = []
  const missingServices: MissingServicesByRow[number][] = []
  let failure: unknown
  for (const container of containers) {
    // Changes outside the runtime target require reapplying it in full on the next publication.
    if (operation !== 'runtime-target') delete container.applied
    try {
      checkConvergence(await apply(container))
      results.push({ compositionHash: container.tree.hash, status: 'applied' })
    } catch (error) {
      if (error instanceof HostDependencyMissing) {
        missingServices.push(...error.missingServices)
        failure ??= error
      } else if (failure === undefined || failure instanceof HostDependencyMissing) {
        failure = error
      }
      results.push({ compositionHash: container.tree.hash, status: 'failed', error: String(error) })
    }
  }
  const dependencyFailure = failure instanceof HostDependencyMissing
  const effectiveFailure = dependencyFailure ? new HostDependencyMissing(missingServices) : failure
  return {
    report: recordPublicationCause(
      Object.freeze({
        operation,
        ok: results.every((result) => result.status === 'applied'),
        recovery: 'retry-same-input' as const,
        ...(dependencyFailure ? { failurePhase: 'dependency-missing' as const, missingServices } : {}),
        containers: Object.freeze(results.map((result) => Object.freeze(result))),
      }),
      effectiveFailure,
    ),
    failure: effectiveFailure,
  }
}
