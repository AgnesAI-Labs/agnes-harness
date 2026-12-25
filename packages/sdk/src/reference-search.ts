import {
  fileReferenceBrowse,
  META_KEY,
  type SessionReferenceSearchResult,
  type SessionWorkspaceListResult,
} from '@agnes/protocol'
import type { Client } from './client.js'
import type { InitializeInfo } from './client-types.js'
import { ProtocolViolation, TransportClosed, Unsupported } from './errors.js'
import { untilAborted } from './initialize-wait.js'
import type { Session } from './session.js'
import { callCancellableSessionRead } from './session-read-cancellation.js'
import { attachedWorkspaceReadBinding } from './workspace-read-scope-state.js'

export type ReferenceSearchOptions = { signal?: AbortSignal; includeFolders?: true }

/** Browse opts into strict ignore checks and skips Git status on a single directory. */
export function listSessionWorkspace(
  session: Session,
  path: string,
  browse: boolean,
  signal?: AbortSignal,
): Promise<SessionWorkspaceListResult> {
  const params = { sessionId: session.id, ...(path ? { path } : {}) }
  return callCancellableSessionRead(
    session.client,
    browse ? '_agnes/v1/session.workspace.browse' : '_agnes/v1/session.workspace.list',
    params,
    signal,
    browse ? undefined : attachedWorkspaceReadBinding(session),
  )
}

/** A transport abort also sends a scoped backend cancellation for an already-dispatched search. */
export async function searchSessionReferences(
  client: Client,
  sessionId: string,
  query: string,
  { signal, includeFolders }: ReferenceSearchOptions,
): Promise<SessionReferenceSearchResult> {
  signal?.throwIfAborted()
  const browse = includeFolders === true
  if (!browse && !signal)
    return client.call<SessionReferenceSearchResult>('_agnes/v1/session.references.search', {
      sessionId,
      query,
    })
  if (browse && !fileReferenceBrowse(query))
    throw new ProtocolViolation('Reference search with includeFolders requires a file browse query')

  const requestId = signal ? crypto.randomUUID() : undefined
  // The cancellation belongs to the handshake that admitted this request.
  let sendingConnection: InitializeInfo | undefined
  const search = () =>
    client.call<SessionReferenceSearchResult>(
      requestId ? '_agnes/v1/session.references.searchCancelable' : '_agnes/v1/session.references.search',
      {
        sessionId,
        query,
        ...(requestId ? { requestId } : {}),
        ...(browse ? { includeFolders: true } : {}),
      },
      {
        ...(signal ? { signal } : {}),
        checkCapabilities(info) {
          signal?.throwIfAborted()
          if (browse) {
            const meta = info.capabilities._meta as
              | { [META_KEY]?: { sessionReferenceFolders?: unknown } }
              | undefined
            if (meta?.[META_KEY]?.sessionReferenceFolders !== true)
              throw new Unsupported('Session reference folders')
          }
          sendingConnection = info
        },
      },
    )
  try {
    const result = await (signal ? untilAborted(search, signal) : search())
    if (browse && result.folders === undefined)
      throw new ProtocolViolation('Missing folders in negotiated reference search result')
    return result
  } catch (error) {
    if (requestId && sendingConnection && signal?.aborted && error === signal.reason)
      void client
        .call(
          '_agnes/v1/session.references.cancel',
          { sessionId, requestId },
          {
            checkCapabilities(info) {
              if (info !== sendingConnection) throw new TransportClosed({ reason: 'closed' })
            },
          },
        )
        .catch(() => undefined)
    throw error
  }
}
