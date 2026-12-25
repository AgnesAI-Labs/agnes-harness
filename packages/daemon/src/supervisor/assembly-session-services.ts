import { openDaemonScheduleDb } from '@agnes/base/schedule'
import { Scheduler } from '@agnes/daemon-foundation/jobs/scheduler'
import { JobsService } from '@agnes/daemon-foundation/jobs/service'
import { type ReclaimRecord, type ResumeReport, reclaimExpired } from '@agnes/daemon-foundation/lease/reclaim'
import { sessionSelectionProvider } from '@agnes/daemon-rpc/local/methods/session-selection'
import { agnesHome, RefinementSettingsStore } from '@agnes/host'
import type { DispatchState } from './assembly-client-dispatch.js'
import type { AssemblyLifetime } from './assembly-lifetime.js'
import type { AssemblyBase } from './assembly-options.js'
import type { RuntimeState } from './assembly-runtime.js'
import type { StoresState } from './assembly-stores.js'
import { createWorkerRequests } from './assembly-worker-requests.js'
import type { WorkersState } from './assembly-workers.js'
import { configurationApplication } from './configuration.js'
import { createLegacyScheduledLauncher } from './legacy-scheduled-launcher.js'
import { readModelSelectionCatalog, sharedSessionCatalog } from './model-adapter-lookup.js'
import { createSupervisorProfileServices } from './profile-services.js'
import { createSavedSkills, type SavedSkills } from './refinement-saved-skills.js'
import { type ScheduleCatalog, scheduledTasks } from './schedule-sessions.js'
import type { createScheduledSessionAdmission } from './scheduled-session-admission.js'
import { keepSharedWorker } from './shared-keeper.js'
import { startSkillWatcher } from './skill-watcher.js'
import { persistResolvedProfile } from './storage-adapters.js'

export async function openSessionServices(
  state: AssemblyBase & StoresState & WorkersState & DispatchState & RuntimeState,
  lifetime: AssemblyLifetime,
  desktopBoot?: AbortSignal,
) {
  const {
    o,
    clock,
    lock,
    jobTables,
    jobsRepo,

    sessionOwnership,
    workspaceCatalog,
    resourceWorkerRoot,
    localResourceStore,
    resourceAdapters,
    resourceControl,
    activationBarrier,
    notices,

    runtimeStore,
    automationEvents,
    workerRequests,
    pool,
    registry,
    supervisorRegistry,
    hostFacade,
    host,
    effectivePackageAdmin,
    taskHandoffs,
  } = state
  const profileApplication = o.configuration
    ? await configurationApplication({
        service: o.configuration,
        profile: o.profile,
        ...(o.reloadProfile ? { reloadProfile: o.reloadProfile } : {}),
        activate: async (next) => {
          // A starting worker must keep reading its original immutable profile artifact.
          const profileFile = `${o.profileFile}.${next.hash}.json`
          await persistResolvedProfile(profileFile, next)
          await pool.applyModelProfile({ profile: next, profileFile })
          hostFacade.update(next)
        },
      })
    : undefined
  if (profileApplication) hostFacade.observeRestartPending(profileApplication.restartPending)
  const modelCatalog = readModelSelectionCatalog({
    worker: () => pool.businessWorker()?.link,
    profile: () => host.profile,
    profileDir: o.profileDir,
    sources: () => o.packageRuntime?.manager.runtimePluginSnapshots(o.profileDir) ?? Promise.resolve([]),
  })
  const sessionSelection = sessionSelectionProvider(
    o.configuration,
    () => sharedSessionCatalog(pool),
    modelCatalog,
  )
  let admissions: ReturnType<typeof createScheduledSessionAdmission> | undefined
  const legacy = createLegacyScheduledLauncher(state, jobsRepo, () => admissions)
  const schedules =
    jobTables && jobsRepo
      ? scheduledTasks({
          db: openDaemonScheduleDb(jobTables.table('schedules')),
          jobs: jobsRepo.scheduleJobs(),
          clock,
          socketPath: o.config.socketPath,
          serverIdentity: lock.owner,
          ...(legacy ? { legacy } : {}),
          sources: {
            workspaces: async () => (await workspaceCatalog.list()).items,
            normalize: async (path) => (await workspaceCatalog.validate(path)).path,
            catalog: async () =>
              (await (
                await pool.acquireSharedWorker()
              ).command('session.catalog', {}, { timeoutMs: 31_000 })) as ScheduleCatalog,
            presets: () => host.profile.presets.allowed,
          },
        })
      : undefined
  admissions = schedules?.admissions
  automationEvents.schedules = schedules
  if (schedules) lifetime.own({ dispose: () => schedules.close() })
  const admin = effectivePackageAdmin?.service
  const authorizeHandoff = admin?.authorizeClientModuleHandoff?.bind(admin)
  const profilePorts = createSupervisorProfileServices({
    runtime: o.packageRuntime,
    profile: o.profile.name,
    pool,
    repo: jobsRepo,
    profileHash: host.profile.hash,
    clock,
    ownership: sessionOwnership,
    workspaces: workspaceCatalog,
    registry,
    ...(taskHandoffs && o.packageRuntime && authorizeHandoff
      ? {
          handoffs: {
            engine: taskHandoffs,
            authorize: authorizeHandoff,
            directory: await o.packageRuntime.profileDirectory(o.profile.name),
          },
        }
      : {}),
  })
  const boundWakes = profilePorts.boundWakes
  const scheduler = jobsRepo
    ? new Scheduler({
        repo: jobsRepo,
        boundWake: profilePorts.boundWake,
        registry: supervisorRegistry,
        notices,
        clock,
        owner: `agnesd-${lock.owner.processStartId}`,
        limits: {
          tickMs: o.config.limits.jobsTickMs,
          lockMs: o.config.limits.jobsLockMs,
          maxStalled: o.config.limits.jobsMaxStalled,
        },
        workspaces: workspaceCatalog,
        ownership: sessionOwnership,
        activationBarrier,
        ...(schedules ? schedules.hooks : {}),
      })
    : undefined
  if (scheduler)
    lifetime.own({
      stop: () => {
        scheduler.stopIntake()
        scheduler.abortActive()
      },
      drain: () => scheduler.stop(),
      dispose: () => undefined,
    })
  const jobs =
    jobsRepo && scheduler
      ? new JobsService({
          repo: jobsRepo,
          get profileHash() {
            return host.profile.hash
          },
          clock,
          onCancel: (jobId) => scheduler.abort(jobId),
        })
      : undefined
  const selectedJobs = o.ports?.jobs ?? jobs

  // Saved skills: shared installers, the 30-day review when a session opens, the user's revocations.
  const refinementSettings = new RefinementSettingsStore(o.config.dataDir, o.profile.name, state.ownerHome)
  const savedSkills = createSavedSkills({
    dataDir: o.config.dataDir,
    profile: o.profile.name,
    agnesHome: agnesHome(process.env),
    service: resourceControl.service,
    catalog: workspaceCatalog,
    enabled: () => refinementSettings.current().settings.enabled,
    ...(o.workspaceRoot ? { defaultWorkspaceRoot: o.workspaceRoot } : {}),
  })
  lifetime.own({ stop: () => savedSkills.close(), drain: () => savedSkills.idle(), dispose: () => undefined })
  workerRequests.initialize(
    createWorkerRequests({ ...state, profilePorts, schedules, savedSkills }, lifetime.phase()),
  )
  // The listener is live before restart recovery can acquire a resource-only worker.
  desktopBoot?.throwIfAborted()
  if (desktopBoot && resourceAdapters)
    await resourceAdapters.startMcpBootRecovery((signal) => {
      signal.throwIfAborted()
      // Skill and operation recovery can already have used the shared slot. In that case the
      // adapter finishes synchronous recovery on it. The keeper starts only after this phase.
      return pool.acquireFreshSharedWorker()
    })
  else if (localResourceStore) await resourceControl.service.recover()
  desktopBoot?.throwIfAborted()
  if (localResourceStore) {
    const watcher = await startSkillWatcher({
      service: resourceControl.service,
      profile: o.profile.name,
      catalog: workspaceCatalog,
      ...(effectivePackageAdmin ? { packages: effectivePackageAdmin.service } : {}),
      ...(o.workspaceRoot ? { defaultWorkspaceRoot: resourceWorkerRoot } : {}),
      log: console,
    })
    const stop = runtimeStore?.onDesired(() => watcher.changed({ rootKey: 'package' }))
    lifetime.own({
      stop: async () => {
        stop?.()
        await watcher.close()
      },
      dispose: () => undefined,
    })
  }
  // The shared worker is up from here on rather than from the first session.
  const keeper = keepSharedWorker({
    acquire: () => pool.acquireSharedWorker(),
    onRetry: (listener) => pool.onBootRetry(listener),
    log: console,
  })
  lifetime.own({ stop: () => keeper.close(), dispose: () => undefined })

  const { reclaimNow } = await openReclaimer(state, scheduler, lifetime)

  return {
    profileApplication,
    modelCatalog,
    sessionSelection,
    jobsRepo,
    schedules,
    profilePorts,
    boundWakes,
    savedSkills,
    scheduler,
    jobs,
    selectedJobs,
    keeper,
    reclaimNow,
  }
}

export type SessionsState = Awaited<ReturnType<typeof openSessionServices>>
export type WorkerRequestServices = {
  profilePorts: ReturnType<typeof createSupervisorProfileServices>
  schedules: ReturnType<typeof scheduledTasks> | undefined
  savedSkills: SavedSkills
}

async function openReclaimer(
  state: AssemblyBase & StoresState & WorkersState,
  scheduler: Scheduler | undefined,
  lifetime: AssemblyLifetime,
) {
  const { clock, reclaimStore, sessionOwnership, workspaceCatalog, registry, supervisorRegistry, notices } =
    state
  let periodicPending = false
  const reclaimAbort = new AbortController()
  const signal = reclaimAbort.signal
  const activePrincipal = (sessionKey: string) => {
    const owner = sessionOwnership.resolve(sessionKey)
    return owner?.active ? owner.principalId : undefined
  }
  let reclaiming = Promise.resolve<ReclaimRecord[]>([])
  const reclaim = async (): Promise<ReclaimRecord[]> => {
    if (!reclaimStore) return []
    const owners = new Map<string, string>()
    const records = await reclaimExpired({
      store: reclaimStore,
      now: clock(),
      openForResume: async (sessionKey, runId, recheck) => {
        const principalId = activePrincipal(sessionKey)
        if (principalId === undefined) throw new Error(`session owner unavailable for ${sessionKey}`)
        const binding = await workspaceCatalog.restoreBinding(sessionKey)
        const stillOwned = () => !signal.aborted && activePrincipal(sessionKey) === principalId
        if (!stillOwned() || registry.liveFacts(sessionKey) || !recheck()) return null
        const opening = supervisorRegistry.openIfAbsent(
          { key: sessionKey, cwd: binding.canonicalRoot, binding, resume: true },
          runId,
        )
        if (!opening) return null
        const entry = await opening
        if (scheduler) owners.set(sessionKey, principalId)
        return {
          session: { resume: () => entry.session.resume() as Promise<ResumeReport> },
          isCurrent: () =>
            stillOwned() && !entry.ac.signal.aborted && registry.get(sessionKey)?.ac === entry.ac,
        }
      },
      notices,
      signal,
    })
    if (scheduler) {
      for (const { sessionKey, resumed } of records) {
        if (signal.aborted) break
        if (!resumed) continue
        try {
          const principalId = owners.get(sessionKey)
          if (principalId !== undefined && activePrincipal(sessionKey) === principalId)
            scheduler.recordResume(sessionKey)
        } catch {
          // A failed ownership read or job-history write must leave the rest of the pass intact.
        }
      }
    }
    return records
  }
  lifetime.own({
    stop: () => {
      reclaimAbort.abort(new Error('daemon shutdown'))
    },
    drain: async () => {
      await reclaiming
    },
    dispose: () => undefined,
  })
  const enqueueReclaim = (periodic: boolean): Promise<ReclaimRecord[]> => {
    if (signal.aborted || (periodic && periodicPending)) return Promise.resolve([])
    if (periodic) periodicPending = true
    const requested = reclaiming.then(() => {
      // Free the pending slot when the pass starts so ticks during it can queue one follow-up.
      if (periodic) periodicPending = false
      return signal.aborted ? [] : reclaim()
    })
    // Keep the serialization tail fulfilled after a failed manual/periodic pass while returning
    // the original rejection to its caller. A later doctor/manual pass must still be able to run.
    reclaiming = requested.catch(() => [])
    return requested
  }
  const reclaimNow = () => enqueueReclaim(false)
  if (reclaimStore) await reclaimNow()
  const reclaimTimer =
    reclaimStore && !signal.aborted
      ? setInterval(() => {
          void enqueueReclaim(true).catch(() => undefined)
        }, 30_000)
      : undefined
  reclaimTimer?.unref()
  if (reclaimTimer) lifetime.own({ stop: () => clearInterval(reclaimTimer), dispose: () => undefined })

  return { reclaimNow }
}
