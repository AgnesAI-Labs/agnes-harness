import { randomUUID } from 'node:crypto'
import type { Kernel } from '@agnes/core'
import type { PersistenceObserverReadPort } from '@agnes/extension-api'
import { privateStateRoots } from '@agnes/host-common/paths'
import type { ObserverReadPort } from '@agnes/observability/contract'
import type { EventEnvelope } from '@agnes/protocol'
import type { ObserverAssemblyOptions, ObserverLocalBackendCommand } from './observer-assembly.js'
import { observerHead } from './observer-head.js'
import { readObserverRoot } from './observer-root-admission.js'
import { normalizeObserverSource } from './observer-source.js'
import { readUsageDeliveryRecovery } from './observer-usage-recovery.js'

export function createObserverBackend(input: {
  raw?: PersistenceObserverReadPort | undefined
  kernel: Kernel
  home: string
  dataDir: string
  profileDir: string
  secretsDir?: string
  options?: ObserverAssemblyOptions | undefined
  /** Minted only by the actual owning Kernel.create assembly. */
  prepareLocalOtlp?(
    input: unknown,
    signal: AbortSignal,
    scope?: import('@agnes/observability/contract').ObservabilityExportScope,
  ): Promise<import('./observer-assembly.js').ObserverLocalOtlpPreparation>
  originChild?(
    id: string,
    input: unknown,
    signal: AbortSignal,
  ): Promise<import('@agnes/observability/contract').ObserverOriginChild>
  sourceCurrent?: ReturnType<typeof import('./observer-source-current.js').createObserverSourceCurrent>
  prepareOtlp?(input: unknown, signal: AbortSignal): Promise<unknown>
  root?(id: string, signal: AbortSignal): Promise<NonNullable<ReturnType<Kernel['get']>>>
  /** Live resident children of the SAME Kernel and storage; read only, never opens or wakes. */
  child?: import('./observer-child-live.js').ObserverChildLiveReader
  signal: AbortSignal
  deliver(
    id: string,
    events: readonly Readonly<EventEnvelope>[],
    privacy: Awaited<ReturnType<ObserverReadPort['privacy']>>,
    signal: AbortSignal,
    metadata?: { sourceCut: number },
  ): Promise<void>
}) {
  const source = normalizeObserverSource(input.raw, async (id, signal) => {
    const session = input.kernel.get(id)
    const workspace = session?.workspaceRoot ?? (await input.options?.workspace?.(id, signal))
    if (!workspace) throw Error('observerPrivacyUnavailable')
    return {
      workspace,
      // A runtime false is not durable evidence that historical memory contents were public.
      memory: true,
      privateRoots: [
        input.home,
        ...(input.options ? [input.options.privateRoot] : []),
        ...privateStateRoots({
          home: input.home,
          dataDir: input.dataDir,
          profileDir: input.profileDir,
          workspace,
          ...(input.secretsDir ? { secretsDir: input.secretsDir } : {}),
        }),
      ],
    }
  })
  let snapshot:
    | { id: string; lease: import('@agnes/observability/contract').ObserverReadSnapshot }
    | undefined
  input.signal.addEventListener(
    'abort',
    () => {
      void snapshot?.lease.close()
    },
    { once: true },
  )
  const command: ObserverLocalBackendCommand = async (id, operation, args, signal, localScope) => {
    signal.throwIfAborted()
    if (operation === 'list') {
      const query = args as { cursor?: string; limit: number }
      return source.list(query.cursor, query.limit, signal)
    }
    if (operation === 'otlp.prepare') {
      if (!input.prepareOtlp) throw Error('observerOtlpProviderUnavailable')
      return input.prepareOtlp(args, signal)
    }
    if (!id) throw Error('observerSourceUnsupported')
    if (operation === 'snapshot.open') {
      if (!source.snapshot) return { supported: false }
      if (snapshot) throw Error('observerSnapshotBusy')
      const lease = await source.snapshot(
        id,
        (args as { toSeq: number }).toSeq,
        AbortSignal.any([input.signal, signal]),
      )
      if (signal.aborted) {
        await lease.close()
        signal.throwIfAborted()
      }
      snapshot = { id: randomUUID(), lease }
      return { supported: true, leaseId: snapshot.id }
    }
    if (operation.startsWith('snapshot.')) {
      const query = args as {
        leaseId: string
        seq: number
        query: Parameters<import('@agnes/observability/contract').ObserverReadSnapshot['scan']>[0]
      }
      if (!snapshot || snapshot.id !== query.leaseId) throw Error('observerSnapshotUnavailable')
      const lease = snapshot.lease
      if (operation === 'snapshot.close') {
        snapshot = undefined
        await lease.close()
        return {}
      }
      try {
        if (operation === 'snapshot.scan') return await lease.scan(query.query, signal)
        if (operation === 'snapshot.integrity') return await lease.integrityAt(query.seq, signal)
      } catch (error) {
        snapshot = undefined
        await lease.close()
        throw error
      }
      throw Error('observerSnapshotUnavailable')
    }
    if (operation === 'retention.pin') {
      const value = args as { fromSeq: number; toSeq: number; reasonId: string }
      if (
        !input.raw ||
        !value ||
        Object.keys(value).sort().join() !== 'fromSeq,reasonId,toSeq' ||
        !Number.isSafeInteger(value.fromSeq) ||
        value.fromSeq < 1 ||
        !Number.isSafeInteger(value.toSeq) ||
        value.toSeq < value.fromSeq ||
        typeof value.reasonId !== 'string' ||
        !/^(usage|trajectory):[a-f0-9]{64}$/.test(value.reasonId)
      )
        throw Error('observerSourceUnsupported')
      await input.raw.pin({ sessionId: id, ...value }, signal)
      return {}
    }
    if (operation === 'retention.release') {
      const value = args as { reasonId: string }
      if (
        !input.raw ||
        !value ||
        Object.keys(value).join() !== 'reasonId' ||
        typeof value.reasonId !== 'string' ||
        !/^(usage|trajectory):[a-f0-9]{64}$/.test(value.reasonId)
      )
        throw Error('observerSourceUnsupported')
      await input.raw.release(value.reasonId, signal)
      return {}
    }
    if (operation === 'usage.delivery-recovery') {
      const session = input.kernel.get(id)
      if (!session || !input.options) throw Error('observerRecoveryUnavailable')
      return readUsageDeliveryRecovery(
        session,
        source,
        input.options.continuity,
        args as Parameters<typeof readUsageDeliveryRecovery>[3],
        signal,
      )
    }
    if (operation === 'otlp.prepare.local') {
      if (!input.prepareLocalOtlp) throw Error('observerOtlpProviderUnavailable')
      // A child scope binds only to the same live child object it was admitted for.
      const target = (args as { child?: unknown } | undefined)?.child
      if (target !== undefined) {
        if (!input.child) throw Error('observerOtlpProviderUnavailable')
        await input.child.target(id, target, signal)
      }
      return input.prepareLocalOtlp(args, signal, localScope)
    }
    if (operation === 'otlp.child') {
      if (!input.child) throw Error('observerSourceUnsupported')
      return input.child.lookup(id, args, signal)
    }
    if (operation === 'otlp.root')
      return readObserverRoot(
        {
          ...input,
          ...(input.options
            ? { continuation: input.options.continuity.inspect.bind(input.options.continuity) }
            : {}),
        },
        source,
        id,
        signal,
        args,
      )
    if (operation === 'origin.child') {
      if (!input.originChild) throw Error('observerSourceUnsupported')
      return input.originChild(id, args, signal)
    }
    if (operation === 'head') {
      const session = input.kernel.get(id)
      if (!session) throw Error('observerWriterUnavailable')
      return observerHead(source, id, session.lastSeq, signal)
    }
    if (operation === 'privacy') return source.privacy(id, signal)
    if (operation === 'scan') return source.scan(id, args as Parameters<ObserverReadPort['scan']>[1], signal)
    if (operation === 'integrityAt') return source.integrityAt(id, (args as { seq: number }).seq, signal)
    if (operation === 'privacyParents') return (await input.raw?.privacyParents?.(id, signal)) ?? null
    if (operation === 'ancestry') {
      if (!input.raw) throw Error('observerSourceUnsupported')
      return input.raw.ancestry(id, signal)
    }
    if (operation === 'deliver') {
      const batch = args as {
        toSeq: number
        events: readonly Readonly<EventEnvelope>[]
        privacy: Awaited<ReturnType<ObserverReadPort['privacy']>>
      }
      if (!input.options?.authorizeExport) throw Error('observerGrantInactive')
      await input.options.authorizeExport(
        id,
        batch.events.map((event) => event.seq),
        signal,
      )
      signal.throwIfAborted()
      // Sender metadata cannot weaken current backend privacy.
      const privacy = await source.privacy(id, signal)
      return input.deliver(
        id,
        batch.events,
        {
          ...privacy,
          privateRoots: [...new Set([...privacy.privateRoots, ...batch.privacy.privateRoots])],
          memory: privacy.memory || batch.privacy.memory,
        },
        signal,
        { sourceCut: batch.toSeq },
      )
    }
    throw Error('observerSourceUnsupported')
  }
  return { source, command }
}
