import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getApiKeyProvider } from '@agnes/ai'
import { createAdminSurface } from '@agnes/daemon-admin/packages/admin-surface'
import { LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import { createConfigurationService } from '@agnes/host'
import { rpcError } from '@agnes/protocol'
import { createClient } from '@agnes/sdk'
import { createPrivateDirectorySync } from '@agnes/system-node'
import { expect, it } from 'vitest'
import { registerConfiguration } from '../src/local/methods/config.js'

function localConfigurationEndpoint() {
  const ep = new LocalEndpoint({ clock: Date.now, principalId: 'local-test' })
  // Transport authentication is separately covered; establish a local connection for this RPC slice.
  ep.register('initialize', async () => {
    ep.conn.initialized = true
    ep.conn.authKind = 'local'
    ep.conn.credentialKind = 'local'
    return { protocolVersion: 1, agentCapabilities: {}, _meta: { agnes: { agnesVersion: '0.0.0' } } }
  })
  return ep
}

it('persists multiple accounts through the real SDK, config RPC and Host with a local model endpoint', async () => {
  const entry = getApiKeyProvider('openai')
  if (!entry) throw new Error('provider missing')
  const model = (await entry.createAdapter()).models(entry.route)[0]?.id
  if (!model) throw new Error('model missing')
  const seen: Array<string | undefined> = []
  const server = createServer((req, res) => {
    seen.push(req.headers.authorization)
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ data: [{ id: model }] }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('no port')
  const fixtureRoot = await mkdtemp(join(tmpdir(), 'agnes-multi-rpc-'))
  const home = join(fixtureRoot, 'home')
  createPrivateDirectorySync(home)
  const service = createConfigurationService({ home, profile: 'local-dev' })
  const ep = localConfigurationEndpoint()
  const applied: number[] = []
  registerConfiguration(ep, service, async (snapshot) => {
    applied.push(snapshot.revision)
    return snapshot
  })
  const client = createClient({ transport: { kind: 'inproc', endpoint: ep } })
  try {
    expect((await client.config.providers()).providers[0]).not.toHaveProperty('modelEditor')
    const editor = (await client.config.providers({ modelEditor: true })).providers[0]
    expect(editor?.modelEditor).toBe(true)
    expect(editor).not.toHaveProperty('explicitModelRemovals')
    const options = { modelEditor: true, explicitModelRemovals: true } as const
    expect((await client.config.providers(options)).providers[0]).toMatchObject(options)
    const baseUrl = `http://127.0.0.1:${address.port}/v1`
    await client.config.save({
      accountId: 'work',
      providerId: 'openai',
      baseUrl,
      apiKey: 'work-key',
      model,
      expectedRevision: 0,
    })
    const saved = await client.config.save({
      accountId: 'personal',
      providerId: 'openai',
      baseUrl,
      apiKey: 'personal-key',
      model,
      expectedRevision: 1,
    })
    expect(saved.accounts?.map((row) => row.accountId)).toEqual(['work', 'personal'])
    expect(seen).toEqual(['Bearer work-key', 'Bearer personal-key'])
    expect(JSON.stringify(await client.config.get())).not.toMatch(/work-key|personal-key|secret:\/\//)
    const result = await client.config.account({
      accountId: 'personal',
      action: 'default',
      expectedRevision: 2,
    })
    expect(result.provider?.route).toBe('account-personal')
    const probe = { accountId: 'work', providerId: 'openai' }
    const preview = await client.config.test({ ...probe, previewOnly: true })
    expect(preview.models.map((m) => m.id)).toEqual([model])
    expect(preview).not.toHaveProperty('retainedModels')
    const discover = { ...probe, previewOnly: true, includeRetainedModels: true } as const
    expect((await client.config.test({ ...discover, apiKey: 'work-key' })).retainedModels).toEqual([])
    expect(await client.config.test({ ...discover, apiKey: 'other-key' })).not.toHaveProperty(
      'retainedModels',
    )
    expect(applied).toEqual([1, 2, 3])
    const patch = {
      id: model,
      name: 'Work chat',
      thinkingEfforts: { high: 'deep' },
      defaultSettings: { thinking: 'high' as const },
    }
    const edited = await client.config.save({
      ...probe,
      expectedRevision: 3,
      model,
      modelSelection: [model],
      models: [patch],
    })
    expect(edited.accounts?.find((row) => row.accountId === 'work')?.models).toMatchObject([patch])
    expect(applied).toEqual([1, 2, 3, 4])
    const reload = createConfigurationService({ home, profile: 'local-dev' })
    expect(await reload.get()).toEqual(edited)
    expect((await reload.profileInput()).provider?.routes?.map((route) => route.route)).toEqual([
      'account-personal',
      'account-work',
    ])
  } finally {
    await client.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

it('preserves model slot errors and retries a saved revision through HTTP and the SDK', async () => {
  const home = await mkdtemp(join(tmpdir(), 'agnes-slot-http-'))
  const service = createConfigurationService({ home, profile: 'local-dev' })
  const endpoint = localConfigurationEndpoint()
  let pending = true
  registerConfiguration(endpoint, service, async (snapshot) => ({
    ...snapshot,
    effect: pending ? 'restart-required' : 'new-sessions',
  }))
  const client = createClient({ transport: { kind: 'inproc', endpoint } })
  const server = createServer()
  let admin: ReturnType<typeof createAdminSurface> | undefined
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('no port')
    const origin = `http://127.0.0.1:${address.port}`
    admin = createAdminSurface({
      origin,
      profile: 'local-dev',
      clientId: 'admin-web',
      invoke: async () => ({ packages: [] }),
      modelSlots: client.config.modelSlots,
    })
    server.on('request', admin.handle)
    const context = await fetch(`${origin}/admin/plugins/api/context`)
    expect(await context.json()).toMatchObject({ readOnly: false })
    const url = `${origin}/admin/api/model-slots`
    const save = (input: unknown) =>
      fetch(url, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      })
    const input = { revision: 0, slots: { image: null } }
    const failed = await save(input)
    expect(failed.status).toBe(503)
    expect(await failed.json()).toMatchObject({ error: { data: { code: 'CONFIG_APPLY_PENDING' } } })
    const saved = await (await fetch(url)).json()
    expect(saved).toMatchObject({ revision: 1, slots: input.slots, canSave: true })
    const conflict = await save(input)
    expect(conflict.status).toBe(409)
    expect(await conflict.json()).toMatchObject({ error: { data: { code: 'CONFIG_REVISION_CONFLICT' } } })
    const invalid = await save({
      revision: saved.revision,
      slots: { fast: { route: 'gw', model: 'absent' } },
    })
    expect(invalid.status).toBe(400)
    expect(await invalid.json()).toMatchObject({ error: { data: { code: 'CONFIG_INVALID_INPUT' } } })
    pending = false
    const retried = await save({ revision: saved.revision, slots: saved.slots })
    expect(retried.status).toBe(200)
    expect(await retried.json()).toMatchObject({ revision: 2, slots: input.slots })
  } finally {
    admin?.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await client.close()
    await rm(home, { recursive: true, force: true })
  }
})

it.each(['editor', 'legacy', 'denied'])('negotiates provider discovery (%s)', async (mode) => {
  const ep = new LocalEndpoint({ clock: Date.now, principalId: 'previous' })
  ep.register('initialize', async () => {
    ep.conn.initialized = true
    return { protocolVersion: 1, agentCapabilities: {}, _meta: { agnes: { agnesVersion: '0.0.0' } } }
  })
  const requests: unknown[] = []
  const editor = { modelEditor: true } as const
  const options = { ...editor, explicitModelRemovals: true } as const
  const provider = { id: 'p', label: 'Provider', api: 'a', baseUrl: 'http://localhost', ...editor }
  ep.register('_agnes/v1/config.providers', async (params) => {
    requests.push(params)
    if (mode === 'denied') throw rpcError('CAPABILITY_DENIED')
    if ('explicitModelRemovals' in (params as object)) throw rpcError('INVALID_PARAMS')
    if ('modelEditor' in (params as object)) {
      if (mode === 'legacy') throw rpcError('INVALID_PARAMS')
      return { providers: [provider] }
    }
    return { providers: [] }
  })
  const client = createClient({ transport: { kind: 'inproc', endpoint: ep } })
  try {
    if (mode === 'denied') {
      await expect(client.config.providers(options)).rejects.toThrow('CAPABILITY_DENIED')
      expect(requests).toEqual([options])
    } else if (mode === 'editor') {
      expect(await client.config.providers(options)).toEqual({ providers: [provider] })
      expect(requests).toEqual([options, editor])
    } else {
      expect(await client.config.providers(options)).toEqual({ providers: [] })
      expect(requests).toEqual([options, editor, {}])
      expect(await client.config.providers(editor)).toEqual({ providers: [] })
    }
  } finally {
    await client.close()
  }
})
