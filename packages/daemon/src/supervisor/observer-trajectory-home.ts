import type { ObserverBackendCommand, ObserverReadPort } from '@agnes/observability/contract'
import type { AssemblyBase } from './assembly-options.js'
import type { StoresState } from './assembly-stores.js'
import type { ObserverPolicyChannel } from './observer-policy-contract.js'
import type { createObserverRequestGate } from './observer-request-gate.js'
import {
  createObserverTrajectoryDelivery,
  type ObserverTrajectoryDelivery,
  type TrajectoryDeliveryOptions,
  type TrajectoryHeadProgress,
} from './observer-trajectory-delivery.js'
import type { ObserverTrajectoryPort } from './observer-trajectory-policy.js'
import { createHomeUsageDelivery } from './observer-usage-delivery.js'

type UsageDelivery = ReturnType<typeof createHomeUsageDelivery>
type HomeOptions = {
  state: AssemblyBase & StoresState
  gate: ReturnType<typeof createObserverRequestGate>
  signal: AbortSignal
  withSourceBudget: TrajectoryDeliveryOptions['withSourceBudget']
  backend: ObserverBackendCommand
  physical: TrajectoryDeliveryOptions['physical']
  read: ObserverReadPort
}

/** Channel 3 of this home: the same gate, source budget, issuer and receiver approval as channel 2. */
function createHomeTrajectoryDelivery(
  options: HomeOptions & { issuer: TrajectoryDeliveryOptions['issuer'] },
) {
  const { state, backend, withSourceBudget } = options
  return createObserverTrajectoryDelivery({
    home: state.ownerHome,
    signal: options.signal,
    physical: options.physical,
    read: options.read,
    withSourceBudget,
    gate: options.gate,
    issuer: options.issuer,
    // Read at use: the home owner installs its request authority after this lifetime is assembled.
    authority: {
      current: (id, channel) => state.o.observerRequestAuthority?.current(id, channel),
      credential: (id, signal) => {
        const authority = state.o.observerRequestAuthority
        if (!authority) throw Error('receiverUnverified')
        return authority.credential(id, signal)
      },
    },
    ...(state.o.observerUsageReceiver ? { receiver: state.o.observerUsageReceiver } : {}),
    pin: async (id, input, signal) => {
      await withSourceBudget(id, signal, (abort) => backend(id, 'retention.pin', input, abort))
    },
    release: async (id, reasonId, signal) => {
      await withSourceBudget(id, signal, (abort) => backend(id, 'retention.release', { reasonId }, abort))
    },
    head: (id, signal) => backend(id, 'head', {}, signal) as Promise<TrajectoryHeadProgress>,
    privacy: (id, signal) => options.read.privacy(id, signal),
  })
}

/**
 * The durable senders of one Worker generation: channel 2 with channel 3 beside it on the same
 * issuer. Fences, the idle check and close cover both; channel 3 closes first, so the shared
 * issuer and network outlive every trajectory request.
 */
export function withTrajectory(
  options: HomeOptions & Omit<Parameters<typeof createHomeUsageDelivery>[0], 'view'>,
  view: Parameters<typeof createHomeUsageDelivery>[0]['view'],
) {
  const usage = createHomeUsageDelivery({ ...options, view })
  const trajectory = createHomeTrajectoryDelivery({ ...options, issuer: () => usage.issuer() })
  return {
    ...usage,
    trajectory,
    fence(id: string) {
      usage.fence(id)
      trajectory.fence(id)
    },
    fenceAll() {
      usage.fenceAll()
      trajectory.fenceAll()
    },
    idle: () => usage.idle() && trajectory.idle(),
    async close() {
      await trajectory.close()
      await usage.close()
    },
  }
}

/** The owner policy's lazy view: the senders are assembled after the policy runtime. */
function port(get: () => ObserverTrajectoryDelivery | undefined): ObserverTrajectoryPort {
  const current = () => {
    const delivery = get()
    if (!delivery) throw Error('observerSourceUnsupported')
    return delivery
  }
  return {
    enroll: () => current().enroll(),
    ready: () => current().ready(),
    revoked: (id) => current().revoked(id),
    disabled: (revoke) => current().disabled(revoke),
    status: (id) => get()?.status(id),
    wake: (id, head) => get()?.wake(id, head),
  }
}

type Fence = (affected: readonly ObserverPolicyChannel[], id?: string) => void
/**
 * The policy runtime's channel 3 port, and its fence: a policy fence of channel 3 also stops the
 * channel 3 senders, before any wait.
 */
export function policy<G>(
  policyFence: (gate: G, delivery: () => UsageDelivery, cancel: (id: string) => void) => Fence,
  gate: G,
  cancel: (id: string) => void,
  get: () => ReturnType<typeof withTrajectory> | undefined,
) {
  const base = policyFence(gate, () => get() as UsageDelivery, cancel)
  return {
    trajectory: port(() => get()?.trajectory),
    fence: ((affected, id) => {
      base(affected, id)
      if (!affected.includes('trajectory')) return
      if (id) get()?.trajectory.fence(id)
      else get()?.trajectory.fenceAll()
    }) as Fence,
  }
}

/**
 * The coordinator's wake callbacks: channel 2 after its context, and channel 3 before each verified
 * context, restoring its grant and waking from the fixed head itself, independent of channel 2.
 */
export function wakes(
  get: () => {
    policy: { sourceReady: { trajectory(id: string): Promise<void> } }
    delivery: ReturnType<typeof withTrajectory>
  },
) {
  return {
    wakeDelivery: (id: string) => get().delivery.wake(id),
    trajectoryContext: async (id: string, head: number) => {
      await get().policy.sourceReady.trajectory(id)
      get().delivery.trajectory.wake(id, head)
    },
  }
}
