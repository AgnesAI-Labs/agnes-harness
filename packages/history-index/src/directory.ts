import { existsSync } from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'
import { HistoryIndexError } from './errors.js'
import { directoryIdentity } from './ledger.js'
import type { HistoryView } from './recall.js'
import { HistoryIndex, openHistoryIndex as openLegacyIndex } from './store.js'
import type { HistoryAccess, HistoryPage } from './types.js'

export function historyIndexPath(dataDir: string): string {
  return HistoryIndex.v2Path(dataDir)
}

/** Recognize the current generation only at its reserved path. An explicitly named legacy
 * file still goes through the original application-id gate, including a misplaced v2 file. */
export function openHistoryIndex(path: string): HistoryIndex {
  const absolute = resolve(path)
  const dataDir = dirname(dirname(absolute))
  return absolute === HistoryIndex.v2Path(dataDir) ? HistoryIndex.openV2(dataDir) : openLegacyIndex(path)
}

export type DirectoryQuery = {
  query: string
  title: string
  workspace: string
  workspaceMatch?: 'exact' | 'contains'
  cursor?: string
  limit?: number
}

/**
 * Bring the derived index up to the ledger, then search it.
 * A data directory with more than one recorded principal is refused. The caller cannot supply one.
 */
export function searchHistoryDirectory(
  dataDir: string,
  request: DirectoryQuery,
  authority?: { workspaces?: readonly string[]; view?: undefined },
): HistoryPage
export function searchHistoryDirectory(
  dataDir: string,
  request: DirectoryQuery,
  authority: { workspaces?: readonly string[]; view?: HistoryView | undefined },
): HistoryPage | Promise<HistoryPage>
export function searchHistoryDirectory(
  dataDir: string,
  request: DirectoryQuery,
  authority?: { workspaces?: readonly string[]; view?: HistoryView | undefined },
): HistoryPage | Promise<HistoryPage> {
  validateDirectoryQuery(dataDir, request)
  const index = HistoryIndex.openV2(dataDir)
  try {
    index.sync(dataDir)
    const view = authority?.view
    if (view && view.purpose !== 'audit') throw new HistoryIndexError('DENIED')
    if (view)
      return index
        .withView(view, '', () => queryDirectory(index, request, authority, ''))
        .finally(() => index.close())
    const result = readLocalDirectory(index, request, authority)
    index.close()
    return result
  } catch (error) {
    index.close()
    throw error
  }
}

type LocalAuthority = { workspaces?: readonly string[] }

function validateDirectoryQuery(dataDir: string, request: DirectoryQuery): void {
  if (!isAbsolute(dataDir) || dataDir.includes('\u0000')) throw new HistoryIndexError('INVALID_REQUEST')
  if (request.query.length > 256 || request.title.length > 256) throw new HistoryIndexError('INVALID_REQUEST')
  if (
    request.workspace &&
    (request.workspace.includes('\u0000') ||
      request.workspace.length > 4096 ||
      (request.workspaceMatch !== 'contains' && !isAbsolute(request.workspace)))
  )
    throw new HistoryIndexError('INVALID_REQUEST')
}

function queryDirectory(
  index: HistoryIndex,
  request: DirectoryQuery,
  authority: LocalAuthority | undefined,
  principal: string,
): HistoryPage {
  const access: HistoryAccess = {
    kind: 'local',
    principal,
    ...(authority?.workspaces ? { workspaces: authority.workspaces } : {}),
  }
  return index.query({
    access,
    kind: request.query.trim() ? 'search' : 'list',
    query: request.query,
    title: request.title,
    workspace: request.workspace,
    ...(request.workspaceMatch ? { workspaceMatch: request.workspaceMatch } : {}),
    sessionId: '',
    omitSelf: false,
    ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
    ...(request.limit === undefined ? {} : { limit: request.limit }),
  })
}

function readLocalDirectory(
  index: HistoryIndex,
  request: DirectoryQuery,
  authority?: LocalAuthority,
  check?: () => void,
): HistoryPage {
  return index.readSnapshot(() => {
    const principals = index.principals()
    if (principals.length > 1) throw new HistoryIndexError('DENIED')
    check?.()
    return queryDirectory(index, request, authority, principals[0] ?? '')
  })
}

export function createHistoryDirectoryReader(dataDir: string) {
  let handle: { index: HistoryIndex; identity: string | undefined } | undefined
  let closed = false

  function retire(): void {
    const previous = handle
    handle = undefined
    previous?.index.close()
  }

  return {
    search(
      request: DirectoryQuery,
      authority?: LocalAuthority,
      check?: (phase?: 'completed') => void,
    ): HistoryPage {
      if (closed) throw new HistoryIndexError('INDEX')
      try {
        check?.()
        if ('view' in request || (authority && 'view' in authority)) throw new HistoryIndexError('DENIED')
        validateDirectoryQuery(dataDir, request)
        const path = historyIndexPath(dataDir)
        let identity = directoryIdentity(dataDir, path)
        check?.()
        if (handle && handle.identity !== identity) retire()
        if (!handle) {
          // Create without syncing, then reopen so we can verify the same files across open and read.
          if (identity === undefined && !existsSync(path)) {
            HistoryIndex.openV2(dataDir).close()
            check?.()
            identity = directoryIdentity(dataDir, path)
          }
          handle = { index: HistoryIndex.openV2(dataDir), identity }
          if (identity !== undefined && directoryIdentity(dataDir, path) !== identity)
            throw new HistoryIndexError('DENIED')
        }
        const { index } = handle
        index.sync(dataDir, check)
        check?.()
        const page = readLocalDirectory(index, request, authority, check)
        check?.('completed')
        if (identity === undefined) retire()
        else if (directoryIdentity(dataDir, path) !== identity) throw new HistoryIndexError('DENIED')
        check?.('completed')
        return page
      } catch (error) {
        retire()
        throw error
      }
    },
    close(): void {
      closed = true
      retire()
    },
  }
}
