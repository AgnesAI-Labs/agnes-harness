import { fileReferenceBrowse, META_KEY, type ReferenceSearchResult } from '@agnes/protocol'
import { type InitializeInfo, ProtocolViolation, type Session } from '@agnes/sdk/browser'
import { createComposerReferences } from '@agnes/web-units/shell'

export { composerSkills } from './composer-skills.js'

/** Cancel this wait while leaving the client's shared handshake available to other requests. */
function initializeForBrowse(client: Session['client'], signal: AbortSignal): Promise<InitializeInfo> {
  return new Promise((resolve, reject) => {
    const initialized = client.initialize()
    const abort = () => reject(signal.reason)
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    void initialized.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

function mergeBrowseResults(
  result: ReferenceSearchResult,
  paths: string[],
  foldersTruncated: boolean,
): ReferenceSearchResult {
  const folders = paths
    .filter((id) => !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(id))
    .map((id) => ({ source: 'folder', id, label: id }))
  const items = [...folders, ...result.items]
  return { items: items.slice(0, 40), truncated: foldersTruncated || result.truncated || items.length > 40 }
}

/** Lazy session admission gives a new draft the same backend authority as a sent message. */
export function composerReferences(session: () => Promise<Session>, changed: () => void) {
  return createComposerReferences(async (query, signal) => {
    const current = await session()
    signal.throwIfAborted()
    const browse = fileReferenceBrowse(query)
    if (!browse) return current.searchReferences(query, { signal })

    const { capabilities } = await initializeForBrowse(current.client, signal)
    signal.throwIfAborted()
    const meta = capabilities._meta as { [META_KEY]?: { sessionReferenceFolders?: unknown } } | undefined
    if (meta?.[META_KEY]?.sessionReferenceFolders === true) {
      const result = await current.searchReferences(query, { includeFolders: true, signal })
      signal.throwIfAborted()
      if (!result.folders)
        throw new ProtocolViolation('Missing folders in negotiated reference search result')
      return mergeBrowseResults(result, result.folders.paths, result.folders.truncated)
    }

    const [result, listed] = await Promise.all([
      current.searchReferences(query, { signal }),
      current.workspaceBrowse(browse.path, { signal }),
    ])
    signal.throwIfAborted()
    const filter = browse.filter.toLowerCase()
    const paths = listed.entries
      .filter((entry) => entry.kind === 'directory' && entry.name.toLowerCase().includes(filter))
      .map((entry) => (browse.path ? `${browse.path}/${entry.name}` : entry.name))
    return mergeBrowseResults(result, paths, listed.truncated)
  }, changed)
}
