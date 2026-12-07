import { AsyncLocalStorage } from 'node:async_hooks'
import { rpcError } from '@agnes/protocol'

const calls = new AsyncLocalStorage<{ connection: object; method: string }>()
const scopes = new WeakMap<object, object>()
const leases = new WeakMap<object, Map<string, object>>()
const allowed = new Set([
  '_agnes/v1/session.resumePermission',
  '_agnes/v1/session.promptWithPermission',
  '_agnes/v1/session.attach',
  '_agnes/v1/session.detach',
  '_agnes/v1/session.setModel',
  '_agnes/v1/session.setToolFilter',
  'session/cancel',
])
export const withRpcCaller = <T>(connection: object, method: string, work: () => T) =>
  calls.run({ connection, method }, work)
export function bindPermissionScope(connection: object, scope: object) {
  scopes.set(connection, scope)
}

/** An internal job or a second connection cannot join the binding through a registry lookup. */
export function canAccessPermissionTurn(key: string, scope?: object) {
  const caller = calls.getStore()
  const authority = scope ?? (caller && scopes.get(caller.connection))
  const owner = authority && leases.get(authority)?.get(key)
  return !owner || (owner === caller?.connection && allowed.has(caller.method))
}
export function checkPermissionTurn(key: string, scope?: object) {
  if (!canAccessPermissionTurn(key, scope)) throw rpcError('CAPABILITY_DENIED')
}

export function hasPermissionTurn(key: string, scope: object): boolean {
  return leases.get(scope)?.has(key) === true
}

export function reservePermissionTurn(key: string, connection: object) {
  const scope = scopes.get(connection)
  if (!scope) throw rpcError('CAPABILITY_DENIED')
  const active = leases.get(scope) ?? new Map<string, object>()
  if (active.has(key)) throw rpcError('CAPABILITY_DENIED')
  leases.set(scope, active)
  active.set(key, connection)
  return () => {
    if (active.get(key) === connection) active.delete(key)
  }
}
