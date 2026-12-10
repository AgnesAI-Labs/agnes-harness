import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  ClientModuleHandoffAdmission,
  ClientModuleHandoffRequest,
  PackageProfileDirectory,
} from '@agnes/daemon-admin/packages/index'
import { BoundWakeService, deliverBoundWake } from '@agnes/daemon-foundation/jobs/bound-wakes'
import type { JobsRepo } from '@agnes/daemon-foundation/jobs/repo'
import type { SessionPrincipalOwnership } from '@agnes/daemon-foundation/storage/session-ownership'
import type { WorkspaceCatalog } from '@agnes/daemon-foundation/storage/workspaces'
import type { HandoffStartProof } from '@agnes/daemon-foundation/storage/task-handoffs'
import type { ManagedSessions } from '@agnes/extension-api'
import { createPackageUiApprovalAssertion, pluginRowSource } from '@agnes/host'
import {
  isRuntimePackageEligible,
  type PackageManager,
  parseAgnesPluginEntries,
} from '@agnes/package-manager'
import { rpcError, type SessionBtwResult, validateCredential } from '@agnes/protocol'
import type { HostInputResolution } from './managed-input-admission.js'
import { parseResolution } from './managed-input-resolution.js'
import type { ManagedSessionCaller } from './managed-sessions.js'
import type { WorkerRegistry } from './registry.js'
import { workerProfileServices, workerWakeBindings } from './service-worker.js'
import type { TaskHandoffEngine } from './task-handoffs.js'
import type { WorkerPool } from './worker-pool.js'

/** The session key the worker's profile-scope producers send under (worker-runtime profile-*-producer.ts). */
const PROFILE_LANE = '@profile'
const GROUP_REQUEST_KEY = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u

function hasRpcErrorCode(error: unknown, code: string): boolean {
  if (!error || typeof error !== 'object' || !('data' in error)) return false
  const { data } = error
  return data !== null && typeof data === 'object' && 'code' in data && data.code === code
}

const MANAGED_SESSION_ACTIONS = new Set<string>([
  'start',
  'send',
  'list',
  'status',
  'events',
  'result',
  'usage',
  'toolResult',
  'interrupt',
  'archive',
  'admitInput',
  'inputResult',
])

export async function packageRowOwners(packageId: string, directory: string): Promise<Set<string>> {
  try {
    const manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8')) as {
      agnes?: { plugins?: unknown }
    }
    return new Set(
      parseAgnesPluginEntries(packageId, manifest.agnes?.plugins).map((e) => pluginRowSource(e.id)),
    )
  } catch {
    return new Set()
  }
}

/** An installed package by name, whether it declares a profile managed service with `sessions`, and its plugin rows. */
export interface ManagedSessionPackage {
  readonly packageId: string
  readonly sessions: boolean
  readonly owners: ReadonlySet<string>
}

/**
 * Every installed package of the profile, enabled or not, with the row owners that key its records
 * and workspace grants. Which row runs the managed service is decided at registration, so a grant
 * covers every row of the package; `managedSessionAuthority` accepts any of them.
 */
export async function managedSessionPackages(runtime: {
  manager: PackageManager
  directory: Parameters<PackageManager['inventory']>[0]
}): Promise<ManagedSessionPackage[]> {
  const inventory = await runtime.manager.inventory(runtime.directory, { fresh: true })
  return Promise.all(
    inventory.packages.map(async (pkg) => ({
      packageId: pkg.id,
      sessions:
        pkg.entry.declaredCapabilities?.managedServices?.some(
          (d) => d.scope === 'profile' && d.sessions === true,
        ) === true,
      owners: pkg.directory ? await packageRowOwners(pkg.id, pkg.directory) : new Set<string>(),
    })),
  )
}

/** Rechecks the registered channel row before forwarding an interaction to its session owner. */
function createChannelInteractionAdmission(
  input: {
    runtime: { manager: PackageManager; profileDirectory: PackageProfileDirectory } | undefined
    profile: string
  },
  profileAuthority: (identity: { packageId: string; integrity: string }) => Promise<void>,
) {
  const channelInteractions: {
    submit?: (kind: 'surface' | 'approval', params: unknown, credential: unknown) => Promise<unknown>
    groupQuestion?: (
      params: { sessionId: string; question: string },
      signal: AbortSignal,
    ) => Promise<SessionBtwResult>
  } = {}
  const groupQuestions = new Map<string, { owner: string; integrity: string; abort: AbortController }>()
  const channelInteraction = async (
    lane: { sharedWorker: boolean; sessionKey: string },
    inputValue: unknown,
    workerSignal: AbortSignal,
  ) => {
    const runtime = input.runtime
    if (!lane.sharedWorker || lane.sessionKey !== PROFILE_LANE || !runtime)
      throw rpcError('CAPABILITY_DENIED')
    const p = inputValue as {
      caller?: { owner?: string; packageId?: string; integrity?: string; provider?: string }
      kind?: string
      requestKey?: unknown
      params?: unknown
      credential?: unknown
    }
    const caller = p?.caller
    if (
      !caller ||
      typeof caller.packageId !== 'string' ||
      typeof caller.integrity !== 'string' ||
      typeof caller.owner !== 'string' ||
      typeof caller.provider !== 'string'
    )
      throw rpcError('CAPABILITY_DENIED')
    const { packageId, owner, integrity, provider } = caller
    const authorize = async () => {
      await profileAuthority({ packageId, integrity })
      const directory = await runtime.profileDirectory(input.profile)
      const inventory = await runtime.manager.inventory(directory, { fresh: true })
      const pkg = inventory.packages.find((row) => row.id === packageId)
      if (
        !pkg?.directory ||
        !isRuntimePackageEligible(pkg) ||
        pkg.entry.integrity !== integrity ||
        !(await packageRowOwners(pkg.id, pkg.directory)).has(owner) ||
        !pkg.entry.declaredCapabilities?.managedServices?.some(
          (d) => d.id === 'channel' && d.scope === 'profile',
        )
      )
        throw rpcError('CAPABILITY_DENIED')
    }
    if (p.kind === 'group' || p.kind === 'cancel-group') {
      if (provider !== 'feishu' || packageId !== '@agnes/channel-feishu') throw rpcError('CAPABILITY_DENIED')
      const { requestKey } = p
      if (typeof requestKey !== 'string' || !GROUP_REQUEST_KEY.test(requestKey))
        throw rpcError('INVALID_PARAMS')
      if (p.kind === 'cancel-group') {
        const active = groupQuestions.get(requestKey)
        if (active?.owner === owner && active.integrity === integrity) active.abort.abort()
        return null
      }
      const ask = channelInteractions.groupQuestion
      const credential = validateCredential(p.credential)
      if (
        !ask ||
        !credential.ok ||
        credential.value.kind !== 'channel' ||
        credential.value.channel !== provider ||
        credential.value.chatType !== 'group' ||
        !credential.value.accountId ||
        !credential.value.chatId ||
        !credential.value.userId
      )
        throw rpcError('CAPABILITY_DENIED')
      const params = p.params as { sessionId?: unknown; question?: unknown } | undefined
      if (
        typeof params?.sessionId !== 'string' ||
        !params.sessionId.trim() ||
        params.sessionId.length > 512 ||
        typeof params.question !== 'string' ||
        !params.question.trim() ||
        params.question.length > 4000 ||
        Object.keys(params).length !== 2 ||
        groupQuestions.has(requestKey)
      )
        throw rpcError('INVALID_PARAMS')
      const abort = new AbortController()
      const signal = AbortSignal.any([workerSignal, abort.signal, AbortSignal.timeout(75_000)])
      // Register before awaiting package reads so a cancel can stop a request still in admission.
      groupQuestions.set(requestKey, { owner, integrity, abort })
      try {
        signal.throwIfAborted()
        await authorize()
        signal.throwIfAborted()
        const answer = await ask({ sessionId: params.sessionId, question: params.question }, signal)
        signal.throwIfAborted()
        await authorize()
        signal.throwIfAborted()
        return answer
      } finally {
        groupQuestions.delete(requestKey)
      }
    }
    if ((p.kind !== 'surface' && p.kind !== 'approval') || !channelInteractions.submit)
      throw rpcError('CAPABILITY_DENIED')
    await authorize()
    const credential = p.credential as { kind?: string; channel?: string; userId?: string }
    if (credential?.kind !== 'channel' || credential.channel !== caller.provider || !credential.userId)
      throw rpcError('CAPABILITY_DENIED')
    return channelInteractions.submit(p.kind, p.params, p.credential)
  }
  return { channelInteractions, channelInteraction }
}

/** Current inventory admission and durable original-session notification delivery. */
export function createSupervisorProfileServices(input: {
  runtime: { manager: PackageManager; profileDirectory: PackageProfileDirectory } | undefined
  profile: string
  pool: WorkerPool
  repo: JobsRepo | undefined
  profileHash: string
  clock(): number
  ownership: Pick<SessionPrincipalOwnership, 'resolve'>
  workspaces: Pick<WorkspaceCatalog, 'restoreBinding'>
  registry: WorkerRegistry
  handoffs?: {
    engine: TaskHandoffEngine
    directory: string
    authorize(request: ClientModuleHandoffRequest): Promise<ClientModuleHandoffAdmission>
  }
}) {
  const profileAuthority = async (identity: { packageId: string; integrity: string }) => {
    if (!input.runtime) throw rpcError('CAPABILITY_DENIED')
    const directory = await input.runtime.profileDirectory(input.profile)
    const inventory = await input.runtime.manager.inventory(directory, { fresh: true })
    const pkg = inventory.packages.find((row) => row.id === identity.packageId)
    if (!pkg || !isRuntimePackageEligible(pkg) || pkg.entry.integrity !== identity.integrity)
      throw rpcError('CAPABILITY_DENIED')
  }
  const wakeBindings = workerWakeBindings(input.pool, profileAuthority)
  /** Fresh inventory on every call: a disabled, untrusted or changed row, or an undeclared service, is refused. */
  const managedSessionAuthority = async (caller: ManagedSessionCaller) => {
    if (!input.runtime) throw rpcError('CAPABILITY_DENIED')
    const directory = await input.runtime.profileDirectory(input.profile)
    const inventory = await input.runtime.manager.inventory(directory, { fresh: true })
    const pkg = inventory.packages.find((row) => row.id === caller.packageId)
    if (
      !pkg ||
      !isRuntimePackageEligible(pkg) ||
      pkg.entry.integrity !== caller.integrity ||
      !pkg.entry.declaredCapabilities?.managedServices?.some(
        (d) => d.id === caller.service && d.scope === 'profile' && d.sessions === true,
      )
    )
      throw rpcError('CAPABILITY_DENIED')
    // The owner keys records and workspace grants, so it must be one of this package's own plugin rows,
    // and of no other installed package's: row ids are author-chosen, so two packages can share one.
    if (!pkg.directory || !(await packageRowOwners(pkg.id, pkg.directory)).has(caller.owner))
      throw rpcError('CAPABILITY_DENIED')
    const packages = await managedSessionPackages({ manager: input.runtime.manager, directory })
    if (packages.some((row) => row.packageId !== pkg.id && row.owners.has(caller.owner)))
      throw rpcError('CAPABILITY_DENIED', { reason: 'PLUGIN_ROW_AMBIGUOUS' })
  }
  const { channelInteractions, channelInteraction } = createChannelInteractionAdmission(
    input,
    profileAuthority,
  )
  const managedSessions: {
    port?: (
      caller: ManagedSessionCaller,
      host?: { readonly resolution?: HostInputResolution | undefined },
    ) => ManagedSessions
    skillInstallsOff?: (sessionId: string) => boolean
  } = {}
  /**
   * The managed-service host runs in the shared session worker and sends on the `@profile` lane. The
   * lane is not authentication: the caller row is the worker's word, rechecked against inventory.
   */
  const ownedSession = async (lane: { sharedWorker: boolean; sessionKey: string }, params: unknown) => {
    if (!lane.sharedWorker || lane.sessionKey !== PROFILE_LANE)
      throw rpcError('CAPABILITY_DENIED', { reason: 'MANAGED_SESSION_LANE' })
    const p = params as Partial<ManagedSessionCaller> & {
      action?: unknown
      args?: unknown
      resolution?: unknown
    }
    const port = managedSessions.port
    if (
      !port ||
      typeof p.owner !== 'string' ||
      typeof p.packageId !== 'string' ||
      typeof p.integrity !== 'string' ||
      typeof p.service !== 'string' ||
      typeof p.action !== 'string' ||
      !MANAGED_SESSION_ACTIONS.has(p.action) ||
      !Array.isArray(p.args)
    )
      throw rpcError('CAPABILITY_DENIED')
    const caller = { owner: p.owner, packageId: p.packageId, integrity: p.integrity, service: p.service }
    // The Host's receipt resolution rides beside `args`, and only an admission reads it.
    const sessions =
      p.action === 'admitInput' ? port(caller, { resolution: parseResolution(p.resolution) }) : port(caller)
    return (sessions[p.action as keyof ManagedSessions] as (...args: unknown[]) => Promise<unknown>)(
      ...p.args,
    )
  }
  const internalProducers = new WeakMap<object, { owner: string; integrity: string }>()
  const handoffs = input.handoffs
  const assertHandoffApproval = handoffs && createPackageUiApprovalAssertion(handoffs.directory, input.profile)
  const handoffApprovalRevoked = (proof: HandoffStartProof): boolean => {
    try {
      assertHandoffApproval?.(proof)
      return false
    } catch (error) {
      return error instanceof Error && 'code' in error && error.code === 'ADDITIVE_UI_REVOKED'
    }
  }
  const boundWakes = input.repo
    ? new BoundWakeService({
        repo: input.repo,
        profileHash: input.profileHash,
        clock: input.clock,
        resolve: async (bindingId, credential) => {
          const producer =
            credential && typeof credential === 'object' ? internalProducers.get(credential) : undefined
          if (!producer) return wakeBindings.resolve(bindingId, credential)
          const binding = await wakeBindings.read(bindingId)
          if (binding.producerOwner !== producer.owner || binding.producerIntegrity !== producer.integrity)
            throw rpcError('CAPABILITY_DENIED')
          let active = true
          try {
            await wakeBindings.require(bindingId)
          } catch (error) {
            if ((error as { data?: { code?: string } })?.data?.code !== 'CAPABILITY_DENIED') throw error
            active = false
          }
          return { binding, active }
        },
        ...(handoffs ? {
          async enqueueHandoff(binding, wakeId, credential, insert) {
            if (!credential || typeof credential !== 'object' || !internalProducers.has(credential))
              throw rpcError('CAPABILITY_DENIED')
            await handoffs.engine.registerWake(binding, wakeId, handoffs.authorize, insert)
          },
        } : {}),
      })
    : undefined
  const boundWake = (job: Parameters<typeof deliverBoundWake>[0], signal: AbortSignal) => {
    const candidate = handoffs?.engine.wake(job.sessionKey, job.idempotencyKey)
    return deliverBoundWake(job, signal, {
      requireTarget: candidate ? wakeBindings.read : wakeBindings.require,
      deliver: async (target, commandId, event, deliverySignal) => {
        const task = target.handoff ? candidate : undefined
        if (target.handoff && (!task || !handoffs)) throw rpcError('CAPABILITY_DENIED')
        if (!input.ownership.resolve(target.sessionId)) throw rpcError('CAPABILITY_DENIED')
        const binding = await input.workspaces.restoreBinding(target.sessionId)
        if (!task) await wakeBindings.require(target.bindingId)
        if (task && (task.workspaceId !== binding.workspaceId || task.cwd !== binding.canonicalRoot || !target.handoff))
          throw rpcError('CAPABILITY_DENIED')
        const entry = await input.registry.open({
          key: target.sessionId,
          cwd: binding.canonicalRoot,
          binding,
          resume: true,
        })
        deliverySignal.throwIfAborted()
        let lockedHandoff: { proof: HandoffStartProof; directory: string } | undefined
        if (task && handoffs) {
          const first = await entry.session.inspectHandoffInput()
          if (first?.commandId === commandId) {
            handoffs.engine.complete(task, commandId)
            if (first.pending && !entry.inflight)
              await entry.session.run({ until: 'turn-end', signal: deliverySignal })
            return first.seq
          }
          if (first) {
            handoffs.engine.refuse(task, 'HANDOFF_FIRST_INPUT_TAKEN')
            throw rpcError('CAPABILITY_DENIED')
          }
          if (!handoffs.engine.available(task)) {
            handoffs.engine.refuse(task, 'HANDOFF_TARGET_UNAVAILABLE')
            throw rpcError('CAPABILITY_DENIED')
          }
          try {
            const admission = await handoffs.authorize(task.request).catch((error: unknown) => {
              if (hasRpcErrorCode(error, 'CAPABILITY_DENIED') && !handoffApprovalRevoked(task.proof))
                throw rpcError('SEMANTIC_REJECTED', { code: 'HANDOFF_AUTHORITY_UNAVAILABLE' })
              throw error
            })
            await wakeBindings.require(target.bindingId)
            lockedHandoff = { proof: admission.start.proof, directory: handoffs.directory }
          } catch (error) {
            if (hasRpcErrorCode(error, 'CAPABILITY_DENIED'))
              handoffs.engine.refuse(task, 'HANDOFF_TARGET_REVOKED')
            throw error
          }
        } else await wakeBindings.require(target.bindingId)
        const seq = await entry.session.deliverSystemInput({
          commandId,
          ...(lockedHandoff ? { handoff: lockedHandoff } : {}),
          laneId: target.laneId,
          generationId: target.generationId,
          targetActorId: target.actorId,
          ...(target.actorOrg !== undefined ? { targetActorOrg: target.actorOrg } : {}),
          actor: {
            id: target.producerOwner,
            org: 'local',
            role: 'extension',
            deptPath: [],
            attrs: {},
          },
          system: {
            source: target.producerOwner,
            type: event.name,
            data: event.data ?? null,
            summary: event.summary,
          },
        }).catch((error: unknown) => {
          if (task && handoffs &&
              (error as { data?: { code?: string } })?.data?.code === 'HANDOFF_FIRST_INPUT_TAKEN') {
            handoffs.engine.refuse(task, 'HANDOFF_FIRST_INPUT_TAKEN')
            throw rpcError('CAPABILITY_DENIED')
          }
          throw error
        })
        if (task && handoffs) handoffs.engine.complete(task, commandId)
        if (!entry.inflight) await entry.session.run({ until: 'turn-end', signal: deliverySignal })
        return seq
      },
    })
  }
  const ownedWake = async (params: unknown) => {
    const p = params as {
      owner?: string
      integrity?: string
      action?: string
      input?: import('@agnes/protocol').BoundWakeEnqueueParams
      wakeId?: string
    }
    if (!boundWakes || typeof p.owner !== 'string' || typeof p.integrity !== 'string')
      throw rpcError('CAPABILITY_DENIED')
    const credential = {}
    internalProducers.set(credential, { owner: p.owner, integrity: p.integrity })
    try {
      if (p.action === 'enqueue' && p.input) return await boundWakes.enqueue(p.input, credential)
      if (p.action === 'read' && typeof p.wakeId === 'string')
        return await boundWakes.read(p.wakeId, credential)
      throw rpcError('INVALID_PARAMS')
    } finally {
      internalProducers.delete(credential)
    }
  }
  return {
    channelInteractions,
    channelInteraction,
    features: ['services.profile.v1', 'store.owned.v1', ...(boundWakes ? ['jobs.bound-wake.v1'] : [])],
    ownedWake,
    handoffInputAdmission(sessionId: string, params: unknown) {
      if (!params || typeof params !== 'object' || !('first' in params)) return false
      if (!handoffs) return params.first === false
      if (handoffs.engine.inputAdmission(sessionId, params)) return true
      if (params.first !== false) return false
      const pending = handoffs.engine.pending(sessionId)
      if (!pending) return false
      // Core holds the inbox lock here. First-wake delivery takes the package lock before Core.
      if (!handoffApprovalRevoked(pending.proof)) return false
      handoffs.engine.refuse(pending, 'HANDOFF_TARGET_REVOKED')
      return true
    },
    managedSessionAuthority,
    /** Whether a grant key's package is installed, enabled and trusted: held owner inputs wait while it is not. */
    managedSessionEnabled: async (owner: string): Promise<boolean> => {
      if (!input.runtime) return false
      const packageId = owner.slice(0, owner.indexOf('#'))
      const directory = await input.runtime.profileDirectory(input.profile)
      const inventory = await input.runtime.manager.inventory(directory, { fresh: true })
      const pkg = inventory.packages.find((row) => row.id === packageId)
      return pkg !== undefined && isRuntimePackageEligible(pkg)
    },
    managedSessionPackages: async (): Promise<ManagedSessionPackage[]> => {
      if (!input.runtime) throw rpcError('CAPABILITY_DENIED')
      const directory = await input.runtime.profileDirectory(input.profile)
      return managedSessionPackages({ manager: input.runtime.manager, directory })
    },
    managedSessions,
    ownedSession,
    services: workerProfileServices(input.pool, profileAuthority),
    boundWakes,
    boundWake,
  }
}
