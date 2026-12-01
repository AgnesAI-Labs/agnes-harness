import type { AppServerResult } from '@agnes/protocol'
import { validateMethod } from '@agnes/protocol'

// Cover reconnect (10s), SDK handshake (10s), the longest local RPC (30s), and delivery margin.
// The daemon still bounds its GitHub query to 15s; this is the complete browser HTTP request.
const ADMIN_REQUEST_TIMEOUT_MS = 60_000

export class VersionRequestError extends Error {
  constructor(readonly reason: string = 'unavailable') {
    super(reason)
  }
}
export function versionApi(fetcher?: typeof fetch) {
  async function call<M extends '_agnes/v1/runtime.version.get' | '_agnes/v1/runtime.update.check'>(
    method: M,
    path: string,
    signal?: AbortSignal,
  ): Promise<AppServerResult<M>> {
    const deadline = AbortSignal.timeout(ADMIN_REQUEST_TIMEOUT_MS)
    const response = await (fetcher ?? fetch)(`/admin/api/runtime/${path}`, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    })
    const value = await response.json()
    if (!response.ok)
      throw new VersionRequestError(
        typeof value?.error?.data?.reason === 'string' ? value.error.data.reason : 'unavailable',
      )
    if (!validateMethod(method, 'result', value).ok) throw new VersionRequestError('invalid-response')
    return value as AppServerResult<M>
  }
  return {
    get: (signal?: AbortSignal) => call('_agnes/v1/runtime.version.get', 'version', signal),
    check: (signal?: AbortSignal) => call('_agnes/v1/runtime.update.check', 'check', signal),
  }
}
export type VersionApi = ReturnType<typeof versionApi>
