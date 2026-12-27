import {
  type JsonValue,
  rpcError,
  type UiActionParams,
  type UiActionReceipt,
  type UiReadResult,
  type UiSurface,
  type UiSurfaceRecord,
} from '@agnes/protocol'
import { numberedSurfaceInput } from '@agnes/protocol/intelligent-ui'
import { describe, expect, it, vi } from 'vitest'
import { SurfaceInbox, type SurfaceInboxHost } from '../src/surface-inbox.js'
import { pendingSurface } from '../src/surface-prompt.js'

// Consumer fixtures use the protocol contract; producer wiring is covered in Host tests.
function formSurface(id: string, field: string, schema: JsonValue): UiSurface {
  return {
    id,
    revision: 1,
    title: 'Question',
    placement: { inline: true, workbench: true },
    components: [
      {
        id: 'answers',
        kind: 'form',
        dataKey: 'draft',
        actionIds: ['submit'],
        schema: {
          type: 'object',
          additionalProperties: false,
          required: [field],
          properties: { [field]: schema },
        },
      },
    ],
    data: { draft: {} },
    actions: [
      {
        id: 'submit',
        label: 'Submit',
        tool: 'ui_submit',
        argsTemplate: { surfaceId: { literal: id }, answers: { from: 'input', key: 'answers' } },
        paramsSchema: true,
      },
    ],
  }
}

function actionReceipt(
  sessionId: string,
  command: Omit<UiActionParams, 'sessionId'>,
  details: Partial<UiActionReceipt> = {},
): UiActionReceipt {
  const { surfaceId, revision, actionId, commandId } = command
  return {
    sessionId,
    surfaceId,
    revision,
    actionId,
    commandId,
    status: 'received',
    seq: 2,
    duplicate: false,
    ...details,
  }
}

function inboxFixture() {
  const record: UiSurfaceRecord = {
    surface: formSurface('q', 'explain', { type: 'string', minLength: 1 }),
    status: 'open',
    owner: 'agnes/intelligent-ui',
    lane: 'main',
    taskId: 'task',
    createdSeq: 1,
    updatedSeq: 1,
  }
  const page: UiReadResult = {
    sessionId: 'session',
    lastSeq: 1,
    surfaces: [record],
    actions: [],
  }
  const session = {
    id: 'session',
    generation: 1,
    closed: false,
    uiRead: vi.fn(async (_input?: { cursor?: string }) => page),
    uiAction: vi.fn(async (command: Omit<UiActionParams, 'sessionId'>) =>
      actionReceipt(page.sessionId, command, { seq: page.lastSeq }),
    ),
  }
  const host = {
    session: () => session,
    stopped: () => false,
    closed: vi.fn(() => false),
    locale: () => 'en',
    statusBar: { setNotice: vi.fn() },
    appendLocal: vi.fn(),
    localCommandView: () => ({ render: () => [] }),
    repaint: vi.fn(),
    showError: vi.fn(),
  }
  return { inbox: new SurfaceInbox(host as unknown as SurfaceInboxHost), host, page, record, session }
}

describe('surface prompt', () => {
  it('submits numbered single/multiple choice and free text as ordinary form input', () => {
    const single = formSurface('question', 'pick', { type: 'string', enum: ['A', 'B'] })
    expect(numberedSurfaceInput(single, '2')).toEqual({
      actionId: 'submit',
      input: { answers: { pick: 'B' } },
      selection: {},
    })
    const multi = formSurface('multi', 'pick', {
      type: 'array',
      minItems: 1,
      uniqueItems: true,
      items: { type: 'string', enum: ['A', 'B'] },
    })
    expect(numberedSurfaceInput(multi, '1, 2').input).toEqual({ answers: { pick: ['A', 'B'] } })
    const free = formSurface('text', 'explain', { type: 'string', minLength: 1 })
    expect(numberedSurfaceInput(free, 'hello').input).toEqual({ answers: { explain: 'hello' } })
    expect(() => numberedSurfaceInput(single, '3')).toThrow('Choose the listed')
    expect(() => numberedSurfaceInput(multi, '1,1')).toThrow('Choose the listed')
  })
  it('recovers open forms and locks an admitted action after refresh', () => {
    const record = {
      surface: formSurface('q', 'pick', { type: 'string', minLength: 1 }),
      status: 'open' as const,
      owner: 'agnes/intelligent-ui',
      lane: 'main',
      taskId: 'task',
      createdSeq: 1,
      updatedSeq: 1,
    }
    const page = { sessionId: 'session', lastSeq: 1, surfaces: [record], actions: [] }
    expect(pendingSurface(page)).toEqual(record)
    expect(
      pendingSurface({
        ...page,
        actions: [
          {
            sessionId: 'session',
            surfaceId: 'q',
            revision: 1,
            actionId: 'submit',
            commandId: 'one',
            status: 'received',
            seq: 2,
            duplicate: false,
          },
        ],
      }),
    ).toBeUndefined()
    expect(pendingSurface({ ...page, surfaces: [{ ...record, status: 'closed' }] })).toBeUndefined()
  })

  it('builds the next answer from new text after the daemon refuses one, and retries only an unsure send', async () => {
    const record = {
      surface: formSurface('q', 'explain', { type: 'string', minLength: 1 }),
      status: 'open' as const,
      owner: 'agnes/intelligent-ui',
      lane: 'main',
      taskId: 'task',
      createdSeq: 1,
      updatedSeq: 1,
    }
    let seq = 1
    const sent: { commandId: string; input: unknown }[] = []
    const failures: unknown[] = [
      Object.assign(new Error('refused'), { data: { code: 'UI_RATE_LIMIT' } }),
      Object.assign(new Error('lost'), { data: { code: 'OUTCOME_UNKNOWN' } }),
    ]
    const session = {
      id: 'session',
      uiRead: async () => ({ sessionId: 'session', lastSeq: seq, surfaces: [record], actions: [] }),
      uiAction: async (command: Omit<UiActionParams, 'sessionId'>) => {
        sent.push(command)
        const failure = failures.shift()
        if (failure) throw failure
        return actionReceipt('session', command, { seq: ++seq })
      },
    }
    const host = {
      session: () => session,
      stopped: () => false,
      closed: () => false,
      locale: () => 'en',
      statusBar: { setNotice: () => {} },
      appendLocal: () => {},
      localCommandView: () => ({ render: () => [] }),
      repaint: () => {},
      showError: () => {},
    } as unknown as SurfaceInboxHost
    const inbox = new SurfaceInbox(host)
    await inbox.sync()
    await expect(inbox.answer('first')).rejects.toThrow('refused')
    await expect(inbox.answer('second')).rejects.toThrow('lost')
    await inbox.answer('third')
    await inbox.answer('second')
    expect(sent.map((c) => c.input)).toEqual([
      { answers: { explain: 'first' } },
      { answers: { explain: 'second' } },
      { answers: { explain: 'second' } },
    ])
    expect(sent[2]?.commandId).toBe(sent[1]?.commandId)
    expect(sent[1]?.commandId).not.toBe(sent[0]?.commandId)
  })

  it('retires the prompt on a read denial and checks access again on the next read', async () => {
    const { inbox, session } = inboxFixture()
    await inbox.sync()
    expect(inbox.pending).toBe(true)
    session.uiRead.mockRejectedValueOnce(rpcError('CAPABILITY_DENIED'))
    await inbox.sync()
    expect(inbox.pending).toBe(false)
    await inbox.answer('denied')
    expect(session.uiAction).not.toHaveBeenCalled()
    await inbox.sync()
    expect(inbox.pending).toBe(true)
  })

  it.each([
    'same',
    'different',
    'revised',
    'closed',
    'admitted',
    'stale receipt',
    'invalid receipt',
    'successful receipt',
    'execution outcome unknown',
    'different command',
    'different action',
    'different revision',
    'different session',
    'different surface',
    'unrelated execution',
    'predates request',
    'stale snapshot',
    'method missing',
    'new generation',
    'resync',
    'reselected',
  ] as const)('reconciles an uncertain answer after denial and a %s recovery', async (recovery) => {
    const { inbox, page, record, session } = inboxFixture()
    await inbox.sync({ sessionId: session.id, generation: 1, upto: 1 })
    session.uiAction.mockRejectedValueOnce(rpcError('OUTCOME_UNKNOWN'))
    await expect(inbox.answer('original text')).rejects.toMatchObject({ message: 'OUTCOME_UNKNOWN' })
    const original = session.uiAction.mock.lastCall?.[0]
    if (!original) throw new Error('Missing original UI action')
    session.uiRead.mockRejectedValueOnce(rpcError('CAPABILITY_DENIED'))
    await inbox.sync()
    expect(inbox.pending).toBe(false)
    await inbox.answer('original text')
    expect(session.uiAction).toHaveBeenCalledTimes(1)

    if (recovery === 'different' || recovery === 'revised' || recovery === 'closed') {
      session.uiRead.mockResolvedValue({
        ...page,
        lastSeq: 2,
        surfaces: [
          {
            ...record,
            updatedSeq: 2,
            status: recovery === 'closed' ? 'closed' : 'open',
            surface: {
              ...record.surface,
              id: recovery === 'different' ? 'other' : 'q',
              revision: recovery === 'revised' ? 2 : 1,
            },
          },
        ],
      })
    } else if (recovery === 'method missing') {
      session.uiRead.mockRejectedValueOnce(rpcError('METHOD_NOT_FOUND'))
      await inbox.sync()
      expect(inbox.pending).toBe(false)
    } else if (recovery === 'new generation') {
      session.generation++
    } else if (recovery === 'resync') {
      inbox.invalidate()
      expect(inbox.pending).toBe(false)
    } else if (recovery === 'reselected') {
      inbox.reset()
    } else if (recovery !== 'same') {
      const receipt = actionReceipt(page.sessionId, original)
      if (recovery === 'admitted' || recovery === 'unrelated execution') {
        Object.assign(receipt, { status: 'executing', invocationId: 'invocation' })
        if (recovery === 'unrelated execution') receipt.commandId = 'another-command'
      } else if (recovery === 'successful receipt') {
        Object.assign(receipt, { status: 'succeeded', invocationId: 'invocation', resultSeq: 2, seq: 3 })
      } else if (recovery === 'execution outcome unknown') {
        Object.assign(receipt, {
          status: 'failed',
          invocationId: 'invocation',
          failure: {
            code: 'UNCERTAIN',
            message: 'Execution outcome unknown',
            outcomeUnknown: true,
            retryable: false,
          },
        })
      } else {
        Object.assign(receipt, {
          status: 'rejected',
          refusal:
            recovery === 'invalid receipt'
              ? { reason: 'invalid', code: 'UI_INVALID', message: 'Invalid UI action' }
              : {
                  reason: 'stale',
                  code: 'UI_STALE',
                  message: 'data changed, please re-confirm',
                  currentRevision: 1,
                },
        })
        if (recovery === 'different command') receipt.commandId = 'another-command'
        if (recovery === 'different action') receipt.actionId = 'another-action'
        if (recovery === 'different revision') receipt.revision++
        if (recovery === 'different session') receipt.sessionId = 'another-session'
        if (recovery === 'different surface') receipt.surfaceId = 'another-surface'
        if (recovery === 'predates request') receipt.seq = 1
      }
      const recovered = {
        ...page,
        lastSeq: receipt.seq,
        surfaces: recovery === 'successful receipt' ? [] : [record],
        actions: [receipt],
      }
      session.uiRead.mockResolvedValue(recovered)
      if (recovery === 'stale receipt') {
        session.uiRead
          .mockResolvedValueOnce({ ...recovered, surfaces: [], nextCursor: 'second page' })
          .mockResolvedValueOnce({ ...recovered, actions: [] })
      }
      if (recovery === 'stale snapshot') session.uiRead.mockResolvedValueOnce(page)
    }
    await inbox.sync({
      sessionId: session.id,
      generation: session.generation,
      upto: recovery === 'stale snapshot' ? 3 : 1,
    })
    if (recovery === 'stale snapshot' || recovery === 'unrelated execution') {
      expect(inbox.pending).toBe(false)
      expect(inbox.blocks('original text')).toBe(true)
      await inbox.answer('original text')
      expect(session.uiAction).toHaveBeenCalledTimes(1)
      session.uiRead.mockResolvedValue({ ...page, lastSeq: 3 })
      await inbox.sync()
    }
    const closed = ['closed', 'admitted', 'successful receipt'].includes(recovery)
    expect(inbox.pending).toBe(!closed)
    await inbox.answer('new text')
    if (
      recovery === 'same' ||
      recovery.startsWith('different ') ||
      ['stale snapshot', 'unrelated execution', 'predates request'].includes(recovery)
    ) {
      expect(session.uiAction).toHaveBeenCalledTimes(1)
      await inbox.answer('original text')
      expect(session.uiAction.mock.lastCall?.[0]).toEqual(original)
    } else if (closed || recovery === 'execution outcome unknown') {
      if (recovery === 'execution outcome unknown') {
        expect(inbox.blocks('new text')).toBe(true)
        // The first page is bounded. Losing sight of the receipt cannot re-enable a retry.
        session.uiRead.mockResolvedValue({ ...page, lastSeq: 3 })
        await inbox.sync()
        expect(inbox.blocks('original text')).toBe(true)
      }
      await inbox.answer('original text')
      expect(session.uiAction).toHaveBeenCalledTimes(1)
    } else {
      expect(session.uiAction).toHaveBeenCalledTimes(2)
      expect(session.uiAction.mock.lastCall?.[0]).toMatchObject({
        surfaceId: recovery === 'different' ? 'other' : 'q',
        revision: recovery === 'revised' ? 2 : 1,
        input: { answers: { explain: 'new text' } },
      })
      expect(session.uiAction.mock.lastCall?.[0].commandId).not.toBe(original.commandId)
    }
  })

  it.each([
    ['received', 'replacement'],
    ['unknown', 'replacement'],
    ['received', 'same'],
    ['unknown', 'same'],
    ['received', 'rejected'],
    ['unknown', 'rejected'],
  ] as const)(
    'settles a late %s action after denial and recovery of the %s form',
    async (result, recovery) => {
      const { inbox, host, page, record, session } = inboxFixture()
      await inbox.sync()
      let finish!: () => void
      session.uiAction.mockImplementationOnce(
        (command) =>
          new Promise((resolve, reject) => {
            finish = () => {
              if (result === 'received') resolve(actionReceipt(page.sessionId, command, { seq: 50 }))
              else reject(rpcError('OUTCOME_UNKNOWN'))
            }
          }),
      )
      const sending = inbox.answer('original')
      const original = session.uiAction.mock.lastCall?.[0]
      if (!original) throw new Error('Missing original UI action')
      session.uiRead.mockRejectedValueOnce(rpcError('CAPABILITY_DENIED'))
      await inbox.sync()
      expect(inbox.pending).toBe(false)
      if (recovery === 'replacement') {
        session.uiRead.mockResolvedValue({
          ...page,
          lastSeq: 2,
          surfaces: [{ ...record, surface: { ...record.surface, id: 'replacement' }, updatedSeq: 2 }],
        })
      } else if (recovery === 'rejected') {
        session.uiRead.mockResolvedValue({
          ...page,
          lastSeq: 2,
          actions: [
            actionReceipt(page.sessionId, original, {
              status: 'rejected',
              refusal: { reason: 'stale', code: 'UI_STALE', message: 'data changed, please re-confirm' },
            }),
          ],
        })
      }
      await inbox.sync()
      expect(inbox.pending).toBe(true)
      await inbox.answer('replacement answer')
      if (recovery !== 'same') {
        expect(session.uiAction.mock.lastCall?.[0]).toMatchObject({
          surfaceId: recovery === 'replacement' ? 'replacement' : 'q',
          input: { answers: { explain: 'replacement answer' } },
        })
        expect(session.uiAction.mock.lastCall?.[0].commandId).not.toBe(original.commandId)
        host.statusBar.setNotice.mockClear()
        finish()
        await sending
        expect(host.statusBar.setNotice).not.toHaveBeenCalled()
        expect(inbox.pending).toBe(true)
        return
      }

      await inbox.answer('original')
      expect(session.uiAction).toHaveBeenCalledTimes(1)
      if (result === 'received') session.uiRead.mockResolvedValue({ ...page, lastSeq: 50, surfaces: [] })
      finish()
      if (result === 'received') {
        await sending
        expect(inbox.pending).toBe(false)
        expect(host.statusBar.setNotice).toHaveBeenLastCalledWith(
          expect.stringContaining('Answer sent'),
          'success',
        )
        await inbox.answer('original')
        expect(session.uiAction).toHaveBeenCalledTimes(1)
      } else {
        await expect(sending).rejects.toMatchObject({ message: 'OUTCOME_UNKNOWN' })
        expect(inbox.pending).toBe(true)
        await inbox.answer('original')
        expect(session.uiAction.mock.lastCall?.[0]).toEqual(original)
      }
    },
  )

  it('keeps a confirmed unknown execution locked through permission recovery and a bounded read', async () => {
    const { inbox, host, page, session } = inboxFixture()
    await inbox.sync()
    let finish!: (value: UiReadResult) => void
    session.uiRead.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve
      }),
    )
    session.uiAction.mockImplementationOnce(async (command) => {
      page.lastSeq = 2
      return actionReceipt(session.id, command, {
        status: 'failed',
        invocationId: 'invocation',
        failure: {
          code: 'UNCERTAIN',
          message: 'Execution outcome unknown',
          outcomeUnknown: true,
          retryable: false,
        },
      })
    })
    const answer = inbox.answer('original')
    await Promise.resolve()
    expect(inbox.blocks('different answer')).toBe(true)
    finish(page)
    await answer
    expect(host.statusBar.setNotice).toHaveBeenLastCalledWith(
      expect.stringContaining('execution outcome is unknown'),
      'error',
    )
    session.uiRead.mockRejectedValueOnce(rpcError('CAPABILITY_DENIED'))
    await inbox.sync()
    expect(inbox.pending).toBe(false)
    expect(inbox.blocks('original')).toBe(true)
    expect(inbox.blocks('ordinary message')).toBe(false)
    await inbox.sync()
    expect(inbox.blocks('original')).toBe(true)
    expect(inbox.blocks('different answer')).toBe(true)
    await inbox.answer('original')
    expect(session.uiAction).toHaveBeenCalledTimes(1)
  })

  it.each(['reselected', 'new generation', 'resync'] as const)(
    'reads the current snapshot while an obsolete read is still pending after %s',
    async (reason) => {
      const { inbox, host, page, session } = inboxFixture()
      let finish!: (page: UiReadResult) => void
      session.uiRead.mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve
        }),
      )
      const obsolete = inbox.sync({ sessionId: session.id, generation: 1, upto: 1 })
      if (reason === 'reselected') inbox.reset()
      if (reason === 'new generation') session.generation++
      if (reason === 'resync') inbox.invalidate()
      await inbox.sync({ sessionId: session.id, generation: session.generation, upto: 1 })
      expect(inbox.pending).toBe(true)
      finish({ ...page, nextCursor: 'obsolete' })
      await obsolete
      expect(session.uiRead.mock.calls).toEqual([[], []])
      expect(host.appendLocal).toHaveBeenCalledTimes(1)
      expect(inbox.pending).toBe(true)
    },
  )

  it('coalesces overlapping requests into a new read after the current one settles', async () => {
    const { inbox, host, page, session } = inboxFixture()
    let finish!: (page: UiReadResult) => void
    session.uiRead.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve
      }),
    )
    const reading = inbox.sync()
    await Promise.all([inbox.sync(), inbox.sync()])
    expect(session.uiRead).toHaveBeenCalledTimes(1)
    finish({ ...page, surfaces: [] })
    await reading
    await vi.waitFor(() => expect(host.appendLocal).toHaveBeenCalledTimes(1), { interval: 5 })
    expect(inbox.pending).toBe(true)
    expect(session.uiRead).toHaveBeenCalledTimes(2)
  })

  it('waits for a read that reaches the projected cut after a stale result', async () => {
    const { inbox, host, page, session } = inboxFixture()
    session.uiRead.mockResolvedValueOnce(page).mockResolvedValueOnce({ ...page, lastSeq: 2, surfaces: [] })
    await inbox.sync({ sessionId: page.sessionId, generation: 1, upto: 2 })
    expect(session.uiRead).toHaveBeenCalledTimes(2)
    expect(host.appendLocal).not.toHaveBeenCalled()
    expect(inbox.pending).toBe(false)
  })

  it('starts over with a fresh read if a form cursor expires before the next page', async () => {
    const { inbox, host, page, session } = inboxFixture()
    session.uiRead
      .mockResolvedValueOnce({ ...page, nextCursor: 'expired' })
      .mockRejectedValueOnce(rpcError('INVALID_PARAMS', { reason: 'UI cursor expired or filter changed' }))
      .mockResolvedValueOnce({ ...page, lastSeq: 2, surfaces: [] })
    await inbox.sync()
    expect(session.uiRead.mock.calls).toEqual([[], [{ cursor: 'expired' }], []])
    expect(host.appendLocal).not.toHaveBeenCalled()
    expect(host.showError).not.toHaveBeenCalled()
  })

  it.each(['closed', 'session closed', 'reselected'] as const)(
    'ignores a receipt from a %s inbox',
    async (state) => {
      const { inbox, host, page, session } = inboxFixture()
      await inbox.sync()
      let finish!: (receipt: UiActionReceipt) => void
      session.uiAction.mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve
        }),
      )
      const sending = inbox.answer('first')
      const original = session.uiAction.mock.lastCall?.[0]
      if (!original) throw new Error('Missing original UI action')
      if (state === 'closed') {
        host.closed.mockReturnValue(true)
        void inbox.answer('after close')
      } else if (state === 'session closed') {
        session.closed = true
        void inbox.answer('after close')
      } else {
        inbox.reset()
        await inbox.sync()
      }
      host.statusBar.setNotice.mockClear()
      finish(actionReceipt(page.sessionId, original))
      await sending
      expect(host.statusBar.setNotice).not.toHaveBeenCalled()
      expect(session.uiAction).toHaveBeenCalledTimes(1)
      expect(inbox.pending).toBe(state === 'reselected')
    },
  )
})
