import { createHash, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pluginStateDirectory } from '@agnes/host-extensions/profile/plugin-state'
import type { Client } from '@agnes/sdk'
import { hasPrivateDaclSync } from '@agnes/system-node'
import { expect, it, vi } from 'vitest'
import { attestDesktopLaunch } from './companion-attestation.js'
import { profileServiceRelay } from './profile-service-relay.js'

const profile = 'work'
const integrity = `sha256-${'f'.repeat(64)}`
const rowId = 'ext:yuzigewmy.skypilot/main'
const extension = `plugin/${createHash('sha256').update(rowId).digest('hex').slice(0, 16)}`
const entry = {
  packageId: '@yuzigewmy/skypilot',
  rowId,
  integrity,
  id: 'desktop-companion',
  placement: 'sidebar',
  companion: 'skypilot',
  title: { en: 'SkyPilot' },
  markdown: { en: 'SkyPilot' },
}
const status = { profile, integrity, service: 'skypilot.companion.status' }
const launch = { profile, integrity, service: 'skypilot.launch', operationId: 'one' }

const digest = 'a'.repeat(64)
function fixture(dataDir = '') {
  const attest = vi.fn(async (_digest: string) => {})
  const origin = 'http://127.0.0.1:7000'
  let committed: string | undefined
  const call = vi.fn(async (method: string, params: unknown) => {
    if (method === '_agnes/v1/clientModules.uiEntries') {
      expect(params).toEqual({ profile })
      return { entries: [entry] }
    }
    if ((params as { service?: string }).service === 'skypilot.companion.attest')
      return { output: { digest } }
    if ((params as { service?: string }).service === 'skypilot.config.save') {
      const { input } = params as { input?: { live: { keyRef?: string }; manual: { keyRef?: string } } }
      if (input) {
        if (committed && committed !== JSON.stringify(input)) throw { data: { code: 'ID_CONFLICT' } }
        if (!committed) {
          const root = join(
            pluginStateDirectory(join(dataDir, 'companions'), profile, entry.packageId),
            'credentials',
          )
          for (const { keyRef } of [input.live, input.manual])
            if (keyRef) renameSync(join(root, `${keyRef}.pending`), join(root, `${keyRef}.json`))
          committed = JSON.stringify(input)
        }
      }
      return { state: 'completed', operationId: 'one', output: { action: 'saved' } }
    }
    return { state: 'running', operationId: 'one' }
  })
  const post = async (body: Record<string, unknown>, headers = {}, remoteAddress = '127.0.0.1') => {
    const reply = vi.fn()
    const relay = profileServiceRelay({
      profile,
      origin,
      attest,
      dataDir,
      client: { call } as unknown as Client,
      initialize: async () => ({}),
      body: async () => body,
      reply,
    })
    const request = {
      url: '/api/skypilot/companion',
      method: 'POST',
      headers: { host: new URL(origin).host, origin, 'x-agnes-companion-local': '1', ...headers },
      socket: { remoteAddress },
      resume: vi.fn(),
    } as unknown as IncomingMessage
    expect(await relay(request, {} as ServerResponse)).toBe(true)
    return reply.mock.calls[0]?.[1]
  }
  return { call, post, attest }
}

it('binds the companion to a fresh approved entry for every query, effect and operation read', async () => {
  const { call, post } = fixture()
  expect(await post(status)).toBe(200)
  expect(call).toHaveBeenLastCalledWith('_agnes/v1/extension.callScoped', {
    extension,
    service: status.service,
    input: {},
  })
  for (const service of ['skypilot.launch', 'skypilot.stop']) {
    const params = { extension, service, operationId: 'one' }
    expect(await post({ ...launch, service })).toBe(200)
    expect(call).toHaveBeenLastCalledWith('_agnes/v1/extension.callScoped', { ...params, input: {} })
    expect(await post({ ...launch, service, read: true })).toBe(200)
    expect(call).toHaveBeenLastCalledWith('_agnes/v1/extension.readOperation', {
      ...params,
      includeApprovalStatus: true,
    })
  }
  for (const entries of [
    [],
    [{ ...entry, companion: undefined }],
    [{ ...entry, integrity: `sha256-${'a'.repeat(64)}` }],
    [{ ...entry, rowId: 'ext:other/main' }],
    [{ ...entry, packageId: '@other/skypilot' }],
  ]) {
    call.mockResolvedValueOnce({ entries } as never)
    expect(await post({ ...launch, read: true })).toBe(403)
    expect(call).toHaveBeenLastCalledWith('_agnes/v1/clientModules.uiEntries', { profile })
  }
})

it('rejects remote, forwarded, cross-profile and page-selected capabilities before dispatch', async () => {
  const { call, post } = fixture()
  for (const headers of [
    { origin: 'https://other.invalid' },
    { 'x-agnes-companion-local': undefined },
    { 'x-forwarded-for': '127.0.0.1' },
    { forwarded: 'for=10.0.0.1' },
  ])
    expect(await post(launch, headers)).toBe(403)
  expect(await post(launch, {}, '10.0.0.1')).toBe(403)
  expect(await post({ ...launch, profile: 'other' })).toBe(403)
  for (const body of [
    { ...launch, service: 'skypilot.configure' },
    { ...launch, operationId: '' },
    { ...launch, operationId: undefined },
    { ...launch, extension },
    { ...launch, input: { approved: true } },
    { ...launch, read: false },
    { ...status, operationId: 'one' },
    { ...status, read: true },
  ])
    expect(await post(body)).toBe(400)
  expect(call).not.toHaveBeenCalled()
})

it('attests a pinned launch before dispatch, never letting the browser choose a digest or a grant', async () => {
  const { call, post, attest } = fixture()
  expect(await post({ ...status, service: 'skypilot.companion.attest' })).toBe(400)
  expect(await post({ ...launch, digest })).toBe(400)
  expect(await post({ ...launch, read: true })).toBe(200)
  expect(attest).not.toHaveBeenCalled()
  attest.mockRejectedValueOnce(new Error('No desktop'))
  expect(await post(launch)).toBe(503)
  expect(attest).toHaveBeenCalledWith(digest)
  expect(call).toHaveBeenLastCalledWith('_agnes/v1/extension.callScoped', {
    extension,
    service: 'skypilot.companion.attest',
    input: {},
  })
  expect(await post(launch)).toBe(200)
  expect(call).toHaveBeenLastCalledWith('_agnes/v1/extension.callScoped', {
    extension,
    service: launch.service,
    operationId: 'one',
    input: {},
  })
})

it('requires a matching desktop response and releases IPC listeners on disconnect or refusal', async () => {
  const ipc = Object.assign(new EventEmitter(), { connected: true, send: vi.fn() })
  await expect(attestDesktopLaunch('../invalid', ipc)).rejects.toThrow()
  expect(ipc.send).not.toHaveBeenCalled()
  const granted = attestDesktopLaunch(digest, ipc)
  expect(ipc.send).toHaveBeenCalledWith({ type: 'companion-attest', digest }, expect.any(Function))
  ipc.emit('message', { type: 'companion-attested', digest: 'bad', ok: false })
  ipc.emit('message', { type: 'companion-attested', digest, ok: true })
  await granted
  const denied = attestDesktopLaunch(digest, ipc)
  ipc.emit('message', { type: 'companion-attested', digest, ok: false })
  await expect(denied).rejects.toThrow()
  const closed = attestDesktopLaunch(digest, ipc)
  ipc.emit('disconnect')
  await expect(closed).rejects.toThrow()
  expect(ipc.listenerCount('message')).toBe(0)
  expect(ipc.listenerCount('disconnect')).toBe(0)
})

const live = {
  wsUrl: 'wss://demo.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime',
  model: 'qwen3.8-omni-flash-realtime',
  voice: 'Tina',
  vadMs: 600,
  apiKey: randomUUID(),
}
const manual = {
  provider: 'openai',
  baseUrl: 'https://example.org/v1',
  model: 'vision',
  reasoningEffort: 'medium',
  apiKey: randomUUID(),
}
const settings = {
  mode: 'reuse',
  revision: 0,
  live,
  manual,
  reuse: { route: 'work', model: 'vision', thinking: '' },
}
const save = { ...launch, service: 'skypilot.config.save', input: settings }

it('stores typed keys in private per-profile files and dispatches only stable bound references', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'profile-model-'))
  try {
    const { post, call } = fixture(dataDir)
    const state = pluginStateDirectory(join(dataDir, 'companions'), profile, entry.packageId)
    const credentials = join(state, 'credentials')
    expect(await post(save)).toBe(200)
    const sent = call.mock.calls.at(-1)?.[1] as {
      input: { live: { keyRef: string }; manual: { keyRef: string } }
    }
    const recorded = JSON.stringify(call.mock.calls)
    for (const value of ['apiKey', live.apiKey, manual.apiKey]) expect(recorded).not.toContain(value)
    const inputs = [sent.input.live, sent.input.manual]
    for (const [index, purpose] of (['live', 'manual'] as const).entries()) {
      const ref = inputs[index]?.keyRef
      expect(ref).toMatch(/^[a-f0-9]{64}$/)
      const path = join(credentials, `${ref}.json`)
      if (process.platform === 'win32') expect(hasPrivateDaclSync(path)).toBe(true)
      else expect(statSync(path).mode & 0o777).toBe(0o600)
      expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
        purpose,
        target: purpose === 'live' ? live.wsUrl : `openai|${manual.baseUrl}`,
        apiKey: settings[purpose].apiKey,
      })
    }
    expect(await post(save)).toBe(200)
    expect(call.mock.calls.at(-1)?.[1]).toEqual(sent)
    expect(readdirSync(credentials)).toHaveLength(2)
    expect(await post({ ...save, input: { ...settings, manual: { ...manual, apiKey: 'other' } } })).toBe(400)
    expect(readFileSync(join(credentials, `${sent.input.manual.keyRef}.json`), 'utf8')).toContain(
      manual.apiKey,
    )
    expect(await post({ ...launch, service: 'skypilot.config.save', read: true })).toBe(200)
    expect(await post({ ...save, read: true })).toBe(400)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

it('binds declared Live providers before dispatch without forwarding their API keys', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'profile-model-'))
  try {
    const credentials = join(
      pluginStateDirectory(join(dataDir, 'companions'), profile, entry.packageId),
      'credentials',
    )
    for (const provider of [
      { ...live, provider: 'aliyun' },
      {
        ...live,
        provider: 'gemini',
        wsUrl: 'wss://generativelanguage.googleapis.com',
        model: 'gemini-live-1',
        voice: 'Puck',
      },
    ]) {
      const { post, call } = fixture(dataDir)
      expect(
        await post({ ...save, input: { ...settings, live: provider, manual: { ...manual, apiKey: '' } } }),
      ).toBe(200)
      const sent = call.mock.calls.at(-1)?.[1] as { input: { live: { keyRef: string } } }
      expect(JSON.stringify(call.mock.calls)).not.toContain(live.apiKey)
      expect(sent.input.live).toMatchObject({ provider: provider.provider })
      const file = join(credentials, `${sent.input.live.keyRef}.json`)
      expect(JSON.parse(readFileSync(file, 'utf8')).target).toBe(`${provider.provider}|${provider.wsUrl}`)
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

it('rejects arbitrary fields, page-chosen references and credential-bearing endpoints before writing', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'profile-model-'))
  try {
    const { post, call } = fixture(dataDir)
    for (const input of [
      { ...settings, extra: 'unexpected' },
      {
        ...settings,
        manualOffTargets: [{ baseUrls: ['https://api.deepseek.com'], models: ['deepseek-flash'] }],
      },
      { ...settings, manual: { ...manual, wire: 'deepseek' } },
      { ...settings, manual: { ...manual, provider: 'aliyun', reasoningEffort: 'off' } },
      {
        ...settings,
        manual: {
          ...manual,
          provider: 'gemini',
          baseUrl: 'https://generativelanguage.googleapis.com',
          reasoningEffort: 'off',
        },
      },
      { ...settings, live: { ...live, provider: 'unknown' } },
      { ...settings, live: { ...live, provider: 'gemini', model: 'gemini-live-1' } },
      { ...settings, live: { ...live, model: 'QWEN3.8-omni-flash-realtime' } },
      { ...settings, live: { ...live, model: 'not-qwen-realtime' } },
      { ...settings, live: { ...live, keyRef: 'x' } },
      { ...settings, manual: { ...manual, keyRef: 'x' } },
      { ...settings, manual: { ...manual, baseUrl: 'https://@example.org/' } },
      { ...settings, manual: { ...manual, model: '' } },
      { ...settings, manual: { ...manual, baseUrl: 'https://key:pass@example.org/' } },
      { ...settings, manual: { ...manual, baseUrl: 'https://example.org/?key=x' } },
      { ...settings, manual: { ...manual, baseUrl: 'http://example.org' } },
      { ...settings, live: { ...live, wsUrl: 'wss://fake.invalid/api-ws/v1/realtime' } },
      { ...settings, live: { ...live, wsUrl: 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime' } },
    ])
      expect(await post({ ...save, input })).toBe(400)
    expect(call).not.toHaveBeenCalled()
    call.mockResolvedValueOnce({ entries: [] } as never)
    expect(await post(save)).toBe(403)
    expect(readdirSync(dataDir)).toEqual([])
    for (const service of ['skypilot.models.catalog', 'skypilot.config.get'])
      expect(await post({ ...status, service })).toBe(200)
    for (const service of ['skypilot.test.cua', 'skypilot.test.live'])
      expect(await post({ ...launch, service })).toBe(200)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

it('discards uncommitted replacements on a revision conflict, refusal or pending approval', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'profile-model-'))
  try {
    const { post, call } = fixture(dataDir)
    const credentials = join(
      pluginStateDirectory(join(dataDir, 'companions'), profile, entry.packageId),
      'credentials',
    )
    for (const state of ['completed', 'approval-required', 'cancelled', 'refused']) {
      call
        .mockResolvedValueOnce({ entries: [entry] } as never)
        .mockResolvedValueOnce({ state, operationId: 'one', output: { action: 'conflict' } } as never)
      expect(await post(save)).toBe(200)
      expect(readdirSync(credentials)).toEqual([])
    }
    expect(await post({ ...save, input: { ...settings, manual: { ...manual, apiKey: '' } } })).toBe(200)
    expect(call.mock.calls.at(-1)?.[1]).toMatchObject({ input: { manual: { keyRef: '' } } })
    expect(readdirSync(credentials)).toHaveLength(1)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

it('distinguishes a denied operation lookup from a temporarily unavailable journal', async () => {
  const { post, call } = fixture()
  const read = { ...launch, read: true }
  for (const [code, expected] of [
    ['CAPABILITY_DENIED', 403],
    ['UNAVAILABLE', 503],
  ] as const) {
    call.mockResolvedValueOnce({ entries: [entry] } as never).mockRejectedValueOnce({ data: { code } })
    expect(await post(read)).toBe(expected)
  }
})

it('binds approvals to the original credential and cleans up after a lost RPC or stale replay', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'profile-model-'))
  try {
    const { post, call } = fixture(dataDir)
    const root = join(
      pluginStateDirectory(join(dataDir, 'companions'), profile, entry.packageId),
      'credentials',
    )
    call
      .mockResolvedValueOnce({ entries: [entry] } as never)
      .mockResolvedValueOnce({ state: 'approval-required', operationId: 'one' } as never)
    expect(await post(save)).toBe(200)
    const approved = call.mock.calls.at(-1)?.[1]
    call.mockResolvedValueOnce({ entries: [entry] } as never).mockRejectedValueOnce(new Error('disconnected'))
    expect(await post({ ...save, input: { ...settings, live: { ...live, apiKey: randomUUID() } } })).toBe(503)
    expect(call.mock.calls.at(-1)?.[1]).not.toEqual(approved)
    expect(readdirSync(root)).toEqual([])
    call
      .mockResolvedValueOnce({ entries: [entry] } as never)
      .mockResolvedValueOnce({ state: 'completed', operationId: 'one', output: { action: 'saved' } } as never)
    expect(await post(save)).toBe(200)
    expect(call.mock.calls.at(-1)?.[1]).toEqual(approved)
    expect(readdirSync(root)).toEqual([])
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

it('relays explicit thinking off for OpenAI manual and AGH reuse saves with bound credentials', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'profile-model-'))
  try {
    const { post, call } = fixture(dataDir)
    const offInput = {
      ...settings,
      reuse: { ...settings.reuse, thinking: 'off' },
      manual: {
        provider: 'openai',
        baseUrl: 'https://api.deepseek.com',
        model: 'deepseek-flash',
        reasoningEffort: 'off',
        apiKey: randomUUID(),
      },
    }
    expect(await post({ ...save, input: offInput })).toBe(200)
    expect(call).toHaveBeenLastCalledWith('_agnes/v1/extension.callScoped', {
      extension,
      service: 'skypilot.config.save',
      operationId: 'one',
      input: expect.objectContaining({
        reuse: { ...settings.reuse, thinking: 'off' },
        manual: expect.objectContaining({
          provider: 'openai',
          baseUrl: 'https://api.deepseek.com',
          model: 'deepseek-flash',
          reasoningEffort: 'off',
          keyRef: expect.stringMatching(/^[a-f0-9]{64}$/),
        }),
      }),
    })
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})
