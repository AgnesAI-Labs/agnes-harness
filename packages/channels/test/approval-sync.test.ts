import type { Client, PermissionOutcome, PermissionRequest } from '@agnes/sdk'
import { describe, expect, it, vi } from 'vitest'
import type { CardActionEvent, MessageEvent } from '../src/adapter.js'
import { Approval } from '../src/runner/approval.js'
import type { RunnerConfig } from '../src/runner/config.js'
import { createRunner } from '../src/runner/runner.js'
import { createFakeClient, FakeChannel } from '../testkit/index.js'

const log = { info() {}, warn() {}, error() {} }

const config: RunnerConfig = {
  channel: 'fake',
  connect: { kind: 'unix', path: '/tmp/agnes.sock' },
  tenant: 'tenant',
  agent: 'agent',
  credentialsFile: '/dev/null',
  allowFrom: [],
  requireMention: true,
  ackReaction: 'off',
  workspace: '/workspace',
  outbound: { costLine: true },
  directory: { sync: false },
  healthz: { enabled: false, port: 9877 },
}

function approvalAction(
  value: string,
  userId = 'approver',
  chatId = 'chat',
  cardBizId = 'm1',
): CardActionEvent {
  return {
    kind: 'cardAction',
    eventId: `action-${userId}-${value}`,
    accountId: 'account',
    at: '2026-09-12T00:00:00.000Z',
    cardBizId,
    value,
    chat: { id: chatId, type: 'group' },
    sender: { userId, displayName: userId, raw: {} },
  }
}

function message(userId = 'requester'): MessageEvent {
  return {
    kind: 'message',
    eventId: `event-${userId}`,
    messageId: `message-${userId}`,
    accountId: 'account',
    at: '2026-09-12T00:00:00.000Z',
    text: '@bot run it',
    attachments: [],
    chat: { id: 'chat', type: 'group' },
    sender: { userId, displayName: userId, raw: { staffId: userId } },
    mentions: { bot: true, replyToBot: false, quoteBot: false },
  }
}

function request(deadlineMs = Date.now() + 10_000): PermissionRequest {
  return {
    sessionId: 'session',
    toolCall: { name: 'shell', args: { command: 'echo safe' } },
    options: [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
    ],
    deadlineMs,
  }
}

async function pendingApproval(allowFrom: string[] = []) {
  const client = createFakeClient()
  const adapter = new FakeChannel()
  const session = await client.session.attach('session')
  const approval = new Approval({ adapter, client, cfg: { allowFrom }, log })
  const dispose = approval.watch('session', session, { chatId: 'chat' }, () => 'requester')
  const controller = new AbortController()
  if (!session.permissionHandler) throw new Error('permission handler was not installed')
  const outcome = session.permissionHandler(request(), { signal: controller.signal })
  await vi.waitFor(() => expect(adapter.sent).toHaveLength(1))
  return { adapter, approval, controller, dispose, outcome }
}

describe('synchronous channel approval', () => {
  it('renders the ACP choices and resolves an offered approval', async () => {
    const state = await pendingApproval()
    expect(state.adapter.sent[0]?.msg.blocks).toEqual([
      expect.objectContaining({
        kind: 'approval',
        requestSeq: 1,
        options: ['allow_once', 'reject_once'],
      }),
    ])

    await expect(state.approval.handleAction(approvalAction('appr:#1:allow_once'))).resolves.toBe(true)
    await expect(state.outcome).resolves.toMatchObject({
      verdict: 'allowed-once',
      sourceCredential: { kind: 'channel', userId: 'approver' },
    })
    expect(state.adapter.updates[0]?.msg.blocks).toEqual([
      { kind: 'text', markdown: '已提交批准 by approver' },
    ])
    state.dispose()
  })

  it('rejects unauthorized approvers, unoffered verdicts, and copied actions', async () => {
    const cases = [
      { allowFrom: ['reviewer'], event: approvalAction('appr:#1:allow_once', 'outsider') },
      { allowFrom: [] as string[], event: approvalAction('appr:#1:allow_always') },
      { allowFrom: [] as string[], event: approvalAction('appr:#1:allow_once', 'approver', 'other') },
      {
        allowFrom: [] as string[],
        event: approvalAction('appr:#1:allow_once', 'approver', 'chat', 'old-card'),
      },
    ]

    for (const testCase of cases) {
      const state = await pendingApproval(testCase.allowFrom)
      await expect(state.approval.handleAction(testCase.event)).resolves.toBe(true)
      expect(state.adapter.updates).toHaveLength(0)
      expect(state.adapter.sent.at(-1)?.msg.ephemeral).toBe(true)
      state.dispose()
      await expect(state.outcome).resolves.toEqual({ unanswered: 'detached' })
    }
  })

  it('allows an authenticated owner to review their own agent', async () => {
    const state = await pendingApproval()
    try {
      await state.approval.handleAction(approvalAction('appr:#1:allow_once', 'requester'))
      await expect(state.outcome).resolves.toMatchObject({
        verdict: 'allowed-once',
        sourceCredential: { kind: 'channel', userId: 'requester' },
      })
    } finally {
      state.dispose()
    }
  })

  it('delivers the full plan before offering buttons and detaches if a tail chunk fails', async () => {
    for (const failTail of [false, true]) {
      const client = createFakeClient()
      const adapter = new FakeChannel()
      const session = await client.session.attach('session')
      const approval = new Approval({ adapter, client, cfg: { allowFrom: [] }, log })
      const dispose = approval.watch('session', session, { chatId: 'chat' }, () => 'requester')
      const plan = 'review line\n'.repeat(2000) + '<script>EXACT-TAIL</script>'
      const realSend = adapter.send.bind(adapter)
      adapter.send = async (chat, msg) => {
        if (
          failTail &&
          msg.blocks.some((block) => block.kind === 'text' && block.markdown.includes('EXACT-TAIL'))
        )
          throw new Error('tail unavailable')
        return realSend(chat, msg)
      }
      try {
        const result = session.permissionHandler!(
          { ...request(), toolCall: { name: 'exit_plan_mode', rawInput: { plan } } },
          { signal: new AbortController().signal },
        )
        if (failTail) {
          await expect(result).resolves.toEqual({ unanswered: 'transport' })
          expect(adapter.sent.some((row) => row.msg.blocks.some((block) => block.kind === 'approval'))).toBe(
            false,
          )
        } else {
          await vi.waitFor(() => expect(adapter.sent.at(-1)?.msg.blocks[0]?.kind).toBe('approval'))
          expect(
            adapter.sent
              .flatMap((row) => row.msg.blocks)
              .flatMap((block) => (block.kind === 'text' ? [block.markdown] : []))
              .join(''),
          ).toBe(plan.replace(/</g, '&lt;').replace(/>/g, '&gt;'))
          dispose()
          await expect(result).resolves.toEqual({ unanswered: 'detached' })
        }
      } finally {
        dispose()
      }
    }
  })

  it('keeps deadline and detach separate from human rejection', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000)
    try {
      const client = createFakeClient()
      const adapter = new FakeChannel()
      const session = await client.session.attach('session')
      const approval = new Approval({ adapter, client, cfg: { allowFrom: [] }, log })
      approval.watch('session', session, { chatId: 'chat' }, () => 'requester')
      if (!session.permissionHandler) throw new Error('permission handler was not installed')

      const timed = session.permissionHandler(request(1_010), { signal: new AbortController().signal })
      await vi.advanceTimersByTimeAsync(10)
      await expect(timed).resolves.toEqual({ unanswered: 'deadline' })
      expect(adapter.updates.at(-1)?.msg.blocks).toEqual([{ kind: 'text', markdown: '审批已超时' }])

      const controller = new AbortController()
      const aborted = session.permissionHandler(request(11_000), { signal: controller.signal })
      await Promise.resolve()
      controller.abort('stopped')
      await expect(aborted).resolves.toEqual({ unanswered: 'stopped' })
      expect(adapter.updates.at(-1)?.msg.blocks).toEqual([
        { kind: 'text', markdown: '任务已停止，审批已撤销' },
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not lose a click racing the card send acknowledgement', async () => {
    const client = createFakeClient()
    const adapter = new FakeChannel()
    const originalSend = adapter.send.bind(adapter)
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    adapter.send = vi.fn(async (target, content) => {
      if (content.ephemeral === true) return originalSend(target, content)
      await gate
      return originalSend(target, content)
    })
    const session = await client.session.attach('session')
    const approval = new Approval({ adapter, client, cfg: { allowFrom: [] }, log })
    approval.watch('session', session, { chatId: 'chat' }, () => 'requester')
    if (!session.permissionHandler) throw new Error('permission handler was not installed')

    const outcome = session.permissionHandler(request(), { signal: new AbortController().signal })
    const clicked = approval.handleAction(approvalAction('appr:#1:allow_once'))
    let outcomeSettled = false
    let clickSettled = false
    void outcome.then(
      () => {
        outcomeSettled = true
      },
      () => {
        outcomeSettled = true
      },
    )
    void clicked.then(
      () => {
        clickSettled = true
      },
      () => {
        clickSettled = true
      },
    )
    await Promise.resolve()
    await Promise.resolve()
    expect({ clickSettled, outcomeSettled }).toEqual({ clickSettled: false, outcomeSettled: false })
    release()
    await expect(clicked).resolves.toBe(true)
    await expect(outcome).resolves.toMatchObject({
      verdict: 'allowed-once',
      sourceCredential: { kind: 'channel', userId: 'approver' },
    })
    expect(adapter.updates).toHaveLength(1)
  })

  it('cannot approve when the card send fails', async () => {
    const client = createFakeClient()
    const adapter = new FakeChannel()
    let rejectSend!: (error: Error) => void
    adapter.send = vi.fn(
      () =>
        new Promise<never>((_, reject) => {
          rejectSend = reject
        }),
    )
    const session = await client.session.attach('session')
    const approval = new Approval({ adapter, client, cfg: { allowFrom: [] }, log })
    approval.watch('session', session, { chatId: 'chat' }, () => 'requester')
    if (!session.permissionHandler) throw new Error('permission handler was not installed')

    const outcome = session.permissionHandler(request(), { signal: new AbortController().signal })
    const clicked = approval.handleAction(approvalAction('appr:#1:allow_once'))
    await Promise.resolve()
    rejectSend(new Error('send failed'))
    await expect(clicked).resolves.toBe(true)
    await expect(outcome).resolves.toEqual({ unanswered: 'transport' })
    expect(adapter.updates).toHaveLength(0)
  })

  it('cannot approve when abort wins before the card send settles', async () => {
    const client = createFakeClient()
    const adapter = new FakeChannel()
    const originalSend = adapter.send.bind(adapter)
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    adapter.send = vi.fn(async (target, content) => {
      await gate
      return originalSend(target, content)
    })
    const session = await client.session.attach('session')
    const approval = new Approval({ adapter, client, cfg: { allowFrom: [] }, log })
    approval.watch('session', session, { chatId: 'chat' }, () => 'requester')
    if (!session.permissionHandler) throw new Error('permission handler was not installed')
    const controller = new AbortController()

    const outcome = session.permissionHandler(request(), { signal: controller.signal })
    const clicked = approval.handleAction(approvalAction('appr:#1:allow_once'))
    controller.abort()
    await expect(outcome).resolves.toEqual({ unanswered: 'detached' })
    release()
    await expect(clicked).resolves.toBe(true)
    expect(adapter.updates).toHaveLength(1)
    expect(adapter.updates[0]?.msg.blocks).toEqual([{ kind: 'text', markdown: '审批提示已撤销，尚未回答' }])
  })

  it('cannot approve when the absolute deadline wins before the card send settles', async () => {
    const client = createFakeClient()
    const adapter = new FakeChannel()
    const originalSend = adapter.send.bind(adapter)
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    adapter.send = vi.fn(async (target, content) => {
      await gate
      return originalSend(target, content)
    })
    const session = await client.session.attach('session')
    const approval = new Approval({ adapter, client, cfg: { allowFrom: [] }, log })
    approval.watch('session', session, { chatId: 'chat' }, () => 'requester')
    if (!session.permissionHandler) throw new Error('permission handler was not installed')

    const outcome = session.permissionHandler(request(Date.now() - 1), {
      signal: new AbortController().signal,
    })
    const clicked = approval.handleAction(approvalAction('appr:#1:allow_once'))
    await expect(outcome).resolves.toEqual({ unanswered: 'deadline' })
    release()
    await expect(clicked).resolves.toBe(true)
    expect(adapter.updates).toHaveLength(1)
    expect(adapter.updates[0]?.msg.blocks).toEqual([{ kind: 'text', markdown: '审批已超时' }])
  })

  it('round-trips through the runner in under ten seconds and sends only channel credentials server-side', async () => {
    const client = createFakeClient({
      apis: {
        families: [
          {
            name: 'session',
            methods: ['_agnes/v1/session.attach', '_agnes/v1/participant.join'],
            guidance: '',
          },
        ],
      },
    })
    const call = vi.fn(async () => ({ seq: 1 })) as unknown as Client['call']
    const clientWithCall = Object.assign(client, { call })
    const adapter = new FakeChannel()
    const runner = createRunner({ adapter, cfg: config, secrets: {}, client: clientWithCall, log })
    const startedAt = Date.now()
    try {
      await runner.start()
      adapter.emit(message())
      await vi.waitFor(() => {
        expect(client.calls.filter((call) => call.method === 'followUp')).toHaveLength(1)
      })
      expect(call).toHaveBeenCalledWith('_agnes/v1/participant.join', {
        sessionId: 'agnes:tenant:agent:fake:group:chat',
        credential: expect.objectContaining({ kind: 'channel', userId: 'requester' }),
      })
      expect(vi.mocked(call).mock.calls[0]?.[1]).not.toHaveProperty('actor')

      const key = 'agnes:tenant:agent:fake:group:chat'
      const session = await client.session.attach(key)
      if (!session.permissionHandler) throw new Error('runner did not install a permission handler')
      const outcome: Promise<PermissionOutcome> = session.permissionHandler(request(), {
        signal: new AbortController().signal,
      })
      await vi.waitFor(() =>
        expect(
          adapter.sent.some((entry) => entry.msg.blocks.some((block) => block.kind === 'approval')),
        ).toBe(true),
      )
      adapter.emit(approvalAction('appr:#1:allow_once'))
      await expect(outcome).resolves.toMatchObject({
        verdict: 'allowed-once',
        sourceCredential: { kind: 'channel', userId: 'approver' },
      })
      expect(Date.now() - startedAt).toBeLessThan(10_000)
    } finally {
      await runner.stop()
    }
  })
})

it('admits a native action only against its delivered account, chat, message and current subject', async () => {
  const { handleInteraction } = await import('../src/runner/interactions.js')
  const { RefStore } = await import('../src/runner/ref-store.js')
  const adapter = new FakeChannel()
  const surface = {
    sessionId: 'session',
    surfaceId: 'question',
    revision: 1,
    actionId: 'submit',
    input: { answers: { pick: 'A' } },
    selection: {},
  }
  const native = Object.assign(adapter, { onSurfaceAction: () => surface })
  const refs = new RefStore(':memory:')
  const ref = { chatId: 'chat', messageId: 'm1', accountId: 'account', chatType: 'group' as const }
  refs.putProgress(
    'route',
    'session',
    'surface:question',
    'open',
    [
      {
        ref,
        contentHash: 'open',
        accountId: 'account',
        subject: { kind: 'surface', surfaceId: 'question', revision: 1, actionId: 'submit' },
      },
    ],
    true,
    false,
  )
  const surfaceSubmit = vi.fn().mockResolvedValue({ status: 'received' })
  const flush = vi.fn().mockResolvedValue(undefined)
  const call = (event: CardActionEvent) =>
    handleInteraction({
      event,
      adapter: native,
      refs,
      admission: { surface: surfaceSubmit, approval: vi.fn() },
      routes: () => [{ key: 'route', sessionId: 'session' }],
      feedback: { claim: vi.fn(), sendMessage: vi.fn() },
      allowFrom: ['approver'],
      flush,
    })
  try {
    const valid = approvalAction('native')
    for (const invalid of [
      { ...valid, accountId: 'foreign' },
      { ...valid, chat: { id: 'forwarded-chat', type: 'group' as const } },
      { ...valid, cardBizId: 'forwarded-message' },
      { ...valid, sender: { userId: 'stranger', raw: {} } },
    ])
      await call(invalid)
    expect(surfaceSubmit).not.toHaveBeenCalled()
    await call(valid)
    expect(surfaceSubmit).toHaveBeenCalledWith(
      expect.objectContaining(surface),
      expect.objectContaining({ kind: 'channel', userId: 'approver' }),
    )
    const command = surfaceSubmit.mock.calls.at(0)?.at(0)?.commandId
    await call(valid)
    expect(surfaceSubmit.mock.calls.at(-1)?.at(0)?.commandId).toBe(command)
    refs.putProgress(
      'route',
      'session',
      'surface:question',
      'closed',
      [
        {
          ref,
          contentHash: 'closed',
          accountId: 'account',
          subject: { kind: 'surface', surfaceId: 'question', revision: 1 },
        },
      ],
      true,
      true,
    )
    await call(valid)
    expect(surfaceSubmit).toHaveBeenCalledTimes(2)
  } finally {
    refs.close()
  }
})

it('correlates repeated native decisions and sends feedback only for a verified old card', async () => {
  const { handleInteraction } = await import('../src/runner/interactions.js')
  const { resolveInteractionRoutes } = await import('../src/runner/runner-utils.js')
  const { RefStore } = await import('../src/runner/ref-store.js')
  const adapter = new FakeChannel()
  const refs = new RefStore(':memory:')
  const ref = { chatId: 'chat', messageId: 'original', cardBizId: 'm1', accountId: 'account' }
  const decisionKey = 'session/decision/1'
  const approval = vi.fn().mockResolvedValue({ seq: 1 })
  const claim = vi.fn().mockResolvedValue(true)
  const sendMessage = vi.fn().mockResolvedValue(ref)
  const flush = vi.fn().mockResolvedValue(undefined)
  const route = { key: 'route', sessionId: 'session' }
  const cachedSession = await createFakeClient().session.attach(route.sessionId)
  let attached = true
  let boundSessionId = route.sessionId
  const routes = () =>
    resolveInteractionRoutes(
      [route.key],
      new Map(),
      { current: () => (attached ? cachedSession : undefined) },
      () => ({ sessionId: boundSessionId, mode: 'notify-approve' }),
      () => true,
      (sessionId) => sessionId === boundSessionId,
    )
  const call = (event: CardActionEvent) =>
    handleInteraction({
      event,
      adapter,
      refs,
      admission: { surface: vi.fn(), approval },
      routes,
      feedback: { claim, sendMessage },
      allowFrom: ['approver'],
      flush,
    })
  const store = (closed: boolean) =>
    refs.putProgress(
      'route',
      'session',
      'approval',
      'hash',
      [
        {
          ref,
          accountId: 'account',
          contentHash: 'hash',
          ...(closed ? { closedApproval: decisionKey } : { subject: { kind: 'approval', decisionKey } }),
        },
      ],
      true,
      closed,
    )
  try {
    const valid = approvalAction('appr:session/decision/1:allow_once')
    store(false)
    await call(valid)
    await call({ ...valid, eventId: 'second-click' })
    expect(approval.mock.calls.map(([input]) => input.commandId)).toEqual([
      expect.any(String),
      approval.mock.calls[0]?.[0].commandId,
    ])
    expect(sendMessage).not.toHaveBeenCalled()
    approval.mockRejectedValueOnce({ code: 'E_RELATION' })
    await call({ ...valid, eventId: 'just-expired' })
    expect(sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: 'account', chatId: 'chat' }),
      { replyTo: ref, blocks: [{ kind: 'text', markdown: '这张审批卡当前无法处理，请在 AGH 查看。' }] },
      expect.any(String),
      expect.any(Function),
    )
    sendMessage.mockClear()
    attached = false
    await call({ ...valid, eventId: 'open-card-cold' })
    expect(approval).toHaveBeenCalledTimes(3)
    expect(sendMessage).not.toHaveBeenCalled()
    store(true)
    await call({ ...valid, chat: { type: 'group', id: 'other-chat' } })
    await call({ ...valid, value: 'appr:session/other/1:allow_once' })
    await call({ ...valid, sender: { userId: 'stranger', raw: {} } })
    expect(sendMessage).not.toHaveBeenCalled()
    await call({ ...valid, eventId: 'closed-click' })
    expect(sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: 'account', chatId: 'chat' }),
      { replyTo: ref, blocks: [{ kind: 'text', markdown: '这张审批卡已失效或已处理，请在 AGH 查看。' }] },
      expect.any(String),
      expect.any(Function),
    )
    claim.mockResolvedValueOnce(false)
    await call({ ...valid, eventId: 'closed-click' })
    expect(sendMessage).toHaveBeenCalledTimes(1)
    boundSessionId = 'another-session'
    await call({ ...valid, eventId: 'old-card-after-rebind' })
    expect(sendMessage).toHaveBeenCalledTimes(1)
    expect(() => sendMessage.mock.calls[0]?.[3]()).toThrow('The channel binding changed')
    expect(approval).toHaveBeenCalledTimes(3)
  } finally {
    refs.close()
  }
})
