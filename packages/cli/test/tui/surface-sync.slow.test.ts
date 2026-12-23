import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { createLocalEndpoint } from '@agnes/daemon/local'
import { createTestHost, type TestHost } from '@agnes/host/testkit'
import { rpcError, type UiActionParams, type UiActionReceipt, type UiSurfaceRecord } from '@agnes/protocol'
import { createClient } from '@agnes/sdk'
import { expect, it, vi } from 'vitest'
import { TuiApp } from '../../src/tui/app.js'
import { FakeTerminal } from '../../src/tui/terminal.js'
import { screenOf } from './harness.js'

type HostSession = Awaited<ReturnType<TestHost['host']['createSession']>>
type EventInput = Parameters<HostSession['append']>[0][number]
const uiPrefix = 'x/agnes/intelligent-ui/'

function uiEvent(core: HostSession, name: string, data: EventInput['data']): EventInput {
  return {
    type: `${uiPrefix}${name}`,
    data,
    actor: core.d.actor,
    lane: core.lane,
    origin: 'ext:agnes/intelligent-ui',
    trust: 'untrusted',
    ignorable: true,
  }
}

async function seedHistory(core: HostSession, count: number) {
  const actor = core.d.actor
  const received = (index: number) => {
    const request: UiActionParams = {
      sessionId: core.key,
      surfaceId: 'retired',
      revision: 1,
      actionId: 'submit',
      commandId: `history-${index}`,
      input: {},
      selection: {},
    }
    const receipt: UiActionReceipt = {
      sessionId: core.key,
      surfaceId: request.surfaceId,
      revision: request.revision,
      actionId: request.actionId,
      commandId: request.commandId,
      status: 'received',
      duplicate: false,
      seq: 1,
    }
    return { request, receipt, actor, receivedAt: 0, receivedSeq: 0 }
  }
  const record: UiSurfaceRecord = {
    owner: 'agnes/intelligent-ui',
    lane: core.lane,
    taskId: 'question',
    createdSeq: 1,
    updatedSeq: 1,
    status: 'open',
    surface: {
      id: 'question',
      title: 'Synthetic TUI question',
      revision: 1,
      placement: { inline: true, workbench: true },
      data: { draft: {} },
      components: [
        {
          id: 'form',
          kind: 'form',
          dataKey: 'draft',
          actionIds: ['submit'],
          schema: {
            type: 'object',
            required: ['answer'],
            properties: { answer: { type: 'string' } },
          },
        },
      ],
      actions: [
        {
          id: 'submit',
          label: 'Submit',
          tool: 'ui_submit',
          argsTemplate: { surfaceId: { literal: 'question' }, answers: { from: 'input', key: 'answers' } },
          paramsSchema: true,
        },
      ],
    },
  }
  // Durable history is already delivered. The one interrupted action below goes through the owner API.
  const first = core.lastSeq + 1
  for (let start = 0; start < count; start += 100) {
    await core.append(
      Array.from({ length: Math.min(100, count - start) }, (_, offset) => {
        const index = start + offset
        const record = received(index)
        const receivedSeq = first + index * 3
        return [
          uiEvent(core, 'action.received', { record }),
          uiEvent(core, 'action.rejected', {
            record: {
              ...record,
              receivedSeq,
              receipt: {
                ...record.receipt,
                status: 'rejected',
                refusal: { reason: 'closed', code: 'UI_CLOSED', message: 'Closed' },
              },
            },
          }),
          uiEvent(core, 'action.delivered', {
            commandId: record.request.commandId,
            receiptSeq: receivedSeq + 1,
          }),
        ]
      }).flat(),
    )
  }
  await core.append([uiEvent(core, 'surface.opened', { record })])
}

it.each([
  [100, 'en'],
  [1_000, 'zh-CN'],
] as const)(
  'reads the live form and repairs an interrupted receipt with %i past actions',
  async (count, locale) => {
    const dir = mkdtempSync(join(tmpdir(), 'agnes-tui-surface-sync-'))
    const { host } = await createTestHost({
      dataDir: dir,
      packageDirs: { '@agnes/base': fileURLToPath(new URL('../../../base', import.meta.url)) },
      disableSessionTitle: true,
    })
    const opened = vi.spyOn(host, 'createSession')
    const endpoint = createLocalEndpoint(host, { pollMs: 5 })
    const client = createClient({ transport: { kind: 'inproc', endpoint } })
    let app: TuiApp | undefined
    try {
      await client.workspace.add(dir)
      const session = await client.session.new({ cwd: dir })
      const core: HostSession | undefined = await opened.mock.results[0]?.value
      if (!core) throw new Error('Test Host did not open the session')
      await seedHistory(core, count)
      const deliveryStart = core.lastSeq + 1
      const deliveredCount = async () => {
        const rows = await core.scan({
          type: `${uiPrefix}action.delivered`,
          fromSeq: deliveryStart,
          toSeq: core.lastSeq,
        })
        return rows.filter((row) => (row.data as { commandId?: string }).commandId === 'interrupted').length
      }
      const appendExtensionEvent = core.appendExtensionEvent.bind(core)
      const interrupted = vi.spyOn(core, 'appendExtensionEvent').mockImplementation((...args) => {
        if (args[0] === `${uiPrefix}action.delivered`)
          return Promise.reject(new Error('Interrupted before recording UI delivery'))
        return appendExtensionEvent(...args)
      })
      try {
        await expect(
          session.uiAction({
            surfaceId: 'retired',
            revision: 1,
            actionId: 'submit',
            commandId: 'interrupted',
            input: {},
            selection: {},
          }),
        ).rejects.toThrow()
      } finally {
        interrupted.mockRestore()
      }
      expect(await deliveredCount()).toBe(0)
      expect(
        await core.scan({ type: `${uiPrefix}action.rejected`, fromSeq: deliveryStart, toSeq: core.lastSeq }),
      ).toHaveLength(1)

      const read = session.uiRead.bind(session)
      const reads = vi.spyOn(session, 'uiRead')
      const term = new FakeTerminal({ columns: 130, rows: 24 })
      let projected = 0
      app = new TuiApp({
        session,
        term,
        locale,
        onTimeline: (value) => {
          projected = value.upto
        },
      })
      const started = performance.now()
      await app.start()
      await vi.waitFor(
        async () => expect((await screenOf(term, 130, 24)).join('\n')).toContain('Synthetic TUI question'),
        { interval: 5 },
      )
      const firstFormMs = performance.now() - started
      await vi.waitFor(async () => expect(await deliveredCount()).toBe(1), { interval: 5 })
      await vi.waitFor(() => expect(projected).toBe(core.lastSeq), { interval: 5 })
      for (let i = 0; i < 6; i++) {
        await core.append([
          {
            type: 'user/message',
            data: { content: [{ type: 'text', text: `unrelated timeline update ${i}` }] },
            actor: core.d.actor,
            origin: 'principal',
            trust: 'trusted',
          },
        ])
        await vi.waitFor(() => expect(projected).toBe(core.lastSeq), { interval: 5 })
        await reads.mock.results.at(-1)?.value
      }
      const delivered = await deliveredCount()
      expect(delivered).toBe(1)
      expect(app.surfaces.pending).toBe(true)
      expect(reads.mock.results[0]?.value).toBeDefined()
      const page = await reads.mock.results[0]?.value
      expect(page?.surfaces).toHaveLength(1)
      console.info({
        pastActions: count,
        autoUiReads: reads.mock.calls.length,
        firstFormMs,
        undelivered: 1 - delivered,
      })

      let loseReceipt!: () => void
      const actions = vi.spyOn(session, 'uiAction').mockReturnValueOnce(
        new Promise((_resolve, reject) => {
          loseReceipt = () => reject(rpcError('OUTCOME_UNKNOWN'))
        }),
      )
      const prompt = vi.spyOn(session, 'prompt').mockRejectedValue(new Error('Synthetic chat reply'))
      const queue = vi.spyOn(session, 'followUp').mockResolvedValue(1)
      const shown = async () => (await screenOf(term, 130, 24)).join('\n')
      const image = { type: 'image', mimeType: 'image/png', data: 'eA==' } as const
      app.busyInput.attach('[Image #1]', image, session.id)
      const sending = app.runInput('original answer')
      term.feed('answer while sending [Image #1]\r')
      expect(prompt).not.toHaveBeenCalled()
      expect(app.editor.expanded()).toBe('answer while sending [Image #1]')
      await vi.waitFor(async () =>
        expect(await shown()).toContain(
          locale === 'en' ? 'A form answer is still sending' : '表单回答正在发送',
        ),
      )
      app.editor.clear()
      term.feed('original answer\r')
      expect(actions).toHaveBeenCalledTimes(1)
      loseReceipt()
      await sending
      expect(app.editor.expanded()).toBe('original answer')
      app.editor.clear()

      await app.submit('answer with unknown receipt')
      expect(prompt).not.toHaveBeenCalled()
      reads.mockRejectedValueOnce(rpcError('CAPABILITY_DENIED'))
      await app.surfaces.sync()
      expect(app.surfaces.pending).toBe(false)
      await vi.waitFor(async () =>
        expect(await shown()).toContain(locale === 'en' ? 'Form access is unavailable' : '当前无法访问表单'),
      )
      term.feed('original answer\r')
      expect(app.editor.expanded()).toBe('original answer')
      app.editor.clear()
      term.feed('chat during denial [Image #1]\r')
      expect(prompt.mock.calls.map(([blocks]) => blocks)).toEqual([
        [{ type: 'text', text: 'chat during denial [Image #1]' }, image],
      ])
      await vi.waitFor(() => expect(app?.busy).toBe(false))
      await app.surfaces.sync()
      expect(app.surfaces.pending).toBe(true)
      const alternate = 'alternate response '.repeat(60)
      term.feed(`\x1b[200~${alternate}\x1b[201~`)
      const raw = app.editor.text
      expect(raw).not.toBe(alternate)
      const busy = vi.spyOn(app, 'busy', 'get').mockReturnValue(true)
      try {
        term.feed('\r')
        expect(queue).not.toHaveBeenCalled()
      } finally {
        busy.mockRestore()
      }
      expect(app.editor.text).toBe(raw)
      expect(app.editor.expanded()).toBe(alternate)
      expect(app.editor.history).not.toContain(alternate)
      await vi.waitFor(async () =>
        expect(await shown()).toContain(
          locale === 'en' ? 'The form answer outcome is unknown' : '表单回答的结果未知',
        ),
      )
      expect(actions).toHaveBeenCalledTimes(1)
      actions.mockRejectedValueOnce(rpcError('OUTCOME_UNKNOWN'))
      app.editor.clear()
      term.feed('original answer\r')
      expect(actions.mock.calls[1]?.[0]).toEqual(actions.mock.calls[0]?.[0])

      term.feed('/skill invoke synthetic\r')
      await vi.waitFor(() =>
        expect(prompt).toHaveBeenLastCalledWith([{ type: 'text', text: '/skill invoke synthetic' }]),
      )
      expect(actions).toHaveBeenCalledTimes(2)

      const original = actions.mock.calls[0]?.[0]
      if (!original) throw new Error('Missing original form command')
      reads.mockRejectedValue(rpcError('CAPABILITY_DENIED'))
      await app.surfaces.sync()
      await vi.waitFor(() => expect(app?.surfaces.pending).toBe(false), { interval: 5 })
      const request = { ...original, sessionId: session.id }
      const receivedSeq = core.lastSeq + 1
      const receipt: UiActionReceipt = {
        sessionId: request.sessionId,
        surfaceId: request.surfaceId,
        revision: request.revision,
        actionId: request.actionId,
        commandId: request.commandId,
        status: 'received',
        seq: receivedSeq,
        duplicate: false,
      }
      const refusal = {
        reason: 'stale',
        code: 'UI_STALE',
        message: 'data changed, please re-confirm',
        currentRevision: original.revision,
      } as const
      const stored = { request, receipt, actor: core.d.actor, receivedAt: 0 }
      await core.append([
        uiEvent(core, 'action.received', { record: { ...stored, receivedSeq: 0, refusalPending: refusal } }),
        uiEvent(core, 'action.rejected', {
          record: { ...stored, receivedSeq, receipt: { ...receipt, status: 'rejected', refusal } },
        }),
        uiEvent(core, 'action.delivered', { commandId: original.commandId, receiptSeq: receivedSeq + 1 }),
      ])
      await vi.waitFor(() => expect(projected).toBe(core.lastSeq), { interval: 5 })
      reads.mockImplementation(read)
      const recovered = await session.uiRead()
      expect(recovered.actions).toContainEqual({
        ...receipt,
        status: 'rejected',
        refusal,
        seq: receivedSeq + 1,
      })
      expect(recovered.surfaces).toHaveLength(1)
      await app.surfaces.sync()
      await vi.waitFor(() => expect(app?.surfaces.pending).toBe(true), { interval: 5 })

      actions.mockRejectedValueOnce(rpcError('SEMANTIC_REJECTED'))
      const confirmedAnswer = locale === 'en' ? 'original answer' : 'answer after re-confirmation'
      term.feed(`${confirmedAnswer}\r`)
      expect(actions.mock.calls[2]?.[0]).toMatchObject({ input: { form: { answer: confirmedAnswer } } })
      expect(actions.mock.calls[2]?.[0].commandId).not.toBe(original.commandId)
      expect(app.editor.expanded()).toBe('')
      expect(prompt).toHaveBeenCalledTimes(2)
      expect(queue).not.toHaveBeenCalled()
    } finally {
      await app?.stop()
      await client.close()
      await endpoint.close()
      await host.close()
      rmSync(dir, { recursive: true, force: true })
    }
  },
  30_000,
)
