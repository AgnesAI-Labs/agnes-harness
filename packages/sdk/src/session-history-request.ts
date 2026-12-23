import { META_KEY } from '@agnes/protocol'
import type { Client } from './client.js'
import type { SessionLoadOptions } from './client-types.js'
import { untilAborted } from './initialize-wait.js'
import { loadHistory } from './load-history.js'
import type { RpcConnection } from './rpc.js'
import { openSessionMeta } from './session-new.js'

export async function loadSessionHistory(
  client: Pick<Client, 'initialize' | 'timeouts' | 'call' | 'notify'>,
  conn: RpcConnection,
  id: string,
  cwd: string,
  onProgress?: (progress: import('@agnes/protocol').SessionLoadingParams) => void,
  admissionOnly = false,
  signal?: AbortSignal,
  environment?: SessionLoadOptions['environment'],
  exportWorkspacePaths = false,
): Promise<unknown> {
  const info = signal ? await untilAborted(() => client.initialize(), signal) : await client.initialize()
  signal?.throwIfAborted()
  const capabilities = info.capabilities._meta as
    | Record<string, { sessionOpen?: boolean; sessionLoadPreparation?: boolean }>
    | undefined
  const meta = capabilities?.[META_KEY]
  const open = admissionOnly && meta?.sessionOpen === true
  const requestId = open ? crypto.randomUUID() : undefined
  return loadHistory({
    ...(signal ? { signal } : {}),
    ...(meta?.sessionLoadPreparation === true ? { preparationMs: client.timeouts.loadPreparation } : {}),
    sessionId: id,
    idleMs: client.timeouts.loadIdle,
    hardMs: client.timeouts.loadHard,
    subscribe: (fn) => conn.onNotification(fn),
    request: async (signal) => {
      try {
        return await client.call(
          open ? '_agnes/v1/session.open' : 'session/load',
          open
            ? { sessionId: id, cwd, requestId, ...openSessionMeta(environment) }
            : {
                sessionId: id,
                cwd,
                mcpServers: [],
                ...openSessionMeta(environment),
                ...(exportWorkspacePaths ? { _meta: { [META_KEY]: { exportWorkspacePaths: true } } } : {}),
              },
          { timeoutMs: null, signal },
        )
      } catch (error) {
        if (signal.aborted && (!admissionOnly || requestId))
          await client
            .notify('_agnes/v1/session.loadingCancel', {
              sessionId: id,
              ...(requestId ? { requestId } : {}),
            })
            .catch(() => undefined)
        throw error
      }
    },
    ...(onProgress ? { onProgress } : {}),
  })
}

export function loadRequestedSession(
  client: Client,
  conn: RpcConnection,
  id: string,
  options: SessionLoadOptions,
): Promise<unknown> {
  return loadSessionHistory(
    client,
    conn,
    id,
    options.cwd ?? '',
    options.onProgress,
    options.history === 'none',
    options.signal,
    options.environment,
  )
}
