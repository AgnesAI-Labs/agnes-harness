import { watch } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Kernel, type SessionOptions, type StorageAdapter } from '@agnes/core'
import { createContextSpillStore } from '@agnes/host-artifacts'
import type { WorkspaceBinding } from '@agnes/host-common/workspace-authority'
import { ownerFile } from '@agnes/host-infrastructure/adapters/storage-sqlite'
import { createHistoryAuthority, historyBinding } from '@agnes/host-providers/assemble/reference-history'
import { contextTransportQuota } from './context-quota.js'

/** Opens the daemon's read-only, versioned owner and workspace views. */
export function openHistoryBindings(
  dataDir: string,
  tablesOwner: string,
  storage: StorageAdapter,
  admitView: Parameters<typeof createHistoryAuthority>[0]['admitView'],
): ReturnType<typeof createHistoryAuthority> & { close(): void } {
  const directory = join(dataDir, 'tables')
  const filename = ownerFile(tablesOwner) + '.db'
  const db = new DatabaseSync(join(directory, filename), { readOnly: true })
  try {
    const query = db.prepare(`SELECT * FROM context_active_owners o
        JOIN context_workspace_bindings w ON w.session_key=o.session_id WHERE o.session_id=?`)
    const binding = (key: string) => {
      const r = query.get(key)
      if (
        !r ||
        typeof r.principal_id !== 'string' ||
        !r.principal_id ||
        typeof r.workspace_id !== 'string' ||
        typeof r.canonical_root !== 'string' ||
        typeof r.revision !== 'number' ||
        !Number.isSafeInteger(r.revision) ||
        r.revision < 1
      )
        return
      const roots: unknown = r.roots === null ? [] : JSON.parse(String(r.roots))
      if (!Array.isArray(roots) || !roots.every((root) => typeof root === 'string')) return
      return historyBinding({
        key,
        principal: r.principal_id,
        workspace: r.workspace_id,
        root: r.canonical_root,
        revision: r.revision,
        extraRoots: roots,
        parent: r.parent_session_id as string | null,
        forkAt: r.boundary_seq as number | null,
      })
    }
    const history = createHistoryAuthority({
      storage,
      epoch: Kernel.contextHistory.authEpoch,
      binding,
      admitView,
    })
    // SQLite may use a journal or WAL. File notifications trigger eager invalidation while direct
    // read and dispatch barriers re-read the authority even if a notification is delayed.
    const watcher = watch(directory, { persistent: false }, (_event, changed) => {
      if (!changed || changed.startsWith(filename)) history.refreshBindings()
    })
    watcher.on('error', history.invalidate)
    return {
      ...history,
      close() {
        watcher.close()
        history.invalidate()
        db.close()
      },
    }
  } catch (error) {
    db.close()
    throw error
  }
}

export function workerHistoryContext(
  dataDir: string,
  tablesOwner: string,
  storage: StorageAdapter,
  bound: WorkspaceBinding,
  spills = createContextSpillStore(dataDir),
): NonNullable<SessionOptions['context']> {
  const quota = contextTransportQuota(dataDir)
  return {
    provider: quota.provider,
    ports() {
      let principal: string | undefined
      const history = openHistoryBindings(dataDir, tablesOwner, storage, (view) => {
        const expected = historyBinding({
          key: bound.sessionKey,
          principal: view.principal,
          workspace: bound.workspaceId,
          root: bound.canonicalRoot,
          revision: bound.authorityRevision,
          extraRoots: bound.extraRoots,
          parent: view.parent,
          forkAt: view.forkAt,
        })
        if (
          view.workspaceBindingHash !== expected.workspaceBindingHash ||
          (principal && view.principal !== principal)
        )
          return false
        principal = view.principal
        return true
      })
      return {
        ...history,
        contextArtifactApproval: Object.assign(spills.approval, {
          async stage(scope: Parameters<typeof spills.stage>[0], text: string) {
            const { session, incarnation, lane, effectId } = scope
            await spills.stage({ session, incarnation, lane, effectId }, text)
          },
        }),
        onHistoryAuthorizationChanged(notify) {
          const off = history.onHistoryAuthorizationChanged(notify)
          return () => {
            off()
            history.close()
          }
        },
        sideCallQuota: quota.sideCallQuota,
      }
    },
  }
}
