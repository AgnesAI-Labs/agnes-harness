import { types as utilTypes } from 'node:util'
import type { ConnectionState } from '@agnes/daemon-foundation/local/endpoint'
import type { ApprovalRequest } from '@agnes/daemon-rpc/local/prompter'
import { agnesHome, RefinementSettingsStore } from '@agnes/host'
import { rpcError } from '@agnes/protocol'
import { artifactMediaReadReply, mediaEventLink, readChildSessionArtifactMedia } from './artifact-read.js'
import type { AssemblyLifetime } from './assembly-lifetime.js'
import type { AssemblyBase } from './assembly-options.js'
import type { RuntimeState } from './assembly-runtime.js'
import type { WorkerRequestServices } from './assembly-session-services.js'
import { readOwnerStamp, type StoresState } from './assembly-stores.js'
import type { WorkersState } from './assembly-workers.js'
import { ChildArtifactHistory } from './child-artifact-history.js'
import { createMcpManageRequests } from './mcp-manage-requests.js'
import { permissionRequest } from './permission-requests.js'
import { createPluginManageRequests } from './plugin-manage-requests.js'
import { createRefinementSkillRequests } from './refinement-skill-requests.js'
import { callWorkerScheduling } from './scheduling-service.js'
import { createSkillInstallRequests } from './skill-install-requests.js'
import { type MediaWorker, WorkerMediaPermits } from './worker-media-permits.js'
import type { WorkerPool } from './worker-pool.js'

/** Every request kind that installs code or a server into the profile; `skillInstalls: false` refuses all. */
const PACKAGE_INSTALL_REQUESTS: ReadonlySet<string> = new Set([
  'skill-install',
  'refinement-save',
  'plugin-manage',
  'mcp-manage',
])

async function handleArtifactMediaRead(
  state: Pick<
    AssemblyBase & StoresState & WorkersState,
    'o' | 'sessionOwnership' | 'projectedArtifactRead' | 'registry'
  >,
  sessionKey: string,
  params: unknown,
  workerSignal: AbortSignal,
  permits: WorkerMediaPermits,
  childHistory: ChildArtifactHistory,
  canReuseChildHistory: () => boolean,
  worker?: MediaWorker,
) {
  if (
    !params ||
    typeof params !== 'object' ||
    Array.isArray(params) ||
    utilTypes.isProxy(params) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(params))
  )
    return undefined
  const fields = Object.getOwnPropertyDescriptors(params)
  const exact = (...keys: string[]) =>
    Reflect.ownKeys(fields).length === keys.length &&
    keys.every((key) => fields[key]?.enumerable === true && Object.hasOwn(fields[key] ?? {}, 'value'))
  if (worker && exact('release') && typeof fields.release?.value === 'string') {
    permits.release({ ...worker, sessionKey }, fields.release.value)
    return true
  }
  const { o, sessionOwnership, projectedArtifactRead, registry } = state
  const { sessionFactRead, artifactAuthorityProjection } = o
  const { persistence } = o.profile
  const { dataDir } = o.config
  const workerRead = projectedArtifactRead?.workerRead
  if (!workerRead) return undefined
  // An independently owned session cannot borrow its prefix's channel or authority.
  const ownerStamp = sessionKey.includes('/') ? readOwnerStamp(sessionOwnership) : undefined
  const direct = sessionOwnership.resolve(sessionKey)
  const rootKey = direct?.active ? sessionKey : sessionKey.split('/')[0]
  if (workerSignal.aborted || !rootKey || (worker && (!worker.hosts(rootKey) || worker.exited.aborted)))
    return undefined
  if (
    worker &&
    exact('original', 'generation') &&
    fields.original?.value === 1 &&
    fields.generation?.value === worker.generation
  )
    return worker.generation
  const original = exact('lane', 'nodeSeq', 'sha256', 'maxBytes', 'permit')
  if (!original && !exact('lane', 'nodeSeq', 'sha256')) return undefined
  const lane = fields.lane?.value
  const nodeSeq = fields.nodeSeq?.value
  const sha256 = fields.sha256?.value
  const permit = fields.permit?.value
  const maxBytes = fields.maxBytes?.value
  if (
    typeof lane !== 'string' ||
    lane.length < 1 ||
    lane.length > 64 ||
    !Number.isSafeInteger(nodeSeq) ||
    nodeSeq < 1 ||
    typeof sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(sha256) ||
    (original &&
      (!worker ||
        typeof permit !== 'string' ||
        !/^[0-9a-f-]{36}$/u.test(permit) ||
        !Number.isSafeInteger(maxBytes) ||
        maxBytes < 0))
  )
    return undefined

  const owner = direct?.active ? direct : sessionOwnership.resolve(rootKey)
  if (!owner?.active) return undefined
  const ownerId = owner.principalId
  const channel = worker?.channel?.(rootKey)
  const generation = worker?.generation
  // Take the native proof before admission. A queued read must still belong to this cut.
  const sampleChildHistory = () =>
    sessionKey !== rootKey &&
    sessionFactRead &&
    worker &&
    channel &&
    ownerStamp !== undefined &&
    persistence === undefined &&
    artifactAuthorityProjection === undefined &&
    canReuseChildHistory()
      ? childHistory.begin({
          read: sessionFactRead,
          ownership: sessionOwnership,
          worker,
          generation: worker.generation,
          channel,
          rootKey,
          childKey: sessionKey,
          lane,
          ownerStamp,
        })
      : undefined
  let history = sampleChildHistory()
  let activeSignal = workerSignal
  const stillAuthorized = () => {
    if (
      workerSignal.aborted ||
      activeSignal.aborted ||
      state.o !== o ||
      state.sessionOwnership !== sessionOwnership ||
      state.projectedArtifactRead !== projectedArtifactRead ||
      projectedArtifactRead?.workerRead !== workerRead ||
      o.sessionFactRead !== sessionFactRead ||
      o.profile.persistence !== persistence ||
      o.artifactAuthorityProjection !== artifactAuthorityProjection ||
      o.config.dataDir !== dataDir
    )
      return false
    const current = sessionOwnership.resolve(rootKey)
    return (
      !!current?.active &&
      current.principalId === ownerId &&
      (sessionKey === rootKey ||
        (!sessionOwnership.resolve(sessionKey)?.active &&
          (ownerStamp === undefined || ownerStamp === readOwnerStamp(sessionOwnership)))) &&
      (!worker ||
        (!worker.exited.aborted &&
          worker.generation === generation &&
          worker.hosts(rootKey) &&
          worker.channel?.(rootKey) === channel))
    )
  }
  const read = async (signal: AbortSignal) => {
    activeSignal = signal
    if (!stillAuthorized()) return undefined
    if (sessionKey === rootKey) {
      await registry.ensureArtifactAuthority(sessionKey, nodeSeq)
      if (!stillAuthorized()) return undefined
      if (original && sessionFactRead && persistence === undefined) {
        const link = await mediaEventLink(sessionFactRead(sessionKey), lane, nodeSeq, sha256, false)
        if (!link || !stillAuthorized()) return undefined
      }
      const result = await workerRead.call(
        projectedArtifactRead,
        { sessionId: sessionKey, laneId: lane, ownerId, sha256 },
        signal,
        original ? maxBytes : undefined,
      )
      return stillAuthorized() ? artifactMediaReadReply(result, sha256) : undefined
    }
    if (!sessionFactRead) return undefined
    for (let attempt = 0; attempt < 2 && stillAuthorized(); attempt++) {
      const cut = history
      const reply = await readChildSessionArtifactMedia({
        dataDir,
        maxArtifactBytes: Math.max(100 * 1024 * 1024, o.profile.computerUse?.capture.maxBytesPerImage ?? 0),
        ...(original ? { maxBytes } : {}),
        sessionKey,
        rootKey,
        lane,
        nodeSeq,
        sha256,
        signal,
        sessionFactRead,
        stillAuthorized: () => stillAuthorized() && (cut?.isCurrent() ?? true),
        ...(cut ? { history: cut } : {}),
      })
      if (!cut || cut.isCurrent()) return reply
      if (attempt !== 0 || !stillAuthorized()) return undefined
      // A new cut must re-read the exact event and registration as well as the artifact bytes.
      // Loss of the native proof or of the caller's authority cannot enter this retry path.
      history = sampleChildHistory()
      if (!history) return undefined
    }
    return undefined
  }
  const permitOwner = original && worker ? { ...worker, sessionKey } : undefined
  const reply = await (permitOwner
    ? permits.run(permitOwner, permit, workerSignal, read)
    : read(workerSignal))
  if (!reply) return undefined
  const hasMedia = typeof reply.data === 'string'
  let deliver = false
  try {
    if (!stillAuthorized() || history?.isCurrent() === false) return undefined
    if (hasMedia) history?.publish()
    deliver = true
    return reply
  } finally {
    // A permit with bytes remains held for rendering. A withheld reply has no renderer to release it.
    if (!deliver && hasMedia && permitOwner) permits.release(permitOwner, permit)
  }
}

export function createWorkerRequests(
  state: AssemblyBase & StoresState & WorkersState & RuntimeState & WorkerRequestServices,
  lifetime: AssemblyLifetime,
) {
  const {
    o,
    ownerHome,
    conns,
    workspaces,
    sessionOwnership,
    workspaceCatalog,
    resourceControlDirectory,
    localResourceStore,
    resourceControl,
    notices,
    inflightConn,
    pool,
    prompter,
    effectivePackageAdmin,
    schedules,
    profilePorts,
    savedSkills,
  } = state
  const managementClients = {
    connections: () => [...conns].map((entry) => entry.conn),
    current: (key: string) => inflightConn.get(key),
    endpoint: (conn: ConnectionState) => [...conns].find((entry) => entry.conn === conn)?.ep,
    owner: (key: string) => sessionOwnership.resolve(key),
  }
  const skillInstallRequests = createSkillInstallRequests({
    directory: resourceControlDirectory,
    profile: o.profile.name,
    service: resourceControl.service,
    ...(resourceControl.unixAuthority ? { authority: resourceControl.unixAuthority } : {}),
    ...managementClients,
    workspace: (key) => workspaces.get(key),
  })
  const refinementSettings = new RefinementSettingsStore(o.config.dataDir, o.profile.name, ownerHome)
  const refinementSkillRequests = createRefinementSkillRequests({
    dataDir: o.config.dataDir,
    profile: o.profile.name,
    agnesHome: agnesHome(process.env),
    service: resourceControl.service,
    installers: savedSkills.installers,
    workspace: (key) => workspaces.get(key),
    owner: (key) => sessionOwnership.resolve(key),
    enabled: () => refinementSettings.current().settings.enabled,
  })
  const pluginManageRequests = createPluginManageRequests({
    directory: resourceControlDirectory,
    home: ownerHome,
    profile: o.profile.name,
    service: () => effectivePackageAdmin?.service,
    ...managementClients,
  })
  const mcpManageRequests = createMcpManageRequests({
    directory: resourceControlDirectory,
    profile: o.profile.name,
    service: resourceControl.service,
    ...(localResourceStore ? { store: localResourceStore } : {}),
    ...(resourceControl.unixAuthority ? { authority: resourceControl.unixAuthority } : {}),
    ...managementClients,
  })
  const verifyPermission = async (
    sessionKey: string,
  ): Promise<import('@agnes/protocol').PermissionContext | undefined> => {
    if (!sessionOwnership.resolve(sessionKey)?.active) return undefined
    const link = pool.businessWorker()?.link
    return (await link?.commandForSession(sessionKey, 'permissionContext', {})) as
      | import('@agnes/protocol').PermissionContext
      | undefined
  }
  const mediaPermits = new WorkerMediaPermits()
  const childArtifactHistory = new ChildArtifactHistory()
  const nativeFactRead = o.sessionFactRead
  const nativeProjection = state.projectedArtifactRead
  const nativeWorkerRead = nativeProjection?.workerRead
  // Only the original assembly sources are eligible, even if a replacement offers its own stamp.
  const canReuseChildHistory = () =>
    state.o === o &&
    o.sessionFactRead === nativeFactRead &&
    state.sessionOwnership === sessionOwnership &&
    state.projectedArtifactRead === nativeProjection &&
    nativeProjection?.workerRead === nativeWorkerRead
  const permissionRequests = new Map<string, AbortController>()
  lifetime.own({
    stop: () => {
      for (const controller of permissionRequests.values()) controller.abort('stopped')
    },
    dispose: () => childArtifactHistory.dispose(),
  })
  const dispatchWorkerRequest: NonNullable<ConstructorParameters<typeof WorkerPool>[0]['onRequest']> = async (
    sessionKey,
    f,
    workerSignal,
    sharedWorker,
    mediaWorker,
  ) => {
    if (f.method === 'auto-title-eligible') {
      if (
        workerSignal.aborted ||
        !f.params ||
        typeof f.params !== 'object' ||
        Array.isArray(f.params) ||
        Object.keys(f.params).length !== 0 ||
        !sessionOwnership.resolve(sessionKey)?.active
      )
        return false
      try {
        // Only the supervisor's presentation owner may authorize changing an automatic title.
        return state.preferences.get(sessionKey).title === undefined
      } catch {
        return false
      }
    }
    if (f.method === 'scheduling')
      return callWorkerScheduling(schedules, workspaceCatalog, sessionKey, f.params, workerSignal)
    if (f.method === 'bound-wake') return profilePorts.ownedWake(f.params)
    if (f.method === 'handoff-input-admission')
      return sharedWorker && !workerSignal.aborted && profilePorts.handoffInputAdmission(sessionKey, f.params)
    if (f.method === 'channel-interaction')
      return profilePorts.channelInteraction({ sharedWorker, sessionKey }, f.params, workerSignal)
    if (f.method === 'managed-session')
      return profilePorts.ownedSession({ sharedWorker, sessionKey }, f.params)
    if (PACKAGE_INSTALL_REQUESTS.has(f.method) && profilePorts.managedSessions.skillInstallsOff?.(sessionKey))
      throw rpcError('CAPABILITY_DENIED', { reason: 'MANAGED_SKILL_INSTALLS_OFF' })
    if (f.method === 'refinement-save') return refinementSkillRequests(sessionKey, f.params)
    if (['plugin-manage', 'mcp-manage', 'skill-install'].includes(f.method))
      return permissionRequest(
        f.permissionContext,
        resourceControlDirectory,
        () => {
          if (f.method === 'plugin-manage')
            return pluginManageRequests(sessionKey, f.requestId, f.method, f.params, workerSignal)
          if (f.method === 'mcp-manage')
            return mcpManageRequests(sessionKey, f.requestId, f.method, f.params, workerSignal)
          return skillInstallRequests(sessionKey, f.requestId, f.method, f.params, workerSignal)
        },
        () => verifyPermission(sessionKey),
        f.permissionContext
          ? pool.businessWorker()?.link.permissionFence.bind(f.permissionContext)
          : undefined,
      )
    if (f.method === 'plugin-manage-abort')
      return pluginManageRequests(sessionKey, f.requestId, f.method, f.params, workerSignal)
    if (f.method === 'mcp-manage-abort')
      return mcpManageRequests(sessionKey, f.requestId, f.method, f.params, workerSignal)
    if (f.method === 'skill-install-abort')
      return skillInstallRequests(sessionKey, f.requestId, f.method, f.params, workerSignal)
    const permissionKey = `${sessionKey}\0${f.requestId}`
    if (f.method === 'permission-abort') {
      const abort = f.params as { requestId?: unknown; reason?: unknown }
      if (typeof abort?.requestId === 'string')
        permissionRequests
          .get(`${sessionKey}\0${abort.requestId}`)
          ?.abort(abort.reason === 'deadline' ? 'deadline' : 'stopped')
      return undefined
    }
    if (f.method === 'permission') {
      const request = f.params as ApprovalRequest
      if (request.sessionKey !== sessionKey || permissionRequests.has(permissionKey))
        throw rpcError('INVALID_PARAMS')
      const controller = new AbortController()
      permissionRequests.set(permissionKey, controller)
      try {
        return await permissionRequest(
          f.permissionContext,
          resourceControlDirectory,
          () => prompter.ask(request, { signal: AbortSignal.any([workerSignal, controller.signal]) }),
          () => verifyPermission(sessionKey),
          f.permissionContext
            ? pool.businessWorker()?.link.permissionFence.bind(f.permissionContext)
            : undefined,
        )
      } finally {
        permissionRequests.delete(permissionKey)
      }
    }
    if (f.method === 'artifact-media-read')
      return sharedWorker && f.sessionKey === sessionKey
        ? handleArtifactMediaRead(
            state,
            sessionKey,
            f.params,
            workerSignal,
            mediaPermits,
            childArtifactHistory,
            canReuseChildHistory,
            mediaWorker,
          )
        : undefined
    // 'notice': declared on the wire (frames.ts) for a worker to relay a daemon notice, but nothing
    // in worker/main.ts constructs one yet (no `method: 'notice'` request-frame send site exists in
    // this package today) - this branch exists so a future worker-initiated notice has somewhere to
    // land instead of falling through unhandled; 'resumed' is the kind the plan's own sample used.
    notices.emit('resumed', { sessionId: sessionKey, detail: f.params })
    return undefined
  }
  return dispatchWorkerRequest
}
