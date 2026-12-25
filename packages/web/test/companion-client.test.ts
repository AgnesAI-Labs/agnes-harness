/** @vitest-environment happy-dom */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { companionClient } from '../src/declarative-ui/companion-client.js'

const target = { profile: 'work', integrity: `sha256-${'a'.repeat(64)}` }
const status = { supported: true, configured: true, running: false }

beforeEach(() => {
  vi.stubGlobal('location', new URL('http://127.0.0.1:4177/'))
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  delete document.body.dataset.aghActiveBackend
})

it('queries typed status only from the local workbench and binds the current entry', async () => {
  const request = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ output: status }))
  const client = companionClient(target)
  vi.stubGlobal('location', new URL('http://localhost:4177/'))
  await expect(client.status()).rejects.toThrow('unavailable')
  vi.stubGlobal('location', new URL('http://127.0.0.1:4177/'))
  document.body.dataset.aghActiveBackend = 'cloud'
  await expect(client.status()).rejects.toThrow('unavailable')
  expect(request).not.toHaveBeenCalled()
  delete document.body.dataset.aghActiveBackend
  await expect(client.status()).resolves.toEqual(status)
  expect(request).toHaveBeenCalledWith(
    '/api/skypilot/companion',
    expect.objectContaining({
      method: 'POST',
      credentials: 'same-origin',
      headers: expect.objectContaining({ 'x-agnes-companion-local': '1' }),
    }),
  )
  expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toEqual({
    ...target,
    service: 'skypilot.companion.status',
  })
  request.mockResolvedValueOnce(Response.json({ output: { ...status, configured: 'yes' } }))
  await expect(client.status()).rejects.toThrow('unavailable')
})

function receipts(...responses: Record<string, unknown>[]) {
  const sent: Record<string, unknown>[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const body = JSON.parse(String(init?.body))
    sent.push(body)
    return Response.json({ operationId: body.operationId, ...responses.shift() })
  })
  return sent
}

it('reuses the original operation only after an allowed read and returns only completed output', async () => {
  const waiting = { state: 'approval-required', decision: { id: 'one', sessionId: null, profileId: 'work' } }
  const sent = receipts(
    waiting,
    { ...waiting, approvalStatus: 'pending' },
    { ...waiting, approvalStatus: 'allowed' },
    { state: 'running', output: { action: 'launched' } },
    { state: 'completed', output: { action: 'focused' } },
    { state: 'completed', output: { action: 'stopped' } },
  )
  const approve = vi.fn()
  const client = companionClient(target, undefined, approve)
  await expect(client.launch()).rejects.toThrow('approval-required')
  const operationId = sent[0]?.operationId
  expect(operationId).toEqual(expect.any(String))
  expect(approve).toHaveBeenCalledWith({ ...waiting, operationId })
  await expect(client.launch()).rejects.toThrow('approval-required')
  await expect(client.launch()).rejects.toThrow('running')
  await expect(client.launch()).resolves.toEqual({ action: 'focused' })
  const submit = { ...target, service: 'skypilot.launch', operationId }
  const read = { ...submit, read: true }
  expect(sent).toEqual([submit, read, read, submit, read])
  await expect(client.stop()).resolves.toEqual({ action: 'stopped' })
  expect(sent.at(-1)).toEqual({
    ...target,
    service: 'skypilot.stop',
    operationId: expect.not.stringMatching(String(operationId)),
  })
})

it('reconciles unconfirmed operations without replay and treats rejection as terminal', async () => {
  const sent = receipts(
    { state: 'unknown', output: { action: 'launched' } },
    { state: 'approval-required', approvalStatus: 'rejected' },
    { state: 'refused', output: { action: 'launched' } },
    { state: 'completed', output: { action: 'configure' } },
  )
  const client = companionClient(target)
  await expect(client.launch()).rejects.toThrow('unknown')
  await expect(client.launch()).rejects.toThrow('refused')
  expect(sent[1]).toEqual({ ...sent[0], read: true })
  await expect(client.launch()).rejects.toThrow('refused')
  expect(sent[2]?.operationId).not.toBe(sent[0]?.operationId)
  await expect(client.launch()).resolves.toEqual({ action: 'configure' })
})

it('rejects mismatched, incomplete and cancelled receipts', async () => {
  const sent = receipts(
    { state: 'completed', operationId: 'other', output: { action: 'launched' } },
    { state: 'completed', output: { action: 'stopped' } },
    { state: 'cancelled', output: { action: 'launched' } },
  )
  const client = companionClient(target)
  await expect(client.launch()).rejects.toThrow('unknown')
  await expect(client.launch()).rejects.toThrow('unknown')
  await expect(client.launch()).rejects.toThrow('refused')
  expect(sent[1]).toEqual({ ...sent[0], read: true })
  expect(sent[2]).not.toHaveProperty('read')
  expect(sent[2]?.operationId).not.toBe(sent[0]?.operationId)
})

it('checks live state after a terminal unknown read and only starts a new operation on a later click', async () => {
  const sent = receipts(
    { state: 'unknown' },
    { state: 'unknown' },
    { output: status },
    { state: 'completed', output: { action: 'launched' } },
  )
  const client = companionClient(target)
  await expect(client.launch()).rejects.toThrow('unknown')
  await expect(client.launch()).rejects.toThrow('unknown')
  expect(sent[1]).toEqual({ ...sent[0], read: true })
  expect(sent.slice(2)).toEqual([{ ...target, service: 'skypilot.companion.status' }])
  await expect(client.launch()).resolves.toEqual({ action: 'launched' })
  expect(sent[3]?.operationId).not.toBe(sent[0]?.operationId)
})

const live = {
  wsUrl: 'wss://demo.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime',
  model: 'qwen3.8-omni-flash-realtime',
  voice: 'Tina',
  vadMs: 600,
}
const manual = {
  provider: 'openai',
  baseUrl: 'https://example.org/v1',
  model: 'vision',
  reasoningEffort: 'medium',
} as const
const settings = {
  mode: 'reuse',
  revision: 4,
  live,
  manual,
  reuse: { route: 'personal', model: 'test', thinking: '' },
} as const

it('reads only the declared model catalog and redacted configuration from query results', async () => {
  const model = { route: 'personal', id: 'test', name: 'Vision', thinkingLevels: ['low'] }
  const config = {
    ...settings,
    live: { ...live, hasKey: true },
    manual: { ...manual, model: '', hasKey: false },
  }
  const invalid = [
    { live: { ...config.live, keyRef: 'unexpected' } },
    { live: { ...config.live, model: 'gemini-live-1' } },
    { manual: { ...manual, baseUrl: 'http://example.org', hasKey: false } },
    { mode: 'manual', manual: { ...config.manual, hasKey: true } },
  ]
  const sent = receipts(
    { output: { models: [model] } },
    { output: config },
    ...invalid.map((patch) => ({ output: { ...config, ...patch } })),
    { output: { models: [{ ...model, apiKey: 'unexpected' }] } },
  )
  const client = companionClient(target)
  await expect(client.catalog()).resolves.toEqual([model])
  await expect(client.config()).resolves.toEqual(config)
  for (const _ of invalid) await expect(client.config()).rejects.toThrow('unavailable')
  await expect(client.catalog()).rejects.toThrow('unavailable')
  expect(sent[0]).toEqual({ ...target, service: 'skypilot.models.catalog' })
})

it('accepts only distinct, redacted provider profiles on reads and never accepts them on writes', async () => {
  const voice = { ...live, provider: 'aliyun', hasKey: true }
  const execution = { ...manual, hasKey: true }
  const other = {
    ...voice,
    provider: 'gemini',
    model: 'gemini-live-1',
    wsUrl: 'wss://generativelanguage.googleapis.com',
    voice: 'Puck',
  }
  const profiles = { live: [other], manual: [] }
  const config = { ...settings, live: voice, manual: execution, profiles }
  const invalid = [
    { ...profiles, manual: [{ ...execution, provider: 'aliyun', apiKey: 'secret' }] },
    { ...profiles, live: [{ ...other, keyRef: 'private' }] },
    { ...profiles, live: [{ ...other, wsUrl: live.wsUrl }] },
    { ...profiles, live: [voice] },
    { ...profiles, live: [other, other] },
  ]
  const sent = receipts(
    { output: config },
    ...invalid.map((profiles) => ({ output: { ...config, profiles } })),
  )
  const client = companionClient(target)
  await expect(client.config()).resolves.toEqual(config)
  for (const _ of invalid) await expect(client.config()).rejects.toThrow('unavailable')
  const draft = { ...settings, profiles }
  await expect(client.save(draft)).resolves.toEqual({ action: 'invalid' })
  expect(sent.every((request) => !request.input)).toBe(true)
})

it.each([
  { ...live, provider: 'aliyun' },
  {
    provider: 'gemini',
    wsUrl: 'wss://generativelanguage.googleapis.com',
    model: 'gemini-live-1',
    voice: 'Puck',
  },
  {
    provider: 'volcengine',
    wsUrl: 'wss://openspeech.bytedance.com/api/v3/realtime',
    model: '1.3.0.0',
    voice: 'zh_female_vv_jupiter_bigtts',
  },
  { provider: 'openai', wsUrl: 'wss://api.openai.com/v1/realtime', model: 'gpt-realtime', voice: 'marin' },
  {
    provider: 'openai',
    wsUrl: 'wss://api.openai.com/v1/realtime',
    model: 'gpt-realtime-mini',
    voice: 'cedar',
  },
] as const)('pins $model to its Live provider for both reads and saves', async (entry) => {
  const draft = { ...settings, live: { ...entry, vadMs: 600 } }
  const config = { ...draft, live: { ...draft.live, hasKey: true }, manual: { ...manual, hasKey: false } }
  const bad = [{ model: 'other' }, { wsUrl: `${entry.wsUrl}?redirect=1` }, { voice: ' ' }]
  if (entry.provider === 'openai') bad.push({ voice: 'Tina' })
  const sent = receipts(
    { output: config },
    { output: { ...config, live: { ...config.live, provider: 'unknown' } } },
    ...bad.map((change) => ({ output: { ...config, live: { ...config.live, ...change } } })),
    { state: 'completed', output: { action: 'saved' } },
  )
  const client = companionClient(target)
  await expect(client.config()).resolves.toEqual(config)
  await expect(client.config()).rejects.toThrow('unavailable')
  for (const change of bad) {
    await expect(client.config()).rejects.toThrow('unavailable')
    await expect(client.save({ ...draft, live: { ...draft.live, ...change } })).resolves.toEqual({
      action: 'invalid',
    })
  }
  await expect(client.save(draft)).resolves.toEqual({ action: 'saved' })
  expect(sent.filter((q) => q.input).map((q) => q.input)).toEqual([draft])
})

it('keeps credentials out of operation reads and accepts only completed typed actions', async () => {
  const sent = receipts(
    { state: 'running' },
    { state: 'completed', output: { action: 'saved' } },
    { state: 'completed', output: { action: 'failed' } },
    { state: 'completed', output: { action: 'ok' } },
  )
  const client = companionClient(target)
  const data = { ...settings, live: { ...live, apiKey: 'synthetic' } }
  await expect(client.save(data)).rejects.toThrow('running')
  await expect(client.save(data)).resolves.toEqual({ action: 'saved' })
  expect(sent[0]).toEqual({
    ...target,
    service: 'skypilot.config.save',
    operationId: expect.any(String),
    input: data,
  })
  expect(sent[1]).toEqual({
    ...target,
    service: 'skypilot.config.save',
    operationId: sent[0]?.operationId,
    read: true,
  })
  await expect(client.test('live')).resolves.toEqual({ action: 'failed' })
  await expect(client.test('cua')).resolves.toEqual({ action: 'ok' })
  expect(sent.slice(-2).map((q) => q.service)).toEqual(['skypilot.test.live', 'skypilot.test.cua'])
})

it('rejects incompatible endpoints before submission and allows a corrected save without reading a stale operation', async () => {
  const sent = receipts({ state: 'completed', output: { action: 'saved' } })
  const client = companionClient(target)
  await expect(
    client.save({ ...settings, live: { ...live, wsUrl: 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime' } }),
  ).resolves.toEqual({ action: 'invalid' })
  expect(sent).toHaveLength(0)
  await expect(client.save(settings)).resolves.toEqual({ action: 'saved' })
})

it('never applies an earlier completion or approval to an edited model draft', async () => {
  const waiting = { state: 'approval-required', decision: { id: 'one', sessionId: null, profileId: 'work' } }
  const sent = receipts(
    { state: 'running' },
    { state: 'running' },
    { state: 'completed', output: { action: 'saved' } },
    waiting,
    { ...waiting, approvalStatus: 'pending' },
    waiting,
    { ...waiting, approvalStatus: 'allowed' },
    { state: 'completed', output: { action: 'saved' } },
  )
  const client = companionClient(target)
  const changed = { ...settings, live: { ...live, voice: 'Serena' } }
  await expect(client.save(settings)).rejects.toThrow('running')
  await expect(client.save(changed)).rejects.toThrow('running')
  await expect(client.save(changed)).resolves.toEqual({ action: 'conflict' })
  await expect(client.save(changed)).rejects.toThrow('approval-required')
  await expect(client.save(settings)).rejects.toThrow('refused')
  await expect(client.save(settings)).rejects.toThrow('approval-required')
  await expect(client.save(changed)).rejects.toThrow('refused')
  await expect(client.save(changed)).resolves.toEqual({ action: 'saved' })
  expect(sent.filter((q) => q.read).every((q) => !q.input)).toBe(true)
  const saves = sent.filter((q) => q.input)
  expect(saves.map((q) => q.input)).toEqual([settings, changed, settings, changed])
  expect(new Set(saves.map((q) => q.operationId)).size).toBe(saves.length)
})

it('releases an unrecorded operation after denial and never replays on its own', async () => {
  const request = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
    .mockImplementationOnce(async (_url, init) => {
      const { operationId } = JSON.parse(String(init?.body))
      return Response.json({ operationId, state: 'completed', output: { action: 'saved' } })
    })
  const client = companionClient(target)
  await expect(client.save(settings)).rejects.toThrow('unavailable')
  await expect(client.save(settings)).rejects.toThrow('refused')
  expect(request).toHaveBeenCalledTimes(2)
  await expect(client.save(settings)).resolves.toEqual({ action: 'saved' })
  const sent = request.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))
  expect(sent[1]).toMatchObject({ read: true, operationId: sent[0].operationId })
  expect(sent[2].operationId).not.toEqual(sent[0].operationId)
})

it('validates manualOffTargets and manual off provider boundaries across reads and saves', async () => {
  const manualOffTargets = [
    { baseUrls: ['https://api.deepseek.com'], models: ['deepseek-flash'] },
    { baseUrls: ['https://api.openai.com/v1'], models: ['gpt-5.4'] },
  ]
  const validRead = {
    ...settings,
    live: { ...live, hasKey: true },
    manual: { ...manual, reasoningEffort: 'off' as const, hasKey: true },
    profiles: {
      live: [],
      manual: [
        {
          provider: 'aliyun' as const,
          baseUrl: 'https://example.org/v1',
          model: 'qwen',
          reasoningEffort: 'low' as const,
          hasKey: false,
        },
      ],
    },
    manualOffTargets,
  }
  const validInactiveOffRead = {
    ...validRead,
    manual: {
      provider: 'gemini' as const,
      baseUrl: 'https://generativelanguage.googleapis.com',
      model: 'gem',
      reasoningEffort: 'low' as const,
      hasKey: true,
    },
    profiles: {
      live: [],
      manual: [{ ...manual, reasoningEffort: 'off' as const, hasKey: true }],
    },
  }
  const invalidReads = [
    { ...validRead, manual: { ...validRead.manual, provider: 'aliyun', reasoningEffort: 'off' } },
    {
      ...validRead,
      manual: {
        ...validRead.manual,
        provider: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com',
        reasoningEffort: 'off',
      },
    },
    { ...validRead, manualOffTargets: [{ ...manualOffTargets[0], wire: 'deepseek' }] },
    { ...validRead, manualOffTargets: [{ baseUrls: ['x'.repeat(2049)], models: ['deepseek-flash'] }] },
    {
      ...validRead,
      manualOffTargets: [{ baseUrls: ['https://api.deepseek.com'], models: ['m'.repeat(257)] }],
    },
    { ...validRead, manualOffTargets: 'invalid' },
  ]
  const sent = receipts(
    { output: validRead },
    { output: validInactiveOffRead },
    ...invalidReads.map((output) => ({ output })),
    { state: 'completed', output: { action: 'saved' } },
  )
  const client = companionClient(target)
  await expect(client.config()).resolves.toEqual(validRead)
  await expect(client.config()).resolves.toEqual(validInactiveOffRead)
  for (const _ of invalidReads) await expect(client.config()).rejects.toThrow('unavailable')

  for (const badWrite of [
    { ...settings, manualOffTargets } as unknown as Parameters<typeof client.save>[0],
    { ...settings, manual: { ...manual, provider: 'aliyun' as const, reasoningEffort: 'off' as const } },
    {
      ...settings,
      manual: {
        ...manual,
        provider: 'gemini' as const,
        baseUrl: 'https://generativelanguage.googleapis.com',
        reasoningEffort: 'off' as const,
      },
    },
  ]) {
    await expect(client.save(badWrite)).resolves.toEqual({ action: 'invalid' })
  }
  const offSave = { ...settings, manual: { ...manual, reasoningEffort: 'off' as const } }
  await expect(client.save(offSave)).resolves.toEqual({ action: 'saved' })
  expect(sent.filter((q) => q.input).map((q) => q.input)).toEqual([offSave])
})
