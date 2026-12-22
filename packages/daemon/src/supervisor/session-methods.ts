import type { LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import type { TableHandle } from '@agnes/daemon-foundation/storage/table'
import type { LocalContext } from '@agnes/daemon-rpc/local/methods/acp'
import { type AgnesContext, requireSessionOwner } from '@agnes/daemon-rpc/local/methods/agnes'
import { registerSessionChannels } from '@agnes/daemon-rpc/local/methods/session-channels'
import {
  registerSessionWorkspaceReveal,
  registerWorkspaceReveal,
} from '@agnes/daemon-rpc/local/methods/session-workspace-reveal'
import { type AppServerMethods, type JsonValue, rpcError } from '@agnes/protocol'
import { registerWorkerSessionReads, type SessionViewRead } from './session-reads.js'
import type { WorkerLink } from './worker-link.js'
import type { WorkerPool } from './worker-pool.js'

type ArchiveAudit = (event: { kind: string; sessionKey: string; level: string; message: string }) => void

/**
 * Durable queue of archived-session channel detaches recorded when the business worker was
 * stopped or unreachable, drained automatically when the business worker starts.
 */
export class PendingChannelDetaches {
  private readonly memory = new Map<string, string | undefined>()
  private readonly seq = new Map<string, number>()
  private nextSeq = 1
  private draining:
    | {
        promise: Promise<void>
        link: Pick<WorkerLink, 'alive' | 'command'>
        attemptedSeq: Map<string, number>
      }
    | undefined

  constructor(private readonly table?: TableHandle) {
    table?.exec(
      `CREATE TABLE IF NOT EXISTS pending_channel_detaches (
        session_key TEXT PRIMARY KEY,
        workspace TEXT
      )`,
    )
  }

  private seqOf(sessionId: string): number {
    return this.seq.get(sessionId) ?? 0
  }

  snapshotSeq(sessionId: string): number | undefined {
    return this.has(sessionId) ? this.seqOf(sessionId) : undefined
  }

  removeIfSeq(sessionId: string, seenSeq: number | undefined): void {
    if (seenSeq !== undefined && this.has(sessionId) && this.seqOf(sessionId) === seenSeq) {
      this.remove(sessionId)
    }
  }

  add(sessionId: string, workspace?: string): void {
    this.seq.set(sessionId, this.nextSeq++)
    if (this.table) {
      this.table.exec(
        `INSERT INTO pending_channel_detaches (session_key, workspace) VALUES (?, ?)
         ON CONFLICT(session_key) DO UPDATE SET workspace = excluded.workspace`,
        [sessionId, workspace ?? null],
      )
      return
    }
    this.memory.set(sessionId, workspace)
  }

  remove(sessionId: string): void {
    this.seq.delete(sessionId)
    if (this.table) {
      this.table.exec('DELETE FROM pending_channel_detaches WHERE session_key = ?', [sessionId])
      return
    }
    this.memory.delete(sessionId)
  }

  has(sessionId: string): boolean {
    if (this.table) {
      return (
        this.table.get<{ session_key: string }>(
          'SELECT session_key FROM pending_channel_detaches WHERE session_key = ?',
          [sessionId],
        ) !== undefined
      )
    }
    return this.memory.has(sessionId)
  }

  list(): Array<{ sessionId: string; workspace?: string }> {
    if (this.table) {
      return this.table
        .all<{ session_key: string; workspace: string | null }>(
          'SELECT session_key, workspace FROM pending_channel_detaches ORDER BY session_key',
        )
        .map((row) => ({
          sessionId: row.session_key,
          ...(typeof row.workspace === 'string' && row.workspace.length > 0
            ? { workspace: row.workspace }
            : {}),
        }))
    }
    return [...this.memory.entries()].map(([sessionId, workspace]) => ({
      sessionId,
      ...(workspace ? { workspace } : {}),
    }))
  }

  async drain(
    link: Pick<WorkerLink, 'alive' | 'command'>,
    audit?: ArchiveAudit,
    options?: Readonly<{ isArchived?: (sessionId: string) => boolean }>,
  ): Promise<void> {
    while (link.alive) {
      if (this.draining) {
        const active = this.draining
        await active.promise
        if (!link.alive) return
        if (
          active.link === link &&
          !this.list().some(
            (entry) => active.attemptedSeq.get(entry.sessionId) !== this.seqOf(entry.sessionId),
          )
        )
          return
        continue
      }
      if (this.list().length === 0) return
      const attemptedSeq = new Map<string, number>()
      let finish!: () => void
      const promise = new Promise<void>((resolve) => {
        finish = resolve
      })
      const active = { link, attemptedSeq, promise }
      this.draining = active
      try {
        while (link.alive) {
          const batch = this.list().filter(
            (entry) => attemptedSeq.get(entry.sessionId) !== this.seqOf(entry.sessionId),
          )
          if (batch.length === 0) break
          for (const entry of batch) {
            if (!link.alive) break
            const seenSeq = this.seqOf(entry.sessionId)
            attemptedSeq.set(entry.sessionId, seenSeq)
            if (!this.has(entry.sessionId)) continue
            if (options?.isArchived && !options.isArchived(entry.sessionId)) {
              this.removeIfSeq(entry.sessionId, seenSeq)
              continue
            }
            try {
              await link.command(
                'channels.detachSession',
                { sessionId: entry.sessionId, ...(entry.workspace ? { workspace: entry.workspace } : {}) },
                { timeoutMs: 10_000 },
              )
              this.removeIfSeq(entry.sessionId, seenSeq)
            } catch (error) {
              audit?.({
                kind: 'worker.log',
                sessionKey: entry.sessionId,
                level: 'warn',
                message: `failed to drain pending channel detach: ${error instanceof Error ? error.message : String(error)}`,
              })
            }
          }
        }
      } finally {
        if (this.draining === active) this.draining = undefined
        finish()
      }
      return
    }
  }
}

/** Best-effort detach of active channel bindings when a session is archived, with offline durable fallback. */
export async function detachArchivedSessionChannels(
  pool: Pick<WorkerPool, 'businessWorker'> &
    Partial<Pick<WorkerPool, 'hasHostActivity' | 'hasLiveHostProcess'>>,
  sessionId: string,
  workspace?: string,
  audit?: ArchiveAudit,
  offline?: Readonly<{
    detachPersistedChannels?: ((sessionId: string) => void) | undefined
    pendingDetaches?: PendingChannelDetaches | undefined
    isArchived?: ((sessionId: string) => boolean) | undefined
  }>,
): Promise<void> {
  if (offline?.isArchived && !offline.isArchived(sessionId)) return
  const worker = pool.businessWorker()
  if (worker?.link.alive) {
    const seenSeq = offline?.pendingDetaches?.snapshotSeq(sessionId)
    try {
      await worker.link.command(
        'channels.detachSession',
        { sessionId, ...(workspace ? { workspace } : {}) },
        { timeoutMs: 10_000 },
      )
      offline?.pendingDetaches?.removeIfSeq(sessionId, seenSeq)
      return
    } catch (error) {
      audit?.({
        kind: 'worker.log',
        sessionKey: sessionId,
        level: 'warn',
        message: `failed to detach channel bindings on archive: ${error instanceof Error ? error.message : String(error)}`,
      })
    }
  }
  if (offline?.isArchived && !offline.isArchived(sessionId)) return
  if (
    !pool.hasLiveHostProcess?.('@shared') &&
    !pool.hasHostActivity?.('@shared') &&
    !pool.businessWorker()?.link.alive
  ) {
    try {
      offline?.detachPersistedChannels?.(sessionId)
    } catch (error) {
      audit?.({
        kind: 'worker.log',
        sessionKey: sessionId,
        level: 'warn',
        message: `failed to scrub persisted channel bindings on archive: ${error instanceof Error ? error.message : String(error)}`,
      })
    }
  }
  offline?.pendingDetaches?.add(sessionId, workspace)
}

/** Bind session utilities to the same owner and server-established transport policy. */
export function registerSessionMethods(
  endpoint: LocalEndpoint,
  pool: Pick<WorkerPool, 'acquireSharedWorker'>,
  context: Pick<
    AgnesContext,
    'registry' | 'sessionOwnership' | 'workspaces' | 'activationBarrier' | 'journal' | 'commandQueue'
  > &
    Pick<LocalContext, 'auth'>,
  viewRead?: SessionViewRead,
  pendingDetaches?: PendingChannelDetaches,
  options?: Readonly<{ isArchived?: (sessionId: string) => boolean }>,
): void {
  const owner = requireSessionOwner(context)
  registerWorkspaceReveal(endpoint, context.workspaces, {
    local: context.auth.config.transport === 'unix' || context.auth.config.localWeb === true,
  })
  registerWorkerSessionReads(endpoint, pool, owner, viewRead)
  registerSessionWorkspaceReveal(endpoint, context.workspaces, owner, {
    local: context.auth.config.transport === 'unix' || context.auth.config.localWeb === true,
  })
  const acquireWorker = async () => {
    const link = await pool.acquireSharedWorker()
    await pendingDetaches?.drain(link, undefined, options)
    return link
  }
  registerSessionChannels(endpoint, {
    activationBarrier: context.activationBarrier,
    journal: context.journal,
    commandQueue: context.commandQueue,
    requireOwner: owner,
    ...(options?.isArchived ? { isArchived: options.isArchived } : {}),
    resolveWorkspace: async (sessionId, action) => {
      try {
        return (await context.workspaces.restoreBinding(sessionId)).canonicalRoot
      } catch {
        if (action === 'unbind' || action === 'list') {
          return context.workspaces.sessionPath(sessionId) ?? ''
        }
        throw rpcError('INTERNAL_ERROR', { code: 'E_WORKSPACE_REQUIRED', sessionId })
      }
    },
    list: async (params, credential, workspace) => {
      const link = await acquireWorker()
      return (await link.command('channels.session.list', {
        params,
        credential,
        workspace,
      })) as AppServerMethods['_agnes/v1/session.channels.list']['result']
    },
    bind: async (params, credential, workspace) => {
      const link = await acquireWorker()
      return (await link.command('channels.session.bind', { params, credential, workspace })) as JsonValue
    },
    update: async (params, credential, workspace) => {
      const link = await acquireWorker()
      return (await link.command('channels.session.update', { params, credential, workspace })) as JsonValue
    },
    unbind: async (params, credential, workspace) => {
      const link = await acquireWorker()
      return (await link.command('channels.session.unbind', { params, credential, workspace })) as JsonValue
    },
  })
}
