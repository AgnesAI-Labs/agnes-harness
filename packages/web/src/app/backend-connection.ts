import { createClient, localStorageJournal } from '@agnes/sdk/browser'
import { bootstrapProbe } from '../reconnect.js'
import {
  frontendBackendIdentity,
  needsRemoteFrontendReload,
  selectedRemoteOrigin,
} from '../remote-frontend.js'

// The sessionStorage getter can throw, so keep it inside each owner's storage error handling.
// Passing undefined would make the SDK fall back to cross-tab localStorage.
export const tabStorage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> = {
  getItem: (key) => window.sessionStorage.getItem(key),
  setItem: (key, value) => window.sessionStorage.setItem(key, value),
  removeItem: (key) => window.sessionStorage.removeItem(key),
}

/** One page owns one immutable backend context; switching creates a fresh context before replay. */
export function createBackendConnection(wsUrl: string | undefined) {
  const remote = selectedRemoteOrigin()
  const namespace = `agnes-web-commands:${remote ? frontendBackendIdentity() : (wsUrl ?? location.origin)}`
  return {
    wsUrl,
    client: createClient({
      sessionRestoreHistory: 'none',
      transport: {
        kind: 'ws',
        url: wsUrl ?? '',
        protocols: ['agnes-v1'],
        ...(remote ? { connectTimeoutMs: 20_000 } : {}),
      },
      // Public-owner publication explicitly delegates B's workbench authority. Authenticated remote
      // WSS is a separate transport and cannot be selected through this publication handshake.
      auth: { kind: 'local' },
      journal: localStorageJournal(tabStorage, namespace),
    }),
    probe: remote
      ? (signal: AbortSignal, manual: boolean) => needsRemoteFrontendReload(remote, signal, manual)
      : bootstrapProbe((input, init) => fetch(input, init), wsUrl ?? ''),
  }
}
