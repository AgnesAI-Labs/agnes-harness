import { randomUUID } from 'node:crypto'
import { type SeamImplementations, type WorkspaceInvocationView, withTimeout } from '@agnes/core'
import { type ServiceContext, satisfiesApiRange } from '@agnes/extension-api'
import type { AuditSink } from '@agnes/host-infrastructure/audit'
import {
  type ExtensionCallParams,
  type ExtensionCallResult,
  inspectJsonData,
  rpcError,
  validateAgainst,
  validateMethod,
} from '@agnes/protocol'
import { Actor } from '@agnes/protocol/gen/authz'
import { SupersededProfileResourceError } from '../profile/activation.js'
import { frozenJson } from './frozen-json.js'
import { serviceControls } from './service-controls.js'
import type { ServiceRegistration, ServiceRegistry } from './services.js'

/** Supplied by the trusted embedding at assembly, never by a wire request or author. */
export interface ServiceAuthority {
  resolve(credential: unknown): Promise<{
    source: string
    /** Validated by the authenticated ingress using durable session ownership, never copied from input. */
    sessionReads?: readonly string[]
    subjectCredential: unknown
    grants: readonly { extension: string; name: string; range: string }[]
  }>
}
/** A daemon-owned proof that an effect has already entered the durable command journal. This is
 * intentionally not part of ExtensionCallParams: a wire caller may name commandId, but cannot mint
 * the matching trusted admission. */
export type ServiceEffectAdmission = Readonly<{
  commandId: string
  handoff?: Pick<NonNullable<ServiceContext['handoff']>, 'sessionId' | 'taskRef'>
}>
export type ServiceDispatchGuard = (
  entry: Pick<ServiceRegistration, 'owner' | 'packageId' | 'integrity'> & {
    capability: Pick<ServiceRegistration['capability'], 'name'>
  },
  source: string,
) => void
export type ServiceInspection = Readonly<{ kind: 'query' | 'effect' }>
export type PreparedServiceInvocation = Readonly<{
  params: ExtensionCallParams
  entry: ServiceRegistration
}>
export type ServiceInvocationDeps = {
  registry: Pick<ServiceRegistry, 'resolve'>
  authority?: ServiceAuthority
  principals: SeamImplementations['principals']
  audit: AuditSink
  signal: AbortSignal
  /** Trusted pre-dispatch policy checks also run during effect inspection. */
  authorize?: (
    entry: ServiceRegistration,
    params: ExtensionCallParams,
    actor: ServiceContext['actor'],
    workspace: WorkspaceInvocationView,
    signal: AbortSignal,
  ) => Promise<void>
  /** Only journal-admitted effects of a row declaring wake receive this bound port. */
  bindWake?(
    entry: ServiceRegistration,
    session: NonNullable<ServiceContext['session']>,
    commandId: string,
    handoff?: true,
  ): Promise<import('@agnes/extension-api').WakeTarget>
  context(
    entry: ServiceRegistration,
    identity: Pick<
      ServiceContext,
      'actor' | 'source' | 'requestId' | 'signal' | 'timeoutMs' | 'session' | 'controlGrant'
    >,
    alive: () => void,
    workspace: WorkspaceInvocationView,
  ): ServiceContext
}

const preDispatchFailures = new WeakSet<object>()

/** Trusted callers use this only to decide whether an effect journal row can be abandoned. It is
 * intentionally process-local: public RPC errors do not reveal which authorization stage failed. */
export function isServicePreDispatchFailure(error: unknown): boolean {
  return !!error && typeof error === 'object' && preDispatchFailures.has(error)
}

/** Marks a trusted lifecycle failure that happened before author code could run. */
export function markServicePreDispatchFailure<T extends object>(error: T): T {
  preDispatchFailures.add(error)
  return error
}

export function serviceInvoker(deps: ServiceInvocationDeps) {
  const controls = serviceControls()
  const prepare = (input: ExtensionCallParams): PreparedServiceInvocation => {
    if (!validateMethod('_agnes/v1/extension.call', 'params', input).ok) throw rpcError('INVALID_PARAMS')
    const request = inspectJsonData(input, 1049600)
    if (!request.ok) throw rpcError('INVALID_PARAMS')
    const params = request.value as ExtensionCallParams
    const entry = deps.registry.resolve(params.extension, params.service)
    if (!entry) throw rpcError('CAPABILITY_DENIED')
    return Object.freeze({ params, entry })
  }
  const invoke = async (
    prepared: PreparedServiceInvocation,
    credential: unknown,
    workspace: WorkspaceInvocationView,
    signal?: AbortSignal,
    mode:
      | Readonly<{ kind: 'inspect' }>
      | Readonly<{ kind: 'control'; operationId: string }>
      | Readonly<{ kind: 'call'; admission?: ServiceEffectAdmission; guard?: ServiceDispatchGuard }> = {
      kind: 'call',
    },
  ): Promise<ExtensionCallResult | ServiceInspection | ReturnType<typeof controls.authorize>> => {
    const { params, entry } = prepared
    const cap = entry.capability,
      requestId = randomUUID(),
      ac = new AbortController()
    const combined = AbortSignal.any([ac.signal, deps.signal, entry.signal, ...(signal ? [signal] : [])])
    let active = true,
      admitted = false,
      outcome = 'INTERNAL_ERROR'
    let sourceId: string | undefined, actorId: string | undefined
    let commitControl: (() => void) | undefined
    const failures = new WeakMap<
      object,
      'CAPABILITY_DENIED' | 'INVALID_PARAMS' | 'REQUEST_TIMEOUT' | 'INTERNAL_ERROR'
    >()
    const fail = (code: 'CAPABILITY_DENIED' | 'INVALID_PARAMS' | 'REQUEST_TIMEOUT' | 'INTERNAL_ERROR') => {
      const error = rpcError(code)
      failures.set(error, code)
      return error
    }
    const timer = setTimeout(() => ac.abort(), cap.timeoutMs)
    const alive = () => {
      if (!active || combined.aborted) throw fail('REQUEST_TIMEOUT')
      try {
        admitted ? entry.assertRunning() : entry.assertAlive()
      } catch {
        throw fail('CAPABILITY_DENIED')
      }
    }
    const run = async (): Promise<
      ExtensionCallResult | ServiceInspection | ReturnType<typeof controls.authorize>
    > => {
      alive()
      if (!deps.authority) throw fail('CAPABILITY_DENIED')
      let source: Awaited<ReturnType<ServiceAuthority['resolve']>>
      try {
        source = await deps.authority.resolve(credential)
      } catch {
        throw fail('CAPABILITY_DENIED')
      }
      if (
        !source.source ||
        !source.grants.some(
          (grant) =>
            grant.extension === entry.owner &&
            grant.name === cap.name &&
            satisfiesApiRange(grant.range, entry.version),
        )
      )
        throw fail('CAPABILITY_DENIED')
      alive()
      sourceId = source.source
      let resolvedActor: ServiceContext['actor']
      try {
        resolvedActor = await deps.principals.resolve(source.subjectCredential, 'service')
      } catch {
        throw fail('CAPABILITY_DENIED')
      }
      const checkedActor = inspectJsonData(resolvedActor)
      if (!checkedActor.ok || !validateAgainst(Actor, checkedActor.value).ok) throw fail('CAPABILITY_DENIED')
      const actor = frozenJson(checkedActor.value) as ServiceContext['actor']
      actorId = actor.id
      alive()
      let decision: Awaited<ReturnType<ServiceInvocationDeps['principals']['authorize']>>
      try {
        decision = await deps.principals.authorize(actor, 'execute', {
          kind: 'datasource',
          id: `${entry.owner}/${cap.name}`,
        })
      } catch {
        throw fail('CAPABILITY_DENIED')
      }
      alive()
      if (decision.effect !== 'allow') throw fail('CAPABILITY_DENIED')
      if ((cap.scope ?? 'session') !== 'session') throw fail('CAPABILITY_DENIED')
      const input = inspectJsonData(params.input, 1048576)
      if (!input.ok || !entry.input(input.value)) throw fail('INVALID_PARAMS')
      try {
        await deps.authorize?.(entry, params, actor, workspace, combined)
      } catch {
        throw fail('CAPABILITY_DENIED')
      }
      alive()
      if (mode.kind === 'inspect') return { kind: cap.kind }
      if (mode.kind === 'control') {
        try {
          return controls.authorize(entry, params, mode.operationId, actor, sourceId!)
        } catch {
          throw fail('CAPABILITY_DENIED')
        }
      }
      if (cap.kind === 'effect') {
        if (!params.commandId) throw fail('INVALID_PARAMS')
        if (mode.admission?.commandId !== params.commandId) throw fail('CAPABILITY_DENIED')
        if (
          mode.admission?.handoff &&
          (!mode.guard ||
            mode.admission.handoff.sessionId !== params.sessionId ||
            entry.declaredCapabilities?.wake !== true ||
            !deps.bindWake)
        )
          throw fail('CAPABILITY_DENIED')
      } else if (mode.admission) throw fail('CAPABILITY_DENIED')
      const control = cap.kind === 'effect' ? controls.prepare(entry, params, actor, sourceId!) : undefined
      const baseContext = deps.context(
        entry,
        {
          actor,
          source: sourceId,
          requestId,
          signal: combined,
          timeoutMs: cap.timeoutMs,
          session: { key: params.sessionId, lane: 'main', workspaceRoot: workspace.root, turn: 0, step: 0 },
          ...(control ? { controlGrant: control.grant } : {}),
        },
        alive,
        workspace,
      )
      alive()
      try {
        mode.guard?.(entry, source.source)
      } catch {
        throw fail('CAPABILITY_DENIED')
      }
      entry.consume()
      admitted = true
      const bindWake = deps.bindWake
      const targetSession = baseContext.session
      const effectCommandId = params.commandId
      const handoff = mode.admission?.handoff
      const bind =
        cap.kind === 'effect' &&
        entry.declaredCapabilities?.wake === true &&
        bindWake &&
        targetSession &&
        effectCommandId
          ? async (first?: true) => {
              alive()
              const target = await bindWake(entry, targetSession, effectCommandId, first)
              alive()
              return target
            }
          : undefined
      const context: ServiceContext = Object.freeze({
        ...baseContext,
        ...(bind ? { wake: Object.freeze({ bind: () => bind() }) } : {}),
        ...(handoff && bind ? { handoff: Object.freeze({ ...handoff, bindWake: () => bind(true) }) } : {}),
      })
      const value = await entry.handler(input.value, context)
      alive()
      const output = inspectJsonData(value, cap.maxResultBytes)
      if (!output.ok || !entry.output(output.value)) throw fail('INTERNAL_ERROR')
      commitControl = control?.commit
      return { output: output.value }
    }
    let result: ExtensionCallResult | ServiceInspection | ReturnType<typeof controls.authorize> | undefined,
      failure: ReturnType<typeof rpcError> | undefined
    try {
      result = await withTimeout(run(), cap.timeoutMs, 'service', combined)
      outcome = mode.kind === 'inspect' ? 'inspected' : 'ok'
    } catch (error) {
      const code = error && typeof error === 'object' ? failures.get(error) : undefined
      // A query may report the resource mismatch. An effect handler has already been dispatched
      // by this point, so the journal must still treat its outcome as uncertain.
      const safe =
        code ??
        (combined.aborted
          ? 'REQUEST_TIMEOUT'
          : cap.kind === 'query' && error instanceof SupersededProfileResourceError
            ? 'GENERATION_STALE'
            : 'INTERNAL_ERROR')
      outcome = safe
      failure = rpcError(safe)
      if (!admitted) markServicePreDispatchFailure(failure)
    } finally {
      active = false
      clearTimeout(timer)
      ac.abort()
    }
    try {
      deps.audit.write({
        kind: 'extension.service-call',
        detail: {
          extension: entry.owner,
          service: cap.name,
          requestId,
          kind: cap.kind,
          mode: mode.kind,
          outcome,
          ...(sourceId ? { source: sourceId } : {}),
          ...(actorId ? { actorId } : {}),
        },
      })
    } catch {
      const auditFailure = rpcError('INTERNAL_ERROR')
      if (!admitted) markServicePreDispatchFailure(auditFailure)
      throw auditFailure
    }
    if (failure) throw failure
    if (!result) throw rpcError('INTERNAL_ERROR')
    commitControl?.()
    return result
  }
  return {
    prepare,
    authorizeControl: async (
      params: ExtensionCallParams,
      operationId: string,
      credential: unknown,
      workspace: WorkspaceInvocationView,
      signal?: AbortSignal,
    ) =>
      invoke(prepare(params), credential, workspace, signal, { kind: 'control', operationId }) as Promise<
        ReturnType<typeof controls.authorize>
      >,
    callPrepared: (
      prepared: PreparedServiceInvocation,
      credential: unknown,
      workspace: WorkspaceInvocationView,
      signal?: AbortSignal,
      admission?: ServiceEffectAdmission,
      guard?: ServiceDispatchGuard,
    ): Promise<ExtensionCallResult> =>
      invoke(prepared, credential, workspace, signal, {
        kind: 'call',
        ...(admission ? { admission } : {}),
        ...(guard ? { guard } : {}),
      }) as Promise<ExtensionCallResult>,
    inspectPrepared: (
      prepared: PreparedServiceInvocation,
      credential: unknown,
      workspace: WorkspaceInvocationView,
      signal?: AbortSignal,
    ): Promise<ServiceInspection> =>
      invoke(prepared, credential, workspace, signal, { kind: 'inspect' }) as Promise<ServiceInspection>,
    call: (
      params: ExtensionCallParams,
      credential: unknown,
      workspace: WorkspaceInvocationView,
      signal?: AbortSignal,
      admission?: ServiceEffectAdmission,
      guard?: ServiceDispatchGuard,
    ): Promise<ExtensionCallResult> =>
      Promise.resolve().then(
        () =>
          invoke(prepare(params), credential, workspace, signal, {
            kind: 'call',
            ...(admission ? { admission } : {}),
            ...(guard ? { guard } : {}),
          }) as Promise<ExtensionCallResult>,
      ),
    inspect: (
      params: ExtensionCallParams,
      credential: unknown,
      workspace: WorkspaceInvocationView,
      signal?: AbortSignal,
    ): Promise<ServiceInspection> =>
      Promise.resolve().then(
        () =>
          invoke(prepare(params), credential, workspace, signal, {
            kind: 'inspect',
          }) as Promise<ServiceInspection>,
      ),
  }
}
