import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type {
  McpStatus,
  McpToolCatalogPage,
  SkillDescriptor,
  SkillRootStatus,
  SkillScanObservation,
} from '@agnes/protocol'
import { rpcError, validateResourceControlData } from '@agnes/protocol'
import type { ResourceControlStore } from '@agnes/resource-control-store'
import { createMcpBootHandoff } from './mcp-boot-handoff.js'

type ResourceHello = Readonly<{
  snapshotRevision: string
  skills: readonly SkillDescriptor[]
  mcp: readonly McpStatus[]
}>
type ResourceLink = Readonly<{
  hello: Promise<
    Readonly<{
      resources?: ResourceHello
      workerKey?: unknown
      workerKind?: unknown
      workerGeneration?: unknown
      profileHash?: unknown
      mcpObservation?: unknown
      mcpBootRegistration?: unknown
      mcpBootConfirm?: unknown
    }>
  >
  command(
    method: string,
    params: unknown,
    options: Readonly<{ timeoutMs: number; signal?: AbortSignal }>,
  ): Promise<unknown>
  close(reason: string): void
  onExit?(exit: () => void): void
  alive?: boolean
  mcpObservation?: { invitation: string; bootIsCurrent: (serverId: string) => boolean } | undefined
}>
type ResourcePool = Readonly<{
  acquire(key: string, options: Readonly<Record<string, unknown>>): Promise<ResourceLink>
  /** The one process every enabled MCP server's row now lives in (single-resident-worker design):
   *  `reconcile`/`reconnect`/`tools` are commands to it, not a candidate this file acquires and owns. */
  acquireSharedWorker(): Promise<ResourceLink>
  /** Checks admitted pool membership synchronously. Older adapters can supply socket liveness alone. */
  isCurrentSharedWorker?(link: ResourceLink): boolean
}>
export type ResourceAdapterOptions = Readonly<{
  store: ResourceControlStore
  pool: ResourcePool
  profile: Readonly<{ name: string; hash: string }>
  workspaceRoot?: string
  resolveWorkspace?: (workspaceId?: string) => Promise<{ workspaceId: string; path: string }>
  refreshPackageSkills(): Promise<void>
}>

/** Reads of the runtime Skill view that may each be overtaken by a publish before one is refused. */
export const SKILL_VIEW_READS = 3

/** Owns per-resource candidate generations. A candidate is published only after validation. */
export function installResourceServiceAdapters(input: ResourceAdapterOptions): {
  observeMcpStatus(input: {
    sessionKey: string
    serverId: string
    status: McpStatus
    isCurrent: () => boolean
    source?: NonNullable<Parameters<ResourceControlStore['mcp']['observeWorker']>[3]>
    legacyBootIsCurrent?: (serverId: string) => boolean
  }): void
  /** Only new local Desktop IPC assembly supplies the fresh shared link from this daemon startup. */
  startMcpBootRecovery(
    launch: (
      signal: AbortSignal,
    ) => Promise<Awaited<ReturnType<ResourceAdapterOptions['pool']['acquireSharedWorker']>> | undefined>,
  ): Promise<void>
  stopMcpBootRecovery(): void
  drainMcpBootRecovery(): Promise<void>
} {
  const { store: localResourceStore, pool } = input
  const o = { profile: input.profile, workspaceRoot: input.workspaceRoot }
  const refreshPackageSkills = input.refreshPackageSkills
  const boot = createMcpBootHandoff(input)
  let resourceCandidate = 0
  const snapshotPath = localResourceStore.snapshotPath(o.profile.name)
  const configuredRoot = (): string => {
    if (!o.workspaceRoot) {
      const error = Object.assign(new Error('E_WORKSPACE_REQUIRED: resource worker root is unavailable'), {
        code: 'E_WORKSPACE_REQUIRED',
      })
      throw error
    }
    return o.workspaceRoot
  }
  const boundWorkspace = async (workspaceId?: string): Promise<{ workspaceId: string; path: string }> => {
    if (input.resolveWorkspace) return input.resolveWorkspace(workspaceId)
    return { path: configuredRoot(), workspaceId: workspaceId ?? '' }
  }
  const currentSnapshotRevision = async (): Promise<string> => {
    const bytes = await readFile(snapshotPath, 'utf8')
    return createHash('sha256').update(bytes, 'utf8').digest('hex')
  }
  /** A short-lived candidate worker: MCP `test` is still a one-shot process, never the shared
   *  worker every enabled MCP server's row now lives in (single-resident-worker design). Skill
   *  scans/removals go to `@shared` instead (design §3.5, see `sharedWorker` below). */
  const service = async (signal: AbortSignal, serverId?: string) => {
    if (signal.aborted) throw new DOMException('resource operation aborted', 'AbortError')
    const revision = await currentSnapshotRevision()
    const generation = ++resourceCandidate
    const key = `@resources:test:${serverId ?? 'none'}:${o.profile.hash}:${revision}:${generation}`
    const link = await pool.acquire(key, {
      kind: 'service',
      resourceControl: true,
      cwd: configuredRoot(),
      ...(serverId ? { resourceTestServerId: serverId } : {}),
    })
    const hello = await link.hello
    if (!hello.resources || hello.resources.snapshotRevision !== revision)
      throw new Error('resource service worker did not confirm the durable snapshot')
    if (signal.aborted) throw new DOMException('resource operation aborted', 'AbortError')
    return { link, report: hello.resources }
  }
  const sharedWorker = async (signal: AbortSignal): Promise<ResourceLink> => {
    if (signal.aborted) throw new DOMException('resource operation aborted', 'AbortError')
    const link = await pool.acquireSharedWorker()
    if (link.alive === false) throw new Error('shared session worker is unavailable')
    if (signal.aborted) throw new DOMException('resource operation aborted', 'AbortError')
    return link
  }
  const isCurrentSharedWorker = (link: ResourceLink) =>
    link.alive !== false && (!pool.isCurrentSharedWorker || pool.isCurrentSharedWorker(link))
  const assertCurrentMcpWorker = (link: ResourceLink, signal: AbortSignal): void => {
    signal.throwIfAborted()
    if (!isCurrentSharedWorker(link)) throw new Error('shared session worker is unavailable')
  }
  const observedReply = (raw: unknown, serverId: string, negotiated: boolean) => {
    const reply = negotiated ? parseMcpReply(raw) : { status: raw, observation: undefined }
    if (
      !validateResourceControlData('McpStatus', reply.status).ok ||
      (reply.status as McpStatus).serverId !== serverId
    )
      throw new Error('invalid resource MCP status reply')
    const status = reply.status as McpStatus
    if (
      negotiated &&
      ((!reply.observation && status.connectionState === 'ready') ||
        (reply.observation &&
          status.observedRevision !== null &&
          status.observedRevision !== reply.observation.revision))
    )
      throw new Error('MCP reply has no valid observation of the installed row')
    return { status, observation: reply.observation }
  }
  /** Forces a server's row to remount and reconnect right now (design §3.3), through the same
   *  run-admission barrier a session turn's own reload uses - a turn in flight is let to finish
   *  before rows are replaced. `resourceMcpReconnect` additionally bumps a worker-local epoch so a
   *  reconnect remounts even when the daemon's own revision for this server is unchanged;
   *  `resourceMcpSignOut` instead unmounts the row until the server is signed in again. */
  const applyRow = async (
    serverId: string,
    method: 'resourceMcpApply' | 'resourceMcpReconnect' | 'resourceMcpSignOut',
    signal: AbortSignal,
  ): Promise<{ status: McpStatus; fallback: boolean }> => {
    const link = await sharedWorker(signal)
    assertCurrentMcpWorker(link, signal)
    const isCurrent = () => isCurrentSharedWorker(link)
    const invitation = link.mcpObservation
    const witness = localResourceStore.mcp.workerObservations
    const ticket = witness?.command(signal, isCurrent, invitation)
    try {
      const raw = await link.command(
        method,
        {
          serverId,
          ...(invitation ? { mcpObservation: ticket ?? null } : {}),
        },
        { timeoutMs: 31_000 },
      )
      assertCurrentMcpWorker(link, signal)
      const reply = observedReply(raw, serverId, !!invitation)
      if (
        method === 'resourceMcpSignOut' &&
        reply.status.connectionState !== 'unavailable' &&
        reply.status.connectionState !== 'disabled'
      )
        throw new Error('MCP sign-out reply did not confirm a stopped connection')
      if (invitation) witness.reply(signal, reply.observation)
      return {
        status: reply.status,
        fallback: !!invitation && !!ticket && ticket.id !== reply.observation?.id,
      }
    } catch (error) {
      if (method === 'resourceMcpReconnect' && invitation && ticket && pool.isCurrentSharedWorker) {
        const active = isCurrent() ? link : await pool.acquireSharedWorker().catch(() => undefined)
        const worker = active?.mcpObservation
        if (active && worker)
          await witness.confirmReconnect(
            signal,
            worker,
            () => isCurrentSharedWorker(active) && active.mcpObservation === worker,
            async () =>
              observedReply(
                await active.command(
                  'resourceMcpApply',
                  { serverId, mcpObservation: null },
                  { timeoutMs: 31_000 },
                ),
                serverId,
                true,
              ),
          )
      }
      throw error
    }
  }
  const observeMcpStatus: ReturnType<typeof installResourceServiceAdapters>['observeMcpStatus'] = (
    update,
  ) => {
    // Every enabled server's connection lives in exactly one place now, the shared session worker;
    // a report from anywhere else cannot be this server's current status.
    if (update.sessionKey !== '@shared' || !update.isCurrent()) return
    if (!validateResourceControlData('McpStatus', update.status).ok) return
    if (update.serverId !== update.status.serverId) return
    boot.report(update.serverId, update.source, update.isCurrent, (isCurrent) =>
      localResourceStore.mcp.observeWorker(
        o.profile.name,
        [update.status],
        isCurrent,
        update.source,
        update.legacyBootIsCurrent,
      ),
    )
  }
  const removeSkill = async (
    profile: string,
    descriptor: SkillDescriptor,
    signal: AbortSignal,
    validateOnly: boolean,
  ) => {
    if (profile !== o.profile.name) throw new Error('resource profile mismatch')
    const bound = await boundWorkspace(descriptor.workspaceId)
    const link = await sharedWorker(signal)
    const result = await link.command(
      'resourceSkillRemove',
      { workspaceRoot: bound.path, descriptor, validateOnly },
      { timeoutMs: 31_000 },
    )
    if (!result || typeof result !== 'object' || (result as { ok?: unknown }).ok !== true)
      throw new Error('Skill deletion failed')
  }
  /** Parses and validates a `resourceSkillScan` reply. Shared by `refresh` (discovery of new/changed
   *  Skills) and `reconcile` (re-observation of already-tracked ones) so the two never drift apart
   *  on what a safe reply from `@shared` looks like. */
  const parseSkillScanReply = (
    raw: unknown,
  ): {
    skills: SkillDescriptor[]
    candidates: Array<{ descriptor: SkillDescriptor; capabilityHash: string }>
    failedRoots: Array<SkillDescriptor['sourceIdentity']['rootKey']>
    skippedResourceIds: string[]
    roots: SkillRootStatus[]
    skillScanObservation?: SkillScanObservation
  } => {
    const fail = (): never => {
      throw new Error('invalid private skill scan reply')
    }
    if (
      !raw ||
      typeof raw !== 'object' ||
      !Array.isArray((raw as { skills?: unknown }).skills) ||
      !Array.isArray((raw as { candidates?: unknown }).candidates) ||
      !Array.isArray((raw as { failedRoots?: unknown }).failedRoots)
    )
      return fail()
    const skills = (raw as { skills: unknown[] }).skills
    if (!skills.every((skill) => validateResourceControlData('SkillDescriptor', skill).ok)) return fail()
    const discovered = (raw as { candidates: Array<{ descriptor?: unknown; capabilityHash?: unknown }> })
      .candidates
    const failedRoots = (raw as { failedRoots: unknown[] }).failedRoots
    const reportedRoots = (raw as { roots?: unknown }).roots
    const reportedSkipped = (raw as { skippedResourceIds?: unknown }).skippedResourceIds ?? []
    const skillScanObservation = (raw as { skillScanObservation?: unknown }).skillScanObservation
    if (
      skillScanObservation !== undefined &&
      !validateResourceControlData('SkillScanObservation', skillScanObservation).ok
    )
      return fail()
    if (
      !Array.isArray(reportedSkipped) ||
      !reportedSkipped.every(
        (id) => typeof id === 'string' && /^skill\/(?:workspace|user)\/[a-z-]+\/[a-f0-9]{64}$/.test(id),
      )
    )
      return fail()
    if (
      !failedRoots.every(
        (root) =>
          typeof root === 'string' &&
          ['workspace-agnes', 'user-agnes', 'user-agents', 'user-claude', 'user-codex', 'package'].includes(
            root,
          ),
      )
    )
      return fail()
    if (
      !discovered.every(
        (row) =>
          typeof row.capabilityHash === 'string' &&
          /^[a-f0-9]{64}$/.test(row.capabilityHash) &&
          validateResourceControlData('SkillDescriptor', row.descriptor).ok,
      )
    )
      return fail()
    const roots = Array.isArray(reportedRoots)
      ? reportedRoots.filter((row) => validateResourceControlData('SkillRootStatus', row).ok)
      : []
    if (Array.isArray(reportedRoots) && roots.length !== reportedRoots.length) return fail()
    return {
      skills: skills as SkillDescriptor[],
      candidates: discovered.map((row) => ({
        descriptor: row.descriptor as SkillDescriptor,
        capabilityHash: row.capabilityHash as string,
      })),
      failedRoots: failedRoots as Array<SkillDescriptor['sourceIdentity']['rootKey']>,
      skippedResourceIds: reportedSkipped as string[],
      roots: roots as SkillRootStatus[],
      ...(skillScanObservation === undefined
        ? {}
        : { skillScanObservation: skillScanObservation as SkillScanObservation }),
    }
  }
  localResourceStore.setAdapters({
    skills: {
      view: async ({ profile, skills, signal }) => {
        if (profile !== o.profile.name) throw new Error('resource profile mismatch')
        // A publish or worker replacement during the read leaves a view of neither snapshot, and may
        // fail the read itself: the worker refuses a revision that is no longer on disk, and a
        // retired worker rejects what it had not answered. Read again against the new one; a
        // resource that keeps changing gets a typed, retryable refusal.
        let read: Readonly<{ raw: unknown; snapshotRevision: string }> | undefined
        for (let attempt = 0; attempt < SKILL_VIEW_READS && !read; attempt++) {
          const snapshotRevision = await currentSnapshotRevision()
          const link = await sharedWorker(signal)
          const reply = await link
            .command('resourceSkillView', { skills, snapshotRevision }, { timeoutMs: 31_000 })
            .then(
              (raw) => ({ raw }),
              (error: unknown) => ({ error }),
            )
          if (
            link.alive === false ||
            (await pool.acquireSharedWorker()) !== link ||
            (await currentSnapshotRevision()) !== snapshotRevision
          )
            continue
          if ('error' in reply) throw reply.error
          read = { raw: reply.raw, snapshotRevision }
        }
        if (!read)
          throw rpcError('GENERATION_STALE', {
            code: 'RESOURCE_SKILL_VIEW_CHANGING',
            retryable: true,
            reason: 'Skills changed during every read; try again',
          })
        const { raw, snapshotRevision } = read
        if (
          !raw ||
          typeof raw !== 'object' ||
          (raw as { snapshotRevision?: unknown }).snapshotRevision !== snapshotRevision ||
          !Array.isArray((raw as { skills?: unknown }).skills) ||
          !(raw as { skills: unknown[] }).skills.every(
            (skill) => validateResourceControlData('SkillDescriptor', skill).ok,
          )
        )
          throw new Error('invalid private Skill view reply')
        const result = (raw as { skills: SkillDescriptor[] }).skills
        const known = new Set(skills.map((skill) => skill.resourceId))
        if (
          new Set(result.map((skill) => skill.resourceId)).size !== result.length ||
          result.some((skill) => skill.sourceIdentity.scope !== 'runtime' && !known.has(skill.resourceId)) ||
          skills.some((skill) => !result.some((item) => item.resourceId === skill.resourceId))
        )
          throw new Error('incomplete private Skill view reply')
        return result
      },
      validateRemove: ({ profile, descriptor }) =>
        removeSkill(profile, descriptor, new AbortController().signal, true),
      remove: ({ profile, descriptor, signal }) => removeSkill(profile, descriptor, signal, false),
      refresh: async ({ profile, rootKey, workspaceId, signal }) => {
        if (profile !== o.profile.name) throw new Error('resource profile mismatch')
        // PackageManager inventory is authoritative and verifies the installed tree on every
        // package-root refresh; this is never a free-form package directory scan.
        if (rootKey === 'package') await refreshPackageSkills()
        const bound = await boundWorkspace(workspaceId)
        const link = await sharedWorker(signal)
        // Boot may overlap another resource admission. Bind the scan to the durable decisions
        // after worker acquisition; the worker still rejects any later snapshot mismatch.
        const snapshotRevision = await currentSnapshotRevision()
        const raw = await link.command(
          'resourceSkillScan',
          { workspaceRoot: bound.path, ...(rootKey ? { rootKey } : {}), snapshotRevision },
          { timeoutMs: 31_000 },
        )
        const parsed = parseSkillScanReply(raw)
        return {
          candidates: parsed.candidates,
          failedRoots: parsed.failedRoots,
          ...(parsed.skippedResourceIds.length ? { skippedResourceIds: parsed.skippedResourceIds } : {}),
          ...(parsed.roots.length ? { roots: parsed.roots } : {}),
          ...((!rootKey || rootKey === 'user-agnes') && parsed.skillScanObservation
            ? { skillScanObservation: parsed.skillScanObservation }
            : {}),
        }
      },
      reconcile: async ({ profile, resources, signal }) => {
        if (profile !== o.profile.name) throw new Error('resource profile mismatch')
        const workspaceIds = [
          ...new Set(
            resources.flatMap((resource) => {
              if (resource.kind !== 'skill') return []
              const skill = resource as SkillDescriptor
              return skill.sourceIdentity.rootKey === 'workspace-agnes' && skill.workspaceId
                ? [skill.workspaceId]
                : []
            }),
          ),
        ]
        const scans = workspaceIds.length ? workspaceIds : [undefined]
        const snapshotRevision = await currentSnapshotRevision()
        const byId = new Map<string, SkillDescriptor>()
        for (const workspaceId of scans) {
          const bound = await boundWorkspace(workspaceId)
          const link = await sharedWorker(signal)
          const raw = await link.command(
            'resourceSkillScan',
            {
              workspaceRoot: bound.path,
              snapshotRevision,
              resourceIds: resources.map((resource) => resource.resourceId),
            },
            { timeoutMs: 31_000 },
          )
          const parsed = parseSkillScanReply(raw)
          for (const value of parsed.skills) byId.set(value.resourceId, value)
        }
        return resources.map((resource) => {
          const observed = byId.get(resource.resourceId)
          if (!observed) throw new Error('resource worker did not observe every requested skill')
          if (resource.revision && observed.revision !== resource.revision)
            throw new Error('Skill revision changed during observation')
          return {
            resourceId: observed.resourceId,
            actual: observed.actual,
            resolution: observed.resolution,
            priority: observed.priority,
            ...(observed.lastSafeError ? { lastSafeError: observed.lastSafeError } : {}),
          }
        })
      },
    },
    mcp: {
      // Snapshot staging is daemon-durable before the candidate is acquired. There is no
      // connection or SecretRef resolution in this callback.
      stage: async () => undefined,
      unstage: async () => undefined,
      reconcile: async ({ profile, serverId, enabled, signal }) => {
        if (profile !== o.profile.name) throw new Error('resource profile mismatch')
        // The daemon's own snapshot write (this profile's write-then-drive sequencing) already
        // landed before this runs; the shared worker re-reads it fresh, no definition to hand it.
        const { status } = await applyRow(serverId, 'resourceMcpApply', signal)
        if (enabled && status.connectionState !== 'ready')
          return {
            status,
            error: status.lastSafeError ?? {
              code: 'MCP_CANDIDATE_UNAVAILABLE',
              message: 'candidate worker did not report a ready MCP connection',
            },
          }
        return { status }
      },
      reconnect: async ({ profile, serverId, signal }) => {
        if (profile !== o.profile.name) throw new Error('resource profile mismatch')
        const { status, fallback } = await applyRow(serverId, 'resourceMcpReconnect', signal)
        if (fallback || status.connectionState !== 'ready')
          return {
            status,
            error: status.lastSafeError ?? {
              code: 'MCP_CANDIDATE_UNAVAILABLE',
              message: 'candidate worker did not report a ready MCP connection',
            },
          }
        return { status }
      },
      // No candidate: the worker drops the row, and the status it leaves (needs sign-in) is the
      // outcome, not a failure.
      signOut: async ({ profile, serverId, signal }) => {
        if (profile !== o.profile.name) throw new Error('resource profile mismatch')
        const { status } = await applyRow(serverId, 'resourceMcpSignOut', signal)
        return { status }
      },
      test: async ({ profile, serverId, definition, signal }) => {
        if (profile !== o.profile.name) throw new Error('resource profile mismatch')
        const { link } = await service(signal, serverId)
        let raw: unknown
        try {
          raw = await link.command(
            'resourceMcpTest',
            { profile, serverId, definition },
            { timeoutMs: 31_000 },
          )
        } finally {
          link.close('resource-test-complete')
        }
        if (
          !raw ||
          typeof raw !== 'object' ||
          !Number.isSafeInteger((raw as { toolCount?: unknown }).toolCount) ||
          !/^[a-f0-9]{64}$/.test(String((raw as { catalogRevision?: unknown }).catalogRevision))
        )
          throw new Error('invalid resource MCP test reply')
        return raw as {
          toolCount: number
          catalogRevision: string
          error?: { code: string; message: string }
        }
      },
      tools: async ({ profile, serverId, cursor, signal }) => {
        if (profile !== o.profile.name) throw new Error('resource profile mismatch')
        // The journal's own current revision for this server is the fence: the shared worker only
        // ever answers a page from the row it actually has mounted, and refuses a stale ask (a
        // revision the journal itself has already moved past) rather than serving a wrong page.
        const observed = await localResourceStore.mcp.observedStatus(profile, serverId)
        const expectedRevision = observed?.observedRevision
        if (observed?.connectionState !== 'ready' || !expectedRevision)
          throw new Error('resource MCP catalog has no ready active generation')
        const link = await sharedWorker(signal)
        assertCurrentMcpWorker(link, signal)
        const raw = await link.command(
          'resourceMcpTools',
          { serverId, expectedRevision, ...(cursor ? { cursor } : {}) },
          { timeoutMs: 31_000 },
        )
        assertCurrentMcpWorker(link, signal)
        if (!validateResourceControlData('McpToolCatalogPage', raw).ok)
          throw new Error('invalid resource MCP catalog reply')
        return raw as McpToolCatalogPage
      },
    },
  })
  return {
    observeMcpStatus,
    startMcpBootRecovery: boot.start,
    stopMcpBootRecovery: boot.stop,
    drainMcpBootRecovery: boot.drain,
  }
}

type McpReply = {
  status?: unknown
  observation?: { id: string; revision: string; sequence: number } | null
}

function parseMcpReply(raw: unknown) {
  const reply = raw as McpReply | undefined
  if (!reply || !Object.hasOwn(reply, 'observation')) throw new Error('missing MCP observation reply')
  const { observation } = reply
  if (
    observation !== null &&
    (!observation ||
      typeof observation.id !== 'string' ||
      !/^[a-f0-9]{32}$/.test(observation.id) ||
      typeof observation.revision !== 'string' ||
      !/^[a-f0-9]{64}$/.test(observation.revision) ||
      !Number.isSafeInteger(observation.sequence) ||
      observation.sequence < 1)
  )
    throw new Error('invalid MCP observation reply')
  return { status: reply.status, observation: observation ?? undefined }
}
