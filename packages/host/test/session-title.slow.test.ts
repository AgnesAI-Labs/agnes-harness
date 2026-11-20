import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stampFor } from '@agnes/ai/testkit'
import { BASE_SEAM_PROVIDERS } from '@agnes/base'
import { fakeSeamInit } from '@agnes/base/testkit'
import { type BillingSeam, contextTokens, hasChildControl } from '@agnes/core'
import { sqlitePersistenceProvider } from '@agnes/host-infrastructure/adapters/storage-provider'
import {
  type InferenceEvent,
  type ModelRecord,
  type Provider,
  type RequestBody,
  readSessionTitle,
  SESSION_TITLE_EVENT,
} from '@agnes/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import type { Host, HostSession } from '../src/runtime/lifecycle/host.js'
import {
  loadSessionTitle,
  normalizeSessionTitle,
  startSessionTitle,
} from '../src/runtime/sessions/session-title.js'
import { createTestHost } from '../testkit/index.js'

const roots: string[] = []
const hosts: Host[] = []
afterEach(async () => {
  vi.useRealTimers()
  for (const host of hosts.splice(0)) await host.close()
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

const model = (id: string): ModelRecord => ({
  id,
  name: id,
  route: 'gw',
  api: 'openai-completions',
  baseUrl: 'https://example.invalid/v1',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200000,
  maxTokens: 8192,
  toolCallFormats: ['native'],
  thinkingReplay: 'native',
  contract_id: null,
})
const usage = (title: boolean): InferenceEvent => ({
  type: 'usage',
  tokens: { input: title ? 15 : 1000, output: title ? 4 : 50, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
  credits: title ? 0.1 : 1,
  creditSource: 'gateway',
  billing: { usdMicros: title ? 100 : 1000, source: 'gateway', subscription: false },
})

async function fixture(
  options: {
    waitTitle?: Promise<void>
    disableSessionTitle?: boolean
    backendPurpose?: 'observer'
    observer?: Parameters<typeof createTestHost>[0]['observer']
    waitSide?: Promise<void>
    sideEntered?: () => void
    title?: string
    rawTitle?: string
    root?: string
    failTurn?: boolean
    treeBudgetCredits?: number
    park?: boolean
    blockTitleBudget?: boolean
    ledger?: BillingSeam
  } = {},
) {
  const root = options.root ?? realpathSync.native(mkdtempSync(join(tmpdir(), 'agnes-title-')))
  if (!options.root) roots.push(root)
  const calls: RequestBody[] = []
  const callOptions: Array<Parameters<Provider['infer']>[1]> = []
  const signals: AbortSignal[] = []
  let asked = false
  let ownedSession: HostSession | undefined
  const { host, audit } = await createTestHost({
    dataDir: root,
    ...(options.disableSessionTitle ? { disableSessionTitle: true } : {}),
    ...(options.observer ? { observer: options.observer } : {}),
    ...(options.park
      ? {
          packageDirs: { '@agnes/base': fileURLToPath(new URL('../../base', import.meta.url)) },
          seams: {
            approval: {
              ask: async () => 'unavailable',
            },
          },
        }
      : {}),
    ...(options.blockTitleBudget
      ? {
          seams: {
            billing: {
              projected: async () => ({
                credits: ownedSession?.op() ? 0 : Number.POSITIVE_INFINITY,
                creditSource: 'estimated' as const,
              }),
              record: async () => undefined,
            },
          },
        }
      : {}),
    profileInputs: {
      user: {
        name: 'local-dev',
        provider: {
          package: '@agnes/ai',
          routes: [
            {
              route: 'gw',
              api: 'openai-completions',
              baseUrl: 'https://example.invalid/v1',
              models: [model('m1'), model('m2')],
            },
          ],
        },
      },
    },
    ...(options.ledger ? { seams: { billing: options.ledger } } : {}),
    ...(options.treeBudgetCredits === undefined ? {} : { treeBudgetCredits: options.treeBudgetCredits }),
    provider: {
      models: () => [model('m1'), model('m2')],
      async *infer(req, opts): AsyncIterable<InferenceEvent> {
        calls.push(req)
        callOptions.push(opts)
        signals.push(opts.signal)
        const title = req.sessionKey.startsWith('title:')
        yield { type: 'sent', stamp: stampFor(req) }
        if (!title && options.park && !asked) {
          asked = true
          yield {
            type: 'toolcall_end',
            via: 'native',
            call: { toolUseId: '', name: 'shell', args: { command: 'echo title-test' }, ordinal: 0 },
          }
          yield { type: 'done', reason: 'toolUse' }
          return
        }
        if (req.system === 'background-test') {
          options.sideEntered?.()
          await options.waitSide
        }
        if (title && options.waitTitle) await options.waitTitle
        if (!title && options.failTurn) {
          yield { type: 'error', reason: 'error', code: 'AUTH', message: 'no auth', retryable: false }
          return
        }
        yield {
          type: 'text_delta',
          delta: title
            ? (options.rawTitle ??
              JSON.stringify({ language: 'zh-CN', title: options.title ?? '修复登录问题' }))
            : '这是完整的回答。',
        }
        yield usage(title)
        yield {
          type: 'done',
          reason: 'stop',
          ...(title ? { timing: { providerCallMs: 50, finalizeMs: 10 } } : {}),
        }
      },
    },
  })
  hosts.push(host)
  const session = await host.createSession({
    cwd: root,
    key: 'title-test',
    ...(options.backendPurpose ? { backendPurpose: options.backendPurpose } : {}),
  })
  ownedSession = session
  return { host, audit, root, session, calls, signals, callOptions }
}
async function run(session: HostSession, text = '请修复登录问题', titleLocale?: 'en' | 'zh-CN') {
  await session.enqueue('next-turn', {
    actor: session.d.actor,
    content: [{ type: 'text', text }],
    ...(titleLocale ? { titleLocale } : {}),
  })
  return session.run({ until: 'turn-end', signal: new AbortController().signal })
}
async function titleRecord(session: HostSession) {
  const events = await session.scan({ type: SESSION_TITLE_EVENT, order: 'desc', limit: 1 })
  return events[0] && readSessionTitle(events[0])
}

// Two Hosts and three real turns: about 0.4 s alone, past the 5 s default on the Windows runner.
it.each([undefined, 'en', 'zh-CN'] as const)(
  'generates with captured model and language %s, persists once, and bills the first turn without changing context',
  async (titleLocale) => {
    let finish!: () => void
    const f = await fixture({
      ...(titleLocale === 'zh-CN' ? { title: 'Fix login issue' } : {}),
      waitTitle: new Promise<void>((resolve) => {
        finish = resolve
      }),
    })
    expect(
      (await run(f.session, titleLocale === 'zh-CN' ? 'Fix login issue' : '请修复登录问题', titleLocale))
        .reason,
    ).toBe('completed')
    await vi.waitFor(() =>
      expect(f.calls.filter((call) => call.sessionKey.startsWith('title:'))).toHaveLength(1),
    )
    const baseline = contextTokens(f.session)
    expect(baseline).toBe(1050)
    await f.session.setModel({ slot: 'primary', route: 'gw', model: 'm2' })
    expect((await run(f.session, '第二个问题')).reason).toBe('completed')
    finish()
    await vi.waitFor(async () =>
      expect(await titleRecord(f.session)).toMatchObject({
        status: 'generated',
        title: titleLocale === 'zh-CN' ? 'Fix login issue' : '修复登录问题',
        model: 'm1',
        ...(titleLocale ? { titleLocale } : {}),
      }),
    )
    expect(contextTokens(f.session)).toBe(baseline)
    const timeline = await f.session.projectUI(undefined, { surface: 'web' })
    expect(timeline.usage?.totals.input).toBe(2015)
    expect(timeline.turns[0]?.usage.calls.filter((call) => call.purpose === 'title')).toHaveLength(1)
    expect(timeline.turns[0]?.usage.calls.find((call) => call.purpose === 'title')).toMatchObject({
      timing: { providerCallMs: 50, finalizeMs: 10 },
    })
    expect(timeline.turns[1]?.usage.calls.filter((call) => call.purpose === 'title')).toHaveLength(0)
    expect(f.session.surface().map((node) => node.kind)).toEqual(['user', 'assistant', 'user', 'assistant'])
    const request = f.calls.find((call) => call.sessionKey.startsWith('title:')) as RequestBody
    expect(request.tools).toEqual([])
    expect(request.model).toBe('m1')
    expect(request.system).toContain('Use the primary natural language of userMessage')
    expect(request.system).toContain('Only when the language cannot be determined')
    expect(request.system).toContain('use fallbackLocale as the fallback')
    expect(request.system).toContain('LANGUAGE PRIORITY')
    const instruction = request.messages[0]?.content.find((block) => block.type === 'text')
    expect(instruction?.type === 'text' ? JSON.parse(instruction.text).fallbackLocale : undefined).toBe(
      titleLocale,
    )
    expect(request.sampling?.maxTokens).toBeLessThanOrEqual(1024)
    for (const [index, call] of f.calls.entries()) {
      if (call.kind === 'summary') expect(f.callOptions[index]).toHaveProperty('retry', false)
      else expect(f.callOptions[index]).not.toHaveProperty('retry')
    }
    await f.host.close()
    const reopened = await fixture({ root: f.root })
    expect(await titleRecord(reopened.session)).toMatchObject({ status: 'generated' })
    expect(contextTokens(reopened.session)).toBe(baseline)
    expect((await reopened.session.projectUI()).usage?.totals.input).toBe(2015)
    await run(reopened.session)
    expect(reopened.calls.every((call) => !call.sessionKey.startsWith('title:'))).toBe(true)
  },
  30_000,
)

// Two sessions with real turns and a ledger: about 0.3 s alone, past 5 s on the Windows runner.
it('records equal-sequence title costs from separate sessions in the real ledger without replay duplicates', async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'agnes-title-ledger-')))
  roots.push(root)
  mkdirSync(join(root, 'audit'))
  const audit = await sqlitePersistenceProvider.open({ dataDir: join(root, 'audit') })
  const metadata = audit.metadata
  if (!metadata) throw new Error('metadata port missing')
  const init = fakeSeamInit()
  init.adapters.storage = {
    table: () => {
      throw new Error('usage ledger has no SQL table')
    },
    namespace: (name) => metadata.namespace('title-audit', name),
  }
  const ledger = await BASE_SEAM_PROVIDERS.billing.create(init, new AbortController().signal)
  const recorded = vi.spyOn(ledger, 'record')
  let host: Host | undefined
  try {
    const f = await fixture({ root, ledger })
    host = f.host
    const second = await host.createSession({ cwd: root, key: 'other-title-session' })
    for (const session of [f.session, second]) {
      expect((await run(session)).reason).toBe('completed')
      await vi.waitFor(async () => expect(await titleRecord(session)).toMatchObject({ status: 'generated' }))
    }
    expect((await titleRecord(f.session))?.startSeq).toBe((await titleRecord(second))?.startSeq)
    await host.close()
    const rows = () =>
      metadata
        .namespace('title-audit', 'usage_ledger')
        .entries()
        .map(
          ({ value }) => value as { purpose: string; sessionKey: string; effectId: string; credits: number },
        )
        .filter((row) => row.purpose === 'title')
        .sort((a, b) => a.sessionKey.localeCompare(b.sessionKey))
    expect(rows()).toHaveLength(2)
    expect(new Set(rows().map((row) => row.effectId)).size).toBe(2)
    expect(rows().reduce((sum, row) => sum + row.credits, 0)).toBeCloseTo(0.2)
    const titles = recorded.mock.calls.map(([row]) => row).filter((row) => row.purpose === 'title')
    expect(titles).toHaveLength(2)
    for (const row of titles) await ledger.record(row)
    expect(rows()).toHaveLength(2)
    const reopened = await fixture({ root, ledger })
    host = reopened.host
    await run(reopened.session)
    await host.close()
    expect(reopened.calls.every((call) => call.kind !== 'summary')).toBe(true)
    expect(rows()).toHaveLength(2)
  } finally {
    await host?.close()
    await audit.close()
  }
}, 30_000)

it.each(['valid title', '```invalid title'])(
  'recovers persisted title cost after ledger failure: %s',
  async (title) => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'agnes-title-recovery-')))
    roots.push(root)
    mkdirSync(join(root, 'audit'))
    const audit = await sqlitePersistenceProvider.open({ dataDir: join(root, 'audit') })
    const metadata = audit.metadata
    if (!metadata) throw new Error('metadata port missing')
    const init = fakeSeamInit()
    init.adapters.storage = {
      table: () => {
        throw new Error('usage ledger has no SQL table')
      },
      namespace: (name) => metadata.namespace('title-recovery', name),
    }
    const real = await BASE_SEAM_PROVIDERS.billing.create(init, new AbortController().signal)
    let fail = true
    let failures = 0
    const ledger: BillingSeam = {
      projected: real.projected,
      async record(row) {
        if (row.purpose === 'title' && fail) {
          failures++
          throw new Error('injected ledger outage')
        }
        await real.record(row)
      },
    }
    let host: Host | undefined
    try {
      const f = await fixture({ root, ledger, title })
      host = f.host
      await run(f.session)
      await vi.waitFor(() => expect(failures).toBe(1))
      await host.close()
      const rows = () =>
        metadata
          .namespace('title-recovery', 'usage_ledger')
          .entries()
          .map(
            ({ value }) =>
              value as { purpose: string; sessionKey: string; effectId: string; credits: number },
          )
          .filter((row) => row.purpose === 'title')
      expect(rows()).toHaveLength(0)
      fail = false
      for (let reopen = 0; reopen < 2; reopen++) {
        const recovered = await fixture({ root, ledger })
        host = recovered.host
        await vi.waitFor(() => expect(rows().map((row) => row.credits)).toEqual([0.1]))
        expect(recovered.calls).toHaveLength(0)
        expect(await titleRecord(recovered.session)).toMatchObject({
          status: title.startsWith('```') ? 'failed' : 'generated',
        })
        const local = await recovered.session.scan({ type: 'cost/ledger', toSeq: recovered.session.lastSeq })
        expect(local.filter((row) => (row.data as { purpose?: string }).purpose === 'title')).toHaveLength(1)
        await host.close()
      }
    } finally {
      await host?.close()
      await audit.close()
    }
  },
  30_000,
)

it('closes a hanging title adapter, records unknown usage, and ignores late output', async () => {
  let finish!: () => void
  const f = await fixture({
    waitTitle: new Promise<void>((resolve) => {
      finish = resolve
    }),
  })
  await run(f.session)
  await vi.waitFor(() => expect(f.calls).toHaveLength(2))
  await f.session.close()
  expect(f.signals[1]?.aborted).toBe(true)
  const seq = f.session.lastSeq
  finish()
  await new Promise((resolve) => setTimeout(resolve, 10))
  expect(f.session.lastSeq).toBe(seq)
  await f.host.close()
  const reopened = await fixture({ root: f.root })
  expect(await titleRecord(reopened.session)).toMatchObject({ status: 'failed', reason: 'closed' })
  const costs = await reopened.session.scan({ type: 'cost/ledger', toSeq: reopened.session.lastSeq })
  expect(costs.at(-1)?.data).toMatchObject({ purpose: 'title', interrupted: true })
  expect((costs.at(-1)?.data as { credits?: number } | undefined)?.credits).toBeUndefined()
  expect(reopened.calls).toHaveLength(0)
}, 30_000)

it('opens and closes promptly while title ledger recovery is hung', async () => {
  let hang = false
  let entered = false
  const ledger: BillingSeam = {
    projected: async () => ({ credits: 0, creditSource: 'estimated' }),
    async record(row) {
      if (row.purpose === 'title' && hang) {
        entered = true
        await new Promise<void>(() => {})
      }
    },
  }
  const f = await fixture({ ledger })
  await run(f.session)
  await vi.waitFor(async () => expect(await titleRecord(f.session)).toMatchObject({ status: 'generated' }))
  await f.host.close()
  hang = true
  const reopened = await fixture({ root: f.root, ledger })
  await vi.waitFor(() => expect(entered).toBe(true))
  await reopened.host.close()
  expect(reopened.calls).toHaveLength(0)
})

it('does not start a late ledger write after recovery scan times out', async () => {
  const f = await fixture()
  await run(f.session)
  await vi.waitFor(async () => expect(await titleRecord(f.session)).toMatchObject({ status: 'generated' }))
  const originalScan = f.session.scan.bind(f.session)
  let release!: () => void
  const wait = new Promise<void>((resolve) => {
    release = resolve
  })
  const scan = vi.spyOn(f.session, 'scan').mockImplementation(async (query) => {
    if (query.type === 'cost/ledger') await wait
    return originalScan(query)
  })
  const record = vi.spyOn(f.session.d.runtime, 'billingRecord')
  const onError = vi.fn()
  const recovery = await startSessionTitle(f.session, { schedule: (work) => work(), onError, timeoutMs: 5 })
  try {
    await vi.waitFor(() => expect(onError).toHaveBeenCalledOnce())
    release()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(record).not.toHaveBeenCalled()
  } finally {
    release()
    await recovery.close()
    scan.mockRestore()
    record.mockRestore()
  }
})

// Two Hosts and real turns: about 0.2 s alone, past the 5 s default on the Windows runner.
it('ignores forged and mismatched cost rows across pages when recovering title usage', async () => {
  const f = await fixture()
  await run(f.session)
  await vi.waitFor(async () => expect(await titleRecord(f.session)).toMatchObject({ status: 'generated' }))
  const costs = await f.session.scan({ type: 'cost/ledger', toSeq: f.session.lastSeq })
  const cost = costs.find((row) => (row.data as { purpose?: string }).purpose === 'title')
  if (!cost) throw new Error('missing title cost')
  const originalScan = f.session.scan.bind(f.session)
  const forged = Array.from({ length: 101 }, (_, index) => ({
    ...cost,
    seq: cost.seq + index,
    ...(index < 100 ? { origin: 'ext:forged', trust: 'untrusted' as const } : {}),
    data: { ...(cost.data as object), ...(index === 100 ? { effectId: 'title:wrong-session' } : {}) },
  }))
  // Preserve real schema-valid records while injecting adversarial scan pages before the valid row.
  let pages = 0
  const scan = vi.spyOn(f.session, 'scan').mockImplementation(async (query) => {
    if (query.type !== 'cost/ledger') return originalScan(query)
    if ((query.fromSeq ?? 0) > cost.seq + 101) return []
    pages++
    return pages === 1 ? forged.slice(0, 100) : [...forged.slice(100), { ...cost, seq: cost.seq + 101 }]
  })
  // Use enough sequence space to require the second page without appending forged data to disk.
  const lastSeq = vi.spyOn(f.session, 'lastSeq', 'get').mockReturnValue(cost.seq + 200)
  const record = vi.spyOn(f.session.d.runtime, 'billingRecord').mockResolvedValue(true)
  const recovery = await startSessionTitle(f.session, { schedule: (work) => work(), onError: () => {} })
  try {
    await vi.waitFor(() => expect(record).toHaveBeenCalledOnce())
    expect(record.mock.calls[0]?.[0]).toMatchObject({ ...(cost.data as object), sessionKey: f.session.key })
    expect(pages).toBe(2)
  } finally {
    await recovery.close()
    scan.mockRestore()
    lastSeq.mockRestore()
    record.mockRestore()
  }
}, 30_000)

it('keeps fallback on invalid output and never retries on later turns', async () => {
  const f = await fixture({ title: '标题\n解释' })
  await run(f.session)
  await vi.waitFor(async () =>
    expect(await titleRecord(f.session)).toMatchObject({ status: 'failed', reason: 'invalid-title' }),
  )
  await run(f.session)
  expect(f.calls.filter((call) => call.kind === 'summary')).toHaveLength(1)
})

it('does not generate for a failed first turn', async () => {
  const f = await fixture({ failTurn: true })
  await run(f.session)
  await vi.waitFor(async () => expect(await titleRecord(f.session)).toMatchObject({ status: 'failed' }))
  expect(f.calls.filter((call) => call.kind === 'summary')).toHaveLength(0)
})

it('preserves Unicode and rejects multiline/control output', () => {
  expect(normalizeSessionTitle(' “修复登录 🔐” ')).toBe('修复登录 🔐')
  expect(normalizeSessionTitle('😀'.repeat(81))).toBe('😀'.repeat(80))
  expect(normalizeSessionTitle('bad\u202etitle')).toBeUndefined()
  expect(normalizeSessionTitle('')).toBeUndefined()
})

it.each([
  ['en', '请修复登录问题', '修复登录问题'],
  ['zh-CN', 'Hi', 'First greeting'],
  ['zh-CN', 'hi i am your father', 'A playful introduction'],
  ['en', 'Помоги исправить вход', 'Исправление входа'],
  ['en', 'Fix résumé login 🔐', 'Fix résumé login 🔐'],
  ['en', '帮我修复 OpenAI API 登录', '修复 OpenAI API 登录'],
  ['en', '123 😀', 'New conversation'],
  ['zh-CN', '123 😀', '新会话'],
  ['zh-CN', 'const x = 42;', '代码讨论'],
  ['en', '你好 / hello', 'Bilingual greeting'],
] as const)('leaves language selection to the model with %s fallback: %s', async (locale, input, title) => {
  const f = await fixture({ title })
  await run(f.session, input, locale)
  await vi.waitFor(async () =>
    expect(await titleRecord(f.session)).toMatchObject({ status: 'generated', title }),
  )
  const requests = f.calls.filter((call) => call.kind === 'summary')
  expect(requests).toHaveLength(1)
  const request = requests[0] as RequestBody
  const instruction = request.messages[0]?.content.find((block) => block.type === 'text')
  expect(instruction?.type === 'text' ? JSON.parse(instruction.text) : undefined).toMatchObject({
    fallbackLocale: locale,
    userMessage: input,
  })
  expect(request.system).toContain('Use the primary natural language of userMessage')
  expect(request.system).toContain('mixed languages have no clear primary language')
  expect(request.system).toContain('Code, identifiers, file paths, URLs, numbers, emoji')
  expect(request.system).toContain('use fallbackLocale as the fallback')
  expect(request.system).toContain('LANGUAGE PRIORITY')
  expect(request.system).toContain('"language" first')
  expect(request.system).toContain('NEVER use fallbackLocale for a recognizable greeting or sentence')
  expect(request.system).toContain(
    'descriptive natural-language words in the language selected by priority 1',
  )
  expect(request.system).toContain(
    `For THIS request, the fallback language is ${locale === 'zh-CN' ? 'Simplified Chinese (zh-CN)' : 'English (en)'}`,
  )
  expect(instruction?.type === 'text' ? JSON.parse(instruction.text) : {}).not.toHaveProperty(
    'assistantAnswer',
  )
})

it.each(['plain text title', '{"title":"title"}', '{"language":"en","title":12}', '[]'])(
  'rejects malformed title output without exposing JSON in the session title: %s',
  async (rawTitle) => {
    const f = await fixture({ rawTitle })
    await run(f.session)
    await vi.waitFor(async () =>
      expect(await titleRecord(f.session)).toMatchObject({ status: 'failed', reason: 'invalid-title' }),
    )
  },
)

it('waits through approval and generates once after the continued logical turn completes', async () => {
  const f = await fixture({ park: true })
  expect((await run(f.session)).reason).toBe('parked')
  await vi.waitFor(async () =>
    expect(await titleRecord(f.session)).toMatchObject({ status: 'pending', turn: 1 }),
  )
  expect(f.calls.filter((call) => call.kind === 'summary')).toHaveLength(0)
  const pending = (await f.session.decisions.list()).find(
    (value) => value.request.owner === 'core/tool-permission' && !value.result && !value.invalidation,
  )
  if (!pending) throw new Error('Expected a durable tool permission request')
  await f.session.decisions.answer(
    {
      handle: pending.handle,
      revision: pending.revision,
      commandId: 'approve-title-turn',
      response: { option: 'allowed-once', value: null },
    },
    { actor: { ...f.session.d.actor, id: 'approver' }, category: 'human', authorize() {} },
  )
  expect((await f.session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
    'completed',
  )
  await vi.waitFor(async () =>
    expect(await titleRecord(f.session)).toMatchObject({ status: 'generated', turn: 1 }),
  )
  const timeline = await f.session.projectUI()
  expect(timeline.turns[0]?.usage.calls.filter((call) => call.purpose === 'title')).toHaveLength(1)
  expect(f.calls.filter((call) => call.kind === 'summary')).toHaveLength(1)
}, 30_000)

it('times out a non-cooperative provider without changing the completed turn', async () => {
  let release!: () => void
  const f = await fixture({
    waitTitle: new Promise<void>((resolve) => {
      release = resolve
    }),
  })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    await run(f.session)
    await vi.waitFor(() => expect(f.calls).toHaveLength(2))
    await vi.advanceTimersByTimeAsync(30_001)
    await vi.waitFor(async () => expect(await titleRecord(f.session)).toMatchObject({ status: 'failed' }))
    expect((await f.session.projectUI()).turns[0]?.status).toBe('completed')
    expect(f.signals[1]?.aborted).toBe(true)
  } finally {
    // A cancelled call retains its provider lease until the uncooperative adapter actually exits.
    release()
  }
})

it('does not overwrite a title saved while the model was answering', async () => {
  let finish!: () => void
  const f = await fixture({
    waitTitle: new Promise<void>((resolve) => {
      finish = resolve
    }),
  })
  await run(f.session)
  await vi.waitFor(() => expect(f.calls).toHaveLength(2))
  const pending = await titleRecord(f.session)
  await f.session.append([
    f.session.ev(
      SESSION_TITLE_EVENT,
      { ...pending, status: 'generated', title: '已保存的名字' },
      { ignorable: true },
    ),
  ])
  finish()
  await vi.waitFor(async () => {
    const costs = await f.session.scan({ type: 'cost/ledger', toSeq: f.session.lastSeq })
    expect(costs.some((event) => (event.data as { purpose: string }).purpose === 'title')).toBe(true)
  })
  expect(await titleRecord(f.session)).toMatchObject({ title: '已保存的名字' })
})

it('charges title usage against its own reservation in the original task budget', async () => {
  const f = await fixture({ treeBudgetCredits: 10 })
  await run(f.session)
  await vi.waitFor(async () => expect(await titleRecord(f.session)).toMatchObject({ status: 'generated' }))
  const record = await titleRecord(f.session)
  const store = f.session.d.log.storage as import('@agnes/core').ChildControlStore &
    typeof f.session.d.log.storage
  const tree = await store.projectTree(`${f.session.key}:main:${record?.startSeq}`)
  expect(tree).not.toBeNull()
  expect(tree?.settledMicro).toBe(1_100_000n)
  expect(tree?.heldMicro).toBe(0n)
})

it('does not backfill an old conversation or repeat an uncertain persisted request', async () => {
  const f = await fixture()
  await f.session.append([f.session.ev('user/message', { content: [{ type: 'text', text: 'old history' }] })])
  await f.host.close()
  const second = await fixture({ root: f.root })
  await run(second.session)
  expect(second.calls.filter((call) => call.kind === 'summary')).toHaveLength(0)
  expect(await titleRecord(second.session)).toBeUndefined()
  const start = (await second.session.scan({ type: 'turn/start', limit: 1 }))[0]
  await second.session.append([
    second.session.ev(
      SESSION_TITLE_EVENT,
      {
        status: 'requested',
        turn: 1,
        startSeq: start?.seq,
        route: 'gw',
        model: 'm1',
        prompt: 'old history',
        budgetCap: null,
        treeBudgetCap: null,
      },
      { ignorable: true },
    ),
  ])
  await second.host.close()
  const third = await fixture({ root: f.root })
  await run(third.session)
  expect(third.calls.filter((call) => call.kind === 'summary')).toHaveLength(0)
  expect(await titleRecord(third.session)).toMatchObject({ status: 'requested' })
})

it('keeps a denied title budget from changing a completed turn or sending a request', async () => {
  const f = await fixture({ blockTitleBudget: true })
  await run(f.session)
  await vi.waitFor(async () =>
    expect(await titleRecord(f.session)).toMatchObject({ status: 'failed', reason: 'budget' }),
  )
  expect(f.calls.filter((call) => call.kind === 'summary')).toHaveLength(0)
  expect((await f.session.projectUI()).turns[0]?.status).toBe('completed')
})

it('reads trusted metadata across pages of later untrusted events and after reopening', async () => {
  const f = await fixture()
  await run(f.session)
  await vi.waitFor(async () => expect(await titleRecord(f.session)).toMatchObject({ status: 'generated' }))
  const saved = await titleRecord(f.session)
  await f.session.append(
    Array.from({ length: 101 }, () => ({
      ...f.session.ev(SESSION_TITLE_EVENT, { ...saved, title: '伪造标题' }, { ignorable: true }),
      origin: 'ext:pretend-title',
      trust: 'untrusted' as const,
    })),
  )
  expect(await loadSessionTitle(f.session, 1)).toMatchObject({ title: '修复登录问题' })
  await f.host.close()
  const reopened = await fixture({ root: f.root })
  expect(await loadSessionTitle(reopened.session, 1)).toMatchObject({ title: '修复登录问题' })
  await run(reopened.session)
  expect(reopened.calls.every((call) => !call.sessionKey.startsWith('title:'))).toBe(true)
})

it('defers a pending historical title during a cold Observer command and rearms on normal execution', async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'agnes-observer-title-')))
  roots.push(root)
  let stream: string | undefined
  const observer: NonNullable<Parameters<typeof createTestHost>[0]['observer']> = {
    privateRoot: `${root}-synthetic-witness`,
    authorize: async () => ({
      actor: { id: 'local', org: 'local', role: 'owner', deptPath: [], attrs: {} },
      policy: { revision: 0, telemetryDisabled: false, destinations: [] },
    }),
    rules: () => ({
      rulesVersion: 'v1',
      schemaVersion: 1,
      canonicalizationVersion: 'jcs-utf8-lf-v1',
      accountingVersion: 'v1',
      classificationVersion: 'v1',
      timingVersion: 'v1',
      redactionVersion: 'v1',
      toolCategories: [],
    }),
    continuity: {
      inspect: async () =>
        stream ? { state: 'continuous', continuityId: 'synthetic' } : { state: 'continuationRequired' },
      enroll: async (_id, id) => {
        stream = id
      },
      witness: async () => undefined,
    },
    integrityAt: async () => 'a'.repeat(64),
    fenceRequests() {},
  }
  const original = await fixture({ root, disableSessionTitle: true, observer })
  await run(original.session)
  const [start] = await original.session.scan({ type: 'turn/start', order: 'asc', limit: 1 })
  if (!start) throw new Error('missing actual producer turn')
  await original.session.append([
    original.session.ev(
      SESSION_TITLE_EVENT,
      {
        status: 'pending',
        turn: Number((start.data as { turn: number }).turn),
        startSeq: start.seq,
        route: 'gw',
        model: 'm1',
        prompt: '请修复登录问题',
        budgetCap: null,
        treeBudgetCap: null,
      },
      { ignorable: true },
    ),
  ])
  await original.host.close()
  const cold = await fixture({ root, backendPurpose: 'observer', observer })
  const command = cold.host.observerCommand
  if (!command) throw new Error('missing assembled command')
  await command(
    cold.session.key,
    'installRules',
    { rulesVersion: 'v1' },
    { credential: { kind: 'local' }, signal: new AbortController().signal },
  )
  expect(cold.calls).toEqual([])
  expect(await titleRecord(cold.session)).toMatchObject({ status: 'pending' })
  await run(cold.session, '下一条正常输入')
  await vi.waitFor(async () => expect(await titleRecord(cold.session)).toMatchObject({ status: 'generated' }))
  expect(cold.calls.filter((request) => request.sessionKey.startsWith('title:'))).toHaveLength(1)
  expect(cold.calls.some((request) => !request.sessionKey.startsWith('title:'))).toBe(true)
})
it('refreshes only the accepted revision and keeps the accepted title visible while pending or failed', async () => {
  const options: Parameters<typeof fixture>[0] = { title: 'Original topic' }
  const f = await fixture(options)
  await run(f.session)
  await vi.waitFor(async () => expect(await titleRecord(f.session)).toMatchObject({ status: 'generated' }))
  const { createTitleRefresh } = await import('../src/runtime/sessions/title-refresh.js')
  const end = (await f.session.scan({ type: 'turn/end', order: 'desc', limit: 1 }))[0]!
  const start = (await f.session.scan({ type: 'turn/start', order: 'desc', limit: 1 }))[0]!
  const source = {
    turn: 1,
    startSeq: start.seq,
    endSeq: end.seq,
    lastAssistantSeq: (end.data as { lastAssistantSeq: number }).lastAssistantSeq,
    budgetCap: null,
    treeBudgetCap: null,
    hard: false,
  }
  let release!: () => void
  options.waitTitle = new Promise<void>((resolve) => {
    release = resolve
  })
  options.title = 'New topic'
  const refresh = createTitleRefresh(f.session, {
    source,
    signal: new AbortController().signal,
    eligible: async () => true,
  })
  const inspected = await refresh.inspect()
  expect(inspected.eligible).toBe(true)
  if (!inspected.eligible) throw new Error('missing title')
  const pending = refresh.refresh({ expectedRevision: inspected.revision, context: 'A different user task' })
  await vi.waitFor(() =>
    expect(f.calls.filter((call) => call.sessionKey.startsWith('title:'))).toHaveLength(2),
  )
  expect(await titleRecord(f.session)).toMatchObject({ title: 'Original topic' })
  release()
  expect(await pending).toEqual({ status: 'applied' })
  expect(await titleRecord(f.session)).toMatchObject({ title: 'New topic' })
  expect(await refresh.refresh({ expectedRevision: inspected.revision, context: 'older' })).toEqual({
    status: 'stale',
  })
})

it.each(['next-input', 'host-close'] as const)(
  'keeps fresh background work separate from foreground lifecycle: %s',
  async (mode) => {
    let release!: () => void
    let entered = false
    const f = await fixture({
      waitSide: new Promise<void>((resolve) => {
        release = resolve
      }),
      sideEntered: () => {
        entered = true
      },
    })
    await run(f.session)
    await vi.waitFor(async () => expect(await titleRecord(f.session)).toMatchObject({ status: 'generated' }))
    const { sessionWorkFor } = await import('../src/runtime/sessions/session-work.js')
    let context: import('@agnes/extension-api').SessionWorkContext | undefined
    let completed = false
    const observations: import('@agnes/extension-api').SessionWorkObservation[] = []
    const observer = await sessionWorkFor(f.host.kernel).start(f.session, async () => true)
    const off = sessionWorkFor(f.host.kernel).register(
      {
        name: 'test',
        observe: (event) => {
          observations.push(event)
        },
        async run(ctx) {
          context = ctx
          expect(f.session.isRunning).toBe(false)
          expect(f.session.op()).toBeNull()
          await ctx.sideCall.invoke(
            await ctx.sideCall.prepare({
              label: 'test.title',
              target: { route: 'gw', model: 'm1' },
              system: 'background-test',
            }),
            ctx.signal,
          )
          completed = true
        },
      },
      { source: 'plugin/test', pluginRowId: 'ext:test/title', trust: 'trusted' },
    )
    try {
      expect((await run(f.session, 'Second task')).reason).toBe('completed')
      await expect.poll(() => entered, { timeout: 5_000 }).toBe(true)
      expect(completed).toBe(false)
      expect(context!.boundary.turn).toBe(2)
      if (mode === 'next-input') {
        expect((await run(f.session, 'Third task')).reason).toBe('completed')
        expect(context!.signal.aborted).toBe(false)
      } else {
        await observer.close()
        expect(context!.signal.aborted).toBe(true)
      }
      expect(completed).toBe(false)
      // The adapter retains its provider lease until it returns, even after the call is cancelled.
      release()
      if (mode === 'host-close') {
        await f.host.close()
        expect(f.audit.events.at(-1)).toMatchObject({
          kind: 'host.closed',
          detail: { forced: false, failed: [] },
        })
      }
      await vi.waitFor(() => expect(completed).toBe(true))
      await expect(
        context!.sideCall.prepare({ label: 'late', target: { route: 'gw', model: 'm1' } }),
      ).rejects.toMatchObject({ code: 'E_CLOSED' })
      expect(
        observations.filter((event) => event.kind === 'message' && event.message.attribution === 'operator'),
      ).toHaveLength(mode === 'next-input' ? 2 : 1)
    } finally {
      release()
      off()
      await observer.close()
    }
  },
  30_000,
)

it.each(['before', 'during', 'failure', 'hard-budget', 'authority-unavailable', 'source-revoked'] as const)(
  'preserves the accepted title when refresh is denied: %s',
  async (mode) => {
    const options: Parameters<typeof fixture>[0] = { title: 'Accepted title' }
    const f = await fixture(options)
    await run(f.session)
    await vi.waitFor(async () => expect(await titleRecord(f.session)).toMatchObject({ status: 'generated' }))
    const { createTitleRefresh } = await import('../src/runtime/sessions/title-refresh.js')
    const start = (await f.session.scan({ type: 'turn/start', order: 'desc', limit: 1 }))[0]!
    const end = (await f.session.scan({ type: 'turn/end', order: 'desc', limit: 1 }))[0]!
    const { ProfileActivations } = await import('@agnes/host-extensions/profile/activation')
    const { createSessionWorkAuthority } = await import('../src/runtime/sessions/session-work-authority.js')
    const activations = new ProfileActivations(fakeSeamInit().adapters.storage.namespace('refresh-authority'))
    activations.publish([{ owner: 'session-work:plugin/test', revision: 'code', integrity: 'integrity' }])
    const authority = createSessionWorkAuthority({
      activations,
      owner: 'plugin/test',
      packageId: 'test',
      integrity: 'integrity',
      mountIdentity: 'code',
      profileDir: f.root,
      profile: 'local-dev',
      agnesVersion: '0.1.0',
    })
    let explicit = mode === 'before'
    let release!: () => void
    if (mode === 'during' || mode === 'source-revoked')
      options.waitTitle = new Promise<void>((resolve) => {
        release = resolve
      })
    if (mode === 'failure') options.rawTitle = 'invalid title JSON'
    else options.title = 'Rejected late title'
    const refresh = createTitleRefresh(f.session, {
      source: {
        turn: 1,
        startSeq: start.seq,
        endSeq: end.seq,
        lastAssistantSeq: (end.data as { lastAssistantSeq: number }).lastAssistantSeq,
        budgetCap: null,
        treeBudgetCap: null,
        hard: mode === 'hard-budget',
      },
      signal: new AbortController().signal,
      current: authority.check,
      eligible: async () => {
        if (mode === 'authority-unavailable') throw new Error('owner offline')
        return !explicit
      },
    })
    const title = (await f.session.scan({ type: SESSION_TITLE_EVENT, order: 'desc', limit: 1 }))[0]!
    const pending = refresh.refresh({ expectedRevision: title.seq, context: 'Different topic now' })
    if (mode === 'during' || mode === 'source-revoked') {
      await vi.waitFor(() =>
        expect(f.calls.filter((request) => request.sessionKey.startsWith('title:'))).toHaveLength(2),
      )
      if (mode === 'source-revoked') {
        activations.publish([])
        expect(authority.signal.aborted).toBe(true)
      } else explicit = true
      release()
    }
    expect(await pending).toEqual({ status: mode === 'failure' ? 'unavailable' : 'ineligible' })
    expect(await titleRecord(f.session)).toMatchObject({ status: 'generated', title: 'Accepted title' })
    expect(f.calls.filter((request) => request.sessionKey.startsWith('title:'))).toHaveLength(
      mode === 'during' || mode === 'failure' || mode === 'source-revoked' ? 2 : 1,
    )
    authority.dispose()
  },
)

it.each(['accepted', 'failed', 'stale'] as const)(
  'recovers all original title costs and reservations after a %s refresh without redispatch',
  async (mode) => {
    const records = new Map<string, Parameters<BillingSeam['record']>[0]>()
    const ledgerInit = fakeSeamInit()
    const durableLedger = await BASE_SEAM_PROVIDERS.billing.create(ledgerInit, new AbortController().signal)
    const durableRows = () =>
      ledgerInit.adapters.storage
        .namespace('usage_ledger')
        .entries()
        .filter(({ key }) => key.startsWith('row:'))
    let successfulWrites = 0
    let healthy = false
    const ledger: BillingSeam = {
      projected: async () => ({ credits: 1, creditSource: 'estimated' }),
      record: async (row) => {
        if (row.purpose !== 'title') return
        if (!healthy) throw new Error('billing unavailable')
        await durableLedger.record(row)
        successfulWrites++
        records.set(row.effectId, row)
      },
    }
    const options: Parameters<typeof fixture>[0] = { title: 'Initial title', ledger, treeBudgetCredits: 100 }
    const f = await fixture(options)
    await run(f.session)
    await vi.waitFor(async () => expect(await titleRecord(f.session)).toMatchObject({ status: 'generated' }))
    await run(f.session, 'Second source task')
    const start = (await f.session.scan({ type: 'turn/start', order: 'desc', limit: 1 }))[0]
    const end = (await f.session.scan({ type: 'turn/end', order: 'desc', limit: 1 }))[0]
    const accepted = (await f.session.scan({ type: SESSION_TITLE_EVENT, order: 'desc', limit: 1 }))[0]
    if (!start || !end || !accepted) throw new Error('missing title source')
    const storage = f.session.d.log.storage
    if (!hasChildControl(storage)) throw new Error('missing budget storage')
    const settle = vi.spyOn(storage, 'settleOrigin').mockRejectedValue(new Error('settlement unavailable'))
    options.title = 'Refreshed title'
    if (mode === 'failed') options.rawTitle = 'invalid JSON'
    let release: (() => void) | undefined
    if (mode === 'stale')
      options.waitTitle = new Promise<void>((resolve) => {
        release = resolve
      })
    const { createTitleRefresh } = await import('../src/runtime/sessions/title-refresh.js')
    const refresh = createTitleRefresh(f.session, {
      source: {
        turn: 2,
        startSeq: start.seq,
        endSeq: end.seq,
        lastAssistantSeq: (end.data as { lastAssistantSeq: number }).lastAssistantSeq,
        budgetCap: null,
        treeBudgetCap: 100,
        hard: false,
      },
      signal: new AbortController().signal,
      eligible: async () => true,
    })
    const pending = refresh.refresh({ expectedRevision: accepted.seq, context: 'A different task' })
    if (mode === 'stale') {
      await vi.waitFor(() =>
        expect(f.calls.filter((call) => call.sessionKey.startsWith('title:'))).toHaveLength(2),
      )
      const original = readSessionTitle(accepted)
      if (!original || original.status !== 'generated') throw new Error('missing accepted title')
      await f.session.append([
        f.session.ev(
          SESSION_TITLE_EVENT,
          { ...original, title: 'Newer accepted title' },
          { ignorable: true },
        ),
      ])
      release?.()
    }
    expect(await pending).toEqual({ status: 'unavailable' })
    expect(settle).toHaveBeenCalledOnce()
    const failedSettlement = settle.mock.calls[0]?.[0]
    if (!failedSettlement) throw new Error('missing original reservation')
    const costs = (await f.session.scan({ type: 'cost/ledger', toSeq: f.session.lastSeq })).filter(
      (row) => (row.data as { purpose?: string }).purpose === 'title',
    )
    expect(costs).toHaveLength(2)
    expect(records.size).toBe(0)
    settle.mockRestore()
    await f.host.close()
    healthy = true
    const reopened = await fixture({ root: f.root, ledger, treeBudgetCredits: 100 })
    await vi.waitFor(() => expect(records.size).toBe(2))
    expect([...records.keys()].sort()).toEqual(
      costs.map((row) => (row.data as { effectId: string }).effectId).sort(),
    )
    expect([...records.values()].map((row) => row.turn).sort()).toEqual([1, 2])
    const reopenedStorage = reopened.session.d.log.storage
    if (!hasChildControl(reopenedStorage) || !reopenedStorage.peekReservation)
      throw new Error('missing durable reservation lookup')
    expect(await reopenedStorage.peekReservation(failedSettlement.permitId)).toMatchObject({
      status: 'settled',
    })
    expect(reopened.calls).toHaveLength(0)
    const stored = durableRows()
    expect(stored).toHaveLength(2)
    await reopened.host.close()
    const twice = await fixture({ root: f.root, ledger, treeBudgetCredits: 100 })
    await vi.waitFor(() => expect(successfulWrites).toBe(4))
    expect(durableRows()).toEqual(stored)
    await twice.host.close()
    expect(records.size).toBe(2)
    expect(twice.calls).toHaveLength(0)
  },
  30_000,
)
