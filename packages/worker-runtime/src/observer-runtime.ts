import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Host, ObserverAssemblyOptions } from '@agnes/host'
import type { ObserverBackendOperation } from '@agnes/observability/contract'
import type { ObserverProjectionRules } from '@agnes/protocol'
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
    async authorize(id, credential, signal) {
      const actor = await host().resolveActor(credential, 'session')
      if (actor.role !== 'owner') throw Error('observerAuthorityDenied')
      const policy = (await call(id, 'authorize', { credential }, signal)) as Awaited<
        ReturnType<ObserverAssemblyOptions['authorize']>
      >['policy']
      return { actor, policy }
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
        if (!('kind' in frame) || frame.kind !== 'command' || frame.method !== 'observer.cancel') return false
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
      ...(options ?? workerObserverOptions(channel, host)),
      verifyPrepared: delivery.verifyPrepared,
      verifyReceipt: delivery.verifyReceipt,
    },
  }
}
