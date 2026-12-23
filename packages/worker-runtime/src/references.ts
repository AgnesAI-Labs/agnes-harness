import type { HostSession } from '@agnes/host'
import { fileReferenceBrowse, type ReferenceSelection, rpcError } from '@agnes/protocol'
import { referenceFileCandidates } from './reference-file-candidates.js'
import {
  authorizeWorkspaceReferenceCandidates,
  listWorkspace,
  readWorkspaceReference,
  type WorkspaceAuthority,
} from './workspace-files.js'

export { fuzzyRank } from './reference-file-candidates.js'

/** Rank one bounded name enumeration; only currently authorized paths become candidates. */
export async function searchReferenceFiles(
  cwd: string,
  authority: WorkspaceAuthority,
  query: string,
  signal: AbortSignal,
) {
  const browse = fileReferenceBrowse(query)
  if (browse) {
    signal.throwIfAborted()
    const page = await listWorkspace(cwd, browse.path, authority, false, true, signal)
    signal.throwIfAborted()
    const files = page.entries.filter(
      (entry) => entry.kind === 'file' && entry.name.toLowerCase().includes(browse.filter.toLowerCase()),
    )
    return {
      items: files.slice(0, 20).map((entry) => {
        const id = browse.path ? `${browse.path}/${entry.name}` : entry.name
        return { source: 'file', id, label: id }
      }),
      truncated: page.truncated || files.length > 20,
    }
  }
  // A path rejected by the browser grammar must never trigger global keyword search.
  if (query.includes('/') || query.includes('\\') || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(query))
    return { items: [], truncated: false }
  const authorized = await authorizeWorkspaceReferenceCandidates(
    cwd,
    authority,
    signal,
    (root) => referenceFileCandidates(root, query, signal),
    21,
  )
  return {
    items: authorized.paths.slice(0, 20).map((id) => ({ source: 'file', id, label: id })),
    truncated: authorized.truncated || authorized.paths.length > 20,
  }
}

/** Worker command cancellation is scoped to this request id, never to the session run. */
export async function commandReferences(
  session: HostSession,
  operation: unknown,
  input: unknown,
  runId: unknown,
  aborts: Map<string, AbortController>,
) {
  if (operation !== 'search' && operation !== 'resolve') throw new Error('Invalid reference operation')
  if (runId === undefined) return sessionReferences(session, operation, input as never)
  const id = String(runId)
  if (!id.startsWith('reference:') || aborts.has(id)) throw new Error('Invalid reference id')
  const controller = new AbortController()
  aborts.set(id, controller)
  try {
    return await sessionReferences(session, operation, input as never, controller.signal)
  } finally {
    if (aborts.get(id) === controller) aborts.delete(id)
  }
}

export async function sessionReferences(
  session: HostSession,
  operation: 'search' | 'resolve',
  input: string | readonly ReferenceSelection[],
  signal: AbortSignal = AbortSignal.timeout(10000),
) {
  const port = session.d.workspaceInvocation
  const resolver = session.referenceResolvers
  const sessions = session.referenceSessions
  const limits = session.referenceLimits
  if (!port || !resolver || !sessions || !limits)
    throw rpcError('CAPABILITY_DENIED', { reason: 'Reference resolver unavailable.' })
  const invoke = async (view: Parameters<Parameters<typeof port.run>[0]>[0]) => {
    const context = {
      reader: { principalId: session.d.actor.id, sessionId: session.key, workspaceRoot: view.root },
      signal,
      limits,
      sessions,
      files: {
        search: (query: string) =>
          searchReferenceFiles(
            view.root,
            { stat: view.fs().stat, readScope: view.documentReadScope() },
            query,
            signal,
          ),
        read: (path: string) =>
          readWorkspaceReference(
            view.root,
            path,
            { stat: view.fs().stat, readScope: view.documentReadScope() },
            limits.maxSourceBytes,
          ),
      },
    }
    return operation === 'search'
      ? resolver.search(input as string, context)
      : resolver.resolve(input as readonly ReferenceSelection[], context)
  }
  return session.d.workspacePublication
    ? session.d.workspacePublication.workspace(() => ({ port, handler: invoke }))
    : port.run(invoke)
}
