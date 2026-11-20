import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Host, ObserverAssemblyOptions } from '@agnes/host'
import { observabilityConfig, observabilityDestinationKey } from '@agnes/observability'
import type { ObserverBackendOperation, ObserverRecoveryExecution } from '@agnes/observability/contract'
import { RELEASE_DEFAULTS } from '@agnes/package-manager'
import { inspectJsonData, jcs, type ObserverProjectionRules, sha256Hex } from '@agnes/protocol'
import type { SupervisorToWorker, WorkerMethod } from './frames.js'
import { createWorkerDeliveryLane } from './observer-delivery-capabilities.js'
import { createWorkerOtlpContexts, isOtlpScopeDead, OTLP_SCOPE_DEAD } from './observer-otlp-context.js'
import { createWorkerOtlpPages } from './observer-otlp-pages.js'
import type { SharedSessionChannel } from './shared-session-channel.js'

const rules: ObserverProjectionRules = {
  rulesVersion: 'v1',
  schemaVersion: 1,
  canonicalizationVersion: 'jcs-utf8-lf-v1',
  accountingVersion: 'v1',
  classificationVersion: 'v1',
  timingVersion: 'v1',
  redactionVersion: 'v1',
  toolCategories: [],
}
/** Executable-owned callback lane. No caller-selected source, destination or private path. */
export function workerObserverOptions(
  channel: SharedSessionChannel,
  host: () => Host,
  hostIncarnation?: string,
): ObserverAssemblyOptions {
  const call = (id: string, operation: string, input: unknown, signal: AbortSignal) =>
    channel.run(id, () => channel.request('observer', { operation, input }, signal))
  const recovery: NonNullable<ObserverAssemblyOptions['continuity']['executeRecovery']> = (
    id,
    operation,
    input,
    signal,
  ) => {
    const execution = channel.run(id, () => channel.observerRecovery(operation, input, signal))
    return { result: execution.result as ObserverRecoveryExecution['result'], drained: execution.drained }
  }
  const wakes = new Set<string>()
  let scheduled = false
  const drain = async () => {
    try {
      for (const id of wakes) {
        await call(id, 'notify', {}, AbortSignal.timeout(5000)).catch(() => undefined)
        wakes.delete(id)
      }
    } finally {
      scheduled = false
    }
  }
  return {
    privateRoot: join(homedir(), '.agh-observer-continuity'),
    // A runtime generation's profile names the built-in provider; it is the owner's canonical store.
    canonicalPersistence: (selection) => selection.provider === RELEASE_DEFAULTS.persistenceProvider,
    rules: (version) => (version === rules.rulesVersion ? rules : undefined),
    async authorize(id, credential, signal, command) {
      const actor = await host().resolveActor(credential, 'session')
      if (actor.role !== 'owner') throw Error('observerAuthorityDenied')
      const policy = (await call(
        id,
        'authorize',
        { credential, ...(command ? { command: { ...command, hostIncarnation } } : {}) },
        signal,
      )) as Awaited<ReturnType<ObserverAssemblyOptions['authorize']>>['policy']
      return { actor, policy }
    },
    async authorizeLocalRebuild(id, credential, signal, command) {
      if (command.operation !== 'rebuildLocal') throw Error('observerAuthorityDenied')
      const actor = await host().resolveActor(credential, 'session')
      if (actor.role !== 'owner') throw Error('observerAuthorityDenied')
      await call(
        id,
        'authorize.local-rebuild',
        { credential, command: { ...command, hostIncarnation } },
        signal,
      )
      return actor
    },
    authorizeExport: async (id, seqs, signal) => {
      await call(id, 'export-admission', { seqs }, signal)
    },
    workspace: (id, signal) => call(id, 'workspace', {}, signal) as Promise<string>,
    notify(id) {
      if (wakes.size < 1024) wakes.add(id)
      if (!scheduled) {
        scheduled = true
        setImmediate(() => void drain())
      }
    },
    integrityAt: async (id, seq, signal) => {
      const backend = host().observerBackend
      if (!backend) throw Error('observerSourceUnsupported')
      return (await backend(id, 'integrityAt', { seq }, signal)) as string
    },
    continuity: {
      executeRecovery: recovery,
      anchor: (id, signal) => recovery(id, 'anchor', {}, signal).result,
      inspect: (id, signal) =>
        call(id, 'continuity.inspect', {}, signal) as ReturnType<
          ObserverAssemblyOptions['continuity']['inspect']
        >,
      enroll: async (id, streamId, signal) => {
        await call(id, 'continuity.enroll', { streamId }, signal)
      },
      witness: async (id, input, signal) => {
        await call(id, 'continuity.witness', input, signal)
      },
    },
    // Policy commands are fenced by the home owner before entering the Worker. A local fence
    // additionally closes this generation's pending attempts; no sender lives in the Worker.
    fenceRequests(id) {
      void call(id, 'fence', {}, AbortSignal.timeout(5000)).catch(() => undefined)
    },
  }
}
export function workerObserverBackend(host: () => Host) {
  const pending = new Map<string, AbortController>()
  return {
    async call(params: Record<string, unknown>) {
      const backend = host().observerBackend
      if (
        !backend ||
        params.operation === 'otlp.prepare.local' ||
        typeof params.operation !== 'string' ||
        typeof params.runId !== 'string' ||
        (params.id !== undefined && typeof params.id !== 'string') ||
        pending.has(params.runId) ||
        pending.size >= 8
      )
        throw Error('observerSourceUnsupported')
      const controller = new AbortController()
      pending.set(params.runId, controller)
      try {
        return await backend(
          params.id as string | undefined,
          params.operation as ObserverBackendOperation,
          params.input,
          controller.signal,
        )
      } finally {
        pending.delete(params.runId)
      }
    },
    cancel(id: unknown) {
      if (typeof id === 'string') pending.get(id)?.abort()
    },
    close() {
      for (const controller of pending.values()) controller.abort()
    },
  }
}

export function createWorkerObserverRuntime(
  channel: SharedSessionChannel,
  current: () => Host | undefined,
  options?: ObserverAssemblyOptions,
  generation = 0,
) {
  const host = () => {
    const value = current()
    if (!value) throw Error('observerSourceUnsupported')
    return value
  }
  const call = (id: string, operation: string, input: unknown, signal: AbortSignal) =>
    channel.run(id, () => channel.request('observer', { operation, input }, signal))
  const configCurrent = (descriptor: import('./observer-otlp-context.js').OtlpScopeDescriptor) => {
    const config = observabilityConfig(),
      selected = policy.binding()
    return (
      !!selected &&
      selected.policyNamespaceId === descriptor.policyNamespaceId &&
      descriptor.grant.policyRevision <= selected.policyRevision &&
      descriptor.routeGeneration <= selected.policyRevision &&
      config.enabled &&
      observabilityDestinationKey(config) === descriptor.destinationKey &&
      sha256Hex(jcs(config)) === descriptor.configurationDigest &&
      sha256Hex(jcs({ redaction: config.redaction ?? 'metadata' })) === descriptor.contentDigest
    )
  }
  const hostIncarnation = randomBytes(32).toString('hex')
  const otlp = createWorkerOtlpContexts({
    workerGeneration: generation,
    hostIncarnation,
    host,
    prepare: async (descriptor, signal, ownerGeneration, scope) => {
      const actual = host(),
        backend = actual.observerBackend
      if (!backend || policy.binding()?.ownerGeneration !== ownerGeneration)
        throw Error('observerOtlpProviderUnavailable')
      const expected = {
        configurationDigest: descriptor.configurationDigest,
        destinationKey: descriptor.destinationKey,
        contentDigest: descriptor.contentDigest,
      }
      const prepared = (await backend(
        descriptor.sessionId,
        'otlp.prepare.local',
        descriptor,
        signal,
        scope,
      )) as import('@agnes/host').ObserverLocalOtlpPreparation
      const receipt = prepared?.configuration
      if (
        actual !== host() ||
        policy.binding()?.ownerGeneration !== ownerGeneration ||
        !configCurrent(descriptor) ||
        !receipt ||
        receipt.configurationDigest !== expected.configurationDigest ||
        receipt.destinationKey !== expected.destinationKey ||
        receipt.contentDigest !== expected.contentDigest ||
        !Number.isSafeInteger(receipt.revision) ||
        receipt.revision < 0
      )
        throw Error('observerOtlpProviderUnavailable')
      return prepared.guard
    },
    current: configCurrent,
    // Configuration does not prove current whole-family content/taint permission.
    contentAllowed: () => false,
    authorize: async (descriptor, signal, scopeId) => {
      const actual = host()
      if (typeof channel.observerAuthorization !== 'function') await new Promise<void>(() => {})
      const execution = channel.run(descriptor.sessionId, () =>
        channel.observerAuthorization({ descriptor, scopeId }, signal),
      )
      if (!(execution?.result instanceof Promise) || !(execution.drained instanceof Promise))
        await new Promise<void>(() => {})
      let credential: unknown
      try {
        credential = await execution.result
      } finally {
        // Outward cancellation/link loss is never original daemon handler completion.
        await execution.drained
      }
      signal.throwIfAborted()
      const actor = await actual.resolveActor(credential, 'session')
      signal.throwIfAborted()
      if (!inspectJsonData(actor, 16 * 1024).ok) throw Error('observerAuthorityDenied')
      if (
        actor.role !== 'owner' ||
        sha256Hex(jcs(actor)) !== descriptor.grantActorDigest ||
        actual !== host() ||
        !configCurrent(descriptor)
      )
        throw Error('observerAuthorityDenied')
    },
  })
  const policy = workerPolicyFence(host, generation, (id) => otlp.fence(id), hostIncarnation)
  const delivery = createWorkerDeliveryLane(host, generation),
    backend = workerObserverBackend(host)
  const sourceOptions = options ?? workerObserverOptions(channel, host, policy.incarnation)
  const pages = createWorkerOtlpPages(otlp, (id, input, signal) => call(id, 'otlp.page', input, signal))
  return {
    observerBackend: {
      command(method: WorkerMethod, params: Record<string, unknown>) {
        if (method === 'observer.backend') {
          const input = params.input as
            | { otlpJobs?: unknown; events?: readonly import('@agnes/protocol').EventEnvelope[] }
            | undefined
          if (
            params.operation === 'deliver' &&
            input &&
            Object.hasOwn(input, 'otlpJobs') &&
            typeof params.id === 'string'
          )
            return pages.run(params.id, input.otlpJobs, () => backend.call(params), input.events)
          return backend.call(params)
        }
        if (method === 'observer.delivery') return delivery.execute(params)
        if (method === 'observer.delivery.inspect') return delivery.inspect()
        if (method === 'observer.delivery.reconcile') return delivery.reconcile(params)
        throw Error('observerDeliveryUnavailable')
      },
      cancelFrame(frame: SupervisorToWorker, send: (frame: unknown) => void): boolean {
        if (!('kind' in frame) || frame.kind !== 'command') return false
        if (frame.method === 'observer.otlp.context') {
          void otlp.control(frame.params).then(
            (result) => send({ kind: 'reply', requestId: frame.requestId, result }),
            (error: unknown) =>
              send({
                kind: 'reply',
                requestId: frame.requestId,
                // N-2: only the fixed scope-dead code is distinguished; nothing else crosses.
                error: {
                  code: isOtlpScopeDead(error) ? OTLP_SCOPE_DEAD : 'E_WORKER',
                  message: 'Worker operation failed.',
                },
              }),
          )
          return true
        }
        if (frame.method === 'observer.policy') {
          try {
            send({ kind: 'reply', requestId: frame.requestId, result: policy.fence(frame.params) })
          } catch {
            send({
              kind: 'reply',
              requestId: frame.requestId,
              error: { code: 'E_WORKER', message: 'Worker operation failed.' },
            })
          }
          return true
        }
        if (frame.method !== 'observer.cancel') return false
        backend.cancel(frame.params.runId)
        delivery.cancel(frame.params.runId)
        send({ kind: 'reply', requestId: frame.requestId, result: {} })
        return true
      },
      async close() {
        otlp.fence()
        backend.close()
        await delivery.close()
      },
    },
    observer: {
      ...sourceOptions,
      fenceRequests(
        id: string,
        channel: Parameters<ObserverAssemblyOptions['fenceRequests']>[1],
        destinationId: string,
      ) {
        if (channel === 'otlp') otlp.fence(id)
        sourceOptions.fenceRequests(id, channel, destinationId)
      },
      ...(options
        ? {}
        : {
            canonicalExport: pages.page,
            finishCanonicalExport: otlp.finish,
            authorizeExport: async (id: string, seqs: readonly number[], signal: AbortSignal) => {
              await call(id, 'export-admission', { seqs, jobs: pages.admission(id, seqs) }, signal)
            },
          }),
      authorityGeneration: policy.current,
      verifyPrepared: delivery.verifyPrepared,
      verifyReceipt: delivery.verifyReceipt,
    },
  }
}

/** This private frame is admitted before ordinary Worker/Host queues. It only removes authority. */
function workerPolicyFence(
  host: () => Host,
  workerGeneration: number,
  fenceOtlp: (id?: string) => void,
  hostIncarnation: string,
) {
  const global = { otlp: 0, usage: 0, trajectory: 0 }
  const sessions = new Map<string, typeof global>()
  let namespace: string | null | undefined,
    revision: number | null | undefined,
    replacement = false
  let owner: string | undefined,
    sequence = 0,
    instance: Host | undefined
  const fail = (): never => {
    throw Error('observerFenceUnavailable')
  }
  const current = (id: string, channel?: keyof typeof global): string => {
    if (instance && instance !== host()) fail()
    const local = sessions.get(id)
    return channel
      ? `${hostIncarnation}:${global[channel]}:${local?.[channel] ?? 0}`
      : ['otlp', 'usage', 'trajectory'].map((name) => current(id, name as keyof typeof global)).join('/')
  }
  return {
    incarnation: hostIncarnation,
    current,
    binding() {
      if (!owner || instance !== host() || namespace == null || revision == null) return
      return { ownerGeneration: owner, policyNamespaceId: namespace, policyRevision: revision }
    },
    fence(raw: unknown) {
      if (!inspectJsonData(raw, 16 * 1024).ok) fail()
      const input = raw as {
        version: number
        ownerGeneration: string
        workerGeneration: number
        nonce: string
        sequence: number
        policyNamespaceId: string | null
        policyRevision: number | null
        channels: (keyof typeof global)[]
        sessionId?: string
      }
      const keys = Object.keys(input).sort().join()
      if (
        (keys !==
          'channels,nonce,ownerGeneration,policyNamespaceId,policyRevision,sequence,version,workerGeneration' &&
          keys !==
            'channels,nonce,ownerGeneration,policyNamespaceId,policyRevision,sequence,sessionId,version,workerGeneration') ||
        input.version !== 1 ||
        input.workerGeneration !== workerGeneration ||
        typeof input.ownerGeneration !== 'string' ||
        !input.ownerGeneration ||
        input.ownerGeneration.length > 128 ||
        (owner !== undefined && owner !== input.ownerGeneration) ||
        typeof input.nonce !== 'string' ||
        !/^[a-f0-9]{64}$/.test(input.nonce) ||
        !Number.isSafeInteger(input.sequence) ||
        input.sequence <= sequence ||
        (input.policyNamespaceId !== null &&
          (typeof input.policyNamespaceId !== 'string' || !/^[a-f0-9]{64}$/.test(input.policyNamespaceId))) ||
        (input.policyRevision !== null &&
          (!Number.isSafeInteger(input.policyRevision) || input.policyRevision < 0)) ||
        (input.policyNamespaceId === null) !== (input.policyRevision === null) ||
        !Array.isArray(input.channels) ||
        !input.channels.length ||
        input.channels.length > 3 ||
        new Set(input.channels).size !== input.channels.length ||
        input.channels.some((name) => typeof name !== 'string' || !Object.hasOwn(global, name)) ||
        (input.sessionId !== undefined &&
          (typeof input.sessionId !== 'string' || !input.sessionId || input.sessionId.length > 1024))
      )
        fail()
      const wholeFence = input.sessionId === undefined && input.channels.length === 3
      if (namespace !== undefined && input.policyNamespaceId !== namespace && !replacement && !wholeFence)
        fail()
      if (
        input.policyNamespaceId === namespace &&
        revision !== null &&
        revision !== undefined &&
        (input.policyRevision === null || input.policyRevision < revision)
      )
        fail()
      const actual = host()
      if (instance && instance !== actual) fail()
      let target = global
      if (input.sessionId !== undefined) {
        if (!sessions.has(input.sessionId) && sessions.size >= 1024) fail()
        target = sessions.get(input.sessionId) ?? { otlp: 0, usage: 0, trajectory: 0 }
        sessions.set(input.sessionId, target)
      }
      if (input.channels.includes('otlp')) fenceOtlp(input.sessionId)
      for (const channel of input.channels) target[channel] = input.sequence
      instance = actual
      owner = input.ownerGeneration
      sequence = input.sequence
      namespace = input.policyNamespaceId
      revision = input.policyRevision
      replacement = wholeFence
      return { nonce: input.nonce, sequence, workerGeneration, ownerGeneration: owner, hostIncarnation }
    },
  }
}
