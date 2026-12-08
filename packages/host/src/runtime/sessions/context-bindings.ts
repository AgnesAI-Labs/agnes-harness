import { watch } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Kernel, type SessionOptions, type StorageAdapter } from '@agnes/core'
import { createContextSpillStore } from '@agnes/host-artifacts'
import type { WorkspaceBinding } from '@agnes/host-common/workspace-authority'
import { ownerFile } from '@agnes/host-infrastructure/adapters/storage-sqlite'
import { createHistoryAuthority, historyBinding } from '@agnes/host-providers/assemble/reference-history'
import { contextTransportQuota } from './context-quota.js'

type AdmitView = Parameters<typeof createHistoryAuthority>[0]['admitView']

/** Opens the daemon's read-only, versioned owner and workspace views. */
export function openHistoryBindings(
  dataDir: string,
  tablesOwner: string,
  storage: StorageAdapter,
  admitView: AdmitView,
): ReturnType<typeof createHistoryAuthority> & { close(): void } {
  return historyBindings(dataDir, tablesOwner, storage, undefined, admitView)
}

function historyBindings(
  dataDir: string,
  tablesOwner: string,
  storage: StorageAdapter,
  bound: WorkspaceBinding | undefined,
  admitView: AdmitView,
): ReturnType<typeof createHistoryAuthority> & { close(): void } {
  const directory = join(dataDir, 'tables')
  const filename = ownerFile(tablesOwner) + '.db'
  const db = new DatabaseSync(join(directory, filename), { readOnly: true })
  try {
    const query =
      db.prepare(`SELECT o.principal_id,o.parent_session_id,o.boundary_seq,w.workspace_id,w.canonical_root,w.revision,w.roots FROM context_active_owners o
        JOIN context_workspace_bindings w ON w.session_key=o.session_id WHERE o.session_id=?`)
    const measure = db.prepare(`SELECT 128+octet_length(o.session_id)+octet_length(o.principal_id)
      +coalesce(octet_length(o.parent_session_id),0)+octet_length(w.workspace_id)+octet_length(w.canonical_root)
      +coalesce(octet_length(o.boundary_seq),0)+octet_length(w.revision)+coalesce(octet_length(w.roots),0) AS bytes FROM context_active_owners o
      JOIN context_workspace_bindings w ON w.session_key=o.session_id WHERE o.session_id=?`)
    const dataVersion = db.prepare('PRAGMA data_version')
    const versions = new WeakMap<ReturnType<typeof historyBinding>, number>()
    const state = db.prepare(`SELECT w.revision FROM context_active_owners o
      JOIN context_workspace_bindings w ON w.session_key=o.session_id
      WHERE o.session_id=? AND o.principal_id=? AND w.workspace_id=? AND o.parent_session_id IS ? AND o.boundary_seq IS ?
      AND typeof(w.revision)='integer'`)
    function fixedState(key: string, prior: ReturnType<typeof historyBinding>) {
      const row = state.get(key, prior.principal, prior.workspace, prior.parent, prior.forkAt)
      if (!row) return 'denied'
      if (row.revision === prior.revision) return 'same'
      return bound?.sessionKey === key && row.revision !== bound.authorityRevision ? 'denied' : 'changed'
    }
    const binding = (key: string, reserve?: (bytes: number) => boolean) => {
      db.exec('BEGIN')
      try {
        if (reserve) {
          if (!reserve(16)) throw new Error('history read budget exhausted')
          const bytes = measure.get(key)?.bytes
          if (typeof bytes !== 'number') return
          if (!reserve(bytes)) throw new Error('history read budget exhausted')
        }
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
        const value = historyBinding({
          key,
          principal: r.principal_id,
          workspace: r.workspace_id,
          root: r.canonical_root,
          revision: r.revision,
          extraRoots: roots,
          parent: r.parent_session_id as string | null,
          forkAt: r.boundary_seq as number | null,
        })
        versions.set(value, Number(dataVersion.get()?.data_version))
        return value
      } finally {
        db.exec('ROLLBACK')
      }
    }
    const history = createHistoryAuthority({
      storage,
      epoch: Kernel.contextHistory.authEpoch,
      binding,
      bindingStatus(domains) {
        db.exec('BEGIN')
        try {
          let decision: 'same' | 'changed' | 'denied' = 'same'
          for (const [key, prior] of domains) {
            const status = fixedState(key, prior)
            if (status === 'denied' || decision === 'same') decision = status
          }
          return decision
        } finally {
          db.exec('ROLLBACK')
        }
      },
      bindingState(key, prior, reserve) {
        const status = fixedState(key, prior)
        if (status === 'same') {
          if (versions.get(prior) === dataVersion.get()?.data_version) return 'same'
          const current = binding(key, reserve)
          if (
            !current ||
            current.ownerBindingHash !== prior.ownerBindingHash ||
            current.workspace !== prior.workspace
          )
            return 'denied'
          if (current.workspaceBindingHash !== prior.workspaceBindingHash)
            return bound?.sessionKey === key ? 'denied' : 'changed'
          versions.set(prior, versions.get(current)!)
          return 'same'
        }
        return status
      },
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
      let expectedWorkspace: string | undefined
      const history = historyBindings(dataDir, tablesOwner, storage, bound, (view) => {
        expectedWorkspace ??= historyBinding({
          key: bound.sessionKey,
          principal: view.principal,
          workspace: bound.workspaceId,
          root: bound.canonicalRoot,
          revision: bound.authorityRevision,
          extraRoots: bound.extraRoots,
          parent: view.parent,
          forkAt: view.forkAt,
        }).workspaceBindingHash
        if (view.workspaceBindingHash !== expectedWorkspace || (principal && view.principal !== principal))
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
