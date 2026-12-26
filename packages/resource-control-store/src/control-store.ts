import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { jcs, type ResourceControlMethodName, rpcError, type SkillScanReport } from '@agnes/protocol'
import { windowsWritePrivateFile } from '@agnes/system-node'
import type { McpLifecycleAdapter, SkillCatalogAdapter } from './adapters.js'
import type { ResourceStateStore } from './handler.js'
import { McpResourceStore } from './mcp.js'
import type { McpBootHandoff } from './mcp-startup-recovery.js'
import type { ResourceAuthority } from './permissions.js'
import { assertResourceProfile, type ResourceProfileScope } from './profile-scope.js'
import { createSkillResourceStore, type SkillResourceStore } from './skills.js'

/** The daemon's resource-control state under a profile data dir. */
export const resourceControlDirectory = (dataDir: string): string => join(dataDir, 'resource-control')

/** The control snapshot workers read for one profile: Skill decisions and managed MCP servers. */
export const workerSnapshotPath = (directory: string, profile: string): string =>
  join(directory, 'worker-snapshots', `${profile}.json`)

/** One daemon service with independently durable Skill and MCP journals. */
export class ResourceControlStore implements ResourceStateStore {
  private readonly instanceId = randomUUID()
  readonly skills: SkillResourceStore
  readonly mcp: McpResourceStore
  private readonly directory: string
  private readonly tails = new Map<string, Promise<unknown>>()
  private readonly drives = new Map<string, Promise<unknown>>()
  private readonly publishedSnapshots = new Map<
    string,
    { revision: string; mcp: Awaited<ReturnType<McpResourceStore['workerManaged']>> }
  >()
  private readonly snapshotWrites = new Map<string, number>()
  private onSuccessfulSnapshot:
    | ((profile: string, change?: { skillControlRevision: string }) => void)
    | undefined
  constructor(options: {
    directory: string
    scope: ResourceProfileScope
    skills?: SkillCatalogAdapter
    mcp?: McpLifecycleAdapter
    resolveWorkspaceId?: (workspaceId?: string) => Promise<string>
  }) {
    this.directory = options.directory
    this.scope = options.scope
    this.skills = createSkillResourceStore({
      directory: `${options.directory}/skills`,
      scope: options.scope,
      ...(options.skills ? { adapter: options.skills } : {}),
      ...(options.resolveWorkspaceId ? { resolveWorkspaceId: options.resolveWorkspaceId } : {}),
    })
    this.mcp = new McpResourceStore(`${options.directory}/mcp`, options.scope, options.mcp)
    // An effect may start only after this facade has atomically published its worker snapshot.
    this.skills.setDeferredDrive(true)
    this.mcp.setDeferredDrive(true)
  }
  private readonly scope: ResourceProfileScope
  async call(
    method: ResourceControlMethodName,
    params: Record<string, unknown>,
    authority: ResourceAuthority,
  ): Promise<unknown> {
    const profile = params.profile as string
    assertResourceProfile(this.scope, profile)
    const previous = this.tails.get(profile) ?? Promise.resolve()
    const run = previous.catch(() => undefined).then(() => this.callSerial(method, params, authority))
    this.tails.set(profile, run)
    try {
      return await run
    } finally {
      if (this.tails.get(profile) === run) this.tails.delete(profile)
    }
  }
  private async callSerial(
    method: ResourceControlMethodName,
    params: Record<string, unknown>,
    authority: ResourceAuthority,
  ): Promise<unknown> {
    const effect =
      method !== '_agnes/v1/resources.list' &&
      method !== '_agnes/v1/resources.get' &&
      method !== '_agnes/v1/resources.operation.get' &&
      method !== '_agnes/v1/mcp.servers.list' &&
      method !== '_agnes/v1/mcp.servers.get' &&
      method !== '_agnes/v1/mcp.servers.status' &&
      method !== '_agnes/v1/mcp.servers.tools.list'
    if (method.startsWith('_agnes/v1/mcp.')) {
      const result = await this.mcp.call(method, params, authority)
      await this.writeWorkerSnapshot(params.profile as string)
      const afterSnapshot =
        method === '_agnes/v1/mcp.servers.test'
          ? undefined
          : () => this.onSuccessfulSnapshot?.(params.profile as string)
      if (effect && 'operationId' in (result as object))
        this.enqueueDrive(params.profile as string, async () => {
          await this.mcp.driveOperation(
            params.profile as string,
            (result as { operationId: string }).operationId,
            () => this.writeWorkerSnapshot(params.profile as string),
            afterSnapshot,
          )
        })
      return result
    }
    if (method === '_agnes/v1/resources.list') {
      const mcpAll = async (): Promise<unknown[]> => {
        const items: unknown[] = []
        let cursor: string | undefined
        do {
          const page = (await this.mcp.call(
            '_agnes/v1/mcp.servers.list',
            { profile: params.profile, ...(cursor ? { cursor } : {}) },
            authority,
          )) as { items: unknown[]; nextCursor?: string }
          items.push(...page.items)
          cursor = page.nextCursor
        } while (cursor)
        return items
      }
      const skillAll = async (): Promise<{
        items: unknown[]
        skillRoots?: unknown
        skillScanReport?: SkillScanReport
      }> => {
        return this.skills.view(params)
      }
      const [skills, mcp] = await Promise.all([
        skillAll(),
        // Unified resources.list owns its resourceId cursor. MCP's native list cursor is a bare
        // serverId and cannot safely consume `mcp/foo` from this merged namespace.
        mcpAll(),
      ])
      const kind = params.kind
      const sorted = (
        [...(kind === 'mcp' ? [] : skills.items), ...(kind === 'skill' ? [] : mcp)] as Array<{
          resourceId: string
        }>
      ).sort((a, b) => a.resourceId.localeCompare(b.resourceId))
      const revision = createHash('sha256')
        .update(
          jcs({
            instance: this.instanceId,
            profile: params.profile,
            principal: authority.principalId,
            kind: kind ?? null,
            workspace: params.workspaceId ?? null,
            roots: skills.skillRoots ?? null,
            items: sorted,
          }),
        )
        .digest('hex')
      const prefix = `v1:${revision}:`
      if (params.cursor && (typeof params.cursor !== 'string' || !params.cursor.startsWith(prefix)))
        throw rpcError('SEMANTIC_REJECTED', {
          code: 'RESOURCE_CURSOR_STALE',
          reason: 'Resource list changed; reload the first page',
        })
      const after = typeof params.cursor === 'string' ? params.cursor.slice(prefix.length) : undefined
      const all = sorted.filter((item) => !after || item.resourceId > after)
      const items = all.slice(0, 100)
      const last = items.at(-1)
      return {
        items,
        ...(all.length > items.length && last ? { nextCursor: prefix + last.resourceId } : {}),
        ...(kind === 'mcp' || skills.skillRoots === undefined ? {} : { skillRoots: skills.skillRoots }),
        ...(kind === 'mcp' || !skills.skillScanReport ? {} : { skillScanReport: skills.skillScanReport }),
      }
    }
    if (method === '_agnes/v1/resources.get')
      return String(params.resourceId).startsWith('mcp/')
        ? this.mcp.call(
            '_agnes/v1/mcp.servers.get',
            { profile: params.profile, serverId: String(params.resourceId).slice(4) },
            authority,
          )
        : this.skills.call(method, params, authority)
    if (method === '_agnes/v1/resources.operation.get' || method === '_agnes/v1/resources.operation.cancel') {
      try {
        return await this.skills.call(method, params, authority)
      } catch (error) {
        // The operation id has no kind prefix. Both stores enforce owner/capability checks, and
        // only a genuinely absent Skill operation may be routed to MCP.
        if ((error as { data?: { code?: unknown } }).data?.code !== 'RESOURCE_OPERATION_UNAVAILABLE')
          throw error
        return this.mcp.call(method, params, authority)
      }
    }
    const result = await this.skills.call(method, params, authority)
    await this.writeWorkerSnapshot(params.profile as string)
    if (effect && 'operationId' in (result as object))
      this.enqueueDrive(params.profile as string, async () => {
        await this.skills.driveOperation(
          params.profile as string,
          (result as { operationId: string }).operationId,
          () => this.writeWorkerSnapshot(params.profile as string),
          () =>
            this.onSuccessfulSnapshot?.(
              params.profile as string,
              ['_agnes/v1/resources.desired.set', '_agnes/v1/skills.trust.set'].includes(method)
                ? {
                    skillControlRevision:
                      this.publishedSnapshots.get(params.profile as string)?.revision ?? '',
                  }
                : undefined,
            ),
        )
      })
    return result
  }
  /** Effects remain asynchronous for cancellation/progress, while each profile's durable snapshot
   * admission is serialized before the corresponding driver is allowed to start. */
  private enqueueDrive(profile: string, action: () => Promise<void>): void {
    const prior = this.drives.get(profile) ?? Promise.resolve()
    const run = prior.catch(() => undefined).then(action)
    this.drives.set(profile, run)
    void run
      .catch(() => undefined)
      .finally(() => {
        if (this.drives.get(profile) === run) this.drives.delete(profile)
      })
  }
  async recover(): Promise<void> {
    await Promise.all([
      this.skills.recover((profile) => this.writeWorkerSnapshot(profile)),
      this.mcp.recover((profile) => this.writeWorkerSnapshot(profile)),
    ])
  }
  /** Local daemon assembly only. The publisher and the journal are checked again at handoff. */
  async recoverWithMcpBootHandoff(profile: string, handoff: McpBootHandoff): Promise<void> {
    assertResourceProfile(this.scope, profile)
    handoff.signal.throwIfAborted()
    const write = (name: string) => this.writeWorkerSnapshot(name)
    await this.skills.recoverProfile(profile, write)
    await this.mcp.recover(write, {
      ...handoff,
      profile,
      publishSnapshot: async () => {
        await write(profile)
        const revision = this.publishedSnapshots.get(profile)?.revision
        if (!revision) throw new Error('missing published resource snapshot')
        return {
          revision,
          currentRevision: () => this.publishedSnapshots.get(profile)?.revision,
          matchesMcp: (rows) => {
            const published = this.publishedSnapshots.get(profile)
            return !!published && !this.snapshotWrites.has(profile) && jcs(published.mcp) === rows
          },
          isCurrent: () =>
            this.publishedSnapshots.get(profile)?.revision === revision &&
            !this.snapshotWrites.has(profile) &&
            !this.tails.has(profile) &&
            !this.drives.has(profile),
        }
      },
    })
  }
  /** Called after the worker snapshot and terminal operation commit, including a restored MCP update. */
  setSuccessfulSnapshotHandler(
    handler: (profile: string, change?: { skillControlRevision: string }) => void,
  ): void {
    if (this.onSuccessfulSnapshot) throw new Error('worker snapshot handler is already configured')
    this.onSuccessfulSnapshot = handler
  }
  async requiresSecretUse(
    method: ResourceControlMethodName,
    params: Record<string, unknown>,
    _authority: ResourceAuthority,
  ): Promise<boolean> {
    return this.mcp.requiresSecretUse(method, params)
  }
  snapshotPath(profile: string): string {
    assertResourceProfile(this.scope, profile)
    return workerSnapshotPath(this.directory, profile)
  }
  async writeWorkerSnapshot(profile: string): Promise<void> {
    assertResourceProfile(this.scope, profile)
    this.snapshotWrites.set(profile, (this.snapshotWrites.get(profile) ?? 0) + 1)
    try {
      await this.publishWorkerSnapshot(profile)
    } finally {
      const remaining = (this.snapshotWrites.get(profile) ?? 1) - 1
      if (remaining) this.snapshotWrites.set(profile, remaining)
      else this.snapshotWrites.delete(profile)
    }
  }
  private async publishWorkerSnapshot(profile: string): Promise<void> {
    const snapshot = {
      version: 1,
      profile,
      skills: { control: await this.skills.workerControl(profile) },
      mcp: await this.mcp.workerManaged(profile),
      mcpAuthority: 'resource-control' as const,
    }
    const bytes = JSON.stringify(snapshot)
    const published = { revision: createHash('sha256').update(bytes).digest('hex'), mcp: snapshot.mcp }
    const target = this.snapshotPath(profile)
    const windows = process.platform === 'win32' // guards-allow-platform: select shared Windows persistence; retain POSIX.
    if (windows) {
      await windowsWritePrivateFile(target, Buffer.from(bytes))
      this.publishedSnapshots.set(profile, published)
      return
    }
    await mkdir(join(this.directory, 'worker-snapshots'), { recursive: true, mode: 0o700 })
    const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`
    try {
      const handle = await open(temporary, 'wx', 0o600)
      try {
        await handle.writeFile(bytes)
        await handle.sync()
      } finally {
        await handle.close()
      }
      await rename(temporary, target)
      this.publishedSnapshots.set(profile, published)
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined)
    }
  }
  async observeWorker(
    profile: string,
    report: {
      snapshotRevision: string
      skills: readonly import('@agnes/protocol').SkillDescriptor[]
      mcp: readonly import('@agnes/protocol').McpStatus[]
    },
  ): Promise<void> {
    assertResourceProfile(this.scope, profile)
    if (!/^[a-f0-9]{64}$/.test(report.snapshotRevision)) throw new Error('invalid worker snapshot revision')
    await this.skills.observeWorker(profile, report.skills)
    await this.mcp.observeWorker(profile, report.mcp)
  }
  async seedLegacyPreset(
    profile: string,
    definitions: readonly import('@agnes/protocol').McpServerDefinitionInput[],
  ): Promise<void> {
    assertResourceProfile(this.scope, profile)
    await this.mcp.seedLegacyPreset(profile, definitions)
    await this.writeWorkerSnapshot(profile)
  }
  setAdapters(adapters: { skills: SkillCatalogAdapter; mcp: McpLifecycleAdapter }): void {
    this.skills.setAdapter(adapters.skills)
    this.mcp.setAdapter(adapters.mcp)
  }
}
export function createResourceControlStore(options: {
  directory: string
  scope: ResourceProfileScope
  skills?: SkillCatalogAdapter
  mcp?: McpLifecycleAdapter
  resolveWorkspaceId?: (workspaceId?: string) => Promise<string>
}): ResourceControlStore {
  return new ResourceControlStore(options)
}
