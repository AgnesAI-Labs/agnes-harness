import { dirname, isAbsolute, resolve } from 'node:path'
import { HistoryIndexError } from './errors.js'
import type { HistoryView } from './recall.js'
import {
  type HistoryAccess,
  HistoryIndex,
  type HistoryPage,
  openHistoryIndex as openLegacyIndex,
} from './store.js'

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
  authority?: { workspaces?: readonly string[]; view?: HistoryView },
): HistoryPage {
  if (!isAbsolute(dataDir) || dataDir.includes('\u0000')) throw new HistoryIndexError('INVALID_REQUEST')
  if (request.query.length > 256 || request.title.length > 256) throw new HistoryIndexError('INVALID_REQUEST')
  if (
    request.workspace &&
    (request.workspace.includes('\u0000') ||
      request.workspace.length > 4096 ||
      (request.workspaceMatch !== 'contains' && !isAbsolute(request.workspace)))
  )
    throw new HistoryIndexError('INVALID_REQUEST')
  const index = HistoryIndex.openV2(dataDir)
  try {
    index.sync(dataDir)
    const view = authority?.view
    if (view && view.purpose !== 'audit') throw new HistoryIndexError('DENIED')
    const principals = view ? [] : index.principals()
    if (principals.length > 1) throw new HistoryIndexError('MULTIPLE_OWNERS')
    const access: HistoryAccess = {
      kind: 'local',
      principal: principals[0] ?? '',
      ...(authority?.workspaces ? { workspaces: authority.workspaces } : {}),
    }
    const read = () =>
      index.query({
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
    return view ? index.withView(view, '', read) : read()
  } finally {
    index.close()
  }
}
