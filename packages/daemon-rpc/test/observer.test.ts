import { denyPackageAdminAuthority, localPackageAdminAuthority } from '@agnes/daemon-admin/packages/index'
import { LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import { rpcError } from '@agnes/protocol'
import { expect, it } from 'vitest'
import { type ObserverOwnerAdminPort, registerObserver } from '../src/local/methods/observer.js'

it('keeps all six owner methods unavailable until fitted and guards owner, session, readOnly and closed parameters', async () => {
  const endpoint = new LocalEndpoint({ clock: Date.now, principalId: 'synthetic-owner' })
  Object.assign(endpoint.conn, { initialized: true, authKind: 'local', credentialKind: 'local' })
  let authority = localPackageAdminAuthority(),
    readOnly = false
  const values = {
    get: {},
    configure: {
      expectedPolicyNamespaceId: 'a'.repeat(64),
      expectedPolicyRevision: 1,
      channel: 'usage',
      enabled: false,
    },
    activate: {
      expectedPolicyNamespaceId: 'a'.repeat(64),
      expectedPolicyRevision: 1,
      channel: 'usage',
      sessionId: 'owned',
      destinationId: 'approved',
    },
    revoke: {
      expectedPolicyNamespaceId: 'a'.repeat(64),
      expectedPolicyRevision: 1,
      channel: 'usage',
      sessionId: 'owned',
      destinationId: 'approved',
    },
    enrollContinuation: {
      expectedPolicyNamespaceId: 'a'.repeat(64),
      expectedPolicyRevision: 1,
      sessionId: 'owned',
      reason: 'restore',
    },
    enrollPolicy: {
      mode: 'firstSetup',
      precondition: {
        ownerInstanceId: 'a'.repeat(64),
        bindingId: 'b'.repeat(64),
        observedPolicyNamespaceId: null,
        setupToken: 'c'.repeat(64),
      },
    },
  }
  const deps: Parameters<typeof registerObserver>[1] = {
    authority: (c) => authority(c),
    readOnly: async () => readOnly,
    requireSessionOwner: (_method, sessionId) => {
      if (sessionId !== 'owned') throw rpcError('CAPABILITY_DENIED')
    },
  }
  registerObserver(endpoint, deps)
  let id = 1
  const call = async (operation: string, params: unknown) =>
    await endpoint.handle({
      jsonrpc: '2.0',
      id: id++,
      method: `_agnes/v1/admin.observer.${operation}`,
      params,
    })
  try {
    for (const [operation, value] of Object.entries(values)) {
      expect(await call(operation, value)).toHaveProperty('error.data.reason', 'observerPolicyUnavailable')
      expect(await call(operation, { ...value, arbitrary: true })).toHaveProperty('error.code', -32602)
    }
    authority = denyPackageAdminAuthority
    expect(await call('get', {})).toHaveProperty('error.data.code', 'CAPABILITY_DENIED')
    authority = localPackageAdminAuthority()
    expect(await call('get', { sessionId: 'foreign' })).toHaveProperty('error.data.code', 'CAPABILITY_DENIED')
    readOnly = true
    expect(await call('configure', values.configure)).toHaveProperty('error.data.reason', 'E_ADMIN_READ_ONLY')
    readOnly = false
    const unavailable = async (): Promise<never> => {
      throw Error('observerRevisionChanged')
    }
    deps.observer = Object.fromEntries(
      Object.keys(values).map((name) => [name, unavailable]),
    ) as unknown as ObserverOwnerAdminPort
    expect(await call('configure', values.configure)).toHaveProperty(
      'error.data.reason',
      'observerRevisionChanged',
    )
  } finally {
    await endpoint.close()
  }
})
