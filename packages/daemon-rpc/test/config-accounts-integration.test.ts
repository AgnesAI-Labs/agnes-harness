import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getApiKeyProvider } from '@agnes/ai'
import { LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import { createConfigurationService } from '@agnes/host'
import { rpcError } from '@agnes/protocol'
import { createClient } from '@agnes/sdk'
import { createPrivateDirectorySync } from '@agnes/system-node'
import { expect, it } from 'vitest'
import { registerConfiguration } from '../src/local/methods/config.js'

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
  const ep = new LocalEndpoint({ clock: Date.now, principalId: 'local-test' })
  // Transport authentication is separately covered; establish a local connection for this RPC slice.
  ep.register('initialize', async () => {
    ep.conn.initialized = true
    ep.conn.authKind = 'local'
    ep.conn.credentialKind = 'local'
    return { protocolVersion: 1, agentCapabilities: {}, _meta: { agnes: { agnesVersion: '0.0.0' } } }
  })
  const applied: number[] = []
  registerConfiguration(ep, service, async (snapshot) => {
    applied.push(snapshot.revision)
    return snapshot
  })
  const client = createClient({ transport: { kind: 'inproc', endpoint: ep } })
  try {
    expect((await client.config.providers()).providers[0]).not.toHaveProperty('modelEditor')
    expect((await client.config.providers({ modelEditor: true })).providers[0]?.modelEditor).toBe(true)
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

it('can open settings against an older daemon that rejects provider discovery options', async () => {
  const ep = new LocalEndpoint({ clock: Date.now, principalId: 'previous' })
  ep.register('initialize', async () => {
    ep.conn.initialized = true
    return { protocolVersion: 1, agentCapabilities: {}, _meta: { agnes: { agnesVersion: '0.0.0' } } }
  })
  ep.register('_agnes/v1/config.providers', async (params) => {
    if (Object.keys(params as object).length) throw rpcError('INVALID_PARAMS')
    return { providers: [] }
  })
  const client = createClient({ transport: { kind: 'inproc', endpoint: ep } })
  try {
    expect(await client.config.providers({ modelEditor: true })).toEqual({ providers: [] })
  } finally {
    await client.close()
  }
})
