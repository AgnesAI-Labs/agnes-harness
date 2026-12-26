import { collectPackageSkillFiles } from '@agnes/base'
import { RUN_PROGRESS_EVENT_TYPES } from '@agnes/base/schedule'
import type { SessionLister } from '@agnes/daemon-foundation/local/ports'
import { CompositeTargetStore } from '@agnes/daemon-foundation/storage/composite-target-store'
import { SessionPrincipalOwnershipIndex } from '@agnes/daemon-foundation/storage/session-ownership'
import {
  SessionPreferencesStore,
  withSessionPreferences,
} from '@agnes/daemon-foundation/storage/session-preferences'
import { MemorySidebarSessions } from '@agnes/daemon-foundation/storage/sidebar-memory'
import { SidebarSessions, withSessionPromptTitles } from '@agnes/daemon-foundation/storage/sidebar-sessions'
import {
  type AgnesContext,
  APPROVAL_TICKET_EVENT_TYPES,
  indexApprovalTicket,
} from '@agnes/daemon-rpc/local/methods/agnes'
import { PrompterRouter } from '@agnes/daemon-rpc/local/prompter'
import { createFeedbackOwner, type FeedbackOwner } from '@agnes/host'
import type { RuntimeTargetArtifact } from '@agnes/plugin-runtime/host'
import type { EventEnvelope } from '@agnes/protocol'
import {
  deploymentMcpPolicy,
  installResourceServiceAdapters,
  writePackageSkillInventory,
} from '@agnes/resource-control-daemon'
import { trimNativeHeap } from '@agnes/system-node'
import { type AssemblyLifetime, assemblyPort, assemblyTasks } from './assembly-lifetime.js'
import type { AssemblyBase } from './assembly-options.js'
import type { StoresState } from './assembly-stores.js'
import { managedLineage } from './managed-sessions.js'
import {
  CompositeRuntimeDelivery,
  deliverDesiredToWorkers,
} from './publication/composite-runtime-delivery.js'
import { type RegistryOptions, WorkerRegistry } from './registry.js'
import {
  SupervisorRegistry,
  sessionPageCandidates,
  supervisorArchivedList,
  supervisorLister,
} from './registry-facade.js'
import { wireResourceSnapshotNotifications } from './resource-snapshot-notifications.js'
import { createInProcessRuntimeTargetProbe } from './runtime-target-probe.js'
import { createSessionActivity, SESSION_ACTIVITY_EVENT_TYPES } from './session-activity.js'
import { observeSessionRequests, SESSION_REQUEST_EVENT_TYPES } from './session-request-events.js'
import { createAutomationEvents, deliverWorkerEvent, hasChildFollowUpInbox } from './worker-events.js'
import { WorkerPool } from './worker-pool.js'

interface WorkerFeedbackOwner {
  bind: FeedbackOwner['bind']
  close: FeedbackOwner['close']
}

/** Keep list decoration and its shutdown owner together. */
function ownSessionLister(
  lifetime: AssemblyLifetime,
  rawLister: SessionLister,
  preferences: SessionPreferencesStore,
  sessionFactRead: AssemblyBase['o']['sessionFactRead'],
) {
  const lister = withSessionPromptTitles(
    withSessionPreferences(rawLister, preferences),
    sessionFactRead ? (key, query) => sessionFactRead(key)(query) : undefined,
  )
  lifetime.own({ stop: () => lister.close(), dispose: () => lister.close() })
  return lister
}

/** A managed session and its lineage open with outward command rules on, from every opener. */
function managedCommandRules(
  records: NonNullable<StoresState['managedSessionRecords']>,
  ownership: StoresState['sessionOwnership'],
) {
  const ports = { records, forkParent: (sessionId: string) => ownership.lineage(sessionId)?.parent }
  return (key: string) => managedLineage(ports, records.opening, key)
}

function traceWorkspace({ workspaces, workspaceCatalog }: StoresState, key: string) {
  const cwd = workspaces.get(key)
  return { ...(cwd ? { cwd } : {}), extraRoots: workspaceCatalog.extraRoots(key) }
}

function observeLiveWorkerEvent(
  automationEvents: { observe(sessionKey: string, event: EventEnvelope): void },
  sessionActivity: { observe(sessionKey: string, event: EventEnvelope): void },
  pool: WorkerPool,
  childFollowUps: { wake?: (sessionKey: string) => void },
  sessionKey: string,
  event: EventEnvelope,
) {
  automationEvents.observe(sessionKey, event)
  sessionActivity.observe(sessionKey, event)
  observeSessionRequests(pool, sessionKey, event)
  if (hasChildFollowUpInbox(event)) childFollowUps.wake?.(sessionKey)
}

function handleWorkerLifecycle(
  o: AssemblyBase['o'],
  pool: WorkerPool,
  pendingDetaches: StoresState['pendingChannelDetaches'],
  preferences: SessionPreferencesStore,
  phase: 'start' | 'stop' | 'restart',
  id: string,
): void {
  o.observability?.lifecycle('worker', phase, undefined, id)
  if (phase !== 'start' || !id.startsWith('@shared:')) return
  const link = pool.businessWorker()?.link
  if (link)
    void pendingDetaches.drain(link, (event) => o.audit?.(event), {
      isArchived: (sessionId) => preferences.get(sessionId).archived,
    })
}

function openWorkerResourceAdapters(
  {
    o,
    localResourceStore,
    resourceWorkerRoot,
    resourceWorkerWorkspaceId,
    workspaceCatalog,
    packageSkillSnapshotPath,
  }: AssemblyBase & StoresState,
  pool: WorkerPool,
  registry: WorkerRegistry,
  lifetime: AssemblyLifetime,
  desktopBoot: AbortSignal | undefined,
) {
  // Resource lifecycle owns a profile-scoped service generation, independent of chat workers.
  if (!localResourceStore) return undefined
  const resourceAdapters = installResourceServiceAdapters({
    store: localResourceStore,
    pool,
    profile: o.profile,
    workspaceRoot: resourceWorkerRoot,
    resolveWorkspace: (workspaceId) => {
      if (!o.workspaceRoot && (!workspaceId || workspaceId === resourceWorkerWorkspaceId))
        return Promise.resolve({ workspaceId: resourceWorkerWorkspaceId, path: resourceWorkerRoot })
      return workspaceCatalog.bind(workspaceId, resourceWorkerRoot)
    },
    refreshPackageSkills: () =>
      writePackageSkillInventory(o.profile, o.profileDir, packageSkillSnapshotPath, collectPackageSkillFiles),
  })
  if (desktopBoot) {
    let stopped = false
    let drained: Promise<void> | undefined
    const stop = () => {
      if (stopped) return
      stopped = true
      resourceAdapters.stopMcpBootRecovery()
    }
    const drain = () => (drained ??= resourceAdapters.drainMcpBootRecovery())
    const interruptStartup = () => {
      stop()
      pool.stopWorkers()
    }
    lifetime.own({
      stop,
      drain,
      dispose: async () => {
        desktopBoot.removeEventListener('abort', interruptStartup)
        await drain()
      },
    })
    desktopBoot.addEventListener('abort', interruptStartup, { once: true })
    if (desktopBoot.aborted) interruptStartup()
  }
  wireResourceSnapshotNotifications({ localResourceStore, registry, pool, log: console })
  return resourceAdapters
}

export async function openWorkers(
  state: AssemblyBase & StoresState & { defaultArchiveList: boolean },
  lifetime: AssemblyLifetime,
  desktopBoot?: AbortSignal,
) {
  const {
    o,
    workerEntry,
    clock,
    conns,
    jobTables,
    tickets,
    workspaces,
    sessionOwnership,
    managedSessionRecords,
    workspaceCatalog,
    localResourceStore,
    packageSkillSnapshotPath,
    resourceSkillLkgDirectory,
    notices,
    inflightConn,
    projectedArtifactRead,
  } = state
  const preferences = new SessionPreferencesStore(jobTables?.table('session_preferences'))
  const runtimeStore = jobTables
    ? new CompositeTargetStore(jobTables.table('composite_runtime'), o.profile.name)
    : undefined
  const notifyRuntimeTarget = (artifact: RuntimeTargetArtifact) =>
    notices.emit('tree_changed', {
      detail: {
        profile: o.profile.name,
        targetDigest: artifact.digest,
        identity: artifact.identity,
        hash: artifact.digest,
      },
    })
  const references = o.packageRuntime?.references
  if (references) lifetime.own({ dispose: () => references.close() })
  const embeddedAdmin = o.packageRuntime?.embeddedAdmin
  if (embeddedAdmin) lifetime.own({ dispose: () => embeddedAdmin.close() })
  const runtimeFailure = assemblyPort<() => Promise<void>>()
  const runtimeWork = assemblyTasks()
  lifetime.own({
    dispose: async () => {
      runtimeFailure.close()
      await runtimeWork.close()
    },
  })
  const runtimeDelivery = runtimeStore
    ? new CompositeRuntimeDelivery(runtimeStore, {
        onFailureRecorded: () => runtimeFailure.read()(),
        onConverged: notifyRuntimeTarget,
      })
    : undefined
  const runtimeTargetProbe = runtimeStore ? createInProcessRuntimeTargetProbe() : undefined
  const automationEvents = createAutomationEvents(sessionOwnership, notices, o.profile.name)
  const childFollowUps: { wake?: (sessionKey: string) => void } = {}
  const sessionActivity = createSessionActivity({
    ownership: sessionOwnership,
    notices,
    profile: o.profile.name,
    // The daemon's idle point: hand the memory the finished turn freed back to the OS.
    onIdle: () => void trimNativeHeap(),
  })
  const workerRequests = assemblyPort<NonNullable<ConstructorParameters<typeof WorkerPool>[0]['onRequest']>>()
  lifetime.own({ dispose: () => workerRequests.close() })
  const pool = new WorkerPool({
    config: o.config,
    profile: o.profile,
    profileFile: o.profileFile,
    resourceBootstrap: {
      ...(localResourceStore ? { snapshotPath: localResourceStore.snapshotPath(o.profile.name) } : {}),
      skillLkgDirectory: resourceSkillLkgDirectory,
      packageSkillSnapshotPath,
      mcpPolicy: deploymentMcpPolicy(process.env, o.profile.name),
    },
    clock,
    ...(o.workerExecPath ? { execPath: o.workerExecPath } : {}),
    ...(o.workerExecArgv ? { execArgv: o.workerExecArgv } : {}),
    workerEntry,

    onEvent: (sessionKey, e) =>
      deliverWorkerEvent(registry, tickets, clock, sessionKey, e, workspaces, () => {
        observeLiveWorkerEvent(automationEvents, sessionActivity, pool, childFollowUps, sessionKey, e)
        o.telemetry?.observe(sessionKey, e, () => traceWorkspace(state, sessionKey))
      }),
    onPreview: (sessionKey, p) => registry.deliverPreview(sessionKey, p),
    onDecisionsChanged: (detail) => {
      if (detail.profile === o.profile.name) notices.emit('decisions_changed', { detail })
    },
    onResourceStatus: (input) => resourceAdapters?.observeMcpStatus(input),
    ...(localResourceStore
      ? { mcpObservationBoot: () => localResourceStore.mcp.workerObservations.boot(o.profile.name) }
      : {}),
    onRuntimeLog: (record) => o.audit?.(record),
    onLog: (input) => o.audit?.({ kind: 'worker.log', ...input }),
    onLifecycle: (phase, id) =>
      handleWorkerLifecycle(o, pool, state.pendingChannelDetaches, preferences, phase, id),
    onSessionFailure: (sessionKey, error) => registry.interrupt(sessionKey, error),
    ...(runtimeDelivery ? { runtimeDelivery } : {}),
    onRequest: (...args) => workerRequests.read()(...args),
    notices,
  })
  const stopDesired = runtimeStore?.onDesired((artifact) => {
    // Candidate publication can change static Skills without creating a package operation.
    pool.noteRuntimeTarget(artifact.digest)
    notifyRuntimeTarget(artifact)
    if (runtimeDelivery?.stageStartup(artifact)) return
    void deliverDesiredToWorkers(pool, artifact).catch((error) => {
      o.audit?.({
        kind: 'worker.log',
        sessionKey: '@shared',
        level: 'warn',
        message: `desired delivery failed: ${error instanceof Error ? error.message : String(error)}`,
      })
    })
  })
  if (stopDesired) lifetime.own({ dispose: stopDesired })
  const registry: WorkerRegistry = new WorkerRegistry(pool, projectedArtifactRead?.projection, {
    workspaces,
    ...(managedSessionRecords
      ? { outwardCommandRules: managedCommandRules(managedSessionRecords, sessionOwnership) }
      : {}),
    history: createWorkerHistory({
      pool,
      automationEvents,
      sessionActivity,
      tickets,
      clock,
      cwd: (key) => registry.liveFacts(key)?.cwd,
    }),
  })
  const prompter = new PrompterRouter({
    resolveActor: async (conn, key) =>
      o.ports?.resolveActor
        ? o.ports.resolveActor(conn.credential, 'approval', key)
        : registry.require(key).session.resolveActor(conn.credential, 'approval'),
    ...(o.ports?.verifyApprovalSource ? { verifySource: o.ports.verifyApprovalSource } : {}),
    endpointFor: (conn) => {
      const found = [...conns].find((c) => c.conn === conn)
      // Every candidate PrompterRouter.ask() considers comes from `connections()` below, which is
      // drawn from this same `conns` set - so a candidate not found here would mean the set changed
      // between the two reads, which never happens within one synchronous filter/find pass.
      if (!found) throw new Error('endpointFor: connection not found among live connections')
      return found.ep
    },
    connections: () => [...conns].map((c) => c.conn),
    originOf: (key) => inflightConn.get(key),
    clock,
  })
  const feedbackOwner: WorkerFeedbackOwner = createFeedbackOwner(o.profile.name)
  lifetime.own({ dispose: () => feedbackOwner.close() })
  lifetime.own({
    drain: async (graceMs, signal) => {
      await registry.closeAll()
      if (!signal.aborted) await pool.closeAll(graceMs)
    },
    force: () => pool.killAll(),
    dispose: async () => {
      await pool.waitForExitRecovery()
    },
  })
  const resourceAdapters = openWorkerResourceAdapters(state, pool, registry, lifetime, desktopBoot)
  const supervisorRegistry = new SupervisorRegistry(registry, workspaces)
  const sessionFactRead = o.sessionFactRead
  const sidebarSessions = jobTables
    ? new SidebarSessions(
        jobTables.table('session_workspaces'),
        workspaces,
        sessionFactRead ? (key, query) => sessionFactRead(key)(query) : undefined,
      )
    : new MemorySidebarSessions(workspaces, sessionOwnership, preferences, () => workspaceCatalog.list())
  lifetime.own({ dispose: () => sidebarSessions.close() })
  const rawLister = o.ports?.lister ?? supervisorLister(supervisorRegistry, workspaces)

  const lister = ownSessionLister(lifetime, rawLister, preferences, sessionFactRead)
  const sessionList: Pick<AgnesContext, 'sessionPageCandidates' | 'sessionArchivedList'> = {
    ...(jobTables && !o.ports?.lister
      ? { sessionPageCandidates: sessionPageCandidates(supervisorRegistry, workspaces) }
      : {}),
    ...(state.defaultArchiveList &&
    jobTables &&
    !o.ports?.lister &&
    !o.ports?.resolveActor &&
    workspaces.activityPage &&
    sessionOwnership instanceof SessionPrincipalOwnershipIndex
      ? { sessionArchivedList: supervisorArchivedList(supervisorRegistry, workspaces, sessionOwnership) }
      : {}),
  }

  return {
    feedbackOwner,
    runtimeStore,
    notifyRuntimeTarget,
    runtimeFailure,
    runtimeWork,
    runtimeDelivery,
    runtimeTargetProbe,
    automationEvents,
    childFollowUps,
    sessionActivity,
    workerRequests,
    pool,
    stopDesired,
    registry,
    prompter,
    resourceAdapters,
    supervisorRegistry,
    preferences,
    sidebarSessions,
    rawLister,
    lister,
    sessionList,
  }
}

export type WorkersState = Awaited<ReturnType<typeof openWorkers>>

function createWorkerHistory({
  pool,
  automationEvents,
  sessionActivity,
  tickets,
  clock,
  cwd,
}: {
  pool: WorkerPool
  automationEvents: ReturnType<typeof createAutomationEvents>
  sessionActivity: ReturnType<typeof createSessionActivity>
  tickets: StoresState['tickets']
  clock: AssemblyBase['clock']
  cwd(key: string): string | undefined
}): NonNullable<RegistryOptions['history']> {
  return [
    {
      types: SESSION_REQUEST_EVENT_TYPES,
      observe: (key, e) => observeSessionRequests(pool, key, e),
    },
    { types: RUN_PROGRESS_EVENT_TYPES, observe: (key, e) => automationEvents.observe(key, e) },
    // Rebuilds a reopened session's running/waiting state without announcing its past.
    { types: SESSION_ACTIVITY_EVENT_TYPES, observe: (key, e) => sessionActivity.observe(key, e, false) },
    ...(tickets
      ? [
          {
            types: APPROVAL_TICKET_EVENT_TYPES,
            observe: (key: string, e: EventEnvelope) => {
              tickets.gc(clock())
              indexApprovalTicket(tickets, key, e, cwd(key))
            },
          },
        ]
      : []),
  ]
}
