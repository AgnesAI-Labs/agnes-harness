import { once } from 'node:events'
import * as fsPromises from 'node:fs/promises'
import { access, chmod, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getApiKeyProvider, PiAdapter } from '@agnes/ai'
import { fakeRequest } from '@agnes/ai/testkit'
import { mergeRoutes } from '@agnes/host-common/profile/resolve'
import type { RequestBody } from '@agnes/protocol'
import * as systemNode from '@agnes/system-node'
import { createPrivateDirectorySync } from '@agnes/system-node'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createCredentialStore } from '../src/adapters/credential-store.js'
import { createConfigurationService } from '../src/configuration.js'
import { probePayloadRoute } from '../src/configuration-payload-only.js'

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, mkdir: vi.fn(fs.mkdir) }
})

const homes: string[] = []
const servers: ReturnType<typeof createServer>[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(
    servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  )
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })))
})

async function fixture(
  model: string | (string | Record<string, unknown>)[],
  status = 200,
  /** What `?detail=true` lists, for a gateway that publishes more there; otherwise that address is refused. */
  detail?: (string | Record<string, unknown>)[],
): Promise<{ baseUrl: string; requests: IncomingMessage[] }> {
  const requests: IncomingMessage[] = []
  const server = createServer((request, response) => {
    requests.push(request)
    const rows = request.url === '/v1/models?detail=true' && detail !== undefined ? detail : model
    if (request.url !== '/v1/models' && rows === model) {
      response.writeHead(404)
      response.end()
      return
    }
    response.writeHead(status, { 'content-type': 'application/json' })
    response.end(
      JSON.stringify({
        object: 'list',
        data: [rows].flat().map((row) => (typeof row === 'string' ? { id: row } : row)),
      }),
    )
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('fixture did not bind')
  return { baseUrl: `http://127.0.0.1:${address.port}/v1`, requests }
}

async function home(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), 'agnes-config-'))
  homes.push(value)
  const root = join(value, 'home')
  createPrivateDirectorySync(root)
  return root
}

it('tests a real provider catalogue, saves an atomic non-secret record, and exposes the Host overlay', async () => {
  const entry = getApiKeyProvider('openai')
  if (!entry) throw new Error('openai registry entry missing')
  const adapter = await entry.createAdapter()
  const model = adapter.models(entry.route)[0]?.id
  if (!model) throw new Error('openai catalogue is empty')
  const server = await fixture(model)
  const root = await home()
  if (process.getuid) await chmod(root, 0o755) // Fresh custom home under the normal POSIX umask.
  const service = createConfigurationService({ home: root, profile: 'local-dev' })
  expect(await service.profileInput()).toEqual({})

  const result = await service.test({
    providerId: 'openai',
    baseUrl: server.baseUrl,
    apiKey: 'sk-test-value',
  })
  expect(result).toMatchObject({
    models: [
      {
        id: model,
        name: expect.any(String),
        contextWindow: expect.any(Number),
        reasoning: expect.any(Boolean),
      },
    ],
    verified: true,
  })
  const capacity = result.models[0]?.contextWindow
  if (!capacity) throw new Error('model capacity missing')
  const defaultSettings = { contextWindow: Math.floor(capacity / 2) }
  // The catalogue's first model changes between pi releases; pick a level it does not offer.
  const tested = result.models[0]
  const unsupportedThinking = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'].find(
    (level) =>
      tested?.reasoning !== true ||
      (tested.thinkingLevelMap !== undefined && !Object.hasOwn(tested.thinkingLevelMap, level)),
  )
  if (!unsupportedThinking) throw new Error('the first openai model offers every thinking level')
  expect(requestsHeaders(server.requests)[0]?.authorization).toBe('Bearer sk-test-value')

  const saved = await service.save({
    providerId: 'openai',
    baseUrl: server.baseUrl,
    apiKey: 'sk-test-value',
    model,
    expectedRevision: 0,
    defaultSettings,
    networkTimeouts: { requestMs: 90000, connectMs: 4000, streamIdleMs: 15000 },
  })
  if (process.getuid) expect((await lstat(root)).mode & 0o7777).toBe(0o700)
  expect(saved).toMatchObject({ profile: 'local-dev', revision: 1, configured: true, effect: 'new-sessions' })
  expect(await service.get()).toEqual(saved)
  expect(saved.accounts?.[0]?.models[0]?.defaultSettings).toEqual(defaultSettings)
  expect(saved.accounts?.[0]?.networkTimeouts).toEqual({
    requestMs: 90000,
    connectMs: 4000,
    streamIdleMs: 15000,
  })

  const overlay = await service.profileInput()
  expect(overlay.provider?.catalog).toEqual({ include: [] })
  expect(overlay.adapters?.secrets).toEqual({ kind: 'file', path: join(root, 'secrets') })
  expect(overlay.provider?.routes?.[0]).toMatchObject({
    route: 'openai',
    baseUrl: server.baseUrl,
  })
  expect(overlay.provider?.routes?.[0]?.models?.[0]?.defaultSettings).toEqual(defaultSettings)
  const ref = overlay.provider?.routes?.[0]?.credentialRef
  expect(ref).toMatch(/^secret:\/\/openai\/account-[0-9a-f]{24}-r1$/)
  expect(JSON.stringify(overlay)).not.toContain('sk-test-value')
  const persisted = await readFile(join(root, 'profiles', 'local-dev', 'configuration.json'), 'utf8')
  expect(persisted).not.toContain('sk-test-value')
  if (!ref) throw new Error('profile overlay omitted credential ref')
  await expect(createCredentialStore({ root }).read(ref)).resolves.toMatchObject({
    kind: 'api-key',
    provider: 'openai',
    value: 'sk-test-value',
  })

  const other = createConfigurationService({ home: root, profile: 'local-dev' })
  for (const networkTimeouts of [
    { connectMs: 0 },
    { requestMs: 1.5 },
    { streamIdleMs: 3600001 },
    { unknown: 1 },
    null,
  ])
    await expect(
      service.save({ providerId: 'openai', model, networkTimeouts: networkTimeouts as never }),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID_INPUT' })
  const second = await service.save({ providerId: 'openai', model, expectedRevision: 1 })
  expect(second.accounts?.[0]?.networkTimeouts).toEqual(saved.accounts?.[0]?.networkTimeouts)
  expect(JSON.stringify(await service.profileInput())).toContain('networkTimeouts')
  expect(second.revision).toBe(2)
  expect(second.accounts?.[0]?.models[0]?.defaultSettings).toEqual(defaultSettings)
  await expect(other.get()).resolves.toMatchObject({ revision: 2, configured: true })
  const secondRef = (await service.profileInput()).provider?.routes?.[0]?.credentialRef
  expect(secondRef).toMatch(/^secret:\/\/openai\/account-[0-9a-f]{24}-r2$/)
  expect(secondRef).not.toBe(ref)
  await expect(createCredentialStore({ root }).read(ref)).resolves.toMatchObject({ value: 'sk-test-value' })
  for (const invalid of [
    { contextWindow: capacity + 1 },
    { contextWindow: 1.5 },
    { contextWindow: 100 },
    { thinking: 'unknown' },
    { thinking: unsupportedThinking },
  ]) {
    await expect(
      service.save({ providerId: 'openai', model, defaultSettings: invalid as never }),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID_INPUT' })
    expect((await service.get()).revision).toBe(2)
  }
  const reset = await service.save({ providerId: 'openai', model, defaultSettings: {}, expectedRevision: 2 })
  expect(reset.accounts?.[0]?.models[0]?.defaultSettings).toEqual({})
  const beforeSelection = await service.get()
  const selection = { providers: { loop: { provider: 'workflow', version: '1.0.0' } } }
  const selected = await service.saveSessionDefaults({
    revision: beforeSelection.revision,
    defaults: selection,
  })
  await service.save({ providerId: 'openai', model, expectedRevision: selected.revision })
  expect((await service.sessionDefaults()).defaults).toEqual(selection)
})

it.each([false, true])(
  'discovers and reloads DeepSeek Flash with endpoint-advertised image input=%s',
  async (vision) => {
    const server = await fixture([
      { id: 'deepseek-flash', ...(vision ? { input_modalities: ['text', 'image'] } : {}) },
    ])
    const root = await home()
    const service = createConfigurationService({ home: root, profile: 'local-dev' })
    const input = { providerId: 'deepseek', baseUrl: server.baseUrl, apiKey: 'sk-test-value' }
    expect(await service.test(input)).toMatchObject({
      models: [{ id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash' }],
      verified: true,
    })
    const defaultSettings = { thinking: 'low' as const, contextWindow: 64000 }
    await service.save({ ...input, model: 'deepseek-flash', defaultSettings, expectedRevision: 0 })
    const reloaded = createConfigurationService({ home: root, profile: 'local-dev' })
    expect((await reloaded.profileInput()).provider?.routes?.[0]?.models).toEqual([
      expect.objectContaining({
        id: 'deepseek-flash',
        input: vision ? ['text', 'image'] : ['text'],
        defaultSettings,
      }),
    ])
  },
)

it('tests Kimi Coding Plan through its OpenAI-compatible catalogue and fails closed on unknown models', async () => {
  const entry = getApiKeyProvider('kimi-coding')
  if (!entry) throw new Error('kimi-coding registry entry missing')
  const model = (await entry.createAdapter()).models(entry.route).find(({ id }) => id === 'kimi-for-coding')
  if (!model) throw new Error('kimi-coding catalogue is missing kimi-for-coding')
  const requests: Request[] = []
  let offeredModel = model.id
  const request: typeof fetch = async (input, init) => {
    requests.push(new Request(input, init))
    return new Response(JSON.stringify({ data: [{ id: offeredModel }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  const service = createConfigurationService({ home: await home(), profile: 'local-dev', request })

  await expect(service.providers()).resolves.toEqual(
    expect.objectContaining({
      providers: expect.arrayContaining([
        expect.objectContaining({
          id: 'kimi-coding',
          label: 'Kimi Coding Plan',
          api: 'openai-completions',
          baseUrl: 'https://api.kimi.com/coding/v1',
          authMethods: ['api-key', 'oauth'],
          loginMethods: ['device_code'],
        }),
      ]),
    }),
  )

  await expect(service.test({ providerId: 'kimi-coding', apiKey: 'kimi-test-value' })).resolves.toMatchObject(
    {
      models: [{ id: model.id, name: model.name }],
      verified: true,
    },
  )
  expect(requests[0]?.url).toBe('https://api.kimi.com/coding/v1/models?detail=true')
  expect(requests[0]?.headers.get('authorization')).toBe('Bearer kimi-test-value')
  expect(requests[0]?.headers.get('x-api-key')).toBeNull()
  expect(requests[0]?.headers.get('anthropic-version')).toBeNull()

  offeredModel = 'unreviewed-kimi-model'
  await expect(service.test({ providerId: 'kimi-coding', apiKey: 'kimi-test-value' })).resolves.toMatchObject(
    { models: expect.any(Array), verified: false },
  )
})

it('reads a saved Kimi Coding row at the pre-1.3 default address as the current default, leaving custom addresses alone', async () => {
  const entry = getApiKeyProvider('kimi-coding')
  if (!entry) throw new Error('kimi-coding registry entry missing')
  const model = 'kimi-for-coding'
  const request: typeof fetch = async () =>
    new Response(JSON.stringify({ data: [{ id: model }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  const root = await home()
  const service = createConfigurationService({ home: root, profile: 'local-dev', request })
  await service.save({ providerId: 'kimi-coding', apiKey: 'kimi-test-value', model })
  const configPath = await savedModelPath(root)
  const rewrite = async (baseUrl: string) => {
    const stored = JSON.parse(await readFile(configPath, 'utf8')) as { accounts: Array<{ baseUrl: string }> }
    for (const row of stored.accounts) row.baseUrl = baseUrl
    await writeFile(configPath, JSON.stringify(stored))
    return createConfigurationService({ home: root, profile: 'local-dev', request })
  }

  for (const legacy of ['https://api.kimi.com/coding', 'https://api.kimi.com/coding/']) {
    const reloaded = await rewrite(legacy)
    expect((await reloaded.get()).provider?.baseUrl).toBe('https://api.kimi.com/coding/v1')
    expect((await reloaded.profileInput()).provider?.routes?.[0]).toMatchObject({
      api: 'openai-completions',
      baseUrl: 'https://api.kimi.com/coding/v1',
    })
  }

  const custom = 'https://kimi-gateway.example.test/coding/v1'
  expect((await (await rewrite(custom)).get()).provider?.baseUrl).toBe(custom)
})

it('retains saved Qwen credential destinations and keeps surviving model selections usable', async () => {
  const current = 'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1'
  const legacy = 'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1'
  const model = 'qwen3.8-max'
  const requests: Request[] = []
  const request: typeof fetch = async (input, init) => {
    requests.push(new Request(input, init))
    return new Response(JSON.stringify({ data: [{ id: model }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  const root = await home()
  const service = createConfigurationService({ home: root, profile: 'local-dev', request })
  const created = await service.save({ providerId: 'qwen', apiKey: 'qwen-test-value', model })
  expect(created.provider?.baseUrl).toBe(current)
  const configPath = await savedModelPath(root)
  const stored = JSON.parse(await readFile(configPath, 'utf8')) as {
    accounts: [{ baseUrl: string; model: string; models: { id: string; name: string }[] }]
  }
  const row = stored.accounts[0]
  const retired = ['deepseek-v3.2', 'deepseek-v4-flash'] as const
  row.models.push(...retired.map((id) => ({ id, name: id })))
  const reload = async () => {
    await writeFile(configPath, JSON.stringify(stored))
    return createConfigurationService({ home: root, profile: 'local-dev', request })
  }

  const sameHostCustom = `${legacy}/custom`
  const custom = 'https://qwen-gateway.example.test/compatible-mode/v1'
  for (const saved of [legacy, sameHostCustom, custom]) {
    row.baseUrl = saved
    const reloaded = await reload()
    expect((await reloaded.get()).provider?.baseUrl).toBe(saved)
    expect((await reloaded.profileInput()).provider?.routes?.[0]).toMatchObject({
      route: 'qwen',
      api: 'openai-completions',
      baseUrl: saved,
      models: [{ id: model, baseUrl: saved }],
    })
    await expect(reloaded.test({ providerId: 'qwen' })).resolves.toMatchObject({ verified: true })
    expect(requests.at(-1)?.url).toBe(`${saved}/models?detail=true`)
    expect(requests.at(-1)?.headers.get('authorization')).toBe('Bearer qwen-test-value')
  }

  row.baseUrl = legacy
  const previous = await reload()
  const move = { providerId: 'qwen', baseUrl: current }
  const requestsBeforeMove = requests.length
  await expect(previous.test(move)).rejects.toMatchObject({ code: 'CONFIG_CREDENTIAL_REQUIRED' })
  await expect(previous.save({ ...move, model })).rejects.toMatchObject({
    code: 'CONFIG_CREDENTIAL_REQUIRED',
  })
  expect(requests).toHaveLength(requestsBeforeMove)
  await expect(previous.test({ ...move, apiKey: 'qwen-new-value' })).resolves.toMatchObject({
    verified: true,
  })
  expect(requests.at(-1)?.url).toBe(`${current}/models?detail=true`)
  expect(requests.at(-1)?.headers.get('authorization')).toBe('Bearer qwen-new-value')
  expect((await previous.get()).provider?.baseUrl).toBe(legacy)

  for (const id of retired) {
    row.model = id
    const inactive = await reload()
    expect((await inactive.profileInput()).provider?.routes).toEqual([])
    expect((await inactive.get()).defaultAccountId).toBeNull()
  }
})

it('keeps the retired Qwen preview in Settings but out of runtime accounts and credential access', async () => {
  const retired = 'qwen4-max-preview'
  const current = 'qwen4-max'
  const probe = await fixture([current, 'qwen3.8-max'])
  const root = await home()
  const service = createConfigurationService({ home: root, profile: 'local-dev' })
  await service.save({
    providerId: 'qwen',
    baseUrl: probe.baseUrl,
    apiKey: 'qwen-test-value',
    model: current,
  })
  const linkedRoute = 'account-linked-media'
  const original = await service.save({
    providerId: 'agnes-media-image',
    accountId: 'linked-media',
    baseUrl: probe.baseUrl,
    credentialRef: 'account://legacy-qwen',
    model: 'gpt-image-2',
    models: [{ id: 'gpt-image-2', name: 'GPT Image 2', contextWindow: 128_000, maxTokens: 8192 }],
  })
  const configPath = await savedModelPath(root)
  const stored = JSON.parse(await readFile(configPath, 'utf8')) as {
    accounts: [{ model: string; models: { id: string; name: string; mediaCapabilities?: string[] }[] }]
  }
  stored.accounts[0].models = [
    { id: current, name: 'Qwen 4 Max' },
    { id: retired, name: 'Qwen 4 Max Preview', mediaCapabilities: ['image'] },
    { id: 'qwen3.8-max', name: 'Qwen 3.8 Max', mediaCapabilities: ['image'] },
    { id: 'operator-image', name: 'Operator Image', mediaCapabilities: ['image'] },
  ]
  await writeFile(configPath, JSON.stringify(stored))
  probe.requests.length = 0

  const reopened = createConfigurationService({ home: root, profile: 'local-dev' })
  const access = { baseUrl: probe.baseUrl, apiKey: 'qwen-test-value' }
  const media = await reopened.mediaAccounts()
  expect(media.find(({ route }) => route === 'qwen')?.models.map(({ id }) => id)).toEqual([
    current,
    'qwen3.8-max',
    'operator-image',
  ])
  const settings = await reopened.get()
  expect(settings.accounts?.find(({ route }) => route === 'qwen')?.models.map(({ id }) => id)).toEqual([
    current,
    retired,
    'qwen3.8-max',
    'operator-image',
  ])
  const profile = await reopened.profileInput()
  expect(
    profile.provider?.routes?.find(({ route }) => route === 'qwen')?.models?.map(({ id }) => id),
  ).toEqual([current, 'qwen3.8-max'])
  await expect(reopened.resolveRouteCredential?.('qwen')).resolves.toEqual({ ...access, providerId: 'qwen' })

  stored.accounts[0].model = retired
  stored.accounts[0].models.shift()
  const stale = JSON.stringify(stored)
  await writeFile(configPath, stale)
  expect((await reopened.profileInput()).provider?.routes?.map(({ route }) => route)).toEqual([linkedRoute])
  expect((await reopened.mediaAccounts()).map(({ route }) => route)).toEqual([linkedRoute])
  await expect(reopened.resolveRouteCredential?.('qwen')).resolves.toBeUndefined()
  await expect(reopened.resolveRouteCredential?.(linkedRoute)).resolves.toEqual({
    ...access,
    providerId: 'agnes-media-image',
  })
  expect(probe.requests).toEqual([])
  expect(await reopened.get()).toMatchObject({
    revision: original.revision,
    configured: false,
    defaultAccountId: null,
    provider: null,
    accounts: [
      {
        enabled: true,
        credentialConfigured: true,
        model: retired,
        models: [{ id: retired }, { id: 'qwen3.8-max' }, { id: 'operator-image' }],
      },
      { route: linkedRoute, credentialConfigured: true },
    ],
  })
  const tested = await reopened.test({ providerId: 'qwen' })
  expect(tested.verified).toBe(true)
  expect(tested.models.map(({ id }) => id)).toContain(current)
  expect(tested.models.map(({ id }) => id)).not.toContain(retired)
  expect(requestsHeaders(probe.requests).at(-1)?.authorization).toBe('Bearer qwen-test-value')
  await expect(reopened.save({ providerId: 'qwen', model: retired })).rejects.toMatchObject({
    code: 'CONFIG_MODEL_UNAVAILABLE',
  })
  expect(await readFile(configPath, 'utf8')).toBe(stale)
  expect((await reopened.profileInput()).provider?.routes?.map(({ route }) => route)).toEqual([linkedRoute])

  const recovered = await reopened.save({
    providerId: 'qwen',
    model: current,
    expectedRevision: original.revision,
  })
  expect(recovered).toMatchObject({
    defaultAccountId: original.defaultAccountId,
    provider: { id: 'qwen', model: current, baseUrl: probe.baseUrl, credentialConfigured: true },
  })
  const routes = (await reopened.profileInput()).provider?.routes
  expect(routes?.find(({ route }) => route === 'qwen')?.models?.map(({ id }) => id)).toEqual([
    current,
    'qwen3.8-max',
  ])
  expect((await reopened.mediaAccounts()).find(({ route }) => route === 'qwen')?.model).toBe(current)
  await expect(reopened.resolveRouteCredential?.('qwen')).resolves.toEqual({ ...access, providerId: 'qwen' })
})

it('keeps an OpenRouter account usable when a secondary model leaves the installed catalogue', async () => {
  const entry = getApiKeyProvider('openrouter')
  const model = (await entry?.createAdapter())?.models('openrouter')[0]?.id
  if (!model) throw new Error('openrouter catalogue is empty')
  const server = await fixture(model)
  const root = await home()
  const service = createConfigurationService({ home: root, profile: 'local-dev' })
  await service.save({
    providerId: 'openrouter',
    baseUrl: server.baseUrl,
    apiKey: 'or-test-value',
    model,
  })
  const configPath = await savedModelPath(root)
  const stored = JSON.parse(await readFile(configPath, 'utf8')) as {
    accounts: [{ models: { id: string; name: string }[] }]
  }
  const retired = 'bytedance-seed/seed-2.0-code'
  stored.accounts[0].models.push({ id: retired, name: 'Seed 2.0 Code' })
  await writeFile(configPath, JSON.stringify(stored))

  const reopened = createConfigurationService({ home: root, profile: 'local-dev' })
  const route = (await reopened.profileInput()).provider?.routes?.[0]
  expect(route?.models?.map(({ id }) => id)).toEqual([model])
  expect((await reopened.get()).accounts?.[0]?.models.map(({ id }) => id)).toEqual([model, retired])
})

it('keeps the payload-only provider out of the chat account form projection', async () => {
  const service = createConfigurationService({ home: await home(), profile: 'local-dev' })
  const { providers } = await service.providers()
  expect(providers.some((provider) => provider.id === 'typesafe-systemone')).toBe(false)
  expect(getApiKeyProvider('typesafe-systemone')?.capabilities?.payloadOnly).toBe(true)
})

it('uses endpoint context limits over saved fallbacks and preserves them in runtime routes', async () => {
  const server = await fixture([
    { id: 'kimi-k3', context_length: 1048576 },
    { id: 'nested', limit: { context: 262144 } },
    { id: 'invalid', context_length: -1 },
    { id: 'missing' },
  ])
  const root = await home()
  const service = createConfigurationService({ home: root, profile: 'local-dev' })
  const account = { providerId: 'openai-compatible', baseUrl: server.baseUrl, accountId: 'relay' }
  await service.save({
    ...account,
    model: 'kimi-k3',
    models: [{ id: 'kimi-k3', name: 'K3', contextWindow: 128000 }],
  })
  const result = await service.test(account)
  expect(result.models.map(({ id, contextWindow }) => [id, contextWindow])).toEqual([
    ['kimi-k3', 1048576],
    ['nested', 262144],
    ['invalid', 128000],
    ['missing', 128000],
  ])
  await service.save({ ...account, model: 'kimi-k3', models: result.models })
  const reopened = createConfigurationService({ home: root, profile: 'local-dev' })
  expect((await reopened.get()).accounts?.[0]?.models[0]?.contextWindow).toBe(1048576)
  expect((await reopened.profileInput()).provider?.routes?.[0]?.models?.[0]?.contextWindow).toBe(1048576)
})

it('saves probed compatible reasoning and reopens with exact effort and native replay on the wire', async () => {
  const model = 'synthetic-reasoner'
  const sibling = 'synthetic-chat'
  const bodies: {
    model: string
    tools: unknown
    messages: { role: string; reasoning_content?: string }[]
  }[] = []
  const endpoint = createServer(async (req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          data: [
            {
              id: model,
              reasoning: true,
              reasoning_levels: ['low', 'high', 'max', 'ultra'],
              context_length: 262144,
            },
            { id: sibling },
          ],
        }),
      )
      return
    }
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    bodies.push(JSON.parse(Buffer.concat(chunks).toString()))
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(
      'data: {"choices":[{"index":0,"delta":{"reasoning_content":"prior thought"},"finish_reason":null}]}\n\n' +
        'data: {"choices":[{"index":0,"delta":{"content":"answer"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    )
  })
  servers.push(endpoint)
  const listening = once(endpoint, 'listening')
  endpoint.listen(0, '127.0.0.1')
  await listening
  const { port } = endpoint.address() as { port: number }
  // This path triggers the wire library's OpenAI role heuristic without leaving loopback.
  const baseUrl = `http://127.0.0.1:${port}/api.openai.com/v1`
  const root = await home()
  const open = () => createConfigurationService({ home: root, profile: 'test' })
  const account = { providerId: 'openai-compatible', accountId: 'reasoning', baseUrl, model }
  const service = open()
  const [reasoner, plain] = (await service.test(account)).models
  if (!reasoner || !plain) throw new Error('catalogue did not list both fixture models')
  const thinkingLevelMap = { low: 'low', high: 'high', max: 'max' }
  expect(reasoner).toMatchObject({ reasoning: true, contextWindow: 262144 })
  expect(reasoner.thinkingLevelMap).toEqual(thinkingLevelMap)
  const models = [
    { ...reasoner, contextWindow: 32768, limitsUserOverride: true as const },
    // A forged but well-shaped echo cannot enable the other model even on the same endpoint.
    { ...plain, reasoning: true, thinkingLevelMap },
  ]
  await expect(
    service.save({ ...account, models, defaultSettings: { thinking: 'medium' } }),
  ).rejects.toMatchObject({ code: 'CONFIG_INVALID_INPUT' })
  const defaultSettings = { thinking: 'high', contextWindow: 8192 } as const
  await service.save({ ...account, models, defaultSettings })
  const reopened = open()
  const [savedModel, savedSibling] = (await reopened.get()).accounts?.[0]?.models ?? []
  expect(savedModel).toMatchObject({
    reasoning: true,
    thinkingLevelMap,
    defaultSettings,
    contextWindow: 32768,
  })
  expect(savedSibling).not.toHaveProperty('reasoning')
  expect(savedSibling).not.toHaveProperty('thinkingLevelMap')
  expect((await reopened.test(account)).models[0]?.contextWindow).toBe(32768)

  // Changing the selected model in the negotiated editor does not pin the endpoint's effort map.
  await reopened.save({
    ...account,
    model: sibling,
    modelSelection: [model, sibling],
    models: [
      {
        id: model,
        name: reasoner.name,
        contextWindow: 32768,
        maxTokens: 8192,
        limitsUserOverride: true,
        defaultSettings: { thinking: 'high' },
      },
      { id: sibling, name: plain.name },
    ],
  })
  const route = (await open().profileInput()).provider?.routes?.[0]
  if (!route?.models) throw new Error('reopened account did not publish a model route')
  expect(route.models.map(({ id }) => id)).toEqual([sibling, model])
  expect(route.models[1]).toMatchObject({
    reasoning: true,
    thinkingLevelMap,
    thinkingReplay: 'native',
    defaultSettings,
  })
  const adapter = new PiAdapter({ manualRoutes: [{ ...route, models: route.models }], maxRetries: 0 })
  adapter.bindCredential(route.route, 'no-key')
  const initial: RequestBody['messages'] = [{ role: 'user', content: [{ type: 'text', text: 'question' }] }]
  const run = async (
    id: string,
    thinking: NonNullable<RequestBody['sampling']>['thinking'],
    messages = initial,
  ) => {
    const req = fakeRequest({
      route: route.route,
      model: id,
      system: 'fixed instructions',
      messages,
      tools: [{ name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } }],
      sampling: { maxTokens: 1024, ...(thinking === undefined ? {} : { thinking }) },
    })
    const events = []
    for await (const event of adapter.stream(route.route, req, {
      signal: new AbortController().signal,
      toolNames: ['read'],
      sessionKey: 'compatible-wire',
      timeoutMs: { firstToken: 5000, total: 10000 },
    }))
      events.push(event)
    return events
  }

  expect((await run(model, 'low')).at(-1)).toMatchObject({ type: 'done' })
  const first = await run(model, 'high')
  const done = first.at(-1)
  if (done?.type !== 'done' || !done.thinkingSignature) throw new Error('missing reasoning replay signature')
  const history: RequestBody['messages'] = [
    ...initial,
    {
      role: 'assistant',
      content: [
        {
          type: 'thinking',
          signature: done.thinkingSignature,
          text: first.flatMap((event) => (event.type === 'thinking_delta' ? [event.delta] : [])).join(''),
        },
        { type: 'text', text: 'answer' },
      ],
    },
    { role: 'user', content: [{ type: 'text', text: 'next' }] },
  ]
  expect((await run(model, 'max', history)).at(-1)).toMatchObject({ type: 'done' })
  expect((await run(model, undefined)).at(-1)).toMatchObject({ type: 'done' })
  expect((await run(model, 'medium')).at(-1)).toMatchObject({ type: 'error', code: 'FORMAT' })
  expect((await run(sibling, 'high')).at(-1)).toMatchObject({ type: 'error', code: 'FORMAT' })
  expect((await run(sibling, undefined, history)).at(-1)).toMatchObject({ type: 'done' })
  expect(bodies).toMatchObject([
    { model, reasoning_effort: 'low', max_tokens: 1024 },
    { model, reasoning_effort: 'high', max_tokens: 1024 },
    { model, reasoning_effort: 'max', max_tokens: 1024 },
    { model, max_tokens: 1024 },
    { model: sibling, max_tokens: 1024 },
  ])
  expect(bodies[2]?.messages[0]).toEqual({ role: 'system', content: 'fixed instructions' })
  expect(bodies[2]?.tools).toEqual(bodies[1]?.tools)
  expect(bodies[2]?.messages.slice(0, bodies[1]?.messages.length)).toEqual(bodies[1]?.messages)
  expect(bodies[2]?.messages.find(({ role }) => role === 'assistant')?.reasoning_content).toBe(
    'prior thought',
  )
  expect(bodies[3]).not.toHaveProperty('reasoning_effort')
  expect(bodies[4]).not.toHaveProperty('reasoning_effort')
  // A model without probed efforts gets the reasoning in the history back too.
  expect(bodies[4]?.messages.find(({ role }) => role === 'assistant')?.reasoning_content).toBe(
    'prior thought',
  )
})

it.each(['legacy', 'fresh', 'explicit'] as const)(
  'sends the reopened %s model budget on the wire',
  async (kind) => {
    const id = 'glm-5.3'
    const root = await home()
    const server = await fixture(id)
    const service = createConfigurationService({ home: root, profile: 'local-dev' })
    await service.save({
      providerId: 'openai-compatible',
      baseUrl: server.baseUrl,
      accountId: 'relay',
      model: id,
      models: [{ id, name: id, ...(kind === 'explicit' ? { contextWindow: 128000, maxTokens: 8192 } : {}) }],
    })
    if (kind === 'legacy') {
      const file = join(root, 'profiles', 'local-dev', 'configuration.json')
      const old = JSON.parse(await readFile(file, 'utf8'))
      old.accounts[0].models = [{ id, name: id, contextWindow: 128000, maxTokens: 8192 }]
      await writeFile(file, JSON.stringify(old))
    }
    const reopened = createConfigurationService({ home: root, profile: 'local-dev' })
    const route = (await reopened.profileInput()).provider!.routes![0]!
    const expected = kind === 'explicit' ? 8192 : 131072
    expect(route.models![0]!.maxTokens).toBe(expected)
    let sent: number | undefined
    const endpoint = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      sent = JSON.parse(Buffer.concat(chunks).toString()).max_tokens
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(
        'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      )
    })
    servers.push(endpoint)
    await new Promise<void>((resolve) => endpoint.listen(0, '127.0.0.1', resolve))
    const port = (endpoint.address() as { port: number }).port
    const adapter = new PiAdapter({
      manualRoutes: [{ ...route, models: route.models!, baseUrl: `http://127.0.0.1:${port}/v1` }],
      maxRetries: 0,
    })
    adapter.bindCredential(route.route, 'synthetic-test-key')
    for await (const event of adapter.stream(route.route, fakeRequest({ route: route.route, model: id }), {
      signal: new AbortController().signal,
      toolNames: [],
      sessionKey: 'budget',
      timeoutMs: { firstToken: 5000, total: 10000 },
    }))
      expect(event.type).not.toBe('error')
    expect(sent).toBe(expected)
  },
)

it('probed output limit overrides the saved value, like the context window', async () => {
  const server = await fixture([
    { id: 'probed', max_input_tokens: 1000000, max_output_tokens: 256000 },
    { id: 'silent' },
  ])
  const service = createConfigurationService({ home: await home(), profile: 'local-dev' })
  const account = { providerId: 'openai-compatible', baseUrl: server.baseUrl, accountId: 'relay' }
  await service.save({
    ...account,
    model: 'probed',
    models: [
      { id: 'probed', name: 'probed', maxTokens: 4096 },
      { id: 'silent', name: 'silent', maxTokens: 4096 },
    ],
  })
  const result = await service.test(account)
  expect(result.models.map(({ id, contextWindow, maxTokens }) => [id, contextWindow, maxTokens])).toEqual([
    ['probed', 1000000, 256000],
    ['silent', 128000, 4096],
  ])
  // With nothing saved or typed, a model the endpoint is silent about keeps the fallback.
  const fresh = await service.test({ providerId: 'openai-compatible', baseUrl: server.baseUrl })
  expect(fresh.models.map(({ id, maxTokens }) => [id, maxTokens])).toEqual([
    ['probed', 256000],
    ['silent', 8192],
  ])
})

it('reads limits that a gateway publishes only on the detail listing', async () => {
  const server = await fixture(['gated', 'plain', 'window-only'], 200, [
    { id: 'gated', max_input_tokens: 1000000, max_output_tokens: 256000 },
    { id: 'plain' },
    { id: 'window-only', context_length: 131072 },
  ])
  const service = createConfigurationService({ home: await home(), profile: 'local-dev' })
  const result = await service.test({ providerId: 'openai-compatible', baseUrl: server.baseUrl })
  expect(result.models.map(({ id, contextWindow, maxTokens }) => [id, contextWindow, maxTokens])).toEqual([
    ['gated', 1000000, 256000],
    ['plain', 128000, 8192],
    ['window-only', 131072, 8192],
  ])
  expect(server.requests.map((request) => request.url)).toEqual(['/v1/models?detail=true'])
})

it('allows correcting a saved budget after the endpoint context limit shrinks', async () => {
  const server = await fixture([{ id: 'shrinking', context_length: 32768 }])
  const service = createConfigurationService({ home: await home(), profile: 'local-dev' })
  const account = {
    providerId: 'openai-compatible',
    baseUrl: server.baseUrl,
    accountId: 'relay',
    model: 'shrinking',
  }
  await service.save({
    ...account,
    models: [{ id: 'shrinking', name: 'Shrinking', contextWindow: 128000 }],
    defaultSettings: { contextWindow: 64000 },
  })
  const result = await service.test(account)
  expect(result.models[0]?.contextWindow).toBe(32768)
  const saved = await service.save({
    ...account,
    models: result.models,
    defaultSettings: { contextWindow: 32000 },
  })
  expect(saved.accounts?.[0]?.models[0]).toMatchObject({
    contextWindow: 32768,
    defaultSettings: { contextWindow: 32000 },
  })
})

it('connects an OpenAI-compatible endpoint with its own model ids, with or without a key, over chat completions', async () => {
  const server = await fixture([
    'my-model',
    'agnes-image-2.5-flash',
    'agnes-video-1.0',
    'relay/agnes-image-2.5-flash',
    'qwen-plus',
  ])
  const root = await home()
  const service = createConfigurationService({ home: root, profile: 'local-dev' })
  expect((await service.providers()).providers.some((row) => row.id === 'openai-compatible')).toBe(true)
  const compatible = { providerId: 'openai-compatible', baseUrl: server.baseUrl }
  const listed = { id: 'my-model', name: 'my-model', contextWindow: 128000, maxTokens: 8192 }
  // No intersection with a reviewed catalogue, and no key needed to list.
  expect(await service.test(compatible)).toEqual({
    models: [listed, { ...listed, id: 'qwen-plus', name: 'qwen-plus' }],
    verified: true,
  })
  expect(requestsHeaders(server.requests)[0]?.authorization).toBeUndefined()
  for (const model of ['agnes-image-2.5-flash', 'agnes-video-1.0', 'relay/agnes-image-2.5-flash']) {
    await expect(
      service.save({ ...compatible, model, models: [{ id: model, name: model }] }),
    ).rejects.toMatchObject({ code: 'CONFIG_CHAT_MODEL_REQUIRED' })
  }
  // The voice role belongs to voice accounts only.
  await expect(
    service.save({
      ...compatible,
      model: 'my-model',
      models: [{ id: 'my-model', name: 'my-model', audioRole: 'speech' }],
    }),
  ).rejects.toMatchObject({ code: 'CONFIG_INVALID_INPUT' })
  // The OpenAI provider on the same address keeps its reviewed-catalogue rule.
  expect(
    await service.test({ providerId: 'openai', baseUrl: server.baseUrl, apiKey: 'sk-test-value' }),
  ).toMatchObject({ verified: false })
  // The stand-in default is not an address; a listing failure says why and is not an error.
  await expect(service.test({ providerId: 'openai-compatible' })).rejects.toMatchObject({
    code: 'CONFIG_INVALID_INPUT',
    field: 'baseUrl',
  })
  const bare = server.baseUrl.replace(/\/v1$/, '')
  expect(await service.test({ ...compatible, baseUrl: bare })).toEqual({
    models: [],
    verified: false,
    catalogueError: { reason: 'http', status: 404 },
  })

  // A hand-typed model saves although nothing listed it, and no key is stored as no key.
  const saved = await service.save({
    ...compatible,
    baseUrl: bare,
    accountId: 'relay',
    label: 'Relay',
    model: 'hand-typed',
    models: [{ id: 'hand-typed', name: 'hand-typed' }],
    expectedRevision: 0,
  })
  expect(saved.accounts?.[0]).toMatchObject({
    providerId: 'openai-compatible',
    model: 'hand-typed',
    models: [{ id: 'hand-typed', name: 'hand-typed', contextWindow: 128000, maxTokens: 8192 }],
    credentialConfigured: true,
  })
  expect(saved.defaultAccountId).toBe('relay')
  await expect(
    service.saveSessionDefaults({
      revision: 1,
      defaults: {
        providers: { 'model-adapter': { provider: 'pi', version: '1.0.0' } },
        model: 'agnes-image-2.5-flash',
      },
    }),
  ).rejects.toMatchObject({ code: 'CONFIG_CHAT_MODEL_REQUIRED' })
  await expect(
    service.saveModelSlots({
      revision: 1,
      slots: { fast: { route: 'account-relay', model: 'agnes-image-2.5-flash' } },
    }),
  ).rejects.toMatchObject({ code: 'CONFIG_CHAT_MODEL_REQUIRED' })
  // Without models, a save takes what the endpoint lists; a key goes on the request.
  await service.save({
    ...compatible,
    accountId: 'keyed',
    label: 'Keyed',
    apiKey: 'sk-relay',
    model: 'qwen-plus',
    expectedRevision: 1,
  })
  expect(requestsHeaders(server.requests).at(-1)?.authorization).toBe('Bearer sk-relay')
  await expect(
    service.save({ ...compatible, accountId: 'other', model: 'absent', expectedRevision: 2 }),
  ).rejects.toMatchObject({ code: 'CONFIG_MODEL_UNAVAILABLE' })

  const reopened = createConfigurationService({ home: root, profile: 'local-dev' })
  // Re-listing a keyless account sends no key either.
  await reopened.test({ ...compatible, accountId: 'relay', baseUrl: bare })
  expect(requestsHeaders(server.requests).at(-1)?.authorization).toBeUndefined()
  const routes = (await reopened.profileInput()).provider?.routes ?? []
  expect(routes.map((row) => [row.route, row.api, row.baseUrl])).toEqual([
    ['account-relay', 'openai-completions', bare],
    ['account-keyed', 'openai-completions', server.baseUrl],
  ])
  expect(routes[0]?.models?.[0]).toMatchObject({
    id: 'hand-typed',
    api: 'openai-completions',
    reasoning: false,
    input: ['text'],
    toolCallFormats: ['native'],
    thinkingReplay: 'native',
    contextWindow: 128000,
    maxTokens: 8192,
  })
  expect(routes[1]?.models?.map((model) => model.id)).toEqual(['qwen-plus', 'my-model'])
  const keyed = routes[1]?.credentialRef
  if (!keyed) throw new Error('keyed route has no credential')
  await expect(createCredentialStore({ root }).read(keyed)).resolves.toMatchObject({ value: 'sk-relay' })

  // A keyless account has no key to protect: it moves to another address without one.
  const moved = { ...compatible, accountId: 'relay', model: 'my-model', models: [listed] }
  await expect(reopened.test({ ...compatible, accountId: 'relay' })).resolves.toMatchObject({
    verified: true,
  })
  expect(requestsHeaders(server.requests).at(-1)?.authorization).toBeUndefined()
  expect((await reopened.save({ ...moved, expectedRevision: 2 })).accounts?.[0]).toMatchObject({
    baseUrl: server.baseUrl,
    credentialConfigured: true,
  })
  // An older account may already contain a generation model; never publish it into chat routes.
  const path = join(root, 'profiles', 'local-dev', 'configuration.json')
  const before = await readFile(path, 'utf8')
  const state = JSON.parse(before)
  state.accounts[0].model = 'agnes-image-2.5-flash'
  state.accounts[0].models = [{ id: 'agnes-image-2.5-flash', name: 'Image' }]
  state.sessionDefaults = {
    providers: { 'model-adapter': { provider: 'pi', version: '1.0.0' } },
    model: 'agnes-image-2.5-flash',
  }
  state.modelSlots = { fast: { route: 'account-relay', model: 'agnes-video-1.0' } }
  await writeFile(path, JSON.stringify(state))
  expect((await reopened.get()).accounts?.[0]?.models).toEqual([])
  const healthy = (await reopened.profileInput()).provider?.routes ?? []
  expect(healthy.flatMap((r) => r.models?.map((m) => m.id) ?? [])).toEqual(['my-model'])
  expect((await reopened.sessionDefaults()).defaults).not.toHaveProperty('model')
  expect((await reopened.modelSlots()).slots.fast).toBeUndefined()
  await writeFile(path, before)
  // A real key never follows the account to a new address unasked.
  await expect(
    reopened.save({ ...moved, accountId: 'keyed', baseUrl: bare, expectedRevision: 3 }),
  ).rejects.toMatchObject({ code: 'CONFIG_CREDENTIAL_REQUIRED', field: 'apiKey' })
})

it('binds model metadata to the published file across an interrupted save and a byte-identical legacy write', async () => {
  const root = await home()
  const options = {
    home: root,
    profile: 'test',
    request: async () => Response.json({ data: [{ id: 'chat' }] }),
  }
  const service = createConfigurationService(options)
  const args = { providerId: 'openai-compatible', baseUrl: 'https://test.invalid/v1', model: 'chat' }
  const row = { id: 'chat', name: 'Chat', input: ['text' as const], inputUserOverride: true }
  const prior = { ...row, mediaCapabilities: ['video' as const], mediaWire: 'openai-videos' as const }
  const newer = { ...row, mediaCapabilities: ['image' as const], mediaWire: 'openai-images' as const }
  const snapshot = () =>
    createConfigurationService(options)
      .get()
      .then((s) => s.accounts?.[0]?.models[0])
  await service.save({ ...args, models: [prior] })
  const profile = join(root, 'profiles', 'test')
  const primary = join(profile, 'configuration.json')
  const before = await readFile(primary)
  const crash = await home()
  const replace = systemNode.renameWriteThrough
  let candidate!: Buffer
  const pending = 'configuration.json.models-0'
  const fault = vi
    .spyOn(systemNode, 'renameWriteThrough')
    .mockImplementation(async (source, target, opts) => {
      if (target !== primary) return replace(source, target, opts)
      candidate = await readFile(source)
      for (const name of await fsPromises.readdir(profile)) {
        if (name.startsWith(pending)) await fsPromises.link(join(profile, name), join(crash, name))
      }
      throw Object.assign(new Error('injected primary rename failure'), { code: 'EIO' })
    })
  await expect(service.save({ ...args, models: [newer] })).rejects.toMatchObject({
    code: 'CONFIG_PERSIST_FAILED',
  })
  fault.mockRestore()
  expect(await readFile(primary)).toEqual(before)
  expect(await snapshot()).toMatchObject(prior)
  expect(
    (await fsPromises.readdir(profile)).filter((f) => f.startsWith(pending) || f.endsWith('.tmp')),
  ).toEqual([])
  // Restore the exact pinned files that an abrupt stop before primary publication would leave.
  for (const name of await fsPromises.readdir(crash))
    await fsPromises.link(join(crash, name), join(profile, name))
  expect(await snapshot()).toMatchObject(prior)
  for (const bytes of [candidate, Buffer.concat([candidate, Buffer.from(' ')])]) {
    await writeFile(join(profile, 'legacy.tmp'), bytes)
    await replace(join(profile, 'legacy.tmp'), primary)
    expect(await readFile(primary)).toEqual(bytes)
    const legacy = await snapshot()
    expect(legacy?.id).toBe('chat')
    for (const key of ['inputUserOverride', 'mediaCapabilities', 'mediaWire'])
      expect(legacy).not.toHaveProperty(key)
  }
  await service.save({ ...args, models: [newer] })
  expect(await snapshot()).toMatchObject(newer)
})

it.each([401, 403])('distinguishes an unconfigured relay from a rejected key on HTTP %i', async (status) => {
  const server = await fixture('my-model', status)
  const service = createConfigurationService({ home: await home(), profile: 'local-dev' })
  expect(await service.test({ providerId: 'openai-compatible', baseUrl: server.baseUrl })).toEqual({
    models: [],
    verified: false,
    catalogueError: { reason: 'http', status },
  })
  await expect(
    service.test({ providerId: 'openai-compatible', baseUrl: server.baseUrl, apiKey: 'sk-bad' }),
  ).rejects.toMatchObject({ code: 'CONFIG_CREDENTIAL_REJECTED' })
  // A configured key is not a rejected key when the transport or catalogue cannot be checked.
  for (const [reply, failure] of [
    [() => Promise.reject(new Error('fixture-key network')), { reason: 'network' }],
    [() => Promise.reject(new DOMException('fixture-key timeout', 'TimeoutError')), { reason: 'timeout' }],
    [() => Response.json({ error: 'fixture-key' }, { status: 503 }), { reason: 'http', status: 503 }],
    [() => Response.json({ error: 'fixture-key' }), { reason: 'invalid' }],
  ] as const) {
    const unavailable = createConfigurationService({
      home: await home(),
      profile: 'local-dev',
      request: async () => reply(),
    })
    const result = await unavailable.test({ providerId: 'agnes-ai', apiKey: 'fixture-key' })
    expect(result).toMatchObject({ verified: false, catalogueError: failure })
    expect(JSON.stringify(result)).not.toContain('fixture-key')
    expect((await unavailable.get()).accounts).toEqual([])
  }
})

const JEV_MODEL = {
  id: 'typesafe/jev-1.13-20260917',
  name: 'Jev 1.13 (2026-09-17)',
  contextWindow: 65536,
  maxTokens: 32768,
  cost: { input: 0.042, output: 0, cacheRead: 0, cacheWrite: 0 },
}

async function genericCredential(root: string, value = 'jev-test-key'): Promise<string> {
  const ref = 'secret://generic/11111111-1111-4111-8111-111111111111'
  await createCredentialStore({ root }).putGeneric(ref, value, {
    label: 'Jev',
    createdAt: '2026-10-16T00:00:00.000Z',
  })
  return ref
}

const jevAccount = (credentialRef?: string) => ({
  providerId: 'typesafe-systemone',
  accountId: 'jev',
  label: 'Jev',
  ...(credentialRef === undefined ? {} : { credentialRef }),
  model: JEV_MODEL.id,
  models: [JEV_MODEL],
})

it('saves a payload-only account bound to a generic credential and renders its route from the fixed template', async () => {
  const root = await home()
  const ref = await genericCredential(root)
  const service = createConfigurationService({ home: root, profile: 'local-dev' })
  const saved = await service.save({
    ...jevAccount(ref),
    models: [
      JEV_MODEL,
      {
        id: 'typesafe/jev-1.12-20260801',
        name: 'Jev 1.12',
        contextWindow: 65536,
        maxTokens: 32768,
        input: ['text', 'image'],
      },
    ],
    expectedRevision: 0,
  })
  expect(saved).toMatchObject({ revision: 1, configured: false, defaultAccountId: null })
  expect(saved.accounts?.[0]).toMatchObject({
    accountId: 'jev',
    providerId: 'typesafe-systemone',
    route: 'account-jev',
    baseUrl: 'https://openrouter.ai/api/v1',
    credentialConfigured: true,
    enabled: true,
  })
  expect(JSON.stringify(saved)).not.toContain('jev-test-key')

  const overlay = await service.profileInput()
  expect(overlay.provider?.routes).toEqual([
    {
      route: 'account-jev',
      api: 'typesafe-systemone',
      baseUrl: 'https://openrouter.ai/api/v1',
      credentialRef: ref,
      displayName: 'Jev',
      models: [
        {
          id: JEV_MODEL.id,
          name: JEV_MODEL.name,
          api: 'typesafe-systemone',
          route: 'account-jev',
          baseUrl: 'https://openrouter.ai/api/v1',
          reasoning: false,
          input: ['text'],
          cost: JEV_MODEL.cost,
          contextWindow: 65536,
          maxTokens: 32768,
          toolCallFormats: [],
          thinkingReplay: 'drop',
          contract_id: null,
        },
        {
          id: 'typesafe/jev-1.12-20260801',
          name: 'Jev 1.12',
          pricingUnknown: true,
          api: 'typesafe-systemone',
          route: 'account-jev',
          baseUrl: 'https://openrouter.ai/api/v1',
          reasoning: false,
          input: ['text', 'image'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 65536,
          maxTokens: 32768,
          toolCallFormats: [],
          thinkingReplay: 'drop',
          contract_id: null,
        },
      ],
    },
  ])
  const reloaded = createConfigurationService({ home: root, profile: 'local-dev' })
  expect(await reloaded.profileInput()).toEqual(overlay)

  // A hand-written profile-layer route of the same name is refused at merge, as for any account route.
  expect(() =>
    mergeRoutes(
      overlay.provider?.routes,
      [{ route: 'account-jev', api: 'typesafe-systemone', baseUrl: 'https://x.invalid' }],
      'local',
    ),
  ).toThrow(/E_PRESET_UNRESOLVED/)

  // Losing the bound credential excludes the route without blocking the settings surface.
  await createCredentialStore({ root }).remove(ref)
  expect((await service.profileInput()).provider?.routes).toEqual([])
  expect((await service.get()).accounts?.[0]).toMatchObject({
    credentialConfigured: false,
    credentialIssue: 'CONFIG_CREDENTIAL_REQUIRED',
  })
})

it('accepts a direct endpoint for a payload-only account and rejects chat-form fields', async () => {
  const root = await home()
  const ref = await genericCredential(root)
  const service = createConfigurationService({ home: root, profile: 'local-dev' })
  const saved = await service.save({
    ...jevAccount(ref),
    baseUrl: 'https://api.typesafe.ai/v1',
    expectedRevision: 0,
  })
  expect(saved.accounts?.[0]?.baseUrl).toBe('https://api.typesafe.ai/v1')

  const malformed = [
    { ...jevAccount(ref), makeDefault: true },
    { ...jevAccount(ref), apiKey: 'jev-test-key' },
    { ...jevAccount(ref), defaultSettings: { contextWindow: 32000 } },
    { ...jevAccount(ref), models: [] },
    { ...jevAccount(ref), models: [JEV_MODEL, JEV_MODEL] },
    { ...jevAccount(ref), models: [{ ...JEV_MODEL, reasoning: true }] },
    { ...jevAccount(ref), models: [{ id: JEV_MODEL.id, name: JEV_MODEL.name, contextWindow: 65536 }] },
    { ...jevAccount(ref), models: [{ ...JEV_MODEL, maxTokens: 0 }] },
    { ...jevAccount(ref), models: [{ ...JEV_MODEL, cost: { input: 0 } }] },
    { ...jevAccount(ref), credentialRef: 'secret://openai/default' },
  ]
  for (const input of malformed)
    await expect(service.save(input as never)).rejects.toMatchObject({ code: 'CONFIG_INVALID_INPUT' })
  await expect(service.save({ ...jevAccount(ref), model: 'typesafe/jev-9.99' })).rejects.toMatchObject({
    code: 'CONFIG_MODEL_UNAVAILABLE',
  })
  expect((await service.get()).revision).toBe(1)

  // Chat accounts keep their exact input surface: the new fields are not accepted there.
  const server = await fixture('deepseek-flash')
  await expect(
    service.save({
      providerId: 'deepseek',
      baseUrl: server.baseUrl,
      apiKey: 'sk-test-value',
      model: 'deepseek-flash',
      models: [JEV_MODEL],
    } as never),
  ).rejects.toMatchObject({ code: 'CONFIG_INVALID_INPUT' })
})

it('probes a payload-only endpoint with a fixed payload, treating success and throttling as reachable', async () => {
  const requests: Request[] = []
  let status = 200
  const request: typeof fetch = async (input, init) => {
    requests.push(new Request(input, init))
    if (status === 200)
      return new Response(
        JSON.stringify({
          model: JEV_MODEL.id,
          answers: { ping: { answer: 'pong' } },
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    return new Response('', { status })
  }
  const root = await home()
  const ref = await genericCredential(root)
  const service = createConfigurationService({ home: root, profile: 'local-dev', request })
  await service.save({ ...jevAccount(ref), expectedRevision: 0 })

  const probed = await service.test({ providerId: 'typesafe-systemone', accountId: 'jev' })
  expect(probed).toMatchObject({ verified: true })
  expect(probed.models).toEqual([expect.objectContaining({ id: JEV_MODEL.id, maxTokens: 32768 })])
  const sent = requests[0]
  if (!sent) throw new Error('probe sent no request')
  expect(sent.method).toBe('POST')
  expect(sent.url).toBe('https://openrouter.ai/api/v1/systemone')
  expect(sent.headers.get('authorization')).toBe('Bearer jev-test-key')
  expect(await sent.json()).toEqual({ model: JEV_MODEL.id, state: {}, questions: { ping: 'ping' } })

  // A probe of an unsaved entry binds the named generic credential, and no credential means untested.
  await expect(
    service.test({ providerId: 'typesafe-systemone', credentialRef: ref, model: JEV_MODEL.id }),
  ).resolves.toMatchObject({ models: [], verified: true })
  await expect(
    service.test({ providerId: 'typesafe-systemone', model: JEV_MODEL.id }),
  ).resolves.toMatchObject({ verified: false })

  // Throttling still proves reachability; a rejected key is the existing fixed refusal; a reply that
  // does not speak the protocol is not reachable and never blocks saving.
  status = 429
  await expect(service.test({ providerId: 'typesafe-systemone', accountId: 'jev' })).resolves.toMatchObject({
    verified: true,
  })
  status = 401
  await expect(service.test({ providerId: 'typesafe-systemone', accountId: 'jev' })).rejects.toMatchObject({
    code: 'CONFIG_CREDENTIAL_REJECTED',
  })
  status = 400
  await expect(service.test({ providerId: 'typesafe-systemone', accountId: 'jev' })).resolves.toMatchObject({
    verified: false,
  })

  // An edited endpoint is never probed with the stored reference implicitly, and the fields the
  // other side of the form owns stay refused.
  await expect(
    service.test({
      providerId: 'typesafe-systemone',
      accountId: 'jev',
      baseUrl: 'https://api.typesafe.ai/v1',
    }),
  ).rejects.toMatchObject({ code: 'CONFIG_CREDENTIAL_REQUIRED' })
  await expect(
    service.test({ providerId: 'typesafe-systemone', apiKey: 'jev-test-key' }),
  ).rejects.toMatchObject({ code: 'CONFIG_INVALID_INPUT' })
  await expect(service.test({ providerId: 'deepseek', credentialRef: ref })).rejects.toMatchObject({
    code: 'CONFIG_INVALID_INPUT',
  })
})

const SENSE = 'FunAudioLLM/SenseVoiceSmall'
const COSY = 'FunAudioLLM/CosyVoice2-0.5B'
const voiceAccount = (credentialRef: string | undefined, audioRole: string = 'speech') => ({
  providerId: 'openai-audio',
  accountId: 'siliconflow',
  label: 'SiliconFlow',
  baseUrl: 'https://api.siliconflow.cn/v1',
  ...(credentialRef === undefined ? {} : { credentialRef }),
  model: SENSE,
  models: [
    { id: SENSE, name: SENSE, contextWindow: 65536, maxTokens: 4096, audioRole: 'transcribe' },
    { id: COSY, name: COSY, contextWindow: 65536, maxTokens: 4096, audioRole },
  ],
})

it('stores an openai-audio side model with an audioRole per model and renders a payload-only route', async () => {
  const root = await home()
  const ref = await genericCredential(root)
  const service = createConfigurationService({ home: root, profile: 'local-dev' })
  const snap = await service.save({ ...voiceAccount(ref), expectedRevision: 0 } as never)
  const account = snap.accounts?.find((a) => a.accountId === 'siliconflow')
  expect(account).toMatchObject({ route: 'account-siliconflow', providerId: 'openai-audio' })
  expect(account?.models.map((m) => m.audioRole)).toEqual(['transcribe', 'speech'])
  const route = ((await service.profileInput()).provider?.routes ?? []).find(
    (r) => r.route === 'account-siliconflow',
  )
  expect(route).toMatchObject({ api: 'openai-audio' })
  expect(route?.models?.map((m) => [m.id, m.audioRole])).toEqual([
    [SENSE, 'transcribe'],
    [COSY, 'speech'],
  ])
})

it('refuses an unknown audioRole', async () => {
  const root = await home()
  const ref = await genericCredential(root)
  const service = createConfigurationService({ home: root, profile: 'local-dev' })
  await expect(
    service.save({ ...voiceAccount(ref, 'music'), expectedRevision: 0 } as never),
  ).rejects.toMatchObject({ code: 'CONFIG_INVALID_INPUT' })
  expect((await service.get()).revision).toBe(0)
})

it('tests an openai-audio endpoint with GET /models and refuses a rejected key', async () => {
  const requests: Request[] = []
  let status = 200
  const request: typeof fetch = async (input, init) => {
    requests.push(new Request(input, init))
    return new Response(status === 200 ? '{"data":[]}' : '', { status })
  }
  const root = await home()
  const ref = await genericCredential(root, 'voice-test-key')
  const service = createConfigurationService({ home: root, profile: 'local-dev', request })
  await service.save({ ...voiceAccount(ref), expectedRevision: 0 } as never)
  await expect(service.test({ providerId: 'openai-audio', accountId: 'siliconflow' })).resolves.toMatchObject(
    {
      verified: true,
    },
  )
  const sent = requests[0]
  if (!sent) throw new Error('probe sent no request')
  expect(sent.method).toBe('GET')
  expect(sent.url).toBe('https://api.siliconflow.cn/v1/models')
  expect(sent.headers.get('authorization')).toBe('Bearer voice-test-key')
  expect(sent.body).toBeNull()
  status = 401
  await expect(service.test({ providerId: 'openai-audio', accountId: 'siliconflow' })).rejects.toMatchObject({
    code: 'CONFIG_CREDENTIAL_REJECTED',
  })
  status = 500
  await expect(service.test({ providerId: 'openai-audio', accountId: 'siliconflow' })).resolves.toMatchObject(
    {
      verified: false,
    },
  )
})

it('refuses an audioRole outside the voice adapter and two models with the same role', async () => {
  const root = await home()
  const ref = await genericCredential(root)
  const service = createConfigurationService({ home: root, profile: 'local-dev' })
  await expect(
    service.save({
      ...jevAccount(ref),
      models: [{ ...JEV_MODEL, audioRole: 'speech' }],
      expectedRevision: 0,
    } as never),
  ).rejects.toMatchObject({ code: 'CONFIG_INVALID_INPUT' })
  await expect(
    service.save({ ...voiceAccount(ref, 'transcribe'), expectedRevision: 0 } as never),
  ).rejects.toMatchObject({ code: 'CONFIG_INVALID_INPUT' })
  expect((await service.get()).revision).toBe(0)
})

describe('the openai-audio probe deadline', () => {
  afterEach(() => vi.useRealTimers())
  const args = (request: typeof fetch, signal = new AbortController().signal) => ({
    baseUrl: 'https://api.example.com/v1',
    model: 'm',
    credential: 'key',
    request,
    signal,
  })
  /** A fetch that never answers and only ends when its signal aborts, as a stalled socket does. */
  const stalled = () => {
    const seen: AbortSignal[] = []
    const request = vi.fn<typeof fetch>(
      (_input, init) =>
        new Promise((_, reject) => {
          const signal = init?.signal as AbortSignal
          seen.push(signal)
          signal.addEventListener('abort', () => reject(new Error('aborted')))
        }),
    )
    return { request, seen }
  }

  it('gives up after 30 seconds and aborts the request, whatever the caller signal does', async () => {
    vi.useFakeTimers()
    const { request, seen } = stalled()
    const outcome = probePayloadRoute('openai-audio', args(request))
    await vi.advanceTimersByTimeAsync(29_999)
    expect(seen[0]?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await expect(outcome).resolves.toBe('failed')
    expect(seen[0]?.aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('stops with the caller signal and clears its timer after an answer', async () => {
    vi.useFakeTimers()
    const caller = new AbortController()
    const { request, seen } = stalled()
    const outcome = probePayloadRoute('openai-audio', args(request, caller.signal))
    caller.abort()
    await expect(outcome).resolves.toBe('failed')
    expect(seen[0]?.aborted).toBe(true)
    const ok = vi.fn<typeof fetch>(async () => new Response('{}', { status: 200 }))
    await expect(probePayloadRoute('openai-audio', args(ok))).resolves.toBe('ok')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('rejects an unknown api instead of throwing synchronously', async () => {
    const pending = probePayloadRoute('nope', args(vi.fn<typeof fetch>()))
    await expect(pending).rejects.toMatchObject({ code: 'CONFIG_INVALID_INPUT' })
  })
})

it('refuses a payload-only account without a usable generic credential', async () => {
  const root = await home()
  const service = createConfigurationService({ home: root, profile: 'local-dev' })
  await expect(service.save(jevAccount())).rejects.toMatchObject({ code: 'CONFIG_CREDENTIAL_REQUIRED' })
  await expect(
    service.save(jevAccount('secret://generic/99999999-9999-4999-8999-999999999999')),
  ).rejects.toMatchObject({ code: 'CONFIG_CREDENTIAL_REQUIRED' })
  expect((await service.get()).revision).toBe(0)
})

it.each([
  'http://localhost/v1',
  'https://replacement.example.invalid/v1',
  'https://localhost:9443/v1',
  'https://localhost/v2',
])('requires an explicit credential before saving a changed endpoint %s', async (baseUrl) => {
  const root = await home()
  const ref = await genericCredential(root)
  const request = vi.fn<typeof fetch>(async () => new Response('', { status: 429 }))
  const service = createConfigurationService({ home: root, profile: 'local-dev', request })
  const saved = await service.save({ ...jevAccount(ref), baseUrl: 'https://localhost/v1' })
  await expect(service.save({ ...jevAccount(), baseUrl, expectedRevision: 1 })).rejects.toMatchObject({
    code: 'CONFIG_CREDENTIAL_REQUIRED',
    field: 'credentialRef',
  })
  expect(await service.get()).toEqual(saved)
  expect(request).not.toHaveBeenCalled()
  await expect(
    service.save({
      ...jevAccount(),
      baseUrl: `${saved.accounts?.[0]?.baseUrl}/`,
      label: 'Renamed',
      expectedRevision: 1,
    }),
  ).resolves.toMatchObject({ revision: 2 })
  await expect(service.save({ ...jevAccount(ref), baseUrl, expectedRevision: 2 })).resolves.toMatchObject({
    revision: 3,
  })
  await service.test({ providerId: 'typesafe-systemone', accountId: 'jev' })
  expect(new Request(request.mock.calls[0]?.[0] ?? '', request.mock.calls[0]?.[1]).url).toBe(
    `${baseUrl}/systemone`,
  )
})

it.each([
  'http://vendor.example.invalid/v1',
  'https://vendor.example.invalid/{tenant}',
  'https://vendor.example.invalid/v1?',
])('refuses an unusable payload-only URL %s without persisting it', async (baseUrl) => {
  const root = await home()
  const ref = await genericCredential(root)
  const service = createConfigurationService({ home: root, profile: 'local-dev' })
  await expect(service.save({ ...jevAccount(ref), baseUrl })).rejects.toMatchObject({
    code: 'CONFIG_INVALID_INPUT',
    field: 'baseUrl',
  })
  expect((await service.get()).revision).toBe(0)
  expect(await service.profileInput()).toEqual({})
  await expect(
    service.save({ ...jevAccount(ref), baseUrl: 'https://vendor.example.invalid/v1' }),
  ).resolves.toMatchObject({ revision: 1 })
  // Old records still load, but cannot be saved or probed with an unusable effective URL.
  const path = join(root, 'profiles', 'local-dev', 'configuration.json')
  const state = JSON.parse(await readFile(path, 'utf8'))
  state.accounts[0].baseUrl = baseUrl
  await writeFile(path, JSON.stringify(state))
  expect((await service.get()).revision).toBe(1)
  await expect(service.save({ ...jevAccount(), expectedRevision: 1 })).rejects.toMatchObject({
    code: 'CONFIG_INVALID_INPUT',
    field: 'baseUrl',
  })
  await expect(service.test({ providerId: 'typesafe-systemone', accountId: 'jev' })).rejects.toMatchObject({
    code: 'CONFIG_INVALID_INPUT',
    field: 'baseUrl',
  })
  expect(await readFile(path, 'utf8')).toBe(JSON.stringify(state))
})

it.each(['http://localhost/v1', 'http://127.0.0.2/v1', 'http://[::1]/v1'])(
  'preserves the adapter loopback HTTP allowance for %s',
  async (baseUrl) => {
    const root = await home()
    const ref = await genericCredential(root)
    await expect(
      createConfigurationService({ home: root, profile: 'local-dev' }).save({ ...jevAccount(ref), baseUrl }),
    ).resolves.toMatchObject({ revision: 1 })
  },
)

it('never lets a payload-only account become the default account', async () => {
  const server = await fixture('deepseek-flash')
  const root = await home()
  const ref = await genericCredential(root)
  const service = createConfigurationService({ home: root, profile: 'local-dev' })
  await service.save({
    providerId: 'deepseek',
    baseUrl: server.baseUrl,
    apiKey: 'sk-test-value',
    model: 'deepseek-flash',
    expectedRevision: 0,
  })
  const saved = await service.save({ ...jevAccount(ref), expectedRevision: 1 })
  expect(saved.defaultAccountId).toBe('legacy-deepseek')
  await expect(
    service.save({ ...jevAccount(ref), makeDefault: true, expectedRevision: 2 }),
  ).rejects.toMatchObject({ code: 'CONFIG_INVALID_INPUT' })
  await expect(
    service.account({ accountId: 'jev', action: 'default', expectedRevision: 2 }),
  ).rejects.toMatchObject({ code: 'CONFIG_INVALID_INPUT' })

  // Removing the chat default leaves no default rather than promoting the payload-only account.
  const removed = await service.account({
    accountId: 'legacy-deepseek',
    action: 'remove',
    expectedRevision: 2,
  })
  expect(removed.defaultAccountId).toBeNull()
  const reloaded = createConfigurationService({ home: root, profile: 'local-dev' })
  expect((await reloaded.get()).defaultAccountId).toBeNull()
  expect((await reloaded.profileInput()).provider?.routes?.[0]?.api).toBe('typesafe-systemone')

  // Enable and disable work, but neither makes the account the default.
  await service.account({ accountId: 'jev', action: 'disable', expectedRevision: 3 })
  expect((await service.profileInput()).provider?.routes).toEqual([])
  const enabled = await service.account({ accountId: 'jev', action: 'enable', expectedRevision: 4 })
  expect(enabled.defaultAccountId).toBeNull()
  expect((await service.profileInput()).provider?.routes).toHaveLength(1)
})

it('saves and reopens from a previously nonexistent nested home without read-side creation', async () => {
  const entry = getApiKeyProvider('openai')
  if (!entry) throw new Error('openai registry entry missing')
  const model = (await entry.createAdapter()).models(entry.route)[0]?.id
  if (!model) throw new Error('openai catalogue is empty')
  const server = await fixture(model)
  const root = join(await home(), 'new-parent', 'new-home')
  const service = createConfigurationService({ home: root, profile: 'local-dev' })
  expect(await service.profileInput()).toEqual({})
  await expect(access(root)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(
    service.save({ providerId: 'openai', baseUrl: server.baseUrl, apiKey: 'first', model }),
  ).resolves.toMatchObject({
    revision: 1,
  })
  await expect(
    createConfigurationService({ home: root, profile: 'local-dev' }).profileInput(),
  ).resolves.toMatchObject({
    adapters: { secrets: { kind: 'file', path: join(root, 'secrets') } },
  })
})

it('keeps the saved configuration when replacement fails and allows a retry', async () => {
  const entry = getApiKeyProvider('openai')
  if (!entry) throw new Error('openai registry entry missing')
  const model = (await entry.createAdapter()).models(entry.route)[0]?.id
  if (!model) throw new Error('openai catalogue is empty')
  const server = await fixture(model)
  const root = await home()
  const service = createConfigurationService({ home: root, profile: 'local-dev' })
  await service.save({ providerId: 'openai', baseUrl: server.baseUrl, apiKey: 'first', model })
  const file = join(root, 'profiles', 'local-dev', 'configuration.json')
  const before = await readFile(file, 'utf8')
  const replace = systemNode.renameWriteThrough
  const fault = vi
    .spyOn(systemNode, 'renameWriteThrough')
    .mockImplementation(async (source, target, options) => {
      if (target === file) throw Object.assign(new Error('injected replacement failure'), { code: 'EACCES' })
      return replace(source, target, options)
    })
  await expect(service.save({ providerId: 'openai', model, expectedRevision: 1 })).rejects.toMatchObject({
    code: 'CONFIG_PERSIST_FAILED',
  })
  expect(await readFile(file, 'utf8')).toBe(before)
  const old = JSON.parse(before).accounts[0].credentialRef as string
  const { createCredentialStore } = await import('../src/adapters/credential-store.js')
  const credentials = createCredentialStore({ root })
  expect(await credentials.read(old.replace(/1$/, '2'))).toBeNull()
  expect((await credentials.read(old))?.kind).toBe('api-key')
  expect(fault).toHaveBeenCalledWith(expect.any(String), file, { noFollow: true })
  await expect(createConfigurationService({ home: root, profile: 'local-dev' }).get()).resolves.toMatchObject(
    {
      revision: 1,
      configured: true,
    },
  )
  fault.mockRestore()
  await expect(service.save({ providerId: 'openai', model, expectedRevision: 1 })).resolves.toMatchObject({
    revision: 2,
  })
})

it.each([401, 403])(
  'keeps the prior revision after an HTTP %i probe and rejects non-compatible endpoint overrides',
  async (status) => {
    const entry = getApiKeyProvider('openai')
    if (!entry) throw new Error('openai registry entry missing')
    const model = (await entry.createAdapter()).models(entry.route)[0]?.id
    if (!model) throw new Error('openai catalogue is empty')
    const server = await fixture(model, status)
    const root = await home()
    const service = createConfigurationService({ home: root, profile: 'local-dev' })
    await expect(
      service.save({ providerId: 'openai', baseUrl: server.baseUrl, apiKey: 'sk-test-value', model }),
    ).rejects.toMatchObject({ code: 'CONFIG_CREDENTIAL_REJECTED' })
    await expect(
      service.test({ providerId: 'openai', baseUrl: server.baseUrl, apiKey: 'sk-test-value' }),
    ).rejects.toMatchObject({ code: 'CONFIG_CREDENTIAL_REJECTED' })
    await expect(service.get()).resolves.toMatchObject({ revision: 0, configured: false, provider: null })
    await expect(
      service.test({ providerId: 'anthropic', baseUrl: 'http://127.0.0.1:1', apiKey: 'sk-test-value' }),
    ).rejects.toMatchObject({ code: 'CONFIG_ENDPOINT_OVERRIDE_UNSUPPORTED' })
  },
)

it('probes the provider default after replacing a saved custom endpoint', async () => {
  const entry = getApiKeyProvider('openai')
  if (!entry) throw new Error('openai registry entry missing')
  const model = (await entry.createAdapter()).models(entry.route)[0]?.id
  if (!model) throw new Error('openai catalogue is empty')
  const requested: string[] = []
  const request: typeof fetch = async (input) => {
    requested.push(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url)
    return new Response(JSON.stringify({ data: [{ id: model }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  const root = await home()
  const service = createConfigurationService({ home: root, profile: 'local-dev', request })
  const customBaseUrl = 'https://gateway.example/v1'
  const modelsEndpoint = (baseUrl: string): string => `${baseUrl.replace(/\/$/, '')}/models`

  await service.save({
    providerId: entry.id,
    baseUrl: customBaseUrl,
    apiKey: 'sk-test-value',
    model,
    expectedRevision: 0,
  })
  expect(requested.at(-1)).toBe(modelsEndpoint(customBaseUrl))

  const restored = await service.save({
    providerId: entry.id,
    baseUrl: entry.baseUrl,
    apiKey: 'sk-test-value',
    model,
    expectedRevision: 1,
  })
  expect(requested.at(-1)).toBe(modelsEndpoint(entry.baseUrl))
  expect(restored.provider?.baseUrl).toBe(entry.baseUrl)
})

function requestsHeaders(requests: IncomingMessage[]): Array<Record<string, string | string[] | undefined>> {
  return requests.map((request) => request.headers)
}

async function savedModelPath(root: string): Promise<string> {
  return join(root, 'profiles', 'local-dev', 'configuration.json')
}

it("a declared thinkingEfforts object overrides the installed catalogue's reasoning capability", async () => {
  const entry = getApiKeyProvider('openai')
  if (!entry) throw new Error('openai registry entry missing')
  const model = (await entry.createAdapter()).models(entry.route)[0]?.id
  if (!model) throw new Error('openai catalogue is empty')
  const server = await fixture(model)
  const root = await home()
  const service = createConfigurationService({ home: root, profile: 'local-dev' })
  await service.save({ providerId: 'openai', baseUrl: server.baseUrl, apiKey: 'sk-test-value', model })

  const configPath = await savedModelPath(root)
  const stored = JSON.parse(await readFile(configPath, 'utf8')) as {
    accounts: Array<{ models: Array<{ id: string; thinkingEfforts?: unknown }> }>
  }
  const row = stored.accounts[0]?.models.find((m) => m.id === model)
  if (!row) throw new Error('saved model missing from stored config')
  row.thinkingEfforts = { high: 'high' }
  await writeFile(configPath, JSON.stringify(stored))

  const reloaded = createConfigurationService({ home: root, profile: 'local-dev' })
  const overlay = await reloaded.profileInput()
  const resolved = overlay.provider?.routes?.[0]?.models?.find((m) => m.id === model)
  expect(resolved).toMatchObject({ reasoning: true, thinkingLevelMap: { high: 'high' } })
})

it('replays the reasoning of a model the known-model table does not have unless reasoning is off', async () => {
  const server = await fixture('gateway-alias')
  const root = await home()
  const service = createConfigurationService({ home: root, profile: 'local-dev' })
  await service.save({
    providerId: 'openai-compatible',
    accountId: 'gateway',
    label: 'gateway',
    baseUrl: server.baseUrl,
    model: 'gateway-alias',
    models: [{ id: 'gateway-alias', name: 'gateway-alias' }],
  } as never)
  const resolved = async (thinkingEfforts?: unknown) => {
    const configPath = await savedModelPath(root)
    const stored = JSON.parse(await readFile(configPath, 'utf8')) as {
      accounts: Array<{ models: Array<{ id: string; thinkingEfforts?: unknown }> }>
    }
    for (const row of stored.accounts[0]?.models ?? []) row.thinkingEfforts = thinkingEfforts
    await writeFile(configPath, JSON.stringify(stored))
    const input = await createConfigurationService({ home: root, profile: 'local-dev' }).profileInput()
    return input.provider?.routes
      ?.flatMap((route) => route.models ?? [])
      .find((model) => model.id === 'gateway-alias')
  }
  const undeclared = await resolved()
  expect(undeclared).toMatchObject({ reasoning: false, thinkingReplay: 'native' })
  expect(await resolved(false)).toEqual({ ...undeclared, thinkingReplay: 'drop' })
  expect(await resolved({ max: 'max' })).toEqual({
    ...undeclared,
    reasoning: true,
    thinkingLevelMap: { max: 'max' },
  })
})

it('a declared thinkingEfforts: false forces off reasoning even for a catalogue model that claims it', async () => {
  const entry = getApiKeyProvider('openai')
  if (!entry) throw new Error('openai registry entry missing')
  const model = (await entry.createAdapter()).models(entry.route)[0]?.id
  if (!model) throw new Error('openai catalogue is empty')
  const server = await fixture(model)
  const root = await home()
  const service = createConfigurationService({ home: root, profile: 'local-dev' })
  await service.save({ providerId: 'openai', baseUrl: server.baseUrl, apiKey: 'sk-test-value', model })

  const configPath = await savedModelPath(root)
  const stored = JSON.parse(await readFile(configPath, 'utf8')) as {
    accounts: Array<{ models: Array<{ id: string; thinkingEfforts?: unknown }> }>
  }
  const row = stored.accounts[0]?.models.find((m) => m.id === model)
  if (!row) throw new Error('saved model missing from stored config')
  row.thinkingEfforts = false
  await writeFile(configPath, JSON.stringify(stored))

  const reloaded = createConfigurationService({ home: root, profile: 'local-dev' })
  const overlay = await reloaded.profileInput()
  const resolved = overlay.provider?.routes?.[0]?.models?.find((m) => m.id === model)
  expect(resolved?.reasoning).toBe(false)
  expect(Object.hasOwn(resolved ?? {}, 'thinkingLevelMap')).toBe(false)
})

it('an empty thinkingEfforts object is rejected as corrupt state, not silently treated as no override', async () => {
  const entry = getApiKeyProvider('openai')
  if (!entry) throw new Error('openai registry entry missing')
  const model = (await entry.createAdapter()).models(entry.route)[0]?.id
  if (!model) throw new Error('openai catalogue is empty')
  const server = await fixture(model)
  const root = await home()
  const service = createConfigurationService({ home: root, profile: 'local-dev' })
  await service.save({ providerId: 'openai', baseUrl: server.baseUrl, apiKey: 'sk-test-value', model })

  const configPath = await savedModelPath(root)
  const stored = JSON.parse(await readFile(configPath, 'utf8')) as {
    accounts: Array<{ models: Array<{ id: string; thinkingEfforts?: unknown }> }>
  }
  const row = stored.accounts[0]?.models.find((m) => m.id === model)
  if (!row) throw new Error('saved model missing from stored config')
  row.thinkingEfforts = {}
  await writeFile(configPath, JSON.stringify(stored))

  const reloaded = createConfigurationService({ home: root, profile: 'local-dev' })
  await expect(reloaded.profileInput()).rejects.toMatchObject({ code: 'CONFIG_INVALID_STATE' })
})

it('fails closed on a damaged configuration file, names it, and leaves it unchanged', async () => {
  const entry = getApiKeyProvider('openai')
  if (!entry) throw new Error('openai registry entry missing')
  const model = (await entry.createAdapter()).models(entry.route)[0]?.id
  if (!model) throw new Error('openai catalogue is empty')
  const server = await fixture(model)
  const root = await home()
  const service = createConfigurationService({ home: root, profile: 'local-dev' })
  await service.save({ providerId: 'openai', baseUrl: server.baseUrl, apiKey: 'sk-test-value', model })
  const configPath = await savedModelPath(root)
  await writeFile(configPath, '{"accounts":')

  const reloaded = createConfigurationService({ home: root, profile: 'local-dev' })
  const failure = await reloaded.profileInput().catch((error: unknown) => error)
  expect(failure).toMatchObject({ code: 'CONFIG_INVALID_STATE', file: configPath })
  expect((failure as Error).message).toContain(configPath)
  expect((failure as Error).message).toContain('left unchanged')
  expect(await readFile(configPath, 'utf8')).toBe('{"accounts":')
})

it('isolates two same-type accounts across disk reload, routes, credentials and account operations', async () => {
  const entry = getApiKeyProvider('openai')
  if (!entry) throw new Error('catalogue')
  const [m1, m2] = (await entry.createAdapter()).models(entry.route)
  if (!m1 || !m2) throw new Error('catalogue needs two models')
  const a = await fixture(m1.id),
    b = await fixture(m2.id)
  const root = await home()
  const service = createConfigurationService({ home: root, profile: 'local-dev' })
  const first = await service.save({
    accountId: 'work',
    label: 'Work',
    providerId: 'openai',
    baseUrl: a.baseUrl,
    apiKey: 'key-work',
    model: m1.id,
    expectedRevision: 0,
  })
  const oldProfile = await service.profileInput()
  const second = await service.save({
    accountId: 'personal',
    label: 'Personal',
    providerId: 'openai',
    baseUrl: b.baseUrl,
    apiKey: 'key-personal',
    model: m2.id,
    expectedRevision: first.revision,
  })
  expect(second.accounts).toHaveLength(2)
  expect(second.defaultAccountId).toBe('work')
  const reloaded = createConfigurationService({ home: root, profile: 'local-dev' })
  expect(await reloaded.get()).toEqual(second)
  const routes = (await reloaded.profileInput()).provider?.routes ?? []
  expect(routes.map((row) => [row.route, row.baseUrl, row.models?.[0]?.id])).toEqual([
    ['account-work', a.baseUrl, m1.id],
    ['account-personal', b.baseUrl, m2.id],
  ])
  expect(new Set(routes.map((row) => row.credentialRef)).size).toBe(2)
  expect(JSON.stringify(second)).not.toMatch(/key-work|key-personal|secret:\/\//)
  await service.test({ accountId: 'work', providerId: 'openai' })
  await service.test({ accountId: 'personal', providerId: 'openai' })
  expect(a.requests.at(-1)?.headers.authorization).toBe('Bearer key-work')
  expect(b.requests.at(-1)?.headers.authorization).toBe('Bearer key-personal')
  const requestsBefore = b.requests.length
  await expect(
    service.test({ accountId: 'work', providerId: 'openai', baseUrl: b.baseUrl }),
  ).rejects.toMatchObject({ code: 'CONFIG_CREDENTIAL_REQUIRED' })
  expect(b.requests).toHaveLength(requestsBefore)
  await expect(
    service.test({ accountId: 'fresh', providerId: 'openai', baseUrl: b.baseUrl }),
  ).resolves.toMatchObject({ verified: false })
  expect(b.requests).toHaveLength(requestsBefore)
  await expect(
    service.account({ accountId: 'work', action: 'remove', expectedRevision: 2 }),
  ).rejects.toMatchObject({ code: 'CONFIG_INVALID_INPUT' })
  await expect(
    service.account({ accountId: 'personal', action: 'default', expectedRevision: 1 }),
  ).rejects.toMatchObject({ code: 'CONFIG_REVISION_CONFLICT' })
  const selected = await service.account({ accountId: 'personal', action: 'default', expectedRevision: 2 })
  expect(selected.provider?.route).toBe('account-personal')
  await service.account({ accountId: 'work', action: 'disable', expectedRevision: 3 })
  expect((await service.profileInput()).provider?.routes).toHaveLength(1)
  await service.account({ accountId: 'work', action: 'enable', expectedRevision: 4 })
  expect((await service.profileInput()).provider?.routes).toHaveLength(2)
  // Removing an account clears the auxiliary slots on its route, as clearing them in settings would:
  // fast goes back to following the default account, the verifier becomes an explicit "none".
  const personalVerifier = { route: 'account-personal', model: m2.id }
  await service.saveModelSlots({
    revision: 5,
    slots: { fast: { route: 'account-work', model: m1.id }, verifier: personalVerifier },
  })
  await service.account({ accountId: 'work', action: 'remove', expectedRevision: 6 })
  expect((await service.modelSlots()).slots).toEqual({ verifier: personalVerifier })
  const empty = await service.account({ accountId: 'personal', action: 'remove', expectedRevision: 7 })
  expect((await service.modelSlots()).slots).toEqual({ verifier: null })
  expect(empty).toMatchObject({ configured: false, accounts: [], defaultAccountId: null })
  expect(await reloaded.get()).toEqual(empty)
  // Existing sessions retain their immutable credential snapshot after configuration deletion.
  const ref = oldProfile.provider?.routes?.[0]?.credentialRef
  if (!ref) throw new Error('missing old ref')
  expect(await createCredentialStore({ root }).read(ref)).toMatchObject({ value: 'key-work' })
})

it('refuses a saved configuration in the removed single-provider format and leaves the file alone', async () => {
  const { mkdir, writeFile } = await import('node:fs/promises')
  const root = await home()
  const profile = 'local-dev'
  const dir = join(root, 'profiles', profile),
    file = join(dir, 'configuration.json')
  await mkdir(dir, { recursive: true })
  const original = JSON.stringify({
    version: 1,
    profile,
    revision: 1,
    provider: {
      id: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-test',
      models: [{ id: 'gpt-test', name: 'Test' }],
    },
  })
  await writeFile(file, original)
  const service = createConfigurationService({ home: root, profile })
  await expect(service.get()).rejects.toMatchObject({ code: 'CONFIG_INVALID_STATE' })
  expect(await readFile(file, 'utf8')).toBe(original)
})

it('does not read a provider choice from the removed onboarding selection file', async () => {
  const { mkdir, writeFile } = await import('node:fs/promises')
  const root = await home()
  const profile = 'local-dev'
  const dir = join(root, 'profiles', profile)
  await mkdir(dir, { recursive: true })
  await writeFile(
    join(dir, 'onboarding-selection.json'),
    JSON.stringify({
      version: 1,
      profile,
      route: 'openai',
      model: 'gpt-test',
      thinking: 'off',
      credentialRef: 'x',
    }),
  )
  const service = createConfigurationService({ home: root, profile })
  expect((await service.get()).accounts ?? []).toEqual([])
})

it('refuses a retired permission-as-recipe default before saving', async () => {
  const root = await home()
  const service = createConfigurationService({ home: root, profile: 'local-dev' })
  await expect(
    service.saveSessionDefaults({ revision: 0, defaults: { preset: 'full-access' } }),
  ).rejects.toThrow(/Retired.*clean home/)
  expect(await service.sessionDefaults()).toEqual({ revision: 0, defaults: {} })
})

it('persists session defaults in existing configuration with cross-instance revision checks', async () => {
  const root = await home()
  const service = createConfigurationService({ home: root, profile: 'local-dev' })
  const defaults = {
    preset: 'minimal',
    permission: 'read-only' as const,
    providers: {
      loop: { provider: 'workflow', version: '1.0.0' },
      'model-adapter': { provider: 'adapter', version: '2.0.0' },
    },
    model: 'model',
  }
  expect(await service.sessionDefaults()).toEqual({ revision: 0, defaults: {} })
  await expect(service.saveSessionDefaults({ revision: 0, defaults })).resolves.toEqual({
    revision: 1,
    defaults,
  })
  const reloaded = createConfigurationService({ home: root, profile: 'local-dev' })
  expect(await reloaded.sessionDefaults()).toEqual({ revision: 1, defaults })
  expect(await reloaded.profileInput()).toEqual({})
  await expect(reloaded.saveSessionDefaults({ revision: 0, defaults: {} })).rejects.toMatchObject({
    code: 'CONFIG_REVISION_CONFLICT',
  })
  await expect(
    reloaded.saveSessionDefaults({
      revision: 1,
      defaults: { providers: { loop: { provider: '', version: '1' } } },
    }),
  ).rejects.toMatchObject({ code: 'CONFIG_INVALID_INPUT' })
  await service.saveSessionDefaults({ revision: 1, defaults: {} })
  expect(await reloaded.sessionDefaults()).toEqual({ revision: 2, defaults: {} })
})

it('persists child engines beside session defaults and drops invalid fields', async () => {
  const { DISABLED_CHILD_ENGINES } = await import('@agnes/protocol')
  const root = await home()
  const service = createConfigurationService({ home: root, profile: 'local-dev' })
  const file = join(root, 'profiles', 'local-dev', 'configuration.json')
  const engines = structuredClone(DISABLED_CHILD_ENGINES)
  engines.codex = { ...engines.codex, enabled: true, command: 'codex', allow: ['codex'] }
  expect(await service.childEngines()).toEqual({ revision: 0, engines: DISABLED_CHILD_ENGINES })
  await expect(
    service.saveChildEngines({
      revision: 0,
      engines: { ...engines, codex: { ...engines.codex, command: '', allow: [] } },
    }),
  ).rejects.toMatchObject({ code: 'CONFIG_INVALID_INPUT' })
  await expect(
    service.saveChildEngines({
      revision: 0,
      engines: { ...engines, codex: { ...engines.codex, allow: [] } },
    }),
  ).rejects.toMatchObject({ code: 'CONFIG_INVALID_INPUT' })
  expect((await service.childEngines()).revision).toBe(0)
  await expect(service.saveChildEngines({ revision: 0, engines })).resolves.toEqual({ revision: 1, engines })
  await service.saveChildEngines({
    revision: 1,
    engines: {
      ...engines,
      codex: { ...engines.codex, env: { SECRET: 'super-secret' } },
    },
  } as never)
  expect(await readFile(file, 'utf8')).not.toContain('super-secret')
  await service.saveSessionDefaults({ revision: 2, defaults: { preset: 'minimal' } })
  expect((await service.childEngines()).engines.codex).toMatchObject({ enabled: true, allow: ['codex'] })
  await service.saveChildEngines({ revision: 3, engines })
  expect(await service.sessionDefaults()).toEqual({ revision: 4, defaults: { preset: 'minimal' } })
  const stored = JSON.parse(await readFile(file, 'utf8')) as { childEngines?: unknown }
  stored.childEngines = { broken: true }
  await writeFile(file, JSON.stringify(stored))
  const reloaded = createConfigurationService({ home: root, profile: 'local-dev' })
  expect(await reloaded.sessionDefaults()).toEqual({ revision: 4, defaults: { preset: 'minimal' } })
  expect((await reloaded.childEngines()).engines.codex.enabled).toBe(false)
  await expect(reloaded.saveChildEngines({ revision: 0, engines })).rejects.toMatchObject({
    code: 'CONFIG_REVISION_CONFLICT',
  })
})

it.runIf(process.getuid !== undefined).each([0o500, 0o755])(
  'refuses secrets directory mode %o with actionable errors and safe diagnostics',
  async (mode) => {
    const server = await fixture('deepseek-flash')
    const root = await home()
    const directory = join(root, 'secrets')
    await mkdir(directory, { mode: 0o700 })
    await chmod(directory, mode)
    const service = createConfigurationService({ home: root, profile: 'local-dev' })
    const input = { providerId: 'deepseek', baseUrl: server.baseUrl, apiKey: 'sk-test-value' }
    await expect(
      service.save({ ...input, model: 'deepseek-flash', expectedRevision: 0 }),
    ).rejects.toMatchObject({
      code: 'CONFIG_CREDENTIAL_PERMISSIONS',
      message: expect.stringContaining('0700'),
      credential: {
        part: 'secrets',
        check: 'mode',
        mode: mode.toString(8).padStart(4, '0'),
        expectedMode: '0700',
      },
    })
    expect((await service.get()).revision).toBe(0)
    expect((await lstat(directory)).mode & 0o7777).toBe(mode)
    const audit = await readFile(join(root, 'data', 'audit', 'configuration.jsonl'), 'utf8')
    expect(audit).not.toContain(input.apiKey)
    expect(JSON.parse(audit.trim())).toMatchObject({
      kind: 'daemon.request_failed',
      detail: {
        operation: 'write',
        errorClass: 'CredentialStoreError',
        errorCode: 'CREDENTIAL_STORE_UNSAFE',
        reason: 'mode',
        path: directory,
      },
    })
    await chmod(directory, 0o700)
    await service.save({ ...input, model: 'deepseek-flash', expectedRevision: 0 })
    await chmod(directory, mode)
    expect((await service.get()).accounts?.[0]).toMatchObject({
      credentialConfigured: false,
      credentialIssue: 'CONFIG_CREDENTIAL_UNREADABLE',
    })
    expect((await service.profileInput()).provider?.routes).toEqual([])
    // An unavailable credential degrades reads only; writes retain their permission refusal.
    await expect(
      service.save({ ...input, model: 'deepseek-flash', expectedRevision: 1 }),
    ).rejects.toMatchObject({ code: 'CONFIG_CREDENTIAL_PERMISSIONS' })
    await service.get()
    const records = (await readFile(join(root, 'data', 'audit', 'configuration.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    expect(records.at(-1)).toMatchObject({ detail: { operation: 'read', path: directory, reason: 'mode' } })
    await chmod(directory, 0o700)
  },
)

it.runIf(process.getuid !== undefined).each([
  ['EROFS', 'CONFIG_CREDENTIAL_READ_ONLY'],
  ['EACCES', 'CONFIG_CREDENTIAL_PERMISSIONS'],
  ['ENOSPC', 'CONFIG_CREDENTIAL_NO_SPACE'],
])('reports %s without leaking exception text or publishing an account', async (osCode, code) => {
  const server = await fixture('deepseek-flash')
  const root = await home()
  const directory = join(root, 'secrets')
  const original = (await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')).mkdir
  vi.spyOn(fsPromises, 'mkdir').mockImplementation(async (path, options) => {
    if (path === directory) throw Object.assign(new Error('private exception marker'), { code: osCode })
    return original(path, options)
  })
  const service = createConfigurationService({ home: root, profile: 'local-dev' })
  await expect(
    service.save({
      providerId: 'deepseek',
      baseUrl: server.baseUrl,
      apiKey: 'sk-test-value',
      model: 'deepseek-flash',
      expectedRevision: 0,
    }),
  ).rejects.toMatchObject({ code })
  expect((await service.get()).revision).toBe(0)
  const audit = await readFile(join(root, 'data', 'audit', 'configuration.jsonl'), 'utf8')
  expect(JSON.parse(audit.trim())).toMatchObject({
    detail: { errorClass: 'CredentialStoreError', reason: 'io', osCode, path: directory },
  })
  expect(audit).not.toContain('private exception marker')
  expect(audit).not.toContain('sk-test-value')
})

it.each([
  ['openai', 'the cheapest priced model'],
  ['agnes-ai', 'the first light-tier model when the provider publishes no prices'],
] as const)('follows %s for an unset fast slot: %s', async (providerId, _rule) => {
  const entry = getApiKeyProvider(providerId)
  if (!entry) throw new Error(`${providerId} registry entry missing`)
  const records = (await entry.createAdapter()).models(entry.route)
  const price = (id: string) => {
    const cost = records.find((record) => record.id === id)?.cost
    return cost ? cost.input + cost.output : 0
  }
  // The default model is deliberately not the expected answer.
  const model = records.some((record) => price(record.id) > 0)
    ? [...records].sort((a, b) => price(b.id) - price(a.id))[0]?.id
    : records.find((record) => !record.id.includes('flash'))?.id
  if (!model) throw new Error(`${providerId} catalogue is empty`)

  const root = await home()
  const service = createConfigurationService({
    home: root,
    profile: 'local-dev',
    request: async () => Response.json({ data: records.map((r) => ({ id: r.id })) }),
  })
  expect(await service.modelSlots()).toEqual({ revision: 0, slots: {} })
  const saved = await service.save({
    providerId,
    baseUrl: entry.baseUrl,
    apiKey: 'sk-test-value',
    model,
    expectedRevision: 0,
  })
  const account = saved.accounts?.[0]
  if (!account) throw new Error('account was not saved')
  const ids = account.models.map((row) => row.id)
  const priced = ids.filter((id) => price(id) > 0)
  const expected = priced.length
    ? priced.reduce((cheapest, id) => (price(id) < price(cheapest) ? id : cheapest))
    : ids.find((id) => id.includes('flash'))
  if (!expected) throw new Error('the catalogue offers no model to follow')
  expect(expected).not.toBe(model)
  const auto = { fast: { accountId: account.accountId, route: account.route, model: expected } }
  expect(await service.modelSlots()).toEqual({ revision: 1, slots: {}, auto })

  // The verifier is never automatic, and choosing it leaves the fast slot following the account.
  const verifier = { route: account.route, model }
  expect(await service.saveModelSlots({ revision: 1, slots: { verifier }, auto })).toEqual({
    revision: 2,
    slots: { verifier },
    auto,
  })
  // An explicit model and an explicit "none" are both the person's choice.
  expect(await service.saveModelSlots({ revision: 2, slots: { fast: verifier } })).toEqual({
    revision: 3,
    slots: { fast: verifier },
  })
  expect(await service.saveModelSlots({ revision: 3, slots: { fast: null } })).toEqual({
    revision: 4,
    slots: { fast: null },
  })
  // Without a usable default account there is nothing to follow.
  await service.saveModelSlots({ revision: 4, slots: {} })
  await service.account?.({ accountId: account.accountId, action: 'disable', expectedRevision: 5 })
  expect((await service.modelSlots()).auto).toBeUndefined()
})

it('persists explicit auxiliary defaults under the shared revision without changing provider selection', async () => {
  const root = await home()
  const service = createConfigurationService({ home: root, profile: 'local-dev' })
  expect(await service.modelSlots()).toEqual({ revision: 0, slots: {} })
  const slots = { fast: { route: 'local', model: 'reviewer' }, verifier: null }
  expect(await service.saveModelSlots({ revision: 0, slots })).toEqual({ revision: 1, slots })
  expect(await service.profileInput()).toEqual({})
  const reopened = createConfigurationService({ home: root, profile: 'local-dev' })
  expect(await reopened.modelSlots()).toEqual({ revision: 1, slots })
  await expect(reopened.saveModelSlots({ revision: 0, slots: {} })).rejects.toMatchObject({
    code: 'CONFIG_REVISION_CONFLICT',
  })
  await expect(
    reopened.saveModelSlots({
      revision: 1,
      slots: { primary: { route: 'local', model: 'reviewer' } },
    } as never),
  ).rejects.toMatchObject({ code: 'CONFIG_INVALID_INPUT' })
  const saved = await reopened.saveSessionDefaults({ revision: 1, defaults: {} })
  expect((await reopened.modelSlots()).slots).toEqual(slots)
  expect(saved.revision).toBe(2)
  expect(await reopened.saveModelSlots({ revision: 2, slots: { fast: null, verifier: null } })).toEqual({
    revision: 3,
    slots: { fast: null, verifier: null },
  })
})

it.each(['missing', 'unreadable'] as const)(
  'excludes a %s default credential, falls back only to a configured account, and recovers on save',
  async (failure) => {
    const entry = getApiKeyProvider('openai')
    if (!entry) throw new Error('openai registry entry missing')
    const model = (await entry.createAdapter()).models(entry.route)[0]?.id
    if (!model) throw new Error('model missing')
    const server = await fixture(model)
    const root = await home()
    const service = createConfigurationService({ home: root, profile: 'local-dev' })
    const input = { providerId: 'openai', baseUrl: server.baseUrl, model }
    await service.save({ ...input, accountId: 'work', apiKey: 'test-work-key' })
    await service.save({ ...input, accountId: 'personal', apiKey: 'test-person-key' })
    const original = await service.profileInput()
    const [work, personal] = original.provider?.routes ?? []
    if (!work?.credentialRef || !personal?.credentialRef) throw new Error('account routes missing')
    const store = createCredentialStore({ root })
    if (failure === 'missing') await store.remove(work.credentialRef)
    else {
      // Malformed credential bytes are unreadable and must never enter an audit message.
      const name = work.credentialRef.split('/').at(-1)
      if (!name) throw new Error('credential name missing')
      await writeFile(join(root, 'secrets', 'openai', name), 'test-bad-key', { mode: 0o600 })
    }
    const reloaded = createConfigurationService({ home: root, profile: 'local-dev' })
    const degraded = await reloaded.profileInput()
    expect(degraded.provider?.routes?.map((row) => row.route)).toEqual([personal.route])
    const status = await reloaded.get()
    expect(status).toMatchObject({
      configured: true,
      defaultAccountId: 'personal',
      provider: { route: personal.route },
    })
    expect(status.accounts?.find((row) => row.accountId === 'work')).toMatchObject({
      enabled: true,
      credentialConfigured: false,
      credentialIssue: failure === 'missing' ? 'CONFIG_CREDENTIAL_REQUIRED' : 'CONFIG_CREDENTIAL_UNREADABLE',
    })
    // Availability never rewrites the saved preference or increments a revision.
    expect(JSON.parse(await readFile(await savedModelPath(root), 'utf8')).defaultAccountId).toBe('work')
    expect(status.revision).toBe(2)
    await store.remove(personal.credentialRef)
    expect((await reloaded.profileInput()).provider).toMatchObject({ routes: [], catalog: { include: [] } })
    expect(await reloaded.get()).toMatchObject({ configured: false, defaultAccountId: null, provider: null })
    const restored = await reloaded.save({
      ...input,
      accountId: 'work',
      apiKey: 'test-new-key',
      expectedRevision: 2,
    })
    expect(restored).toMatchObject({ configured: true, defaultAccountId: 'work', revision: 3 })
    expect((await reloaded.profileInput()).provider?.routes?.map((row) => row.route)).toEqual([work.route])
    const audit = await readFile(join(root, 'data', 'audit', 'configuration.jsonl'), 'utf8').catch(() => '')
    expect(audit + JSON.stringify([status, degraded, restored])).not.toMatch(/test-(work|person|new|bad)-key/)
  },
)

it.each([{ id: 'vision', input_modalities: ['text', 'image'] }, { id: 'gpt-6.2-astra' }])(
  'sends native image input for $id and keeps explicit choices through retesting and reopening',
  async (model) => {
    const server = await fixture([model, { id: 'plain' }])
    const root = await home()
    const service = createConfigurationService({ home: root, profile: 'local-dev' })
    const account = { providerId: 'openai-compatible', accountId: 'vision', baseUrl: server.baseUrl }
    const found = await service.test(account)
    expect(found.models[0]).toMatchObject({ input: ['text', 'image'] })
    expect(found.models[1]).not.toHaveProperty('input')
    await service.save({ ...account, model: model.id, models: found.models })
    let reopened = createConfigurationService({ home: root, profile: 'local-dev' })
    const route = (await reopened.profileInput()).provider!.routes![0]!
    expect(route.models?.[0]?.input).toEqual(['text', 'image'])
    let received: unknown
    const endpoint = createServer(async (request, response) => {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      received = JSON.parse(Buffer.concat(chunks).toString())
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end(
        'data: {"id":"local-image","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"seen"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      )
    })
    servers.push(endpoint)
    await new Promise<void>((resolve) => endpoint.listen(0, '127.0.0.1', resolve))
    const address = endpoint.address() as { port: number }
    const adapter = new PiAdapter({
      manualRoutes: [{ ...route, baseUrl: `http://127.0.0.1:${address.port}/v1`, models: route.models! }],
      maxRetries: 0,
    })
    adapter.bindCredential(route.route, 'synthetic-test-key')
    const png =
      'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAAAAAA6mKC9AAAADUlEQVR4nGNgGAXIAAABEAABoJMRpQAAAABJRU5ErkJggg=='
    const events = []
    for await (const event of adapter.stream(
      route.route,
      fakeRequest({
        route: route.route,
        model: model.id,
        messages: [{ role: 'user', content: [{ type: 'image', mimeType: 'image/png', data: png }] }],
      }),
      {
        signal: new AbortController().signal,
        toolNames: [],
        sessionKey: 'image-test',
        timeoutMs: { firstToken: 5000, total: 10000 },
      },
    ))
      events.push(event)
    expect(
      events.some((event) => event.type === 'error'),
      JSON.stringify(events),
    ).toBe(false)
    expect(JSON.stringify(received)).toContain(`data:image/png;base64,${png}`)
    expect(JSON.stringify(received)).toContain('image_url')
    await reopened.save({
      ...account,
      model: model.id,
      models: [{ ...found.models[0]!, input: ['text'], inputUserOverride: true }],
    } as never)
    reopened = createConfigurationService({ home: root, profile: 'local-dev' })
    expect((await reopened.test(account)).models[0]?.input).toEqual(['text'])
    expect((await reopened.get()).accounts?.[0]?.models[0]?.input).toEqual(['text'])
    expect((await reopened.profileInput()).provider?.routes?.[0]?.models?.[0]?.input).toEqual(['text'])
    const before = (await reopened.get()).revision
    for (const input of [[], ['audio'], ['text', 'text']])
      await expect(
        reopened.save({
          ...account,
          model: model.id,
          models: [{ id: model.id, name: model.id, input }],
        } as never),
      ).rejects.toMatchObject({ code: 'CONFIG_INVALID_INPUT' })
    expect((await reopened.get()).revision).toBe(before)
  },
)

it('inherits image input from the matching official catalogue, else from the catalogues that know the id', async () => {
  const entry = getApiKeyProvider('moonshotai-cn')!
  const model = (await entry.createAdapter()).models(entry.route).find((m) => m.id === 'kimi-k3')!
  const service = createConfigurationService({
    home: await home(),
    profile: 'local-dev',
    request: async () => Response.json({ data: [{ id: model.id }, { id: 'no-catalogue-knows-this' }] }),
  })
  const found = await service.test({ providerId: 'openai-compatible', baseUrl: entry.baseUrl })
  expect(found.models[0]?.input).toEqual(['text', 'image'])
  // A gateway whose list names models but not their inputs (llm.sg) takes what the catalogues know.
  const gateway = await service.test({
    providerId: 'openai-compatible',
    baseUrl: 'https://gateway.invalid/v1',
  })
  expect(gateway.models[0]?.input).toEqual(['text', 'image'])
  // Its capacity comes from the same catalogue entry rather than the 128K default.
  expect(gateway.models[0]).toMatchObject({ contextWindow: model.contextWindow, maxTokens: model.maxTokens })
  expect(model.contextWindow).not.toBe(128_000)
  // An id no catalogue knows keeps the text fallback and the default capacity.
  expect(gateway.models[1]).not.toHaveProperty('input')
  expect(gateway.models[1]).toMatchObject({ contextWindow: 128_000, maxTokens: 8_192 })
})

it('applies known vision defaults to a saved compatible account without rewriting it', async () => {
  const service = createConfigurationService({
    home: await home(),
    profile: 'local-dev',
    request: async () => Response.json({ data: [{ id: 'kimi-k3' }] }),
  })
  const gateway = { providerId: 'openai-compatible', baseUrl: 'https://gateway.invalid/v1' }
  // An account saved before inputs were inferred by id declares none for its model.
  await service.save({
    ...gateway,
    model: 'kimi-k3',
    models: [{ id: 'kimi-k3', name: 'kimi-k3', contextWindow: 128_000, maxTokens: 8_192 }],
  } as never)
  expect((await service.get()).accounts?.[0]?.models[0]).not.toHaveProperty('input')
  expect((await service.profileInput()).provider?.routes?.[0]?.models?.[0]?.input).toEqual(['text', 'image'])
  expect((await service.test(gateway)).models[0]?.input).toEqual(['text', 'image'])
})

it('projects installed input types and permits only named per-model input overrides', async () => {
  const entry = getApiKeyProvider('openai')!
  const record = (await entry.createAdapter()).models(entry.route).find((m) => m.input.includes('image'))!

  const root = await home()
  const service = createConfigurationService({
    home: root,
    profile: 'local-dev',
    request: async () => Response.json({ data: [{ id: record.id }] }),
  })
  const account = { providerId: 'openai', baseUrl: entry.baseUrl, apiKey: 'test-key', model: record.id }
  expect((await service.test(account)).models.find((m) => m.id === record.id)?.input).toEqual(record.input)
  await service.save({
    ...account,
    models: [{ id: record.id, name: record.name, input: ['text'] }],
  } as never)
  expect(
    (await service.profileInput()).provider?.routes?.[0]?.models?.find((m) => m.id === record.id)?.input,
  ).toEqual(['text'])

  // A pre-upgrade catalogue save stored the choice without an explicit provenance flag.
  const path = await savedModelPath(root)
  const stored = JSON.parse(await readFile(path, 'utf8'))
  const legacy = stored.accounts[0].models.find((model: { id: string }) => model.id === record.id)
  expect(legacy.inputUserOverride).toBeUndefined()
  delete legacy.maxTokens
  await writeFile(path, JSON.stringify(stored))
  const reopened = createConfigurationService({
    home: root,
    profile: 'local-dev',
    request: async () => Response.json({ data: [{ id: record.id }] }),
  })
  expect((await reopened.test(account)).models.find((model) => model.id === record.id)?.input).toEqual([
    'text',
  ])
})

it('applies model input edits alongside a rename and rejects malformed rename writes without publishing', async () => {
  const root = await home()
  const service = createConfigurationService({ home: root, profile: 'local-dev' })
  const account = {
    providerId: 'openai-compatible',
    accountId: 'renamed',
    baseUrl: 'http://127.0.0.1:1/v1',
    model: 'vision',
  }
  await service.save({ ...account, models: [{ id: 'vision', name: 'vision', input: ['text', 'image'] }] })
  await service.save({
    ...account,
    label: 'Renamed',
    models: [{ id: 'vision', name: 'vision', input: ['text'] }],
  })
  expect((await service.get()).accounts?.[0]?.models[0]?.input).toEqual(['text'])
  const before = await service.get()
  for (const input of [[], ['audio'], ['image', 'image']]) {
    await expect(
      service.save({
        ...account,
        label: 'Another name',
        models: [{ id: 'vision', name: 'vision', input }],
      } as never),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID_INPUT' })
    expect(await service.get()).toEqual(before)
  }
})

it('accepts prototype-named model IDs without inferring inherited object properties as input', async () => {
  const server = await fixture([
    { id: 'vision', input_modalities: ['text', 'image'] },
    'constructor',
    'toString',
    '__proto__',
  ])
  const service = createConfigurationService({ home: await home(), profile: 'local-dev' })
  const result = await service.test({ providerId: 'openai-compatible', baseUrl: server.baseUrl })
  expect(result.models.map((model) => [model.id, model.input])).toEqual([
    ['vision', ['text', 'image']],
    ['constructor', undefined],
    ['toString', undefined],
    ['__proto__', undefined],
  ])
})

it('inherits official image defaults for an existing account without rewriting or relisting its saved models', async () => {
  const root = await home()
  const service = createConfigurationService({
    home: root,
    profile: 'local-dev',
    request: async () => Response.json({ data: [{ id: 'kimi-k3' }] }),
  })
  const account = {
    providerId: 'openai-compatible',
    accountId: 'old-kimi',
    baseUrl: 'https://api.moonshot.cn/v1',
    model: 'kimi-k3',
    apiKey: 'sk-test-value',
  }
  await service.save({ ...account, models: [{ id: 'kimi-k3', name: 'Kimi', contextWindow: 1048576 }] })
  const file = join(root, 'profiles', 'local-dev', 'configuration.json')
  const before = await readFile(file, 'utf8')
  const reopened = createConfigurationService({ home: root, profile: 'local-dev' })
  expect((await reopened.get()).accounts?.[0]?.models[0]?.input).toEqual(['text', 'image'])
  expect((await reopened.profileInput()).provider?.routes?.[0]?.models?.[0]?.input).toEqual(['text', 'image'])
  expect(await readFile(file, 'utf8')).toBe(before)
})

it.each(['https://litellm-sa.agnes-ai.cn/sys1/v1', 'https://agrouter-sg.agnes-ai.com/sa/sys1/v1'])(
  'probes Agnes Sys1 at %s with a typed synthetic question',
  async (baseUrl) => {
    const model = 'agnes-sys1-1.0'
    const requests: Request[] = []
    const request: typeof fetch = async (input, init) => {
      requests.push(new Request(input, init))
      return Response.json({
        model,
        answers: { ping: { type: 'noul', noul: 0.99 } },
        usage: { input_tokens: 10, output_tokens: 0 },
      })
    }
    await expect(
      probePayloadRoute('agnes-sys1', {
        baseUrl,
        model,
        request,
        credential: 'sys1-test-key',
        signal: new AbortController().signal,
      }),
    ).resolves.toBe('ok')
    expect(requests).toHaveLength(1)
    const [sent] = requests
    if (sent === undefined) throw new Error('probe sent no request')
    expect(sent.method).toBe('POST')
    expect(sent.url).toBe(`${baseUrl}/systemone`)
    expect(sent.headers.get('authorization')).toBe('Bearer sys1-test-key')
    expect(await sent.json()).toEqual({
      model,
      state: 'The system is ready.',
      questions: { ping: { type: 'noul', instructions: 'Is it ready?' } },
    })
  },
)

it('lists image and video models for dedicated media accounts using either raw apiKey or reused account credential', async () => {
  const server = await fixture([{ id: 'gpt-image-2' }, { id: 'sora-2' }, { id: 'dall-e-3' }])
  const root = await home()
  const service = createConfigurationService({ home: root, profile: 'local-dev' })

  const direct = await service.test({
    providerId: 'agnes-media-image',
    baseUrl: server.baseUrl,
    apiKey: 'media-test-key',
  })
  expect(direct.verified).toBe(true)
  expect(direct.models.map((m) => m.id)).toEqual(['gpt-image-2', 'sora-2', 'dall-e-3'])

  await service.save({
    providerId: 'openai-compatible',
    accountId: 'relay',
    baseUrl: server.baseUrl,
    apiKey: 'relay-test-key',
    model: 'relay-chat',
    models: [{ id: 'relay-chat', name: 'Relay chat' }],
  })
  const reused = await service.test({
    providerId: 'agnes-media-image',
    baseUrl: server.baseUrl,
    credentialRef: 'account://relay',
  })
  expect(reused.verified).toBe(true)
  expect(reused.models.map((m) => m.id)).toEqual(['gpt-image-2', 'sora-2', 'dall-e-3'])

  await service.save({
    providerId: 'agnes-media-image',
    accountId: 'media-reused',
    label: 'Media Reused',
    baseUrl: server.baseUrl,
    credentialRef: 'account://relay',
    model: 'gpt-image-2',
    models: [
      {
        id: 'gpt-image-2',
        name: 'gpt-image-2',
        contextWindow: 128_000,
        maxTokens: 8_192,
        mediaCapabilities: ['image'],
        mediaWire: 'openai-images',
      },
    ],
  })
  const reopened = createConfigurationService({ home: root, profile: 'local-dev' })
  const reloaded = await reopened.get()
  expect(reloaded.accounts?.find((row) => row.accountId === 'media-reused')).toMatchObject({
    providerId: 'agnes-media-image',
    credentialConfigured: true,
    enabled: true,
  })
  const runtime = await reopened.profileInput()
  expect(
    runtime.provider?.routes?.find((row) => row.route === 'account-media-reused')?.credentialRef,
  ).toMatch(/^secret:\/\//)
  await expect(reopened.telemetrySecrets?.()).resolves.toContain('relay-test-key')

  const slotsSaved = await reopened.saveModelSlots({
    revision: reloaded.revision,
    slots: { image: { route: 'account-media-reused', model: 'gpt-image-2' } },
  })
  expect(slotsSaved.slots.image).toEqual({ route: 'account-media-reused', model: 'gpt-image-2' })
  await expect(
    reopened.save({
      providerId: 'agnes-media-image',
      accountId: 'media-reused',
      baseUrl: server.baseUrl,
      credentialRef: 'account://relay',
      model: 'dall-e-3',
      models: [
        {
          id: 'dall-e-3',
          name: 'DALL-E',
          contextWindow: 128000,
          maxTokens: 8192,
          mediaCapabilities: ['image'],
          mediaWire: 'openai-images',
        },
      ],
    }),
  ).rejects.toMatchObject({ code: 'CONFIG_MODEL_UNAVAILABLE' })
  await reopened.account({
    accountId: 'relay',
    action: 'remove',
    expectedRevision: slotsSaved.revision,
  })
  await expect(reopened.modelSlots()).resolves.toMatchObject({ slots: {} })

  await expect(
    service.test({
      providerId: 'agnes-media-image',
      baseUrl: server.baseUrl,
      apiKey: 'media-test-key',
      credentialRef: 'account://relay',
    }),
  ).rejects.toMatchObject({ code: 'CONFIG_INVALID_INPUT' })
})

it.each(['agnes-ai', 'deepseek'])(
  'scopes %s discoveries to a credential and removes unavailable selections',
  async (providerId) => {
    let offered: { id: string; input_modalities?: string[] }[] = [
      { id: 'dynamic-chat', input_modalities: ['text', 'image', 'audio'] },
      { id: 'unknown-chat' },
      { id: 'agnes-sys1-1.0' },
      { id: 'jev-side' },
      { id: 'draw', input_modalities: ['image'] },
    ]
    let offline = false
    const root = await home()
    const open = () =>
      createConfigurationService({
        home: root,
        profile: 'test',
        request: async () => {
          if (offline) throw new Error('offline')
          return Response.json({ data: offered })
        },
      })
    const service = open()
    const account = { providerId, accountId: 'work', apiKey: 'key-A', model: 'dynamic-chat' }
    const saved = await service.save({ ...account, defaultSettings: { contextWindow: 4096 } })
    expect(saved.accounts?.[0]?.models.map((m) => m.id)).toEqual(['dynamic-chat', 'unknown-chat'])
    const reopened = open()
    const [coldSnapshot, coldProfile] = await Promise.all([reopened.get(), reopened.profileInput()])
    expect(coldSnapshot.accounts?.[0]?.models).toEqual(saved.accounts?.[0]?.models)
    const models = coldProfile.provider!.routes![0]!.models!
    expect(models[0]).toMatchObject({
      id: 'dynamic-chat',
      input: ['text', 'image'],
      reasoning: false,
      pricingUnknown: true,
    })
    expect(models[0]?.defaultSettings?.contextWindow).toBe(4096)
    expect(models[1]?.input).toEqual(['text'])
    expect(models[0]).not.toHaveProperty('thinkingLevelMap')
    expect(saved.accounts?.[0]?.models[0]).not.toHaveProperty('inputUserOverride')
    offline = true
    expect((await service.test(account)).models).toEqual(saved.accounts?.[0]?.models)
    expect((await service.test({ ...account, apiKey: 'key-B' })).models).toEqual([])
    offline = false
    offered = [{ id: 'replacement' }]
    expect((await service.test({ providerId, accountId: 'work' })).models.map((m) => m.id)).toEqual([
      'replacement',
    ])
    await expect(service.test(account)).rejects.toMatchObject({
      code: 'CONFIG_MODEL_UNAVAILABLE',
    })
    expect((await service.get()).provider).toBeNull()
    expect((await service.profileInput()).provider?.routes).toEqual([])
    expect((await service.save({ ...account, model: 'replacement' })).provider?.model).toBe('replacement')
  },
)

it('follows compatible input removal after an ordinary save while preserving an explicit override', async () => {
  let input: string[] | undefined = ['text', 'image']
  const root = await home()
  const service = createConfigurationService({
    home: root,
    profile: 'test',
    request: async () =>
      Response.json({ data: [{ id: 'chat', ...(input ? { input_modalities: input } : {}) }] }),
  })
  const args = { providerId: 'openai-compatible', baseUrl: 'https://synthetic.invalid/v1', model: 'chat' }
  const listed = (await service.test(args)).models
  await service.save({ ...args, models: listed })
  expect((await service.get()).accounts?.[0]?.models[0]).not.toHaveProperty('inputUserOverride')
  input = ['text']
  const fresh = (await service.test(args)).models
  expect(fresh[0]?.input).toEqual(['text'])
  await service.save({ ...args, models: listed }) // A stale open draft still contains the old image echo.
  expect((await service.profileInput()).provider?.routes?.[0]?.models?.[0]?.input).toEqual(['text'])
  await service.save({ ...args, models: [{ ...listed[0]!, inputUserOverride: true }] })
  const both = {
    ...listed[0]!,
    inputUserOverride: true,
    mediaCapabilities: ['image' as const],
    mediaWire: 'openai-images' as const,
  }
  await service.save({ ...args, models: [both] })
  await service.save({ ...args, accountId: 'second', models: [both] })
  const reopened = createConfigurationService({
    home: root,
    profile: 'test',
    request: async () => Response.json({ data: [{ id: 'chat' }] }),
  })
  const restored = await reopened.get()
  expect(restored.accounts).toHaveLength(2)
  for (const account of restored.accounts!) expect(account.models[0]).toMatchObject(both)
  const disk = JSON.parse(await readFile(join(root, 'profiles', 'test', 'configuration.json'), 'utf8'))
  // Frozen closed model-row vocabulary of the earlier v2 reader (a0adb9542).
  const legacyFields = new Set([
    'id',
    'name',
    'thinkingEfforts',
    'reasoning',
    'thinkingLevelMap',
    'contextWindow',
    'maxTokens',
    'cost',
    'defaultSettings',
    'audioRole',
    'input',
  ])
  for (const account of disk.accounts) {
    expect(Object.keys(account.models[0]).filter((key) => !legacyFields.has(key))).toEqual([])
    expect(account.models[0].input).toEqual(both.input)
  }
  input = undefined
  expect((await service.test(args)).models[0]).toMatchObject({
    input: ['text', 'image'],
    inputUserOverride: true,
  })
  await service.save({ ...args, models: [{ ...listed[0]!, inputUserOverride: false }] })
  expect((await service.get()).accounts?.find((a) => a.accountId !== 'second')?.models[0]).not.toHaveProperty(
    'inputUserOverride',
  )
  expect(
    (await service.profileInput()).provider?.routes?.find((r) => r.route !== 'account-second')?.models?.[0]
      ?.input,
  ).toEqual(['text'])
  await service.account({
    accountId: 'second',
    action: 'remove',
    expectedRevision: (await service.get()).revision,
  })
  await service.save({
    ...args,
    accountId: 'second',
    models: [{ id: 'chat', name: 'Recreated' }],
  })
  const recreated = (await reopened.get()).accounts?.find((account) => account.accountId === 'second')
    ?.models[0]
  expect(recreated).toMatchObject({ id: 'chat', name: 'Recreated' })
  expect(recreated).not.toHaveProperty('mediaCapabilities')
  expect(recreated).not.toHaveProperty('mediaWire')
  expect(recreated).not.toHaveProperty('inputUserOverride')
})

it('discards the in-flight catalogue when a newer save replaces its credential', async () => {
  let reached!: () => void
  let release!: () => void
  const waiting = new Promise<void>((resolve) => {
    reached = resolve
  })
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  let holdOldKey = false
  const service = createConfigurationService({
    home: await home(),
    profile: 'test',
    request: async (_url, init) => {
      const old = new Headers(init?.headers).get('Authorization') === 'Bearer first-key'
      if (old && holdOldKey) {
        reached()
        await held
      }
      return Response.json({ data: [{ id: old ? 'first-chat' : 'second-chat' }] })
    },
  })
  const account = { providerId: 'deepseek', accountId: 'work' }
  await service.save({ ...account, apiKey: 'first-key', model: 'first-chat' })
  holdOldKey = true
  const earlier = service.test(account)
  await waiting
  try {
    await service.save({ ...account, apiKey: 'second-key', model: 'second-chat' })
  } finally {
    release()
  }
  await expect(earlier).rejects.toMatchObject({ code: 'CONFIG_REVISION_CONFLICT' })
  expect((await service.get()).accounts?.[0]?.models.map((m) => m.id)).toEqual(['second-chat'])
})

it('scopes reviewed prices and a failed preference save to their billing identity', async () => {
  const root = await home()
  const model = 'agnes-3.0-flash'
  const service = createConfigurationService({
    home: root,
    profile: 'test',
    request: async () => Response.json({ data: [{ id: model, input_modalities: ['text', 'image'] }] }),
  })
  const official = { providerId: 'agnes-ai', accountId: 'official', apiKey: 'test-key', model }
  await service.save({
    ...official,
    models: [{ id: model, name: model, input: ['text'], inputUserOverride: true }],
  })
  await expect(
    service.save({
      ...official,
      models: [{ id: model, name: model, input: ['text'], inputUserOverride: false }],
      defaultSettings: { contextWindow: 9_999_999 },
    }),
  ).rejects.toThrow()
  expect((await service.get()).accounts?.[0]?.models[0]?.input).toEqual(['text'])
  expect((await service.profileInput()).provider?.routes?.[0]?.models?.[0]?.input).toEqual(['text'])
  await service.save({ ...official, accountId: 'relay', baseUrl: 'https://relay.invalid/v1' })
  const routes = (await service.profileInput()).provider!.routes!
  expect(routes.find((r) => r.route === 'account-relay')?.models?.[0]?.pricingUnknown).toBe(true)
  expect(routes.find((r) => r.route === 'account-official')?.models?.[0]?.pricingUnknown).toBeUndefined()
})

it('isolates a cold failed dynamic route and retains supplementary Unicode models after reopening', async () => {
  const root = await home()
  let failing = false
  const unicode = '𐐀'.repeat(129)
  const open = () =>
    createConfigurationService({
      home: root,
      profile: 'test',
      request: async (_url, init) => {
        const bad = new Headers(init?.headers).get('authorization') === 'Bearer old-key'
        return failing && bad
          ? new Response('', { status: 401 })
          : Response.json({ data: [{ id: 'chat' }, { id: unicode }] })
      },
    })
  const service = open()
  const account = { providerId: 'deepseek', model: 'chat' }
  await service.save({ ...account, accountId: 'old', apiKey: 'old-key', makeDefault: true })
  await service.save({ ...account, accountId: 'healthy', apiKey: 'new-key' })
  failing = true
  const cold = open()
  expect((await cold.get()).defaultAccountId).toBe('healthy')
  const routes = (await cold.profileInput()).provider!.routes!
  expect(routes.map((r) => r.route)).toEqual(['account-healthy'])
  expect(routes[0]?.models?.map((m) => m.id)).toContain(unicode)
})

it('reconciles compatible draft echoes offline and confines probed capabilities to the key and endpoint', async () => {
  let available = true,
    vision = true,
    reasoningLevels = ['low', 'high']
  const service = createConfigurationService({
    home: await home(),
    profile: 'test',
    request: async (url, init) => {
      if (!available) throw new Error('offline')
      const matches =
        String(url).startsWith('https://a.invalid/') &&
        new Headers(init?.headers).get('authorization') === 'Bearer one-key'
      return Response.json({
        data: [
          {
            id: 'chat',
            input_modalities: vision ? ['text', 'image'] : ['text'],
            ...(matches ? { reasoning: true, reasoning_levels: reasoningLevels } : {}),
          },
        ],
      })
    },
  })
  const args = {
    providerId: 'openai-compatible',
    baseUrl: 'https://a.invalid/v1',
    accountId: 'local',
    apiKey: 'one-key',
    model: 'chat',
  }
  const defaults = { thinking: 'high', contextWindow: 8192 } as const
  const [listed] = (await service.test(args)).models
  if (!listed) throw new Error('probe did not list the configured fixture model')
  const echo = { ...listed, defaultSettings: defaults }
  vision = false
  await service.save({ ...args, models: [echo] })
  available = false
  const offline = await service.save({ ...args, models: [echo] })
  expect(offline.accounts?.[0]?.models[0]).toMatchObject({
    input: ['text'],
    defaultSettings: defaults,
    thinkingLevelMap: { low: 'low', high: 'high' },
  })
  await service.save({ ...args, models: [{ ...echo, inputUserOverride: true }] })
  const otherAccount = await service.save({ ...args, accountId: 'never-verified', models: [echo] })
  expect(
    otherAccount.accounts?.find((row) => row.accountId === 'never-verified')?.models[0],
  ).not.toHaveProperty('thinkingLevelMap')
  available = true
  expect((await service.test(args)).models[0]?.input).toEqual(['text', 'image'])
  for (const change of [{ apiKey: 'two-key' }, { baseUrl: 'https://b.invalid/v1' }]) {
    const [other] = (await service.test({ ...args, ...change })).models
    expect(other?.input).toEqual(['text'])
    expect(other).not.toHaveProperty('thinkingLevelMap')
  }
  reasoningLevels = ['low']
  const narrowed = (await service.test(args)).models[0]
  expect(narrowed?.thinkingLevelMap).toEqual({ low: 'low' })
  expect(narrowed?.defaultSettings).toEqual({ contextWindow: 8192 })
  await expect(service.save({ ...args, models: [echo], defaultSettings: defaults })).rejects.toMatchObject({
    code: 'CONFIG_INVALID_INPUT',
  })
  reasoningLevels = []
  const refreshed = await service.save({ ...args, models: [echo] })
  expect(refreshed.accounts?.[0]?.models[0]).not.toHaveProperty('thinkingLevelMap')
  expect(refreshed.accounts?.[0]?.models[0]?.defaultSettings).toEqual({ contextWindow: 8192 })
  expect((await service.profileInput()).provider?.routes?.[0]?.models?.[0]?.reasoning).toBe(false)
})

it('narrows static relay input on the verified connection and discards an excluded compatible echo', async () => {
  const api = getApiKeyProvider('openai')!,
    official = (await api.createAdapter()).models(api.route).find((m) => m.input.includes('image'))!
  let output = ['text'],
    input = ['text', 'image']
  const service = createConfigurationService({
    home: await home(),
    profile: 'test',
    request: async () =>
      Response.json({ data: [{ id: official.id, input_modalities: input, output_modalities: output }] }),
  })
  const route = {
    providerId: 'openai',
    baseUrl: 'https://relay.invalid/v1',
    apiKey: 'stub',
    model: official.id,
  }
  expect((await service.test({ ...route, baseUrl: api.baseUrl })).models[0]?.input).toEqual(['text', 'image'])
  input = ['text']
  expect((await service.test(route)).models[0]?.input).toEqual(['text'])
  const relay = { ...route, providerId: 'openai-compatible', accountId: 'compatible' }
  const echo = { id: official.id, name: official.name, input: ['text' as const] }
  await service.save({ ...relay, models: [echo] })
  output = ['image']
  expect((await service.test(relay)).excludedModelIds).toContain(official.id)
  await expect(service.save({ ...relay, models: [echo] })).rejects.toMatchObject({
    code: 'CONFIG_MODEL_UNAVAILABLE',
  })
})

it('rejects an oversized discovered configuration before staging the replacement API key', async () => {
  const root = await home()
  let ids = ['small']
  const service = createConfigurationService({
    home: root,
    profile: 'local-dev',
    request: async () => Response.json({ data: ids.map((id) => ({ id })) }),
  })
  const account = { providerId: 'deepseek', accountId: 'limit', model: 'small' }
  await service.save({ ...account, apiKey: 'first' })
  const path = await savedModelPath(root),
    old = await readFile(path, 'utf8')
  const ref = JSON.parse(old).accounts[0].credentialRef as string
  ids = ['small', ...Array.from({ length: 2050 }, (_, i) => String(i).padStart(246, 'x'))]
  await expect(service.save({ ...account, apiKey: 'replacement' })).rejects.toMatchObject({
    code: 'CONFIG_INVALID_INPUT',
  })
  expect(await readFile(path, 'utf8')).toBe(old)
  const secrets = createCredentialStore({ root })
  expect(await secrets.read(ref)).toMatchObject({ value: 'first' })
  expect(await secrets.read(ref.replace(/-r1$/, '-r2'))).toBeNull()
})

it('keeps a disabled dynamic account offline across unrelated changes and cold profile reads', async () => {
  const root = await home(),
    calls: string[] = []
  const open = () =>
    createConfigurationService({
      home: root,
      profile: 'test',
      request: async (_url, init) => {
        calls.push(new Headers(init?.headers).get('authorization') ?? '')
        return Response.json({ data: [{ id: 'chat' }] })
      },
    })
  const service = open(),
    base = { providerId: 'deepseek', model: 'chat' }
  await service.save({ ...base, accountId: 'active', apiKey: 'active' })
  await service.save({ ...base, accountId: 'paused', apiKey: 'paused' })
  await service.account({
    action: 'disable',
    accountId: 'paused',
    expectedRevision: (await service.get()).revision,
  })
  calls.length = 0
  const cold = open()
  const status = await cold.get()
  const reads = calls.length
  expect(reads).toBeGreaterThan(0)
  await cold.saveSessionDefaults({ revision: status.revision, defaults: { permission: 'read-only' } })
  expect((await cold.profileInput()).provider?.routes?.map((r) => r.route)).toEqual(['account-active'])
  expect(calls).not.toContain('Bearer paused')
  expect(calls).toHaveLength(reads)
})

it('renames a cold disabled dynamic account using only its saved facts', async () => {
  const root = await home(),
    input = { providerId: 'deepseek', accountId: 'paused', model: 'chat' }
  const active = createConfigurationService({
    home: root,
    profile: 'test',
    request: async () => Response.json({ data: [{ id: 'chat' }] }),
  })
  const saved = await active.save({ ...input, apiKey: 'fake' })
  await active.account({ action: 'disable', accountId: 'paused', expectedRevision: saved.revision })
  const network = vi.fn(async () => {
    throw Error('offline')
  })
  const cold = createConfigurationService({ home: root, profile: 'test', request: network })
  const renamed = await cold.save({ ...input, label: 'Disabled archive' })
  expect(renamed.accounts?.[0]).toMatchObject({ enabled: false, label: 'Disabled archive' })
  expect(network).not.toHaveBeenCalled()
})
it('quarantines an upgraded static OpenRouter default, keeps its sibling live, and allows repair', async () => {
  const root = await home()
  const entry = getApiKeyProvider('openrouter')
  const id = (await entry?.createAdapter())!.models('openrouter')[0]!.id
  const open = () =>
    createConfigurationService({
      home: root,
      profile: 'local-dev',
      request: async () => Response.json({ data: [{ id }, { id: 'healthy' }] }),
    })
  const router = { providerId: 'openrouter', accountId: 'old', model: id }
  const service = open()
  await service.save({ ...router, apiKey: 'fake' })
  await service.save({ providerId: 'deepseek', accountId: 'live', model: 'healthy', apiKey: 'fake' })
  const path = await savedModelPath(root),
    state = JSON.parse(await readFile(path, 'utf8'))
  const old = state.accounts.find((a: { accountId: string }) => a.accountId === 'old')
  old.model = 'typesafe/jev-router'
  old.models.push({ id: old.model, name: 'Legacy side model' })
  await writeFile(path, JSON.stringify(state))
  const cold = open()
  const status = await cold.get()
  expect(status.accounts?.find((a) => a.accountId === 'old')?.model).toBe(old.model)
  expect(status.defaultAccountId).toBe('live')
  expect((await cold.profileInput()).provider?.routes?.map((r) => r.route)).toEqual(['account-live'])
  await expect(cold.save({ ...router, model: old.model })).rejects.toThrow()
  await cold.save(router)
  expect((await open().profileInput()).provider?.routes?.map((r) => r.route)).toContain('account-old')
})
it('revalidates compatible default fields as a remote context grows and shrinks on save and reopen', async () => {
  const root = await home()
  let context = 1024
  const account = {
    providerId: 'openai-compatible',
    baseUrl: 'http://localhost/v1',
    accountId: 'compatible',
    model: 'opaque',
  }
  const open = () =>
    createConfigurationService({
      home: root,
      profile: 'local-dev',
      request: async () =>
        Response.json({
          data: [{ id: 'opaque', context_window: context, reasoning: true, reasoning_levels: ['high'] }],
        }),
    })
  const s = open()
  await s.save({ ...account, defaultSettings: { contextWindow: 1024, thinking: 'high' } })
  for (const [capacity, oldDefault] of [
    [8192, 1024],
    [2048, 4096],
  ] as const) {
    context = capacity
    expect((await s.test(account)).models[0]).toMatchObject({ contextWindow: capacity })
    await s.save(account)
    const persisted = (await open().get()).accounts?.[0]?.models[0]
    expect(persisted?.defaultSettings).toEqual({ thinking: 'high' })
    if (oldDefault === 1024)
      await s.save({ ...account, defaultSettings: { contextWindow: 4096, thinking: 'high' } })
  }
})
it('rejects a manually named model later advertised as output-only while keeping an unlisted manual model', async () => {
  const root = await home()
  let excluded = false
  const service = createConfigurationService({
    home: root,
    profile: 'test',
    request: async () =>
      Response.json({
        data: [{ id: 'opaque', ...(excluded ? { output_modalities: ['image'] } : {}) }, { id: 'chat' }],
      }),
  })
  const input = {
    providerId: 'openai-compatible',
    baseUrl: 'http://localhost/v1',
    accountId: 'manual',
    model: 'opaque',
    models: [
      { id: 'opaque', name: 'Opaque' },
      { id: 'unlisted', name: 'Manual' },
    ],
  }
  await service.save(input)
  excluded = true
  await expect(service.save(input)).rejects.toMatchObject({ code: 'CONFIG_MODEL_UNAVAILABLE' })
  const saved = await service.save({ ...input, model: 'unlisted' })
  expect(saved.accounts?.[0]?.models.map((m) => m.id)).toEqual(['unlisted'])
})

it('previews new dynamic models without publishing them or invalidating the installed catalogue', async () => {
  let ids = ['active']
  const service = createConfigurationService({
    home: await home(),
    profile: 'test',
    request: async () => Response.json({ data: ids.map((id) => ({ id })) }),
  })
  const input = { providerId: 'deepseek', accountId: 'preview' }
  const before = await service.save({ ...input, model: 'active', apiKey: 'fake' })
  ids = ['active', 'candidate']
  const changed = vi.fn(async () => {})
  const result = await service.test({ ...input, previewOnly: true }, undefined, changed)
  expect(result.models.map((m) => m.id)).toEqual(ids)
  expect(changed).not.toHaveBeenCalled()
  expect(await service.get()).toEqual(before)
  await service.test(input, undefined, changed)
  expect(changed).toHaveBeenCalled()
  expect((await service.get()).accounts?.[0]?.models.map((m) => m.id)).toEqual(ids)
})

it('keeps an empty limit automatic after a declared account is saved and reopened', async () => {
  const root = await home()
  const open = () => createConfigurationService({ home: root, profile: 'test' })
  const row = { id: 'local-1', name: 'Local', contextWindow: 1_000_000, limitsUserOverride: true as const }
  await open().save({
    providerId: 'openai-compatible',
    accountId: 'limits',
    baseUrl: 'http://127.0.0.1:9/v1',
    model: 'local-1',
    modelSelection: ['local-1'],
    models: [row],
  })
  const [saved] = (await open().get()).accounts?.[0]?.models ?? []
  expect(saved).toMatchObject(row)
  expect(saved).not.toHaveProperty('maxTokens')
  const route = (await open().profileInput()).provider?.routes?.[0]
  expect(route?.models?.[0]).toMatchObject({ contextWindow: 1_000_000, maxTokens: 128_000 })
})
