import { jcs, validateMethod } from '@agnes/protocol'
import type { ObserverAdminSetupPrecondition, ObserverAdminSnapshot } from '@agnes/protocol/gen/app-server'
import type {
  ObserverOwnerAdminPort,
  ObserverPolicyChannel,
  ObserverPolicyDocument,
  ObserverPolicyOwnerOptions,
} from './observer-policy-contract.js'
import {
  createPolicySetupChallenge,
  inventoryPolicyRevision,
  policyFailure,
  policyId,
  safeRevision,
} from './observer-policy-namespace.js'

import { persistObserverTelemetryOverride } from './observer-policy-overrides.js'
import { observerPolicyChannelSnapshot, observerPolicySessionSnapshot } from './observer-policy-session.js'

type LegacyPort = import('./observer-policy-contract.js').ObserverPolicyLegacyPort
const ownerStates = new WeakMap<
  ObserverOwnerAdminPort,
  { options: ObserverPolicyOwnerOptions; state: ReturnType<typeof createPolicyOwnerState> }
>()
const channels = ['otlp', 'usage', 'trajectory'] as const
/** Library owner. Production installation must supply actual source, checkpoint and fence ports. */
function createPolicyOwnerState(options: ObserverPolicyOwnerOptions) {
  const challenge = createPolicySetupChallenge()
  let busy = false
  let mutationGeneration = 0
  let blocked = false
  let legacy: LegacyPort | undefined
  const flags = (readOnly: boolean) => ({
    readOnly,
    telemetryDisabled: options.telemetryDisabled === true,
    restartRequired: options.restartRequired === true,
  })
  async function inspect() {
    const metadata = await options.metadata()
    if (
      !metadata ||
      !/^[a-f0-9]{64}$/.test(metadata.bindingId) ||
      !/^[a-f0-9]{64}$/.test(metadata.fingerprint)
    )
      throw policyFailure('observerBindingUnsafe')
    const stored = await options.store.read()
    if (stored.policy?.channels.otlp.enabled) {
      if (!legacy || !stored.policy.channels.otlp.configurationDigest)
        throw policyFailure('observerPolicyUnavailable')
      const current = await legacy.describe((await legacy.read(undefined)).settings)
      if (current.configurationDigest !== stored.policy.channels.otlp.configurationDigest)
        throw policyFailure('observerPolicyUnknown')
    }
    const namespace = stored.head?.policyNamespaceId ?? stored.policy?.policyNamespaceId ?? null
    const fingerprint = jcs({
      metadata,
      stored: { policy: stored.policy ?? null, marker: stored.marker ?? null, head: stored.head ?? null },
      telemetryDisabled: options.telemetryDisabled === true,
      restartRequired: options.restartRequired === true,
    })
    return { metadata, stored, namespace, fingerprint }
  }
  async function snapshot(context: unknown, sessionId?: string): Promise<ObserverAdminSnapshot> {
    const access = await options.authorize(context, false, sessionId)
    const base = flags(access.readOnly)
    const generation = mutationGeneration
    if (busy) return { state: 'unknown', reason: 'observerMutationPending', ...base }
    let view: Awaited<ReturnType<typeof inspect>>
    try {
      view = await inspect()
    } catch {
      challenge.clear()
      return { state: 'unknown', reason: 'observerPolicyUnavailable', ...base }
    }
    const { metadata, stored, namespace, fingerprint } = view
    if (metadata.evidence === 'unsafe' || metadata.evidence === 'futureFormat') {
      challenge.clear()
      return {
        state: 'unknown',
        reason: metadata.evidence === 'unsafe' ? 'observerBindingUnsafe' : 'observerFormatUnsupported',
        ...base,
      }
    }
    const precondition = challenge.observe(metadata, namespace, fingerprint)
    const setup = {
      precondition,
      canFirstSetup:
        !access.readOnly &&
        !stored.policy &&
        stored.head?.kind !== 'configure' &&
        ['fresh', 'unenrolled'].includes(metadata.evidence),
      canNewNamespace: !access.readOnly,
    }
    if (blocked) return { state: 'unknown', reason: 'observerPolicyUnknown', ...base, ...setup }
    const policy = stored.policy
    if (!policy || policy.bindingId !== metadata.bindingId || stored.head?.phase !== 'settled')
      return !stored.head && (metadata.evidence === 'fresh' || metadata.evidence === 'unenrolled')
        ? { state: 'required', reason: 'observerPolicyRequired', ...base, ...setup }
        : { state: 'unknown', reason: 'observerPolicyUnknown', ...base, ...setup }
    const source = await observerPolicySessionSnapshot(options, sessionId, policy, context)
    if (busy || blocked || generation !== mutationGeneration)
      return { state: 'unknown', reason: 'observerMutationPending', ...base }
    const state = (channel: ObserverPolicyChannel) =>
      observerPolicyChannelSnapshot(options, policy, source, channel, access.readOnly)
    return {
      state: 'ready',
      ...base,
      ...setup,
      policyNamespaceId: policy.policyNamespaceId,
      revision: policy.revision,
      channels: { otlp: state('otlp'), usage: state('usage'), trajectory: state('trajectory') },
      canEnrollContinuation:
        !access.readOnly &&
        source?.canEnrollContinuation === true &&
        typeof options.session?.enrollContinuation === 'function',
    }
  }
  async function mutate<T>(
    operation:
      | 'configure'
      | 'activate'
      | 'revoke'
      | 'enrollContinuation'
      | 'enrollPolicy'
      | 'legacyObservability'
      | 'telemetryOverride',
    input: unknown,
    context: unknown,
    action: () => Promise<T>,
  ): Promise<T> {
    if (
      operation !== 'telemetryOverride' &&
      !validateMethod(
        operation === 'legacyObservability'
          ? '_agnes/v1/admin.observability'
          : `_agnes/v1/admin.observer.${operation}`,
        'params',
        input,
      ).ok
    )
      throw policyFailure('observerSetupChanged')
    const session = (input as { sessionId?: string }).sessionId
    if (busy || !safeRevision(mutationGeneration + 1)) throw policyFailure('observerMutationPending')
    mutationGeneration++
    busy = true
    try {
      const access = await options.authorize(context, true, session)
      if (access.readOnly) throw policyFailure('E_ADMIN_READ_ONLY')
      return await action()
    } finally {
      busy = false
    }
  }
  async function current(
    input: { expectedPolicyNamespaceId: string; expectedPolicyRevision: number },
    recoverConfigure = false,
    negative?: { channel: ObserverPolicyChannel; sessionId?: string },
  ) {
    let view: Awaited<ReturnType<typeof inspect>>
    try {
      view = await inspect()
    } catch (error) {
      if (negative) await fence([negative.channel], negative.sessionId)
      throw error
    }
    const refusal =
      view.metadata.evidence === 'unsafe'
        ? 'observerBindingUnsafe'
        : view.metadata.evidence === 'futureFormat'
          ? 'observerFormatUnsupported'
          : undefined
    if (refusal) {
      if (negative) await fence([negative.channel], negative.sessionId)
      throw policyFailure(refusal)
    }
    if (blocked && !recoverConfigure) throw policyFailure('observerPolicyUnknown')
    const pending =
      recoverConfigure && !view.stored.policy && view.stored.head?.kind === 'configure'
        ? view.stored.head
        : undefined
    const policy = view.stored.policy ?? pending?.target
    if (
      !policy ||
      (!pending && view.stored.head?.phase !== 'settled') ||
      policy.bindingId !== view.metadata.bindingId
    )
      throw policyFailure('observerPolicyUnknown')
    if (
      policy.policyNamespaceId !== input.expectedPolicyNamespaceId ||
      (pending ? pending.baseRevision : policy.revision) !== input.expectedPolicyRevision
    )
      throw policyFailure('observerRevisionChanged')
    return { ...view, policy, pending }
  }
  async function fence(affected: readonly ObserverPolicyChannel[], sessionId?: string) {
    blocked = true
    options.fence(affected, sessionId)
    await options.fenceAcknowledged(affected, sessionId)
  }
  return {
    snapshot,
    attachLegacy(port: LegacyPort) {
      if (legacy && legacy !== port) throw policyFailure('observerPolicyUnavailable')
      legacy = port
    },
    current,
    mutate,
    fence,
    challenge,
    inspect,
    unblock() {
      blocked = false
    },
  }
}
export function createObserverPolicyOwner(options: ObserverPolicyOwnerOptions): ObserverOwnerAdminPort {
  const state = createPolicyOwnerState(options)
  const { snapshot, current, mutate, fence, challenge, inspect, unblock } = state
  const port: ObserverOwnerAdminPort = {
    get: (input, context) => {
      if (!validateMethod('_agnes/v1/admin.observer.get', 'params', input).ok)
        return Promise.reject(policyFailure('observerSetupChanged'))
      return snapshot(context, input.sessionId)
    },
    async enrollPolicy(input, context) {
      await mutate('enrollPolicy', input, context, async () => {
        const view = await inspect()
        challenge.consume(input.precondition as ObserverAdminSetupPrecondition, view.fingerprint)
        if (view.metadata.evidence === 'unsafe') throw policyFailure('observerBindingUnsafe')
        if (view.metadata.evidence === 'futureFormat') throw policyFailure('observerFormatUnsupported')
        if (
          input.mode === 'firstSetup' &&
          (view.stored.policy ||
            view.stored.head?.kind === 'configure' ||
            !['fresh', 'unenrolled'].includes(view.metadata.evidence))
        )
          throw policyFailure('observerPolicyUnknown')
        await fence(channels)
        if (!options.inventory) throw policyFailure('observerInventoryIncomplete')
        const pending =
          view.stored.head?.kind === 'setup' && (view.stored.head.phase !== 'settled' || !view.stored.policy)
            ? view.stored.head
            : undefined
        const namespace = pending?.policyNamespaceId ?? policyId()
        const operationId = pending?.operationId ?? policyId()
        let intent: import('./observer-policy-contract.js').ObserverPolicyHead | undefined
        const proof = await inventoryPolicyRevision(options.inventory, view.metadata.bindingId, async () => {
          intent = await options.store.beginSetup(
            view.metadata.bindingId,
            namespace,
            operationId,
            view.stored.head,
          )
        })
        const known = pending
          ? pending.baseRevision
          : (view.stored.head?.revision ?? view.stored.policy?.revision)
        if (known != null && !safeRevision(known)) throw policyFailure('observerPolicyUnknown')
        const maximum = Math.max(proof.maximum, known ?? 0)
        const revision =
          input.mode === 'firstSetup' &&
          view.metadata.evidence === 'fresh' &&
          proof.genuinelyFresh &&
          known == null
            ? 0
            : maximum + 1
        if (!safeRevision(revision)) throw policyFailure('observerInventoryIncomplete')
        const target: ObserverPolicyDocument = {
          version: 1,
          bindingId: view.metadata.bindingId,
          policyNamespaceId: namespace,
          revision,
          minimumGrantRevisionByChannel: { otlp: revision, usage: revision, trajectory: revision },
          channels: {
            otlp: { enabled: false, routeGeneration: revision },
            usage: { enabled: false, routeGeneration: revision },
            trajectory: { enabled: false, routeGeneration: revision },
          },
        }
        if (!intent) throw policyFailure('observerPolicyUnknown')
        await options.store.finishSetup(intent, target)
        unblock()
      })
      return snapshot(context)
    },
    async configure(input, context) {
      await mutate('configure', input, context, async () => {
        const view = await current(input, true, input.enabled ? undefined : { channel: input.channel })
        // The override denies external usage and trajectory; local-only usage recording stays available.
        const external = input.channel !== 'usage' || input.destinationId !== undefined
        if (input.enabled && external && options.telemetryDisabled) throw policyFailure('telemetryDisabled')
        // Sharing is granted per session AND destination: an enabled channel 3 without one would turn
        // the Observer on with nothing it could ever share.
        if (input.enabled && input.channel === 'trajectory' && !input.destinationId)
          throw policyFailure('observerDestinationRequired')
        if (
          input.enabled &&
          input.destinationId &&
          !options.destination?.(input.channel, input.destinationId)?.approved
        )
          throw policyFailure('receiverUnverified')
        const configurationDigest = input.destinationId
          ? options.destination?.(input.channel, input.destinationId)?.configurationDigest
          : undefined
        if (configurationDigest !== undefined && !/^[a-f0-9]{64}$/.test(configurationDigest))
          throw policyFailure('observerPolicyUnavailable')
        if (view.pending) {
          const selected = view.policy.channels[input.channel]
          if (
            selected.enabled !== input.enabled ||
            selected.destinationId !== input.destinationId ||
            selected.configurationDigest !== configurationDigest ||
            view.policy.minimumGrantRevisionByChannel[input.channel] !== view.policy.revision
          )
            throw policyFailure('observerRevisionChanged')
          await fence([input.channel])
          await options.store.commit(view.policy, view.pending.operationId, 'configure', view.pending)
          unblock()
          return
        }
        await fence([input.channel])
        const target = structuredClone(view.policy)
        const previous = target.channels[input.channel]
        if (
          previous.enabled !== input.enabled ||
          previous.destinationId !== input.destinationId ||
          previous.configurationDigest !== configurationDigest
        ) {
          if (input.enabled && input.channel === 'trajectory') {
            if (!options.trajectoryEnrollment) throw policyFailure('observerSourceUnsupported')
            await options.trajectoryEnrollment().catch(() => {
              throw policyFailure('storageBlocked')
            })
          }
          if (!safeRevision(target.revision + 1)) throw policyFailure('observerRevisionChanged')
          target.revision++
          target.minimumGrantRevisionByChannel[input.channel] = target.revision
          target.channels[input.channel] = {
            enabled: input.enabled,
            ...(input.destinationId ? { destinationId: input.destinationId } : {}),
            routeGeneration: target.revision,
            ...(configurationDigest ? { configurationDigest } : {}),
          }
          await options.store.commit(target, policyId(), 'configure', view.stored.head)
        }
        // Turning channel 3 off is a revoke-equivalent: after the fence and commit, every grant that
        // may hold unsent bytes or pins is revoked and purged. A repeated disable retries this.
        let unsettled = false
        if (input.channel === 'trajectory' && !input.enabled && options.trajectoryDisable)
          await options
            .trajectoryDisable((sessionId, destinationId) => {
              if (!options.session) throw policyFailure('observerSourceUnsupported')
              const { expectedPolicyNamespaceId, expectedPolicyRevision } = input
              const revoke = { expectedPolicyNamespaceId, expectedPolicyRevision, sessionId, destinationId }
              return options.session.revoke({ ...revoke, channel: 'trajectory' }, target, context)
            })
            .catch(() => {
              unsettled = true
            })
        unblock()
        if (unsettled) throw policyFailure('storageBlocked')
      })
      return snapshot(context)
    },
    async activate(input, context) {
      await mutate('activate', input, context, async () => {
        const { policy } = await current(input)
        const selection = policy.channels[input.channel]
        if (
          !selection.enabled ||
          selection.destinationId !== input.destinationId ||
          (input.channel !== 'otlp' && options.telemetryDisabled)
        )
          throw policyFailure('telemetryDisabled')
        const destination = options.destination?.(input.channel, input.destinationId)
        if (
          !destination?.approved ||
          (destination.configurationDigest !== undefined &&
            selection.configurationDigest !== destination.configurationDigest)
        )
          throw policyFailure('receiverUnverified')
        if (!options.session) throw policyFailure('observerSourceUnsupported')
        await fence([input.channel], input.sessionId)
        await options.session.activate(input, policy, context)
        unblock()
      })
      return snapshot(context, input.sessionId)
    },
    async revoke(input, context) {
      await mutate('revoke', input, context, async () => {
        const { policy } = await current(input, false, { channel: input.channel, sessionId: input.sessionId })
        await fence([input.channel], input.sessionId)
        if (!options.session) throw policyFailure('observerSourceUnsupported')
        await options.session.revoke(input, policy, context)
        unblock()
      })
      return snapshot(context, input.sessionId)
    },
    async enrollContinuation(input, context) {
      await mutate('enrollContinuation', input, context, async () => {
        const { policy } = await current(input)
        if (!options.session) throw policyFailure('observerSourceUnsupported')
        await fence(channels, input.sessionId)
        await options.session.enrollContinuation(input, policy, context)
        unblock()
      })
      return snapshot(context, input.sessionId)
    },
  }
  ownerStates.set(port, { options, state })
  return port
}

/** Backend-only compatibility adapter bound to this exact owner lifetime and mutation queue. */
export function createObserverPolicyLegacyAdapter(owner: ObserverOwnerAdminPort, legacy: LegacyPort) {
  const owned = ownerStates.get(owner)
  if (!owned) throw policyFailure('observerPolicyUnavailable')
  const { options, state } = owned
  state.attachLegacy(legacy)
  async function selection(settings: import('@agnes/protocol/gen/app-server').ObservabilitySettings) {
    const value = await legacy.describe(settings)
    if (
      !/^[a-f0-9]{64}$/.test(value.configurationDigest) ||
      (value.destinationId !== undefined && (!value.destinationId || value.destinationId.length > 256))
    )
      throw policyFailure('observerPolicyUnavailable')
    return value
  }
  async function persist(
    view: Awaited<ReturnType<typeof state.inspect>>,
    enabled: boolean,
    route: Awaited<ReturnType<typeof selection>>,
  ) {
    const previous = view.stored.policy
    if (!previous || !safeRevision(previous.revision + 1)) throw policyFailure('observerPolicyUnknown')
    const target = structuredClone(previous)
    target.revision++
    target.minimumGrantRevisionByChannel.otlp = target.revision
    target.channels.otlp = {
      enabled,
      routeGeneration: target.revision,
      configurationDigest: route.configurationDigest,
      ...(route.destinationId ? { destinationId: route.destinationId } : {}),
    }
    await options.store.commit(target, policyId(), 'configure', view.stored.head)
    return target
  }
  function checked(result: import('@agnes/protocol/gen/app-server').AdminObservabilityResult) {
    if (!validateMethod('_agnes/v1/admin.observability', 'result', result).ok)
      throw policyFailure('observerPolicyUnavailable')
    return result
  }
  return async (
    input: import('@agnes/protocol/gen/app-server').AdminObservabilityParams,
    context: unknown,
  ) => {
    if (!validateMethod('_agnes/v1/admin.observability', 'params', input).ok)
      throw policyFailure('observerSetupChanged')
    if (!input.settings && !input.test) {
      await options.authorize(context, false)
      return checked(await legacy.read(context))
    }
    let result: import('@agnes/protocol/gen/app-server').AdminObservabilityResult | undefined
    await state.mutate('legacyObservability', input, context, async () => {
      if (input.test) {
        result = await legacy.probe(context)
        return
      }
      if (!input.settings) throw policyFailure('observerSetupChanged')
      let view: Awaited<ReturnType<typeof state.inspect>> | undefined
      try {
        view = await state.inspect()
      } catch {
        /* An unknown policy permits a denied draft only. */
      }
      if (
        !view?.stored.policy ||
        view.stored.head?.phase !== 'settled' ||
        view.metadata.evidence === 'unsafe' ||
        view.metadata.evidence === 'futureFormat' ||
        view.metadata.bindingId !== view.stored.policy.bindingId
      ) {
        if (input.settings.enabled) throw policyFailure('observerPolicyUnknown')
        await state.fence(['otlp'])
        result = await legacy.save(input.settings, context)
        if (result.settings.enabled) throw policyFailure('observerPolicyUnknown')
        state.unblock()
        return
      }
      await state.fence(['otlp'])
      const route = await selection(input.settings)
      const denied = await persist(view, false, route)
      await legacy.save(input.settings, context)
      result = await legacy.read(context)
      const actual = await selection(result.settings)
      if (actual.configurationDigest !== route.configurationDigest)
        throw policyFailure('observerPolicyUnknown')
      const current = await state.inspect()
      if (
        current.metadata.bindingId !== view.metadata.bindingId ||
        current.stored.policy?.policyNamespaceId !== denied.policyNamespaceId ||
        current.stored.policy.revision !== denied.revision
      )
        throw policyFailure('observerRevisionChanged')
      if (input.settings.enabled) {
        if (!actual.destinationId) throw policyFailure('receiverUnverified')
        await persist(current, true, actual)
      }
      state.unblock()
    })
    if (!result || !validateMethod('_agnes/v1/admin.observability', 'result', result).ok)
      throw policyFailure('observerPolicyUnavailable')
    return result
  }
}

/** Same owner queue and checkpoint CAS as the six public operations, without a new RPC. */
export async function reconcileObserverTelemetryOverride(
  owner: ObserverOwnerAdminPort,
  context: unknown,
  settled: () => Promise<void>,
) {
  const owned = ownerStates.get(owner)
  if (owned?.options.telemetryDisabled !== true) throw policyFailure('observerPolicyUnavailable')
  const { options, state } = owned
  await state.mutate('telemetryOverride', {}, context, async () => {
    await persistObserverTelemetryOverride(options, { inspect: state.inspect, fence: state.fence, settled })
    state.unblock()
  })
}
