import type { Client } from './client.js'

/** Node-only management facade. Browser clients have no runtime administration handle. */
export function createRuntimeVersionClient(client: Pick<Client, 'request'>) {
  return {
    get: () => client.request('_agnes/v1/runtime.version.get', {}),
    check: () => client.request('_agnes/v1/runtime.update.check', {}, { timeoutMs: 20_000 }),
  }
}
