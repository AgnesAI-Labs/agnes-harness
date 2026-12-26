import type { HostSession } from '@agnes/host'
import { fileReferenceBrowse, type ReferenceSelection, rpcError } from '@agnes/protocol'
import { referenceFileCandidates } from './reference-file-candidates.js'
import recheckWorkspaceReferenceBrowse, {
  authorizeWorkspaceReferenceCandidates,
  listWorkspace,
  readWorkspaceReference,
  type WorkspaceAuthority,
  type WorkspaceEntry,
  type WorkspaceList,
} from './workspace-files.js'

export { fuzzyRank } from './reference-file-candidates.js'

type FileBrowse = NonNullable<ReturnType<typeof fileReferenceBrowse>>
type ReferenceInput = string | readonly ReferenceSelection[] | { query: string; includeFolders: true }

function browsePath(browse: FileBrowse, name: string) {
  return browse.path ? `${browse.path}/${name}` : name
}

function browseFiles(page: WorkspaceList, browse: FileBrowse, checked?: Set<WorkspaceEntry>) {
  const filter = browse.filter.toLowerCase()
  const files = page.entries.filter(
    (entry) => entry.kind === 'file' && entry.name.toLowerCase().includes(filter),
  )
  return {
    items: files.slice(0, 20).map((entry) => {
      checked?.add(entry)
      const id = browsePath(browse, entry.name)
      return { source: 'file', id, label: id }
    }),
    truncated: page.truncated || files.length > 20,
  }
}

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
    return browseFiles(page, browse)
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

const invalidInput = () => rpcError('INVALID_PARAMS', { reason: 'Invalid reference input.' })

function searchInput(input: unknown): { query: string; browse?: FileBrowse } {
  if (typeof input === 'string') return { query: input }
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    Reflect.ownKeys(input).length !== 2 ||
    !Object.hasOwn(input, 'query') ||
    !Object.hasOwn(input, 'includeFolders')
  )
    throw invalidInput()
  const { query, includeFolders } = input as { query: unknown; includeFolders: unknown }
  if (typeof query !== 'string' || query.length > 256 || includeFolders !== true) throw invalidInput()
  const browse = fileReferenceBrowse(query)
  if (!browse) throw invalidInput()
  return { query, browse }
}

function assertSameBrowseAuthority(before: WorkspaceAuthority, after: WorkspaceAuthority) {
  if (
    before.stat !== after.stat ||
    before.readScope?.root !== after.readScope?.root ||
    before.readScope?.legacyManagedRoot !== after.readScope?.legacyManagedRoot ||
    before.readScope?.legacyDirectoryIdentity !== after.readScope?.legacyDirectoryIdentity
  )
    throw rpcError('SEMANTIC_REJECTED', { code: 'WORKSPACE_PATH_DENIED', reason: 'WORKSPACE_PATH_DENIED' })
}

/** One strict, no-Git listing for the shared directory, scoped to a single workspace invocation. */
function createReferenceBrowse(
  root: string,
  browse: FileBrowse,
  authority: () => WorkspaceAuthority,
  signal: AbortSignal,
) {
  let shared: { authority: WorkspaceAuthority; page: Promise<WorkspaceList> } | undefined
  const checked = new Set<WorkspaceEntry>()
  const list = (current: WorkspaceAuthority) => {
    signal.throwIfAborted()
    if (shared) {
      assertSameBrowseAuthority(shared.authority, current)
    } else {
      shared = {
        authority: current,
        page: listWorkspace(root, browse.path, current, false, true, signal),
      }
    }
    return shared.page
  }
  return {
    async search(query: string) {
      const current = authority()
      const fileBrowse = fileReferenceBrowse(query)
      if (!fileBrowse || fileBrowse.path !== browse.path)
        return searchReferenceFiles(root, current, query, signal)
      const page = await list(current)
      signal.throwIfAborted()
      return browseFiles(page, fileBrowse, checked)
    },
    async folders() {
      const current = authority()
      const page = await list(current)
      const paths: string[] = []
      let truncated = page.truncated
      const filter = browse.filter.toLowerCase()
      for (const entry of page.entries) {
        if (entry.kind !== 'directory' || !entry.name.toLowerCase().includes(filter)) continue
        const path = browsePath(browse, entry.name)
        if (!path || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(path)) continue
        // A folder must reopen as the same path, including when a name contains a literal backslash.
        if (
          path.length > 4096 ||
          paths.length === 40 ||
          fileReferenceBrowse(`file "${path}/`)?.path !== path
        ) {
          truncated = true
          continue
        }
        checked.add(entry)
        paths.push(path)
      }
      await recheckWorkspaceReferenceBrowse(root, browse.path, [...checked], current, signal)
      assertSameBrowseAuthority(current, authority())
      return { paths, truncated }
    },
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
  const request = input as ReferenceInput
  if (runId === undefined) return sessionReferences(session, operation, request)
  const id = String(runId)
  if (!id.startsWith('reference:') || aborts.has(id)) throw new Error('Invalid reference id')
  const controller = new AbortController()
  aborts.set(id, controller)
  try {
    return await sessionReferences(session, operation, request, controller.signal)
  } finally {
    if (aborts.get(id) === controller) aborts.delete(id)
  }
}

export async function sessionReferences(
  session: HostSession,
  operation: 'search' | 'resolve',
  input: ReferenceInput,
  signal: AbortSignal = AbortSignal.timeout(10000),
) {
  const search = operation === 'search' ? searchInput(input) : undefined
  if (!search && !Array.isArray(input)) throw invalidInput()
  const port = session.d.workspaceInvocation
  const resolver = session.referenceResolvers
  const sessions = session.referenceSessions
  const limits = session.referenceLimits
  if (!port || !resolver || !sessions || !limits)
    throw rpcError('CAPABILITY_DENIED', { reason: 'Reference resolver unavailable.' })
  const invoke = async (view: Parameters<Parameters<typeof port.run>[0]>[0]) => {
    const authority = () => ({ stat: view.fs().stat, readScope: view.documentReadScope() })
    const browse = search?.browse && createReferenceBrowse(view.root, search.browse, authority, signal)
    const context = {
      reader: { principalId: session.d.actor.id, sessionId: session.key, workspaceRoot: view.root },
      signal,
      limits,
      sessions,
      files: {
        search:
          browse?.search ?? ((query: string) => searchReferenceFiles(view.root, authority(), query, signal)),
        read: (path: string) => readWorkspaceReference(view.root, path, authority(), limits.maxSourceBytes),
      },
    }
    if (!search) return resolver.resolve(input as readonly ReferenceSelection[], context)
    if (browse) signal.throwIfAborted()
    const { items, truncated } = await resolver.search(search.query, context)
    if (!browse) return { items, truncated }
    signal.throwIfAborted()
    return { items, truncated, folders: await browse.folders() }
  }
  const result = await (session.d.workspacePublication
    ? session.d.workspacePublication.workspace(() => ({ port, handler: invoke }))
    : port.run(invoke))
  if (search?.browse) signal.throwIfAborted()
  return result
}
