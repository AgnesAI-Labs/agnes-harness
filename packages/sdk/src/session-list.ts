import { META_KEY, type PageSessionMeta, type SessionListParams } from '@agnes/protocol'
import type { Client } from './client.js'
import { Unsupported } from './errors.js'

export function listSessions(
  client: Pick<Client, 'call'>,
  params: SessionListParams,
): Promise<PageSessionMeta> {
  return client.call<PageSessionMeta>('_agnes/v1/session.list', params, {
    checkCapabilities({ capabilities }) {
      if (
        typeof params !== 'object' ||
        params === null ||
        'sidebar' in params ||
        params.q?.exactSessionId === undefined
      )
        return
      const meta = capabilities._meta as { [META_KEY]?: { sessionExactLookup?: unknown } } | undefined
      if (meta?.[META_KEY]?.sessionExactLookup !== true) throw new Unsupported('Exact session ID lookup')
    },
  })
}
