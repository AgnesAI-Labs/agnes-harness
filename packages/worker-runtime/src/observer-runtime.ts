import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Host, ObserverAssemblyOptions } from '@agnes/host'
import type { ObserverBackendOperation } from '@agnes/observability/contract'
import { inspectJsonData, type ObserverProjectionRules } from '@agnes/protocol'
import type { SupervisorToWorker, WorkerMethod } from './frames.js'
import { createWorkerDeliveryLane } from './observer-delivery-capabilities.js'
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
  const policy = workerPolicyFence(host, generation)
  const delivery = createWorkerDeliveryLane(host, generation),
    backend = workerObserverBackend(host)
  return {
    observerBackend: {
      command(method: WorkerMethod, params: Record<string, unknown>) {
        if (method === 'observer.backend') return backend.call(params)
        if (method === 'observer.delivery') return delivery.execute(params)
        if (method === 'observer.delivery.inspect') return delivery.inspect()
        if (method === 'observer.delivery.reconcile') return delivery.reconcile(params)
        throw Error('observerDeliveryUnavailable')
      },
      cancelFrame(frame: SupervisorToWorker, send: (frame: unknown) => void): boolean {
        if (!('kind' in frame) || frame.kind !== 'command') return false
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
        backend.close()
        await delivery.close()
      },
    },
    observer: {
      ...(options ?? workerObserverOptions(channel, host, policy.incarnation)),
      authorityGeneration: policy.current,
      verifyPrepared: delivery.verifyPrepared,
      verifyReceipt: delivery.verifyReceipt,
    },
  }
}

/** This private frame is admitted before ordinary Worker/Host queues. It only removes authority. */
function workerPolicyFence(host: () => Host, workerGeneration: number) {
  const hostIncarnation = randomBytes(32).toString('hex')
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
