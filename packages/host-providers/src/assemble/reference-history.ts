import { createHash } from 'node:crypto'
import type { ReferenceContext, ReferenceLimits } from '@agnes/extension-api'
import {
  type HistoryAccess,
  type HistoryIndex,
  historyIndexPath,
  openHistoryIndex,
  readSideTables,
} from '@agnes/history-index'
import { referencePrefix } from './reference-prefix.js'
import { boundReferenceText } from './reference-text.js'

/**
 * Session owners by session key from the daemon side tables in `dataDir`, the source session
 * history's `principalOf` reads. Throws when the side tables cannot be read.
 */
export function sessionOwners(dataDir: string): ReadonlyMap<string, string> {
  return readSideTables(dataDir).principals
}

export function referenceHistory(
  dataDir: string,
  self: string,
  workspace: string,
  limits: ReferenceLimits,
  deps?: import('@agnes/core').SessionDeps,
): ReferenceContext['sessions'] {
  if (deps?.log.contextIdentity) return referencePrefix(deps, limits)
  const withIndex = <T>(read: (index: HistoryIndex, access: HistoryAccess) => T): T => {
    const index = openHistoryIndex(historyIndexPath(dataDir))
    try {
      index.sync(dataDir)
      const principal = index.principalOf(self)
      if (!principal) throw new Error('Reference history permission unavailable.')
      return read(index, { kind: 'caller', self, workspace, principal })
    } finally {
      index.close()
    }
  }
  return {
    async search(query) {
      return withIndex((index, access) => {
        const page = index.query({
          access,
          kind: query.trim() ? 'search' : 'list',
          query,
          title: '',
          workspace: '',
          sessionId: '',
          omitSelf: true,
          limit: 20,
        })
        return {
          items: page.items.map((item) => ({
            source: 'session',
            id: item.sessionId,
            label: item.title || item.sessionId,
            description: item.snippet,
          })),
          truncated: page.truncated || !!page.next,
        }
      })
    },
    async read(id) {
      return withIndex((index, access) => {
        if (id === self) throw new Error('Cannot reference the current session.')
        const value = index.referenceExcerpt(access, id)
        const snapshot = JSON.stringify({ id, title: value.title, excerpt: value.text })
        const text = value.truncated
          ? '[TRUNCATED: earlier messages or indexed text omitted]\n' + value.text
          : value.text
        const bounded = boundReferenceText(text, limits)
        return {
          label: value.title,
          text: bounded.text,
          hash: createHash('sha256').update(snapshot).digest('hex'),
          truncated: value.truncated || bounded.truncated,
        }
      })
    },
  }
}

export { createHistoryAuthority, type HistoryBinding, historyBinding } from './history-authorizer.js'
