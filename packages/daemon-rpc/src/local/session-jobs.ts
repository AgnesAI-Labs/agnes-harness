import { createHash } from 'node:crypto'
import type { CallContext, ConnectionState, LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import { checkPermissionTurn } from '@agnes/daemon-foundation/registry'
import { ActivationInProgressError } from '@agnes/host'
import {
  type ExtensionCallParams,
  publicErrorReason,
  rpcError,
  type SessionJobsControlParams,
  type SessionJobsReadIfChangedParams,
  type SessionJobsReadIfChangedResult,
  type SessionJobsReadParams,
  type SessionJobsReadResult,
  validateMethod,
} from '@agnes/protocol'
import { type ExtensionMethodsContext, executeJournaledEffect } from './methods/extensions.js'

export type SessionJobServices = Pick<
  ExtensionMethodsContext,
  'activationBarrier' | 'journal' | 'commandQueue' | 'callService' | 'inspectService'
> &
  Pick<import('@agnes/host').Host, 'resolveService'>

const jobsReadMethod = '_agnes/v1/session.jobs.read'
export const jobsReadIfChangedMethod = '_agnes/v1/session.jobs.readIfChanged'
const jobsReadOffers = new WeakMap<ConnectionState, { credential?: ConnectionState['credential'] }>()

export function negotiateJobsReadIfChanged(conn: ConnectionState, offered: unknown) {
  const registration = jobsReadOffers.get(conn)
  if (offered !== true || !registration || !conn.authKind || !conn.credential) return {}
  registration.credential = conn.credential
  return { jobsReadIfChanged: true as const }
}

export function supportsJobsReadIfChanged(conn: ConnectionState): boolean {
  return !!(
    conn.initialized &&
    conn.authKind &&
    conn.credential &&
    jobsReadOffers.get(conn)?.credential === conn.credential
  )
}

export function registerSessionJobs(
  ep: LocalEndpoint,
  services: SessionJobServices | undefined,
  requireOwner: (method: string, sessionId: string, call: CallContext) => void,
  permissionScope?: object,
): void {
  if (services) jobsReadOffers.set(ep.conn, {})
  const invoke = async (
    operation: 'read' | 'control',
    p: SessionJobsReadParams | SessionJobsControlParams,
    call: CallContext,
    verify?: () => void,
  ) => {
    if (verify) verify()
    else requireOwner(`session.jobs.${operation}`, p.sessionId, call)
    if (!services || !call.conn.credential) throw rpcError('CAPABILITY_DENIED')
    let invocation: ReturnType<SessionJobServices['activationBarrier']['admit']>
    try {
      invocation = services.activationBarrier.admit('service')
    } catch (error) {
      if (error instanceof ActivationInProgressError)
        throw rpcError('OVERLOADED', { reason: error.reason, operationId: error.operationId })
      throw error
    }
    return invocation.run(async () => {
      const binding = await services.resolveService(p.sessionId, ['jobs.read', 'jobs.control'])
      if (!binding) throw rpcError('CAPABILITY_DENIED')
      verify?.()
      const { extension } = binding
      const credential = (name: string) =>
        Object.freeze({
          kind: 'surface-service',
          source: 'session-workbench',
          subjectCredential: call.conn.credential,
          grants: [{ extension, name, range: '*' }],
        })
      const name = `jobs.${operation}`
      const { sessionId, ...fields } = p
      const input: ExtensionCallParams = {
        sessionId,
        extension,
        service: name,
        input:
          operation === 'read'
            ? fields
            : Object.fromEntries(Object.entries(fields).filter(([key]) => key !== 'commandId')),
        ...('commandId' in p ? { commandId: p.commandId } : {}),
      }
      const proof = credential(name)
      // The fixed query carries no commandId: Host rejects an effect before dispatch. A second
      // inspection would repeat the same authority check and workspace admission on every poll.
      if (operation === 'read') return (await services.callService(input, proof, call.signal)).output
      const inspection = await services.inspectService(input, proof, call.signal)
      if (inspection.kind !== 'effect') throw rpcError('CAPABILITY_DENIED')
      const control = p as SessionJobsControlParams
      if (control.operation !== 'open' && control.operation !== 'run') {
        const snapshot = (
          await services.callService(
            { sessionId, extension, service: 'jobs.read', input: {} },
            credential('jobs.read'),
            call.signal,
          )
        ).output
        const jobs = snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot) && snapshot.jobs
        // The session owner (checked above) drives its own human terminals and may stop, but not
        // otherwise drive, the agent's jobs in this session.
        if (
          !Array.isArray(jobs) ||
          !jobs.some(
            (job) =>
              job &&
              typeof job === 'object' &&
              !Array.isArray(job) &&
              job.id === control.jobId &&
              (job.owner === 'human' || (job.owner === 'agent' && control.operation === 'kill')) &&
              job.ownerSessionId === sessionId,
          )
        )
          throw rpcError('CAPABILITY_DENIED')
      }
      const result = await executeJournaledEffect({
        ...services,
        params: { ...input, commandId: control.commandId },
        credential: proof,
        signal: call.signal,
        serviceId: `service:session-jobs:${sessionId}`,
        identity: {
          principalId: call.conn.principalId,
          clientId: call.conn.clientId,
          sessionId: `session-jobs:${sessionId}`,
          commandId: control.commandId,
        },
        bindingKind: 'session.jobs.control',
      })
      if (control.operation === 'open') {
        const refusal = (result.output as { openRefused?: unknown } | null)?.openRefused
        const code = 'SANDBOX_UNAVAILABLE'
        const reason = publicErrorReason({ code, reason: refusal })
        if (refusal === 'sandbox-unavailable' || reason)
          throw rpcError('SEMANTIC_REJECTED', { code, ...(reason ? { reason } : {}) })
      }
      return result
    })
  }

  for (const operation of ['read', 'control'] as const)
    ep.register(`_agnes/v1/session.jobs.${operation}`, (params, call) =>
      invoke(operation, params as SessionJobsReadParams | SessionJobsControlParams, call),
    )

  ep.register(jobsReadIfChangedMethod, async (params, call): Promise<SessionJobsReadIfChangedResult> => {
    const { ifVersion, ...read } = params as SessionJobsReadIfChangedParams
    const verify = () => {
      if (!supportsJobsReadIfChanged(call.conn)) throw rpcError('CAPABILITY_DENIED')
      if (call.signal.aborted) throw rpcError('REQUEST_TIMEOUT')
      checkPermissionTurn(read.sessionId, permissionScope)
      requireOwner('session.jobs.read', read.sessionId, call)
    }
    const output = await invoke('read', read, call, verify)
    verify()
    const checked = validateMethod(jobsReadMethod, 'result', output ?? {})
    if (!checked.ok)
      throw rpcError('INTERNAL_ERROR', {
        code: 'RESULT_INVALID',
        method: jobsReadIfChangedMethod,
        errors: checked.errors,
      })
    const snapshot = output as SessionJobsReadResult
    // Use the same JSON serialization as the wire, including property and array order.
    const version = createHash('sha256')
      .update(JSON.stringify([read.sessionId, read.jobId, snapshot]))
      .digest('hex')
    call.beforeRespond?.(verify)
    return ifVersion === version ? { changed: false, version } : { changed: true, version, snapshot }
  })
}
