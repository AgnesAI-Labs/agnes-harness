import { randomUUID } from 'node:crypto'
import {
  decisionSubjectDigest,
  type SeamImplementations,
  type StorageAdapter,
  withTimeout,
} from '@agnes/core'
import {
  defaultToolPolicy,
  type Logger,
  type PersistenceMetadataPort,
  type PreparedServiceEffect,
  type ServiceContext,
  satisfiesApiRange,
} from '@agnes/extension-api'
import {
  type Actor,
  type DecisionCommandReceipt,
  type DecisionSnapshot,
  inspectJsonData,
  type JsonValue,
  type ProfileDecisionAnswerParams,
  type ProfileServiceCallParams,
  type ProfileServiceCallResult,
  type ProfileServiceOperationParams,
  type ProfileServiceReceipt,
  rpcError,
  validateActor,
  validateAgainst,
} from '@agnes/protocol'
import {
  ProfileServiceCallParams as CallSchema,
  ProfileServiceOperationParams as OperationSchema,
} from '@agnes/protocol/gen/extension-service'
import { bestEffort } from '../best-effort.js'
import { frozenJson } from '../ext-host/frozen-json.js'
import type { ServiceAuthority, ServiceDispatchGuard } from '../ext-host/service-invocation.js'
import type { ServiceRegistry } from '../ext-host/services.js'
import type { ProfileActivations } from './activation.js'
import { profileServiceContext } from './context.js'
import { ProfileEffectQueues } from './effect-queues.js'
import {
  type HostDecisionOwner,
  hostDecisionAnswerable,
  hostDecisionEnded,
  hostDecisionPending,
  hostOperation,
} from './host-decisions.js'
import { type DecisionsChanged, ProfileJournal, type ProfileOperation, type ProfileOperationBinding } from './journal.js'
import {
  configurationPrecondition,
  conflictReceipt,
  failedEffectReceipt,
  refuseStale,
  settleStaleConfiguration,
  withdrawStale,
} from './managed-configuration.js'
import { retainProfileJournal } from './shared-journal.js'

export { HOST_DECISION_ACTIVATION, type HostDecisionOwner } from './host-decisions.js'
export type { ProfileJournal, ProfileOperation } from './journal.js'
export type ProfileServiceRuntime = ReturnType<typeof createProfileServiceRuntime>

type AdditiveDispatch = ProfileOperationBinding & Readonly<{ guard: ServiceDispatchGuard }>

export function createProfileServiceRuntime(deps: {
  /** Host parts that keep their own decisions in this journal, by the owner name their operations carry. */
  hostOwners?: ReadonlyMap<string, HostDecisionOwner>
  streams?: import('./streams.js').ProfileStreams
  managed?: import('./managed.js').ProfileManagedResources
  barrier?: import('../ext-host/activation-barrier.js').ExtensionActivationBarrier
  journalKey?: string
  publishCurrent?: () => void
  decisionsChanged?: (detail: DecisionsChanged) => void
  profileId: string
  registry: ServiceRegistry
  authority?: ServiceAuthority
  activations: ProfileActivations
  wakes?: import('./wakes.js').ProfileWakeBindings
  storage: StorageAdapter
  metadata: PersistenceMetadataPort
  seams: SeamImplementations
  log: Logger
  clock(): number
  signal: AbortSignal
  networkAllow: readonly string[]
  audit(detail: Record<string, unknown>): void
}) {
  const shared = deps.journalKey
    ? retainProfileJournal(deps.journalKey, deps.profileId, deps.storage, deps.clock, deps.decisionsChanged)
    : undefined
  const calls = new Set<Promise<ProfileServiceCallResult>>()
  let opening: Promise<ProfileJournal> | undefined
  const queues = new ProfileEffectQueues()
  let closed = false
  const journal = () => {
    if (closed || deps.signal.aborted) throw rpcError('CAPABILITY_DENIED')
    opening ??= shared
      ? shared.get()
      : ProfileJournal.open(deps.profileId, deps.storage, deps.clock, deps.decisionsChanged)
    return opening
  }
  const actorFor = async (
    credential: unknown,
    purpose: 'service' | 'approval' = 'service',
  ): Promise<Actor> => {
    const json = inspectJsonData(await deps.seams.principals.resolve(credential, purpose), 65536)
    if (!json.ok || !validateActor(json.value).ok) throw rpcError('CAPABILITY_DENIED')
    const actor = json.value as Actor
    if (actor.role === 'agent') throw rpcError('CAPABILITY_DENIED')
    return frozenJson(actor)
  }
  const resolve = async (
    params: ProfileServiceOperationParams | ProfileServiceCallParams,
    credential: unknown,
  ) => {
    if (closed || deps.signal.aborted || !deps.authority) throw rpcError('CAPABILITY_DENIED')
    const source = await deps.authority.resolve(credential)
    const entry = deps.registry.resolve(params.extension, params.service)
    if (
      entry?.capability.scope !== 'profile' ||
      !source.source ||
      !source.grants.some(
        (g) =>
          g.extension === entry.owner &&
          g.name === params.service &&
          satisfiesApiRange(g.range, entry.version),
      )
    )
      throw rpcError('CAPABILITY_DENIED')
    const requestedReads = 'input' in params ? (params.sessionReads ?? []) : []
    if (
      !Array.isArray(requestedReads) ||
      requestedReads.length > 16 ||
      (requestedReads.length > 0 && entry.capability.kind !== 'query') ||
      requestedReads.some(
        (sessionId) => typeof sessionId !== 'string' || !source.sessionReads?.includes(sessionId),
      )
    )
      throw rpcError('CAPABILITY_DENIED')
    const sessionReads = Object.freeze([...requestedReads])
    const actor = await actorFor(source.subjectCredential)
    const activationId = deps.activations.require(
      entry.owner,
      entry.integrity,
      undefined,
      entry.activationRevision,
    )
    const alive = () => {
      if (closed || deps.signal.aborted) throw rpcError('CAPABILITY_DENIED')
      entry.assertAlive()
      if (deps.registry.resolve(params.extension, params.service) !== entry)
        throw rpcError('CAPABILITY_DENIED')
      deps.activations.require(entry.owner, entry.integrity, activationId, entry.activationRevision)
    }
    const authorize = async () => {
      alive()
      const decision = await deps.seams.principals.authorize(actor, 'execute', {
        kind: 'datasource',
        id: `${entry.owner}/${entry.capability.name}`,
      })
      alive()
      if (decision.effect === 'deny') throw rpcError('CAPABILITY_DENIED')
      return decision.effect
    }
    const principalPolicy = await authorize()
    return {
      entry,
      actor,
      source: source.source,
      activationId,
      alive,
      authorize,
      principalPolicy,
      sessionReads,
    }
  }
  type Identity = Awaited<ReturnType<typeof resolve>>
  const context = (
    id: Identity,
    signal: AbortSignal,
    writable: boolean,
    admission?: ServiceContext['admission'],
  ) =>
    profileServiceContext({
      ...deps,
      ...id,
      identity: { actor: id.actor, source: id.source, requestId: randomUUID(), signal },
      writable,
      ...(admission ? { admission } : {}),
    })
  const keyFor = (id: Identity, operationId: string) =>
    decisionSubjectDigest({
      actor: { id: id.actor.id, org: id.actor.org },
      source: id.source,
      owner: id.entry.owner,
      operationId,
    })
  const sourceFor = (id: Identity, operationId: string, alive = id.alive) => ({
    owner: id.entry.owner,
    sourcePackage: id.entry.packageId,
    packageVersion: id.entry.version,
    operationId,
    alive,
  })
  const prepare = async (
    id: Identity,
    input: JsonValue,
    signal: AbortSignal,
    expectedRevision?: string,
  ): Promise<PreparedServiceEffect> => {
    const reconciliation = deps.managed?.reconciliation(id.entry.owner, id.entry.capability.name)
    // Every preparation, the Host's own included, passes the same size and shape checks below.
    const value =
      hostPrepared(id.entry, input, expectedRevision) ??
      (reconciliation
        ? await reconciliation.prepare()
        : id.entry.prepare
          ? await id.entry.prepare(input, context(id, signal, false))
          : { input, presentation: { service: id.entry.capability.name } })
    const checked = inspectJsonData(value, 131072)
    if (!checked.ok || !checked.value || typeof checked.value !== 'object' || Array.isArray(checked.value))
      throw rpcError('INVALID_PARAMS')
    const record = checked.value as Record<string, JsonValue>
    if (
      !Object.keys(record).every((key) => ['input', 'presentation', 'resourceRevision'].includes(key)) ||
      !Object.hasOwn(record, 'input') ||
      !Object.hasOwn(record, 'presentation') ||
      (record.resourceRevision !== undefined &&
        (typeof record.resourceRevision !== 'string' || record.resourceRevision.length > 512)) ||
      !id.entry.input(record.input)
    )
      throw rpcError('INVALID_PARAMS')
    return frozenJson(checked.value) as unknown as PreparedServiceEffect
  }
  const readOperation = async (
    params: ProfileServiceOperationParams,
    credential: unknown,
    additive?: AdditiveDispatch,
  ): Promise<ProfileServiceReceipt> => {
    if (!validateAgainst(OperationSchema, params).ok) throw rpcError('INVALID_PARAMS')
    if (params.clientModule) throw rpcError('CAPABILITY_DENIED')
    const id = await resolve(params, credential)
    const check = () => {
      id.alive()
      additive?.guard(id.entry, id.source)
    }
    check()
    const log = await journal()
    check()
    const key = keyFor(id, params.operationId)
    const operation = log.operations.get(key)
    if (!operation && additive && params.includeApprovalStatus && id.source === 'client-web' &&
        id.entry.capability.kind === 'effect')
      return { operationId: params.operationId, state: 'refused', code: 'OPERATION_NOT_RECORDED' }
    if (!operation || operation.service !== params.service) throw rpcError('CAPABILITY_DENIED')
    requireOperationBinding(operation, additive)
    if (operation.activationId !== id.activationId)
      return { operationId: params.operationId, state: 'refused', code: 'ACTIVATION_CHANGED' }
    const decisions = log.decisions(id.actor)
    const source = sourceFor(id, params.operationId, check)
    const settled = await settleStaleConfiguration(log, deps.managed, operation, withdrawStale(decisions, source), check)
    check()
    if (settled) return settled
    const receipt = log.operations.get(key)?.receipt ?? operation.receipt
    if (receipt.state !== 'approval-required') return structuredClone(receipt)
    if (!receipt.decision) return { operationId: params.operationId, state: 'running' }
    if (!params.includeApprovalStatus) return structuredClone(receipt)
    const snapshot = await log.decisionSnapshot(receipt.decision.id)
    check()
    if (!snapshot) throw rpcError('CAPABILITY_DENIED')
    requireDecisionBinding(snapshot, id.actor, operation)
    // Consumption and dispatch update the same journal transaction. Prefer that receipt if it landed
    // while the native lookup was waiting for the journal lock.
    const latest = log.operations.get(key)?.receipt ?? receipt
    return latest.state === 'approval-required'
      ? { ...structuredClone(latest), approvalStatus: approvalStatus(snapshot, deps.clock()) }
      : structuredClone(latest)
  }
  const callUnchecked = async (
    raw: ProfileServiceCallParams,
    credential: unknown,
    callerSignal?: AbortSignal,
    additive?: AdditiveDispatch,
  ): Promise<ProfileServiceCallResult> => {
    const checked = inspectJsonData(raw, 1049600)
    if (!checked.ok || !validateAgainst(CallSchema, checked.value).ok) throw rpcError('INVALID_PARAMS')
    const params = frozenJson(checked.value) as ProfileServiceCallParams
    if (params.clientModule) throw rpcError('CAPABILITY_DENIED')
    const guard = additive?.guard
    const binding = additive && { rowId: additive.rowId, bindingDigest: additive.bindingDigest }
    const id = await resolve(params, credential)
    const cap = id.entry.capability
    const signal = AbortSignal.any([
      deps.signal,
      id.entry.signal,
      AbortSignal.timeout(cap.timeoutMs),
      ...(callerSignal ? [callerSignal] : []),
    ])
    const alive = () => {
      signal.throwIfAborted()
      id.alive()
    }
    const check = guard ? () => {
      alive()
      guard(id.entry, id.source)
    } : alive
    alive()
    if (!id.entry.input(params.input)) throw rpcError('INVALID_PARAMS')
    const expected = params.expectedConfigurationRevision
    const stale = configurationPrecondition(deps.managed, id.entry.owner, cap.name, expected)
    if (cap.kind === 'query') {
      if (params.operationId || id.principalPolicy !== 'allow') throw rpcError('CAPABILITY_DENIED')
      guard?.(id.entry, id.source)
      const output = await withTimeout(
        id.entry.handler(params.input, context(id, signal, false)),
        cap.timeoutMs,
        'profile-query',
        signal,
      )
      alive()
      if (!inspectJsonData(output, cap.maxResultBytes).ok || !id.entry.output(output))
        throw rpcError('INTERNAL_ERROR')
      deps.audit({
        kind: 'query',
        owner: id.entry.owner,
        actorId: id.actor.id,
        source: id.source,
        inputDigest: decisionSubjectDigest(params.input),
        outcome: 'completed',
      })
      return { output }
    }
    if (!params.operationId || !cap.effectPolicy) throw rpcError('INVALID_PARAMS')
    const operationId = params.operationId
    const effectPolicy = cap.effectPolicy
    return queues.run<ProfileServiceReceipt>(id.entry.owner, cap.priority ?? 'normal', signal, async () => {
      const log = await journal()
      if (guard) check()
      const key = keyFor(id, operationId)
      const requestDigest = decisionSubjectDigest({
        service: cap.name,
        input: params.input,
        actor: id.actor,
        source: id.source,
        ...(expected === undefined ? {} : { expectedConfigurationRevision: expected }),
      })
      const existing = log.operations.get(key)
      if (existing) {
        requireOperationBinding(existing, binding)
        if (existing.requestDigest !== requestDigest)
          throw rpcError('SEMANTIC_REJECTED', { code: 'ID_CONFLICT' })
        if (existing.activationId !== id.activationId)
          return { state: 'refused', operationId, code: 'ACTIVATION_CHANGED' }
        if (existing.receipt.state !== 'approval-required') return structuredClone(existing.receipt)
      }
      const prepared = await withTimeout(
        prepare(id, params.input, signal, expected),
        cap.timeoutMs,
        'profile-prepare',
        signal,
      )
      check()
      const digest = decisionSubjectDigest({
        profileId: deps.profileId,
        owner: id.entry.owner,
        integrity: id.entry.integrity,
        version: id.entry.version,
        capability: cap,
        actor: id.actor,
        source: id.source,
        activationId: id.activationId,
        input: params.input,
        prepared,
        ...(binding ? { additive: binding } : {}),
      })
      if (existing && existing.digest !== digest) throw rpcError('SEMANTIC_REJECTED', { code: 'ID_CONFLICT' })
      const base = { key, digest, requestDigest, input: params.input, prepared, ...(binding ? { additive: binding } : {}) }
      const policy = await defaultToolPolicy.decide(
        {
          sessionKey: '',
          workspaceRoot: '',
          cwd: '',
          actor: id.actor,
          call: { id: operationId, name: `${id.entry.owner}/${cap.name}`, args: prepared.input },
          policy: { isReadOnly: false, ...effectPolicy },
          tainted: false,
          fullAccess: false,
          approvalMode: 'manual',
        },
        signal,
      )
      const automaticRecovery =
        deps.managed?.reconciliation(id.entry.owner, cap.name)?.automatic(prepared) === true
      const needsApproval =
        (!automaticRecovery && policy.effect === 'ask') || id.principalPolicy === 'require_approval'
      if (policy.effect === 'deny') throw rpcError('CAPABILITY_DENIED')
      const decisions = log.decisions(id.actor),
        source = sourceFor(id, operationId, guard ? check : id.alive)
      // A configuration changed since the caller's read is refused before review and never written.
      if (stale()) {
        const row = existing ?? operationRow(id, base, conflictReceipt(operationId))
        const refusal = refuseStale(log, row, withdrawStale(decisions, source), check)
        if (!guard) return refusal
        const receipt = await refusal
        check()
        return receipt
      }
      if (guard) check()
      const decision = existing?.receipt.decision ??
        (needsApproval
          ? await decisions.port(source).request({
              key,
              purpose: 'service.effect',
              subject: {
                digest,
                service: cap.name,
                owner: id.entry.owner,
                presentation: prepared.presentation,
                input: params.input,
                preparedInput: prepared.input,
                resourceRevision: prepared.resourceRevision ?? null,
              },
              prompt: `Approve ${cap.name}?`,
              options: ['allowed-once', 'rejected'],
              responseSchema: { type: 'null' },
            })
          : undefined)
      const row = await log.locked(async () => {
        check()
        const existing = log.operations.get(key)
        if (existing) {
          requireOperationBinding(existing, binding)
          if (existing.digest !== digest) throw rpcError('SEMANTIC_REJECTED', { code: 'ID_CONFLICT' })
          if (existing.receipt.state !== 'approval-required' || existing.receipt.decision || !decision)
            return existing
        }
        const operation = operationRow(id, base, {
          state: 'approval-required',
          operationId,
          ...(decision ? { decision } : {}),
        })
        await log.write(operation, [], check)
        return operation
      })
      const handle = row.receipt.state === 'approval-required' ? row.receipt.decision : undefined
      const snapshot = handle ? await decisions.get(handle, source) : undefined
      if (snapshot) requireDecisionBinding(snapshot, id.actor, row)
      if (row.receipt.state !== 'approval-required' || (snapshot && !snapshot.result)) {
        if (guard) check()
        return structuredClone(row.receipt)
      }
      const result = await log.locked(async () => {
        check()
        const current = log.operations.get(key)
        if (!current) throw rpcError('INTERNAL_ERROR')
        requireOperationBinding(current, binding)
        if (current.receipt.state !== 'approval-required') return { receipt: current.receipt }
        await id.authorize()
        if (guard) check()
        const latest = await withTimeout(
          prepare(id, params.input, signal, expected),
          cap.timeoutMs,
          'profile-revalidate',
          signal,
        )
        if (decisionSubjectDigest(latest) !== decisionSubjectDigest(prepared))
          throw rpcError('SEMANTIC_REJECTED', { code: 'ID_CONFLICT' })
        check()
        if (
          snapshot &&
          (snapshot.invalidation ||
            snapshot.consumption ||
            snapshot.result?.reason !== 'answered' ||
            snapshot.result.response.option !== 'allowed-once')
        ) {
          const receipt: ProfileServiceReceipt = { state: 'refused', operationId, code: 'APPROVAL_REFUSED' }
          await log.write({ ...current, receipt }, [], check)
          return { receipt }
        }
        const events = handle ? decisions.consumptionEvents([handle], source, operationId) : []
        const control = cap.controlLeaseMs
          ? { grantId: randomUUID(), expiresAt: deps.clock() + cap.controlLeaseMs }
          : null
        const receipt: ProfileServiceReceipt = {
          state: 'running',
          operationId,
          ...(control ? { controlGrant: control } : {}),
        }
        const dispatched = { ...current, receipt, control }
        await log.write(dispatched, events, check)
        return { dispatched }
      })
      if (result.receipt) {
        if (guard) check()
        return structuredClone(result.receipt)
      }
      if (!result.dispatched) throw rpcError('INTERNAL_ERROR')
      const control = result.dispatched.control
      const executionSignal = control
        ? AbortSignal.any([signal, AbortSignal.timeout(Math.max(0, control.expiresAt - deps.clock()))])
        : signal
      let receipt: ProfileServiceReceipt
      let additiveRefused = false
      try {
        alive()
        try {
          guard?.(id.entry, id.source)
        } catch (error) {
          additiveRefused = true
          throw error
        }
        const approval =
          snapshot?.result?.reason === 'answered'
            ? {
                requestId: snapshot.handle.id,
                subjectRevision: snapshot.request.subjectDigest,
                answeredBy: snapshot.result.answeredBy,
              }
            : undefined
        const output = await withTimeout(
          id.entry.handler(
            prepared.input,
            context(id, executionSignal, true, {
              operationId,
              subjectDigest: digest,
              prepared,
              ...(control ? { controlGrant: control } : {}),
              ...(approval ? { approval } : {}),
            }),
          ),
          cap.timeoutMs,
          'profile-effect',
          executionSignal,
        )
        if (!inspectJsonData(output, cap.maxResultBytes).ok || !id.entry.output(output))
          throw rpcError('INTERNAL_ERROR')
        receipt = { state: 'completed', operationId, output, ...(control ? { controlGrant: control } : {}) }
      } catch (error) {
        // A withdrawn grant can stop dispatch even after the intent was committed.
        receipt = additiveRefused
          ? { state: 'refused', operationId, code: 'CAPABILITY_DENIED' }
          : failedEffectReceipt(
              error, expected !== undefined, operationId, bestEffort(deps.log, 'profile-effect-execution'),
            )
      }
      try {
        await log.locked(() => log.write({ ...(log.operations.get(key) ?? row), receipt }))
      } catch (error) {
        bestEffort(deps.log, 'profile-effect-receipt-write')(error)
        return { state: 'unknown', operationId, code: 'OUTCOME_UNKNOWN' }
      }
      deps.audit({
        kind: 'effect',
        operationId,
        subjectDigest: digest,
        owner: id.entry.owner,
        activationId: id.activationId,
        actorId: id.actor.id,
        source: id.source,
        decisionId: handle?.id ?? null,
        outcome: receipt.state,
      })
      return receipt
    })
  }
  const call = (
    params: ProfileServiceCallParams,
    credential: unknown,
    signal?: AbortSignal,
    additive?: AdditiveDispatch,
  ): Promise<ProfileServiceCallResult> => {
    const invoke = () => callUnchecked(params, credential, signal, additive)
    const pending = Promise.resolve(deps.barrier ? deps.barrier.admit('service').run(invoke) : invoke())
    calls.add(pending)
    void pending.finally(() => calls.delete(pending)).catch(() => undefined)
    return pending
  }
  const listDecisionState = async (credential: unknown) => {
    const actor = await actorFor(credential),
      log = await journal()
    const decisions = log.decisions(actor)
    const pending: DecisionSnapshot[] = []
    for (const value of await decisions.list()) {
      if (value.request.requestedBy.id !== actor.id || value.request.requestedBy.org !== actor.org) continue
      const hosted = hostOperation(log, deps.hostOwners, value.handle.id, value.request.operationId)
      if (hosted) {
        if (await hostDecisionPending(hosted, value, decisions, deps.log)) pending.push(value)
        continue
      }
      if (value.consumption || value.invalidation || value.result) continue
      const operation = [...log.operations.values()].find(
        (row) => row.receipt.decision?.id === value.handle.id,
      )
      if (!operation) continue
      const entry = deps.registry.resolve(operation.owner, operation.service)
      const { owner, operationId, sourcePackage, packageVersion } = value.request
      const source = { owner, operationId, sourcePackage, packageVersion, alive() {} }
      try {
        if (!entry) throw rpcError('CAPABILITY_DENIED')
        entry.assertAlive()
        deps.activations.require(
          operation.owner,
          entry.integrity,
          operation.activationId,
          entry.activationRevision,
        )
      } catch {
        await decisions.withdraw(value.handle, source, 'activation-revoked')
        continue
      }
      // A configuration that moved since review is settled instead of listed for a decision.
      const withdraw = withdrawStale(decisions, source)
      if (!(await settleStaleConfiguration(log, deps.managed, operation, withdraw, () => undefined)))
        pending.push(value)
    }
    return { principal: { id: actor.id, org: actor.org }, decisions: pending.slice(0, 1000) }
  }
  return Object.freeze({
    signal: deps.signal,
    streams: deps.streams,
    managed: deps.managed,
    publishCurrent() {
      deps.publishCurrent?.()
    },
    call,
    readOperation,
    async serviceIdentity(
      params: ProfileServiceOperationParams | ProfileServiceCallParams,
      credential: unknown,
    ) {
      const id = await resolve(params, credential)
      return { packageId: id.entry.packageId, integrity: id.entry.integrity }
    },
    async authorizeControl(
      params: ProfileServiceOperationParams,
      credential: unknown,
      additive?: AdditiveDispatch,
    ) {
      if (!validateAgainst(OperationSchema, params).ok) throw rpcError('INVALID_PARAMS')
      const id = await resolve(params, credential),
        log = await journal()
      const operation = log.operations.get(keyFor(id, params.operationId))
      if (
        !operation?.control ||
        operation.service !== params.service ||
        operation.requestDigest !==
          decisionSubjectDigest({
            service: id.entry.capability.name,
            input: operation.input,
            actor: id.actor,
            source: id.source,
          }) ||
        operation.activationId !== id.activationId ||
        operation.control.expiresAt <= deps.clock() ||
        !['running', 'completed'].includes(operation.receipt.state)
      )
        throw rpcError('CAPABILITY_DENIED')
      requireOperationBinding(operation, additive)
      await id.authorize()
      id.alive()
      additive?.guard(id.entry, id.source)
      return Object.freeze({
        ...operation.control,
        operationId: params.operationId,
        subjectDigest: operation.digest,
        activationId: id.activationId,
        actor: id.actor,
        source: id.source,
      })
    },
    async resolveWake(bindingId: string, credential: unknown) {
      if (!deps.wakes || !deps.authority) throw rpcError('CAPABILITY_DENIED')
      const source = await deps.authority.resolve(credential)
      const binding = deps.wakes.read(bindingId)
      if (
        !source.grants.some(
          (grant) =>
            grant.extension === binding.producerOwner &&
            grant.name === 'wake.enqueue' &&
            satisfiesApiRange(grant.range, binding.producerVersion ?? '0.0.0'),
        )
      )
        throw rpcError('CAPABILITY_DENIED')
      const actor = await actorFor(source.subjectCredential)
      if (
        actor.id !== binding.actorId ||
        (binding.actorOrg !== undefined && binding.actorOrg !== actor.org) ||
        binding.profileId !== deps.profileId
      )
        throw rpcError('CAPABILITY_DENIED')
      let active = true
      try {
        deps.wakes.require(bindingId)
      } catch {
        active = false
      }
      return { binding, active }
    },
    revokeWakeSession(sessionId: string) {
      if (!deps.wakes || closed) throw rpcError('CAPABILITY_DENIED')
      deps.wakes.revokeSession(sessionId)
    },
    readWake(bindingId: string) {
      if (!deps.wakes || closed || deps.signal.aborted) throw rpcError('CAPABILITY_DENIED')
      return deps.wakes.read(bindingId)
    },
    requireWake(bindingId: string) {
      if (!deps.wakes || closed || deps.signal.aborted) throw rpcError('CAPABILITY_DENIED')
      return deps.wakes.require(bindingId)
    },
    listDecisionState,
    async listDecisions(credential: unknown): Promise<DecisionSnapshot[]> {
      return (await listDecisionState(credential)).decisions
    },
    async answerDecision(
      params: ProfileDecisionAnswerParams,
      credential: unknown,
    ): Promise<DecisionCommandReceipt> {
      const actor = await actorFor(credential, 'approval'),
        log = await journal()
      const decisions = log.decisions(actor)
      const receipt = await decisions.answer(params, {
        actor,
        category: 'human',
        authorize: async (snapshot) => {
          const hosted = hostOperation(log, deps.hostOwners, snapshot.handle.id)
          if (hosted) {
            if (!hostDecisionAnswerable(hosted)) throw rpcError('CAPABILITY_DENIED')
          } else {
            const operation = [...log.operations.values()].find(
              (row) => row.receipt.decision?.id === snapshot.handle.id,
            )
            const entry = operation && deps.registry.resolve(operation.owner, operation.service)
            if (!operation || !entry) throw rpcError('CAPABILITY_DENIED')
            entry.assertAlive()
            deps.activations.require(
              operation.owner,
              entry.integrity,
              operation.activationId,
              entry.activationRevision,
            )
          }
          if (
            closed ||
            snapshot.request.requestedBy.id !== actor.id ||
            snapshot.request.requestedBy.org !== actor.org ||
            decisionSubjectDigest(await actorFor(credential, 'approval')) !== decisionSubjectDigest(actor)
          )
            throw rpcError('CAPABILITY_DENIED')
        },
      })
      // A Host owner acts on the answer itself; plugin effects run when their caller calls again.
      const hosted = hostOperation(log, deps.hostOwners, params.handle.id)
      if (hosted) await hostDecisionEnded(hosted, await decisions.get(params.handle), deps.log)
      return receipt
    },
    /**
     * The journal and the principal `credential` stands for, for a Host owner to ask that principal. Its
     * decisions list and are answered with the plugin services' decisions.
     */
    async hostDecisions(credential: unknown): Promise<{ journal: ProfileJournal; actor: Actor }> {
      const actor = await actorFor(credential)
      return { journal: await journal(), actor }
    },
    async close() {
      closed = true
      await Promise.allSettled([...calls])
      if (shared) await shared.close()
      else await (await opening)?.close()
    },
  })
}

function requireOperationBinding(operation: ProfileOperation, binding: ProfileOperationBinding | undefined): void {
  if (operation.additive?.rowId !== binding?.rowId || operation.additive?.bindingDigest !== binding?.bindingDigest)
    throw rpcError('CAPABILITY_DENIED')
}

function requireDecisionBinding(snapshot: DecisionSnapshot, actor: Actor, operation: ProfileOperation): void {
  const { requestedBy, operationId, spec } = snapshot.request
  const { subject } = spec
  if (
    requestedBy.id !== actor.id ||
    requestedBy.org !== actor.org ||
    operationId !== operation.receipt.operationId ||
    spec.key !== operation.key ||
    spec.purpose !== 'service.effect' ||
    !subject || typeof subject !== 'object' || !('digest' in subject) || subject.digest !== operation.digest
  ) throw rpcError('CAPABILITY_DENIED')
}

function approvalStatus(
  snapshot: DecisionSnapshot,
  now: number,
): NonNullable<ProfileServiceReceipt['approvalStatus']> {
  if (snapshot.invalidation?.code === 'deadline' || snapshot.result?.reason === 'expired') return 'expired'
  if (snapshot.invalidation || snapshot.consumption) return 'withdrawn'
  if (snapshot.result?.reason === 'answered' && snapshot.result.response.option !== 'allowed-once')
    return 'rejected'
  if (snapshot.result && snapshot.result.reason !== 'answered') return 'withdrawn'
  if (snapshot.request.expiresAt !== null && now >= Date.parse(snapshot.request.expiresAt)) return 'expired'
  return snapshot.result ? 'allowed' : 'pending'
}

type OperationBase = Pick<ProfileOperation, 'key' | 'digest' | 'requestDigest' | 'input' | 'additive'> & {
  prepared: PreparedServiceEffect
}
type OperationIdentity = {
  actor: Actor
  source: string
  activationId: string
  entry: { owner: string; capability: { name: string } }
}
function operationRow(
  id: OperationIdentity,
  base: OperationBase,
  receipt: ProfileServiceReceipt,
): ProfileOperation {
  return {
    ...base,
    prepared: base.prepared as unknown as JsonValue,
    control: null,
    actorId: id.actor.id,
    owner: id.entry.owner,
    source: id.source,
    service: id.entry.capability.name,
    activationId: id.activationId,
    receipt,
  }
}
/** A stated configuration revision is Host-prepared: bound as the resource revision, never plugin-prepared. */
function hostPrepared(
  entry: { prepare?: unknown; capability: { name: string } },
  input: JsonValue,
  revision: string | undefined,
) {
  if (revision === undefined) return undefined
  // Only Host-registered managed configure effects reach here, and they have no preparation to skip.
  if (entry.prepare) throw rpcError('INTERNAL_ERROR')
  return { input, presentation: { service: entry.capability.name }, resourceRevision: revision }
}
