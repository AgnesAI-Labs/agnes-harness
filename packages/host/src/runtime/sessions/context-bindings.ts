import { watch } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { type HostToolDispatchPort, Kernel, type SessionOptions, type StorageAdapter } from '@agnes/core'
import { createContextSpillStore, createSpillProjection } from '@agnes/host-artifacts'
import { assertWorkspaceBinding, type WorkspaceBinding } from '@agnes/host-common/workspace-authority'
import { authorizedComputerUseDispatch } from '@agnes/host-computer-use/computer-use/host-dispatch'
import { ownerFile, sqliteHistoryRows } from '@agnes/host-infrastructure/adapters/storage-sqlite'
import {
  createContextRefReaders,
  readPhysicalHistoryView,
  resolveContextHistoryView,
  sqliteContextPageStorage,
} from '@agnes/host-providers/assemble/context-ref-reader'
import { createHistoryAuthority, historyBinding } from '@agnes/host-providers/assemble/reference-history'
import { contextTransportQuota } from './context-quota.js'

type AdmitView = Parameters<typeof createHistoryAuthority>[0]['admitView']

/** Only a live Kernel child can add an edge. The external root remains daemon-owned. */
type DelegatedWorkspace = {
  root: WorkspaceBinding
  edges: ReadonlyMap<string, { bound: WorkspaceBinding; parent: string; forkAt: number }>
}

/** Opens the daemon's read-only, versioned owner and workspace views. */
export function openHistoryBindings(
  dataDir: string,
  tablesOwner: string,
  storage: StorageAdapter,
  admitView: AdmitView,
  audit?: () => boolean,
): ReturnType<typeof createHistoryAuthority> & { close(): void } {
  return historyBindings(dataDir, tablesOwner, storage, undefined, admitView, audit)
}

function historyBindings(
  dataDir: string,
  tablesOwner: string,
  storage: StorageAdapter,
  bound: WorkspaceBinding | undefined,
  admitView: AdmitView,
  audit?: () => boolean,
  readHistoryNode?: Parameters<typeof createHistoryAuthority>[0]['readHistoryNode'],
  delegated?: DelegatedWorkspace,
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
    const owner =
      delegated &&
      db.prepare(`SELECT 1 FROM context_active_owners o
      JOIN context_workspace_bindings w ON w.session_key=o.session_id
      WHERE o.session_id=? AND o.principal_id=? AND w.workspace_id=? AND w.revision=?`)
    function fixedState(key: string, prior: ReturnType<typeof historyBinding>) {
      if (delegated?.edges.has(key)) {
        const root = delegated.root
        return owner!.get(root.sessionKey, prior.principal, root.workspaceId, root.authorityRevision)
          ? 'same'
          : 'denied'
      }
      const row = state.get(key, prior.principal, prior.workspace, prior.parent, prior.forkAt)
      if (!row) return 'denied'
      if (row.revision === prior.revision) return 'same'
      return bound?.sessionKey === key && row.revision !== bound.authorityRevision ? 'denied' : 'changed'
    }
    function binding(
      key: string,
      reserve?: (bytes: number) => boolean,
    ): ReturnType<typeof historyBinding> | undefined {
      const edge = delegated?.edges.get(key)
      if (edge) {
        const root = delegated!.root
        const live = binding(root.sessionKey, reserve)
        if (!live) return
        const anchor = {
          key: root.sessionKey,
          principal: live.principal,
          workspace: root.workspaceId,
          root: root.canonicalRoot,
          revision: root.authorityRevision,
          extraRoots: root.extraRoots,
          parent: live.parent,
          forkAt: live.forkAt,
        }
        if (historyBinding(anchor).workspaceBindingHash !== live.workspaceBindingHash) return
        // The authorizer still checks each edge against the ledger’s immutable cut. Spawns get
        // their own domain; only a fork grants sources from an ancestor’s domain.
        const derived = historyBinding({
          key,
          principal: live.principal,
          workspace: edge.bound.workspaceId,
          root: edge.bound.canonicalRoot,
          revision: edge.bound.authorityRevision,
          extraRoots: edge.bound.extraRoots,
          parent: edge.parent,
          forkAt: edge.forkAt,
        })
        versions.set(derived, versions.get(live)!)
        return derived
      }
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
      ...(readHistoryNode ? { readHistoryNode } : {}),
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
      ...(audit ? { audit } : {}),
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

export async function openHistoryAuditView(
  dataDir: string,
  tablesOwner: string,
  storage: StorageAdapter,
  scope: {
    session: string
    lane: string
    workspace: string
    principal: string
    signal?: AbortSignal
    current(): boolean
  },
) {
  if (!scope.current()) throw new Error('history authority unavailable')
  const identity = await storage.contextV2?.inspect(scope.session)
  const [head] = await storage.scan(scope.session, { order: 'desc', limit: 1 })
  if (!identity || !head) throw new Error('history authority unavailable')
  const auth = openHistoryBindings(
    dataDir,
    tablesOwner,
    storage,
    (b) => scope.current() && b.principal === scope.principal,
    scope.current,
  )
  try {
    const view = await readPhysicalHistoryView(
      storage,
      {
        session: scope.session,
        incarnation: identity.incarnation,
        lane: scope.lane,
        cut: head.seq,
        purpose: 'audit',
      },
      auth,
      scope.workspace,
      scope.current,
      scope.signal,
    )
    return { ...view, close: auth.close }
  } catch (error) {
    auth.close()
    throw error
  }
}

export function workerHistoryContext(
  dataDir: string,
  tablesOwner: string,
  storage: StorageAdapter,
  bound: WorkspaceBinding,
  spills = createContextSpillStore(dataDir),
  hostToolDispatch?: HostToolDispatchPort,
): NonNullable<SessionOptions['context']> {
  return scopedWorkerHistoryContext(dataDir, tablesOwner, storage, bound, spills, hostToolDispatch)
}

function scopedWorkerHistoryContext(
  dataDir: string,
  tablesOwner: string,
  storage: StorageAdapter,
  bound: WorkspaceBinding,
  spills: ReturnType<typeof createContextSpillStore>,
  hostToolDispatch: HostToolDispatchPort | undefined,
  delegated?: DelegatedWorkspace,
): NonNullable<SessionOptions['context']> {
  const quota = contextTransportQuota(dataDir)
  return {
    provider: quota.provider,
    forChild(child, forkAt) {
      assertWorkspaceBinding(child)
      return scopedWorkerHistoryContext(dataDir, tablesOwner, storage, child, spills, hostToolDispatch, {
        root: delegated?.root ?? bound,
        edges: new Map(delegated?.edges).set(child.sessionKey, {
          bound: child,
          parent: bound.sessionKey,
          forkAt,
        }),
      })
    },
    ports() {
      let principal: string | undefined
      let expectedWorkspace: string | undefined
      let ledger: DatabaseSync | undefined
      let physical: ReturnType<typeof sqliteHistoryRows> | undefined
      const ledgerReader = () =>
        (ledger ??= new DatabaseSync(
          'file' in storage && typeof storage.file === 'string' ? storage.file : join(dataDir, 'sessions.db'),
          { readOnly: true },
        ))
      const history = historyBindings(
        dataDir,
        tablesOwner,
        storage,
        bound,
        (view) => {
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
        },
        undefined,
        (...args) => {
          physical ??= sqliteHistoryRows(ledgerReader())
          return physical.node(...args)
        },
        delegated,
      )
      let pages: ReturnType<typeof createContextRefReaders> | undefined
      let projection: ReturnType<typeof createSpillProjection> | undefined
      return {
        ...history,
        ...(hostToolDispatch ? { dispatchContextTool: authorizedComputerUseDispatch(hostToolDispatch) } : {}),
        bindHistoryTool(log, lane, name, invocation) {
          if (log.key !== bound.sessionKey || invocation.aborted) return {}
          const binding = { ...history, log, lane }
          if (name !== 'session_ref_read')
            return {
              async authorizeHistory(call) {
                const signal = call ? AbortSignal.any([invocation, call]) : invocation
                signal.throwIfAborted()
                const view = await resolveContextHistoryView(binding, bound.canonicalRoot, 'search', signal)
                signal.throwIfAborted()
                return {
                  ...view,
                  current: () => !signal.aborted && view.current(),
                  verifyDelivery: async () =>
                    !signal.aborted && (await view.verifyDelivery()) && !signal.aborted,
                }
              },
            }
          if (!pages) {
            projection ??= createSpillProjection(dataDir, storage, { refreshPages: true })
            pages = createContextRefReaders(
              sqliteContextPageStorage(ledgerReader(), undefined, projection.readPage),
            )
          }
          const reader = pages.bind(binding)
          const read = async (
            call: AbortSignal | undefined,
            get: (signal: AbortSignal) => ReturnType<typeof reader.first>,
          ) => {
            const signal = call ? AbortSignal.any([invocation, call]) : invocation
            signal.throwIfAborted()
            const reply = await get(signal)
            signal.throwIfAborted()
            return reply
          }
          return {
            refReader: {
              first: (ref, mode, bytes, call) =>
                read(call, (signal) => reader.first(ref, mode, bytes, signal)),
              next: (cursor, bytes, call) => read(call, (signal) => reader.next(cursor, bytes, signal)),
            },
          }
        },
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
            projection?.close()
            ledger?.close()
          }
        },
        sideCallQuota: quota.sideCallQuota,
      }
    },
  }
}
