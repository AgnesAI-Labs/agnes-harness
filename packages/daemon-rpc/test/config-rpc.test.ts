import { LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import type { ConfigurationService } from '@agnes/host'
import { expect, it, vi } from 'vitest'
import { registerConfiguration } from '../src/local/methods/config.js'

const snapshot = {
  profile: 'local-dev',
  revision: 1,
  configured: true,
  provider: { id: 'p', baseUrl: 'http://localhost', model: 'm', credentialConfigured: true },
  effect: 'new-sessions' as const,
}
function service() {
  return {
    get: vi.fn(async () => snapshot),
    providers: vi.fn(async () => ({ providers: [] })),
    test: vi.fn(async () => ({ models: [], verified: true })),
    save: vi.fn(async () => snapshot),
    account: vi.fn(async () => snapshot),
    profileInput: vi.fn(async () => ({})),
  } satisfies ConfigurationService
}
function endpoint(local: boolean, configuration?: ConfigurationService) {
  const ep = new LocalEndpoint({ clock: Date.now, principalId: 'test' })
  ep.conn.initialized = true
  ep.conn.authKind = local ? 'local' : 'jwt'
  ep.conn.credentialKind = local ? 'local' : 'jwt'
  registerConfiguration(ep, configuration)
  return ep
}
const request = (ep: LocalEndpoint, method: string, params: unknown = {}) =>
  ep.handle({ jsonrpc: '2.0', id: 1, method, params })

it('exposes removal support and retained previews only with client and host opt-in', async () => {
  const provider = { id: 'p', label: 'Provider', api: 'a', baseUrl: 'http://localhost' }
  const editor = { modelEditor: true } as const
  const options = { ...editor, explicitModelRemovals: true } as const
  const preview = { providerId: 'p', previewOnly: true }
  const recovered = { id: 'back', name: 'Recovered' }
  const retainedModels = [recovered, { id: 'gone', name: 'Missing' }]
  const result = { models: [recovered], verified: true }
  const configuration = {
    ...service(),
    ...editor,
    providers: async () => ({ providers: [{ ...provider, ...options }] }),
    test: async () => ({ ...result, retainedModels }),
  }
  const local = endpoint(true, {
    ...configuration,
    ...options,
    providers: async () => ({ providers: [provider] }),
  })
  const older = endpoint(true, configuration)
  const providers = '_agnes/v1/config.providers'
  const test = '_agnes/v1/config.test'
  const save = '_agnes/v1/config.save'
  try {
    expect(await request(local, providers)).toHaveProperty('result.providers', [provider])
    const editorRows = [{ ...provider, ...editor }]
    expect(await request(local, providers, editor)).toHaveProperty('result.providers', editorRows)
    expect(await request(older, providers, options)).toHaveProperty('result.providers', editorRows)
    expect(await request(older, providers)).toHaveProperty('result.providers', [provider])
    expect(await request(local, providers, options)).toHaveProperty('result.providers', [
      { ...provider, ...options },
    ])
    expect(await request(local, test, preview)).toHaveProperty('result', result)
    const probe = { ...preview, includeRetainedModels: true }
    expect(await request(local, test, probe)).toHaveProperty('result', { ...result, retainedModels })
    expect(await request(older, test, probe)).toHaveProperty('error.data.reason', 'CONFIG_INVALID_INPUT')
    const input = { providerId: 'p', model: 'back', modelSelection: ['back'], removedModelIds: ['gone'] }
    expect(await request(older, save, input)).toHaveProperty('error.data.reason', 'CONFIG_INVALID_INPUT')
    expect(configuration.save).not.toHaveBeenCalled()
    expect(await request(local, save, input)).toHaveProperty('result')
    expect(configuration.save).toHaveBeenCalledWith(input)
    const preserve = { ...input, removedModelIds: [], preserveModelSelection: true }
    expect(await request(local, save, preserve)).toHaveProperty('result')
    expect(configuration.save).toHaveBeenCalledWith(preserve)
  } finally {
    await Promise.all([local.close(), older.close()])
  }
})

it('gates OAuth locally, supplies connection ownership/lifetime and applies a committed snapshot', async () => {
  const oauth = vi.fn<NonNullable<ConfigurationService['oauth']>>(async () => ({
    operationId: 'op',
    state: 'saved' as const,
    snapshot,
  }))
  const local = endpoint(true, { ...service(), oauth }),
    remote = endpoint(false, { ...service(), oauth })
  try {
    expect(
      await request(remote, '_agnes/v1/config.oauth', { action: 'poll', operationId: 'op' }),
    ).toMatchObject({ error: { data: { code: 'CAPABILITY_DENIED' } } })
    expect(oauth).not.toHaveBeenCalled()
    expect(
      await request(local, '_agnes/v1/config.oauth', { action: 'commit', operationId: 'op', model: 'm' }),
    ).toMatchObject({ result: { snapshot: { effect: 'restart-required' } } })
    expect(oauth.mock.calls[0]?.[1]).toBe(local.conn)
  } finally {
    await local.close()
    await remote.close()
  }
})

it('permits shared local configuration but denies nonlocal identities and absent services', async () => {
  const s = service()
  const local = endpoint(true, s),
    remote = endpoint(false, s),
    missing = endpoint(true)
  try {
    expect(await request(local, '_agnes/v1/config.get')).toMatchObject({ result: snapshot })
    expect(await request(remote, '_agnes/v1/config.save', { providerId: 'p', model: 'm' })).toMatchObject({
      error: { message: 'CAPABILITY_DENIED' },
    })
    expect(s.save).not.toHaveBeenCalled()
    expect(await request(missing, '_agnes/v1/config.get')).toMatchObject({
      error: { message: 'CAPABILITY_DENIED' },
    })
  } finally {
    await Promise.all([local.close(), remote.close(), missing.close()])
  }
})
it('redacts provider errors and reports persisted-but-not-applied configuration honestly', async () => {
  const s = service(),
    ep = endpoint(true, s)
  s.test.mockRejectedValue(new Error('https://secret-key@example.invalid upstream secret-key'))
  try {
    const result = await request(ep, '_agnes/v1/config.test', { providerId: 'p', apiKey: 'secret-key' })
    expect(JSON.stringify(result)).not.toContain('secret-key')
    expect(result).toMatchObject({ error: { data: { reason: 'CONFIG_FAILED' } } })
    for (const [reason, field] of [
      ['CONFIG_INVALID_INPUT', 'baseUrl'],
      ['CONFIG_CREDENTIAL_REQUIRED', 'credentialRef'],
    ]) {
      s.test.mockRejectedValueOnce(Object.assign(new Error('private URL'), { code: reason, field }))
      expect(await request(ep, '_agnes/v1/config.test', { providerId: 'p' })).toMatchObject({
        error: { data: { reason, field } },
      })
    }
    s.test.mockRejectedValueOnce(
      Object.assign(new Error('private URL'), { code: 'CONFIG_INVALID_INPUT', field: 'private URL' }),
    )
    expect(JSON.stringify(await request(ep, '_agnes/v1/config.test', { providerId: 'p' }))).not.toContain(
      'private URL',
    )
  } finally {
    await ep.close()
  }
  const apply = new LocalEndpoint({ clock: Date.now, principalId: 'local' })
  apply.conn.initialized = true
  apply.conn.authKind = 'local'
  apply.conn.credentialKind = 'local'
  registerConfiguration(apply, s, async () => {
    throw new Error('reload failure')
  })
  try {
    expect(await request(apply, '_agnes/v1/config.save', { providerId: 'p', model: 'm' })).toMatchObject({
      result: { effect: 'restart-required', revision: 1 },
    })
  } finally {
    await apply.close()
  }
})

it('fails closed when child engine methods are absent', async () => {
  const ep = endpoint(true, service())
  try {
    expect(await request(ep, '_agnes/v1/config.childEngines.get')).toMatchObject({
      error: { data: { reason: 'CONFIG_FAILED' } },
    })
  } finally {
    await ep.close()
  }
})

it('applies account changes through the same authenticated configuration callback', async () => {
  const s = service(),
    ep = endpoint(true, s),
    denied = endpoint(false, s)
  const params = { accountId: 'work', action: 'disable', expectedRevision: 1 }
  expect(await request(denied, '_agnes/v1/config.account', params)).toMatchObject({
    error: { message: 'CAPABILITY_DENIED' },
  })
  expect(s.account).not.toHaveBeenCalled()
  expect(await request(ep, '_agnes/v1/config.account', params)).toMatchObject({
    result: { effect: 'restart-required' },
  })
  expect(s.account).toHaveBeenCalledWith(params)
})

it('validates auxiliary routes against the live catalog and denies nonlocal writes', async () => {
  const slots = { revision: 2, slots: { fast: { route: 'local', model: 'reviewer' } } }
  const configuration = {
    ...service(),
    modelSlots: vi.fn(async () => slots),
    saveModelSlots: vi.fn(async (input: import('@agnes/protocol').ModelSlotsSnapshot) => ({
      ...input,
      revision: 3,
    })),
  }
  const local = new LocalEndpoint({ clock: Date.now, principalId: 'local' })
  local.conn.initialized = true
  local.conn.authKind = 'local'
  local.conn.credentialKind = 'local'
  const catalog = vi.fn(async () => [{ route: 'local', id: 'reviewer' }])
  registerConfiguration(local, configuration, undefined, undefined, undefined, catalog)
  const remote = endpoint(false, configuration)
  try {
    expect(await request(local, '_agnes/v1/config.modelSlots.get')).toMatchObject({ result: slots })
    expect(catalog).not.toHaveBeenCalled()
    expect(
      await request(local, '_agnes/v1/config.modelSlots.save', {
        revision: 2,
        slots: { verifier: { route: 'other', model: 'reviewer' } },
      }),
    ).toMatchObject({ error: { data: { reason: 'CONFIG_MODEL_UNAVAILABLE' } } })
    expect(catalog).toHaveBeenCalledTimes(1)
    expect(await request(remote, '_agnes/v1/config.modelSlots.save', slots)).toMatchObject({
      error: { message: 'CAPABILITY_DENIED' },
    })
    expect(
      await request(local, '_agnes/v1/config.modelSlots.save', {
        revision: 2,
        slots: { primary: { route: 'local', model: 'reviewer' } },
      }),
    ).toHaveProperty('error')
    expect(configuration.saveModelSlots).not.toHaveBeenCalled()
    expect(await request(local, '_agnes/v1/config.modelSlots.save', slots)).toMatchObject({
      result: { revision: 3, slots: slots.slots },
    })
    expect(catalog).toHaveBeenCalledTimes(2)
    expect(
      await request(local, '_agnes/v1/config.modelSlots.save', { revision: 3, slots: {} }),
    ).toMatchObject({
      result: { slots: {} },
    })
    expect(catalog).toHaveBeenCalledTimes(2)
  } finally {
    await Promise.all([local.close(), remote.close()])
  }
})

it('accepts enabled dedicated media accounts for image/video slots while still rejecting them for chat slots', async () => {
  const configuration = {
    ...service(),
    modelSlots: vi.fn(
      async (): Promise<import('@agnes/protocol').ModelSlotsSnapshot> => ({
        revision: 4,
        slots: {},
      }),
    ),
    get: vi.fn(async () => ({
      profile: 'local-dev',
      effect: 'new-sessions' as const,
      configured: true,
      defaultAccountId: 'chat',
      provider: null,
      revision: 4,
      accounts: [
        {
          accountId: 'video-dedicated',
          label: 'Dedicated Video',
          providerId: 'agnes-media-image',
          route: 'account-video-dedicated',
          baseUrl: 'https://video.example/v1',
          authType: 'api-key' as const,
          credentialConfigured: true,
          enabled: true,
          model: 'agnes-video-2.5-flash',
          models: [
            {
              id: 'agnes-video-2.5-flash',
              name: 'agnes-video-2.5-flash',
              contextWindow: 128000,
              maxTokens: 8192,
              mediaCapabilities: ['video' as const],
              mediaWire: 'openai-videos' as const,
            },
          ],
        },
      ],
    })),
    saveModelSlots: vi.fn(async (input: import('@agnes/protocol').ModelSlotsSnapshot) => ({
      ...input,
      revision: 5,
    })),
  }
  const local = new LocalEndpoint({ clock: Date.now, principalId: 'local' })
  local.conn.initialized = true
  local.conn.authKind = 'local'
  local.conn.credentialKind = 'local'
  const catalog = vi.fn(async () => [{ route: 'account-chat', id: 'gpt-4o' }])
  registerConfiguration(local, configuration, undefined, undefined, undefined, catalog)
  try {
    expect(
      await request(local, '_agnes/v1/config.modelSlots.save', {
        revision: 4,
        slots: { video: { route: 'account-video-dedicated', model: 'agnes-video-2.5-flash' } },
      }),
    ).toMatchObject({
      result: {
        revision: 5,
        slots: { video: { route: 'account-video-dedicated', model: 'agnes-video-2.5-flash' } },
      },
    })
    expect(
      await request(local, '_agnes/v1/config.modelSlots.save', {
        revision: 5,
        slots: { fast: { route: 'account-video-dedicated', model: 'agnes-video-2.5-flash' } },
      }),
    ).toMatchObject({ error: { data: { reason: 'CONFIG_MODEL_UNAVAILABLE' } } })

    configuration.modelSlots = vi.fn(async () => ({
      revision: 5,
      slots: { image: { route: 'account-disabled-image', model: 'dead-img' } },
    }))
    expect(
      await request(local, '_agnes/v1/config.modelSlots.save', {
        revision: 5,
        slots: {
          fast: { route: 'account-chat', model: 'gpt-4o' },
          image: { route: 'account-disabled-image', model: 'dead-img' },
        },
      }),
    ).toMatchObject({
      result: {
        slots: { fast: { route: 'account-chat', model: 'gpt-4o' } },
      },
    })
  } finally {
    await local.close()
  }
})

it('projects only allowlisted credential metadata and never arbitrary codes or paths', async () => {
  const configuration = service()
  configuration.get.mockRejectedValueOnce(
    Object.assign(new Error('private body'), {
      code: 'CONFIG_CREDENTIAL_PERMISSIONS',
      credential: {
        part: 'secrets',
        check: 'mode',
        mode: '0644',
        expectedMode: '0600',
        path: '/private/fixture',
        body: 'synthetic-private',
      },
    }),
  )
  const ep = endpoint(true, configuration)
  const response = await request(ep, '_agnes/v1/config.get')
  expect(response).toMatchObject({
    error: {
      data: {
        reason: 'CONFIG_CREDENTIAL_PERMISSIONS',
        part: 'secrets',
        check: 'mode',
        mode: '0644',
        expectedMode: '0600',
      },
    },
  })
  expect(JSON.stringify(response)).not.toContain('/private/fixture')
  expect(JSON.stringify(response)).not.toContain('synthetic-private')
  configuration.get.mockRejectedValueOnce({
    code: 'CONFIG_CREDENTIAL_PERMISSIONS',
    credential: { part: { toString: () => 'secrets', value: 'synthetic-private' }, check: 'mode' },
  })
  const malformed = await request(ep, '_agnes/v1/config.get')
  expect(malformed).toMatchObject({ error: { data: { reason: 'CONFIG_CREDENTIAL_PERMISSIONS' } } })
  expect(JSON.stringify(malformed)).not.toContain('synthetic-private')
  expect(JSON.stringify(malformed)).not.toContain('"part"')
  configuration.get.mockRejectedValueOnce({
    code: 'CONFIG_CREDENTIAL_PERMISSIONS',
    credential: { part: 'locks', check: 'mode', mode: '0644', expectedMode: 'unreviewed-private' },
  })
  const lockFailure = await request(ep, '_agnes/v1/config.get')
  expect(lockFailure).toMatchObject({ error: { data: { part: 'locks', check: 'mode', mode: '0644' } } })
  expect(JSON.stringify(lockFailure)).not.toContain('expectedMode')
  expect(JSON.stringify(lockFailure)).not.toContain('unreviewed-private')
  configuration.get.mockRejectedValueOnce({
    code: 'CONFIG_UNREVIEWED',
    credential: { part: 'private', check: 'private', mode: 'secret' },
  })
  expect(await request(ep, '_agnes/v1/config.get')).toMatchObject({
    error: { data: { reason: 'CONFIG_FAILED' } },
  })
  await ep.close()
})
