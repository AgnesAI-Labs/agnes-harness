import type { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes } from 'node:crypto'
import { jcs, sha256Hex } from '@agnes/protocol'
import type { ObserverPolicyChannel } from './observer-policy-contract.js'
import { observerUsageRouteDigest } from './observer-policy-recovery.js'
import type { RuntimeLive, RuntimeOptions } from './observer-policy-runtime.js'
import type { RemoteSession } from './remote-session.js'

type Authorize = (context: unknown, write: boolean, sessionId?: string) => Promise<{ readOnly: boolean }>
const channels = ['otlp', 'usage', 'trajectory'] as const
/** The exact live child object a child-addressed owner command targets, through its parent. */
export type ObserverChildTarget = Readonly<{ parentId: string; childIncarnation: string }>

export function createPolicyCommand(
  options: RuntimeOptions,
  live: RuntimeLive,
  credential: (context: unknown) => { credential: unknown; principal: string },
  fence: (channels: readonly ObserverPolicyChannel[], id?: string) => void,
  access: AsyncLocalStorage<Authorize>,
) {
  const { pool, signal } = options
  return async (
    id: string,
    operation: Parameters<RemoteSession['observerCommand']>[0],
    input: unknown,
    context: unknown,
    local = false,
    /** A live child: sent through the parent's existing hosted session, never opening either one. */
    target?: ObserverChildTarget,
  ) => {
    if ((local && operation !== 'rebuildLocal') || (local && target)) throw Error('observerAuthorityDenied')
    const guard = access.getStore()
    if (!guard) throw Error('observerAuthorityDenied')
    const recheck = () => guard(context, true, id)
    if ((await recheck()).readOnly) throw Error('E_ADMIN_READ_ONLY')
    const value = credential(context)
    return options.withSourceBudget(id, signal, async (caller) => {
      if (live.ownerCommand !== undefined || (!local && !live.policy) || !live.ack)
        throw Error('observerAuthorityDenied')
      const selected = live.policy,
        acknowledged = live.ack
      let originalDrain: Promise<void> | undefined, originalExit: Promise<boolean> | undefined
      try {
        const remote = target
          ? await options.existing?.(target.parentId, acknowledged.worker, caller)
          : await options.session(id, caller)
        if (!remote) throw Error('observerAuthorityDenied')
        return await remote.observerCommand(
          operation,
          input,
          value.credential,
          caller,
          (runId, execution) => {
            const worker = pool.businessWorker()
            if (
              !worker ||
              worker.link !== acknowledged.worker.link ||
              worker.generation !== acknowledged.worker.generation
            )
              throw Error('observerOwnerChanged')
            originalDrain = execution.drained
            if (live.exitOwner?.link !== worker.link || live.exitOwner.generation !== worker.generation) {
              live.exitOwner = worker
              live.exitProof = pool.waitForGenerationExit('@shared', worker.generation)
            }
            originalExit = live.exitProof
            live.ownerCommand = {
              kind: local ? 'localRebuild' : 'policy',
              recheck,
              id,
              operation,
              runId,
              inputDigest: sha256Hex(jcs(input)),
              namespace: selected?.policyNamespaceId,
              revision: selected?.revision,
              credential: jcs(value.credential),
              generation: worker.generation,
              link: worker.link,
              host: acknowledged.host,
              epoch: live.overrideEpoch,
              ...(target ? { via: target.parentId } : {}),
            }
          },
          target ? { sessionId: id, childIncarnation: target.childIncarnation } : undefined,
        )
      } catch (error) {
        // Unknown outward completion removes permission immediately; it grants no drain credit.
        fence(channels, id)
        throw error
      } finally {
        if (originalDrain && originalExit) {
          await Promise.race([
            originalDrain,
            originalExit.then((proven) => (proven ? undefined : new Promise<void>(() => {}))),
          ])
        }
        live.ownerCommand = undefined
      }
    })
  }
}

export function createPolicyFenceAcknowledger(options: RuntimeOptions, live: RuntimeLive) {
  const { state, pool } = options
  return async (affected: readonly ObserverPolicyChannel[], id?: string) => {
    try {
      await pool.acquireSharedWorker()
      const worker = pool.businessWorker()
      if (!worker || !Number.isSafeInteger(live.sequence + 1)) throw Error('observerFenceUnavailable')
      const nonce = randomBytes(32).toString('hex'),
        next = ++live.sequence
      const command = () =>
        worker.link.command('observer.policy', {
          version: 1,
          ownerGeneration: String(state.lock.owner.generation),
          workerGeneration: worker.generation,
          nonce,
          sequence: next,
          policyNamespaceId: live.policy?.policyNamespaceId ?? null,
          policyRevision: live.policy?.revision ?? null,
          channels: [...affected],
          ...(id ? { sessionId: id } : {}),
        })
      const result = (await (options.otlp ? options.otlp.priority(command) : command())) as Record<
        string,
        unknown
      >
      const actual = pool.businessWorker()
      if (
        actual?.link !== worker.link ||
        actual.generation !== worker.generation ||
        result.nonce !== nonce ||
        result.sequence !== next ||
        result.workerGeneration !== worker.generation ||
        result.ownerGeneration !== String(state.lock.owner.generation) ||
        typeof result.hostIncarnation !== 'string' ||
        !/^[a-f0-9]{64}$/.test(result.hostIncarnation) ||
        (live.ack?.worker.link === worker.link &&
          live.ack.worker.generation === worker.generation &&
          live.ack.host !== result.hostIncarnation)
      )
        throw Error('observerFenceUnavailable')
      live.ack = { worker, host: result.hostIncarnation, sequence: next }
    } catch {
      throw Error('observerFenceUnavailable')
    }
  }
}

export type PrivateCommand = {
  operation: string
  inputDigest: string
  runId?: string
  hostIncarnation?: string
}
export function exactOwnerCommand(
  options: RuntimeOptions,
  live: RuntimeLive,
  kind: 'policy' | 'localRebuild',
  id: string,
  raw: unknown,
  command?: PrivateCommand,
  /** The parent a child command was sent through; undefined for every ordinary session. */
  via?: string,
) {
  const owned = live.ownerCommand,
    worker = options.pool.businessWorker()
  if (
    !owned ||
    owned.kind !== kind ||
    owned.id !== id ||
    owned.operation !== command?.operation ||
    owned.runId !== command.runId ||
    owned.inputDigest !== command.inputDigest ||
    owned.credential !== jcs(raw) ||
    owned.generation !== worker?.generation ||
    owned.link !== worker?.link ||
    owned.host !== command.hostIncarnation ||
    owned.epoch !== live.overrideEpoch ||
    owned.via !== via ||
    (kind === 'policy' &&
      (owned.namespace !== live.policy?.policyNamespaceId || owned.revision !== live.policy?.revision))
  )
    return undefined
  return owned
}

export function createPolicyAdminRun(
  access: AsyncLocalStorage<Authorize>,
  refresh: () => Promise<unknown>,
  pending: Set<Promise<unknown>>,
  changed: () => void,
) {
  return <T>(guard: Authorize, work: () => Promise<T>) => {
    const operation = access.run(guard, async () => {
      await refresh()
      try {
        return await work()
      } finally {
        await refresh()
        changed()
      }
    })
    pending.add(operation)
    void operation.finally(() => pending.delete(operation)).catch(() => undefined)
    return operation
  }
}

export function createRuntimePolicyAuthority(ctx: {
  options: RuntimeOptions
  live: RuntimeLive
  denied(id: string, channel: ObserverPolicyChannel): boolean
  disabled: boolean
  invalidOverride: boolean
  approved(id: string, channel?: 'usage' | 'trajectory'): boolean
  /** A usable operator entry of a live child, with its parent; never an ordinary row. */
  child(id: string): { parentId: string } | undefined
}) {
  const { options, live, denied, disabled, invalidOverride, approved } = ctx
  const { state, storage } = options
  return async (
    id: string,
    raw: unknown,
    caller: AbortSignal,
    command?: { operation: string; inputDigest: string; runId?: string; hostIncarnation?: string },
  ) => {
    caller.throwIfAborted()
    const child = state.sessionOwnership.resolve(id)?.active ? undefined : ctx.child(id)
    const owned = exactOwnerCommand(options, live, 'policy', id, raw, command, child?.parentId)
    if (owned && (await owned.recheck()).readOnly) throw Error('E_ADMIN_READ_ONLY')
    if (
      (live.ownerCommand && !owned) ||
      !live.policy ||
      (!owned && channels.every((channel) => denied(id, channel))) ||
      !storage.isCurrent(live.policy, 'usage', live.policyHead) ||
      !(raw as { kind?: string })?.kind ||
      // A child is authorized only inside its own exact owner command, sent through its parent.
      !(child ? owned?.via === child.parentId : state.sessionOwnership.resolve(id)?.active)
    )
      throw Error('observerPolicyUnavailable')
    return {
      revision: live.policy.revision,
      policyNamespaceId: live.policy.policyNamespaceId,
      minimumGrantRevisionByChannel: { ...live.policy.minimumGrantRevisionByChannel },
      telemetryDisabled: disabled || invalidOverride,
      destinations: [
        ...((owned || !denied(id, 'otlp')) &&
        live.policy.channels.otlp.enabled &&
        options.otlp?.configuration()?.destinationId === live.policy.channels.otlp.destinationId &&
        options.otlp?.configuration()?.configurationDigest === live.policy.channels.otlp.configurationDigest
          ? [{ channel: 'otlp' as const, destinationId: live.policy.channels.otlp.destinationId! }]
          : []),
        // N-4: a child lists only its OTLP destination; usage and trajectory never.
        ...(['usage', 'trajectory'] as const).flatMap((channel) => {
          const selected = live.policy!.channels[channel]
          return !child &&
            (owned || !denied(id, channel)) &&
            !disabled &&
            !invalidOverride &&
            selected.enabled &&
            selected.destinationId &&
            selected.configurationDigest ===
              observerUsageRouteDigest(options.state.o.observerUsageReceiver) &&
            approved(selected.destinationId, channel)
            ? [{ channel, destinationId: selected.destinationId }]
            : []
        }),
      ],
    }
  }
}
