import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { ExtensionContext, SessionRef } from '@agnes/extension-api'
import {
  type Catalog,
  KnowledgeError,
  type KnowledgeStore,
  openKnowledgeStore,
  type Reader,
  type Writer,
} from '@agnes/knowledge-store'

/**
 * The library file of one workspace: `<stateDir>/<sha256-hex(workspaceRoot)>.db`. The Host's
 * workspace identity is hashed as given, never re-normalized, so every caller that spells it the
 * way the Host does finds the same file.
 */
export function knowledgeDbPath(stateDir: string, workspaceRoot: string): string {
  return join(stateDir, `${createHash('sha256').update(workspaceRoot).digest('hex')}.db`)
}

export type KnowledgeRuntime = {
  /** The cached store of the session's workspace; throws once the plugin is unloaded. */
  store(session: SessionRef): KnowledgeStore
  /** Reads see shared rows plus the session owner's; without an owner, shared rows only. */
  reader(session: SessionRef): Reader
  /** What the session can see, or undefined while the workspace has no knowledge base file (none is created). */
  catalog(session: SessionRef): Catalog | undefined
  /** Writes always belong to the session owner; without one every write is `KB_NO_PRINCIPAL`. */
  writer(session: SessionRef): Writer
  /** Closes every connection; also runs when the plugin's signal aborts. */
  dispose(): void
}

export function createKnowledgeRuntime(self: Pick<ExtensionContext, 'info' | 'signal'>): KnowledgeRuntime {
  const stores = new Map<string, KnowledgeStore>()
  let disposed = false
  const dispose = () => {
    if (disposed) return
    disposed = true
    self.signal.removeEventListener('abort', dispose)
    for (const store of stores.values()) {
      try {
        store.close()
      } catch {
        // Already closed; nothing else holds the connection.
      }
    }
    stores.clear()
  }
  if (self.signal.aborted) dispose()
  else self.signal.addEventListener('abort', dispose, { once: true })

  const reader = (session: SessionRef): Reader => ({ principal: session.principal ?? '' })
  const runtime: KnowledgeRuntime = {
    store(session) {
      if (disposed)
        throw new Error('The knowledge base plugin is unloaded; enable it again to use its tools.')
      const root = session.workspaceRoot
      if (!root) throw new Error('This session has no workspace, so it has no knowledge base.')
      const cached = stores.get(root)
      if (cached) return cached
      // Read on first use: the Host creates the directory when it is first read.
      const stateDir = self.info.stateDir
      if (!stateDir)
        throw new Error(
          'This host gives the plugin no private directory; the knowledge base needs Extension API 5.29 or later.',
        )
      const store = openKnowledgeStore(knowledgeDbPath(stateDir, root))
      stores.set(root, store)
      return store
    },
    reader,
    catalog(session) {
      const root = session.workspaceRoot
      if (!root || disposed) return undefined
      if (!stores.has(root)) {
        const stateDir = self.info.stateDir
        if (!stateDir || !existsSync(knowledgeDbPath(stateDir, root))) return undefined
      }
      return runtime.store(session).catalog(reader(session))
    },
    writer(session) {
      if (!session.principal)
        throw new KnowledgeError(
          'KB_NO_PRINCIPAL',
          'This session has no owner, so it cannot write to the knowledge base.',
        )
      return { principal: session.principal }
    },
    dispose,
  }
  return runtime
}
