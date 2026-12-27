import { META_KEY, type PageSessionMeta, type SessionListParams } from '@agnes/protocol'
import type { Client } from './client.js'
import type { InitializeInfo } from './client-types.js'
import { Unsupported } from './errors.js'

const archiveLists = new WeakSet<InitializeInfo>()

/** Record the actual handshake before the SDK returns its editable capability snapshot. */
export function captureSessionListCapabilities(info: InitializeInfo): void {
  const meta = info.capabilities._meta as { [META_KEY]?: { sessionArchivedList?: unknown } } | undefined
  if (meta?.[META_KEY]?.sessionArchivedList === true) archiveLists.add(info)
}

export function listSessions(
  client: Pick<Client, 'call'>,
  params: SessionListParams,
): Promise<PageSessionMeta> {
  return client.call<PageSessionMeta>('_agnes/v1/session.list', params, {
    checkCapabilities(info) {
      if (typeof params !== 'object' || params === null || 'sidebar' in params) return
      const q = params.q
      if (q?.archivedOnly !== undefined) {
        // Leave malformed or incompatible filters to the protocol validator.
        if (q.archivedOnly === true && q.exactSessionId === undefined && !archiveLists.has(info))
          throw new Unsupported('Archived session list')
        return
      }
      if (q?.exactSessionId === undefined) return
      const meta = info.capabilities._meta as { [META_KEY]?: { sessionExactLookup?: unknown } } | undefined
      if (meta?.[META_KEY]?.sessionExactLookup !== true) throw new Unsupported('Exact session ID lookup')
    },
  })
}
