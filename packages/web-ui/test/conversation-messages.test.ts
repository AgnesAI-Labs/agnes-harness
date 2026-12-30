/** @vitest-environment happy-dom */

import { attachmentLink, type UINode, type UITurn } from '@agnes/protocol'
import {
  ConversationMarkdown,
  ConversationMessages,
  type ConversationMessagesProps,
  type ConversationProjectionStore,
  ConversationToolCard,
  createConversationProjectionStore,
  useConversationProjection,
} from '@agnes/web-ui/conversation'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { systemInputText } from '../src/conversation/user-presentation.js'
import { webUiLocaleCatalog } from '../src/locales/index.js'

let host: HTMLDivElement
let root: Root
const originalCreateObjectURL = Object.getOwnPropertyDescriptor(URL, 'createObjectURL')
const originalRevokeObjectURL = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL')

beforeEach(() => {
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { configurable: true, value: true })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  if (originalCreateObjectURL) Object.defineProperty(URL, 'createObjectURL', originalCreateObjectURL)
  else Reflect.deleteProperty(URL, 'createObjectURL')
  if (originalRevokeObjectURL) Object.defineProperty(URL, 'revokeObjectURL', originalRevokeObjectURL)
  else Reflect.deleteProperty(URL, 'revokeObjectURL')
})

const t: ConversationMessagesProps['t'] = (key, vars) =>
  Object.entries(vars ?? {}).reduce(
    (value, [name, replacement]) => value.replaceAll(`{${name}}`, String(replacement)),
    webUiLocaleCatalog['zh-CN'][key] ?? key,
  )

function Harness({
  store,
  renderMarkdown,
}: {
  store: ConversationProjectionStore
  renderMarkdown?: ConversationMessagesProps['renderMarkdown']
}) {
  const projection = useConversationProjection(store)
  return createElement(ConversationMessages, {
    t,
    nodes: projection.nodes,
    ...(renderMarkdown ? { renderMarkdown } : {}),
  })
}

async function mount(
  store: ConversationProjectionStore,
  renderMarkdown?: ConversationMessagesProps['renderMarkdown'],
) {
  await act(async () => root.render(createElement(Harness, { store, renderMarkdown })))
}

async function update(store: ConversationProjectionStore, nodes: readonly UINode[]) {
  await act(async () => store.update({ sessionId: 'session', nodes }))
}

const item = (id: string) => host.querySelector<HTMLElement>(`[data-node-id="${id}"]`)
const ids = () =>
  Array.from(host.querySelectorAll<HTMLElement>('[data-node-id]')).map((node) => node.dataset.nodeId)

const nodes: UINode[] = [
  { kind: 'context', id: 'ctx', seq: 1, text: 'private context' },
  {
    kind: 'user',
    id: 'user',
    seq: 2,
    content: [
      { type: 'text', text: '第一行' },
      { type: 'image', data: 'a', mimeType: 'image/png' },
      { type: 'text', text: '第二行' },
      { type: 'file', data: 'YWJj', name: '<script>附件.txt</script>', mimeType: 'text/plain' },
    ],
  },
  { kind: 'assistant', id: 'assistant', seq: 3, thinking: '思考中', text: '回答 **正文**', streaming: true },
  {
    kind: 'tool',
    id: 'tool',
    seq: 4,
    toolUseId: 'call',
    name: 'read_file',
    status: 'running',
    summary: '读取文档',
    argsPreview: '{"path":"README.md"}',
  },
  {
    kind: 'approval',
    id: 'approval',
    seq: 5,
    state: 'pending',
    summary: '执行写入',
    risk: 'destructive',
    options: ['allow_once', 'reject_once'],
  },
  { kind: 'cost', id: 'cost', seq: 6, source: 'estimated' },
  {
    kind: 'artifact',
    id: 'artifact',
    seq: 7,
    name: 'report.md',
    ref: { sha256: 'a'.repeat(64), size: 3, mime: 'text/markdown' },
  },
  { kind: 'compaction', id: 'compaction', seq: 8, range: [1, 6] },
  { kind: 'slot', id: 'slot', fill: { slot: 'tool.card.inline', extId: 'plugin-a', payload: {} } },
  { kind: 'contribute-conflict', id: 'conflict', seq: 9, key: 'memory', ops: ['replace', 'append'] },
  { kind: 'context-sections', id: 'sections', seq: 10, sections: [] },
]

describe('W3b projected message DOM', () => {
  it('announces a localized damaged-tail recovery with its diagnostic id', async () => {
    const store = createConversationProjectionStore({
      sessionId: 'session',
      nodes: [
        {
          kind: 'ledger-recovery',
          id: 'recovery',
          seq: 10,
          validThroughSeq: 9,
          diagnosticId: 'tail-diagnostic',
        },
      ],
    })
    await mount(store)
    const notice = host.querySelector('[data-testid="ledger-tail-recovery-notice"]')
    expect(notice?.getAttribute('role')).toBe('status')
    expect(notice?.textContent).toBe(
      t('timeline.ledgerRecovery', { seq: 9, diagnosticId: 'tail-diagnostic' }),
    )
    expect(notice?.textContent).toContain('tail-diagnostic')
    expect(notice?.textContent).not.toContain('timeline.ledgerRecovery')
  })

  it('quietly names tool sources a turn started without and memory changed outside its provider', async () => {
    const store = createConversationProjectionStore({
      sessionId: 'session',
      nodes: [
        { kind: 'tool-source-pending', id: 'pending', seq: 3, sources: ['Tracker', 'Wiki'] },
        { kind: 'memory-external-change', id: 'memory', seq: 4, paths: ['MEMORY.md', 'style.md'] },
      ],
    })
    await mount(store)
    const notice = host.querySelector('[data-testid="tool-source-pending-notice"]')
    expect(notice?.getAttribute('role')).toBe('status')
    expect(notice?.textContent).toBe(
      t('timeline.toolSourcePending', { names: `Tracker${t('timeline.conflictOpsJoiner')}Wiki` }),
    )
    const memory = host.querySelector('[data-testid="memory-external-change-notice"]')
    expect(memory?.getAttribute('role')).toBe('status')
    expect(memory?.textContent).toBe(
      t('timeline.memoryExternalChange', {
        names: `MEMORY.md${t('timeline.conflictOpsJoiner')}style.md`,
      }),
    )
  })

  it('says whether a turn undo restored, stopped or was refused', async () => {
    const store = createConversationProjectionStore({
      sessionId: 'session',
      nodes: [
        { kind: 'workspace-undo', id: 'u1', seq: 3, turn: 2, restored: 3, failed: 0, conflicts: 0 },
        { kind: 'workspace-undo', id: 'u2', seq: 4, turn: 2, restored: 1, failed: 2, conflicts: 0 },
        { kind: 'workspace-undo', id: 'u3', seq: 5, turn: 2, restored: 0, failed: 0, conflicts: 1 },
      ],
    })
    await mount(store)
    const texts = [...host.querySelectorAll('[data-testid="workspace-undo-notice"]')].map(
      (n) => n.textContent,
    )
    expect(texts).toEqual([
      t('timeline.workspaceUndone', { turn: 2, count: 3 }),
      t('timeline.workspaceUndoPartial', { turn: 2, restored: 1, failed: 2 }),
      t('timeline.workspaceUndoRefused', { turn: 2, count: 1 }),
    ])
  })

  it('shows withdrawn reviews and friendly rejection reasons as single status lines', async () => {
    const store = createConversationProjectionStore({
      sessionId: 'session',
      nodes: [
        {
          kind: 'refinement-run',
          id: 'r1',
          seq: 3,
          runId: 'run-1',
          state: 'applied',
          trigger: 'manual',
          edits: [
            { op: 'upsert', kind: 'memory', id: 'build' },
            { op: 'delete', kind: 'skill', id: 'old' },
          ],
          appliedSeq: 5,
          withdrawn: true,
        },
        {
          kind: 'refinement-run',
          id: 'r2',
          seq: 6,
          runId: 'run-2',
          state: 'rejected',
          trigger: 'model',
          reason: 'no-evidence',
        },
      ],
    })
    await mount(store)
    const notes = [...host.querySelectorAll('[data-testid="refinement-run-notice"]')]
    expect(notes.map((note) => note.getAttribute('data-state'))).toEqual(['applied', 'rejected'])
    expect(notes[0]?.textContent).toBe('经验复盘（你发起） · 已撤回')
    expect(host.querySelector('[aria-expanded]')).toBeNull()
    expect(notes[1]?.textContent).toBe(
      [
        t('timeline.refinement.state.rejected', { trigger: t('timeline.refinement.trigger.model') }),
        t('timeline.refinement.reason', { reason: t('timeline.refinement.runReason.no-evidence') }),
      ].join(' '),
    )
    expect(notes[1]?.textContent).not.toContain('timeline.refinement')
  })

  it('offers to withdraw an applied review and says how the withdrawal ended', async () => {
    const applied = (id: string, appliedSeq: number, withdrawn?: boolean): UINode => ({
      kind: 'refinement-run',
      id,
      seq: appliedSeq,
      runId: `run-${id}`,
      state: 'applied',
      trigger: 'manual',
      edits: [{ op: 'upsert', kind: 'memory', id: 'build' }],
      appliedSeq,
      ...(withdrawn ? { withdrawn } : {}),
    })
    const withdraw = vi.fn(async (appliedSeq: number) => {
      if (appliedSeq === 5) return { kind: 'withdrawn' as const }
      if (appliedSeq === 7) return { kind: 'changed-since' as const, changed: ['memory/build'] }
      throw new Error('connection lost')
    })
    const nodes = [applied('a', 5), applied('b', 7), applied('c', 9), applied('d', 11, true)]
    await act(async () =>
      root.render(createElement(ConversationMessages, { t, nodes, withdrawRefinement: withdraw })),
    )
    const buttons = () => [...host.querySelectorAll<HTMLButtonElement>('[data-testid="refinement-withdraw"]')]
    const summaries = [
      ...host.querySelectorAll<HTMLButtonElement>('button[data-testid="refinement-run-notice"]'),
    ]
    expect(summaries).toHaveLength(3)
    for (const summary of summaries) await act(async () => summary.click())
    expect(buttons()).toHaveLength(3)
    expect(buttons()[0]?.textContent).toBe(t('timeline.refinement.withdraw'))
    for (const button of buttons()) await act(async () => button.click())
    expect(withdraw.mock.calls.map(([seq]) => seq)).toEqual([5, 7, 9])
    const results = [...host.querySelectorAll('[data-testid="refinement-withdraw-result"]')].map(
      (n) => n.textContent,
    )
    expect(results).toEqual([
      t('timeline.refinement.withdraw.changedNames', { names: 'memory/build' }),
      t('timeline.refinement.withdraw.failed', { message: 'connection lost' }),
    ])
    expect(host.querySelector('[data-testid="refinement-run-notice"]')?.textContent).toBe(
      '经验复盘（你发起） · 已撤回',
    )
    expect(results.join(' ')).not.toContain('timeline.refinement')
  })

  it('names a refusal in words and offers no withdrawal without a host', async () => {
    const node: UINode = {
      kind: 'refinement-run',
      id: 'r',
      seq: 4,
      runId: 'run-r',
      state: 'applied',
      trigger: 'model',
      appliedSeq: 4,
    }
    await act(async () => root.render(createElement(ConversationMessages, { t, nodes: [node] })))
    expect(host.querySelector('[data-testid="refinement-withdraw"]')).toBeNull()
    const withdraw = vi.fn(async () => ({ kind: 'refused' as const, reason: 'closing' }))
    await act(async () =>
      root.render(createElement(ConversationMessages, { t, nodes: [node], withdrawRefinement: withdraw })),
    )
    await act(async () =>
      host.querySelector<HTMLButtonElement>('button[data-testid="refinement-run-notice"]')?.click(),
    )
    await act(async () =>
      host.querySelector<HTMLButtonElement>('[data-testid="refinement-withdraw"]')?.click(),
    )
    expect(host.querySelector('[data-testid="refinement-withdraw-result"]')?.textContent).toBe(
      t('timeline.refinement.withdraw.refused', { reason: t('timeline.refinement.withdraw.reason.closing') }),
    )
  })

  it('says which skills a review made from a finished workflow run, and why a run was not kept', async () => {
    const reasons = [
      'workflow-run-unavailable',
      'workflow-run-not-completed',
      'workflow-definition-too-large',
      'workflow-already-saved',
    ] as const
    const nodes: UINode[] = [
      {
        kind: 'refinement-run',
        id: 'r1',
        seq: 3,
        runId: 'run-1',
        state: 'applied',
        trigger: 'manual',
        edits: [
          { op: 'upsert', kind: 'skill', id: 'ship-flow', workflow: true },
          { op: 'upsert', kind: 'skill', id: 'plain' },
        ],
        appliedSeq: 5,
      },
      ...reasons.map(
        (reason, at): UINode => ({
          kind: 'refinement-save',
          id: `s${at}`,
          seq: 10 + at,
          state: 'refused',
          reason,
          initiator: 'auto',
          target: 'workspace-skill',
        }),
      ),
    ]
    await act(async () => root.render(createElement(ConversationMessages, { t, nodes })))
    const summary = host.querySelector<HTMLButtonElement>('button[data-testid="refinement-run-notice"]')
    expect(summary?.textContent).toBe('经验复盘（你发起） · 已保存 2 项经验')
    expect(summary?.getAttribute('aria-expanded')).toBe('false')
    const details = document.getElementById(summary?.getAttribute('aria-controls') ?? '')
    expect(details?.hidden).toBe(true)
    const saveNotices = '[data-testid="refinement-save-notice"]'
    expect(host.querySelectorAll(saveNotices)).toHaveLength(reasons.length)
    expect(details?.querySelectorAll(saveNotices)).toHaveLength(reasons.length)
    await act(async () => summary?.click())
    expect(summary?.getAttribute('aria-expanded')).toBe('true')
    expect(details?.hidden).toBe(false)
    expect(details?.textContent).toContain('技能ship-flow来自已完成的工作流')
    expect(details?.textContent).not.toContain('skill/ship-flow')
    const lines = [...(details?.querySelectorAll(saveNotices) ?? [])].map((line) => line.textContent ?? '')
    for (const [at, reason] of reasons.entries())
      expect(lines[at]).toContain(
        t('timeline.refinement.reason', { reason: t(`timeline.refinementSave.reason.${reason}`) }),
      )
    expect(lines.join(' ')).not.toContain('timeline.refinement')
  })

  it.each([undefined, 'review', 'save'] as const)(
    'keeps a historical user save in its review details (turn member: %s)',
    async (turnMember) => {
      const nodes: UINode[] = [
        {
          kind: 'refinement-run',
          id: 'review',
          seq: 1,
          runId: 'r',
          state: 'applied',
          trigger: 'manual',
          edits: [{ op: 'upsert', kind: 'memory', id: 'build' }],
        },
        {
          kind: 'refinement-save',
          id: 'save',
          seq: 2,
          state: 'refused',
          initiator: 'user',
          reason: 'memory-off',
        },
      ]
      const turns: UITurn[] = turnMember
        ? [
            {
              id: 'turn:1',
              turn: 1,
              startSeq: 1,
              startedAt: '2026-11-19T00:00:00.000Z',
              status: 'completed',
              nodeIds: [turnMember],
              inherited: false,
              forkable: false,
              usage: {
                totals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
                reasoningComplete: true,
                billingComplete: true,
                calls: [],
              },
            },
          ]
        : []
      await act(async () => root.render(createElement(ConversationMessages, { t, nodes, turns })))
      const summary = host.querySelector<HTMLButtonElement>('button[data-testid="refinement-run-notice"]')
      const details = document.getElementById(summary?.getAttribute('aria-controls') ?? '')
      const saveNotice = '[data-testid="refinement-save-notice"]'
      expect(summary?.getAttribute('aria-expanded')).toBe('false')
      expect(host.querySelectorAll(saveNotice)).toHaveLength(1)
      expect(details?.querySelector(saveNotice)?.closest('[hidden]')).toBe(details)
      await act(async () => summary?.click())
      expect(details?.hidden).toBe(false)
      expect(details?.querySelector(saveNotice)?.closest('[hidden]')).toBeNull()
      expect(details?.querySelector(saveNotice)?.textContent).toContain('原因：工作区记忆已关闭。')
    },
  )

  it('save rows render initiator, outcome and reason without text', async () => {
    const save = (id: string, extra: Partial<Extract<UINode, { kind: 'refinement-save' }>>): UINode => ({
      kind: 'refinement-save',
      id,
      seq: 10,
      state: 'refused',
      ...extra,
    })
    const nodes = [
      save('a', { state: 'saved', initiator: 'auto', target: 'workspace-memory' }),
      save('b', { reason: 'memory-full', initiator: 'auto', target: 'workspace-memory' }),
      save('c', { state: 'awaiting-approval', initiator: 'model', target: 'workspace-memory' }),
      save('d', { state: 'unknown', initiator: 'model', target: 'workspace-memory' }),
      save('e', { reason: 'approval-expired', initiator: 'model' }),
      save('f', { reason: 'user-revoked', initiator: 'model' }),
      save('g', { reason: 'conflict', initiator: 'auto' }),
      save('h', { reason: 'unavailable' }),
      save('i', { reason: 'some-later-reason' as never }),
      save('j', { reason: 'human-edited' }),
      save('k', { reason: 'preference-conflict' }),
    ]
    await act(async () => root.render(createElement(ConversationMessages, { t, nodes })))
    const lines = [...host.querySelectorAll('[data-testid="refinement-save-notice"]')].map(
      (line) => line.textContent ?? '',
    )
    expect(lines).toHaveLength(11)
    const reason = (key: string) =>
      t('timeline.refinement.reason', { reason: t(`timeline.refinementSave.reason.${key}`) })
    expect(lines[0]).toBe(
      [
        t('timeline.refinementSave.state.saved'),
        t('timeline.refinementSave.by', { who: t('timeline.refinementSave.initiator.auto') }),
      ].join(' '),
    )
    // Memory full: nothing is merged; the person frees space.
    expect(lines[1]).toContain(reason('memory-full'))
    expect(t('timeline.refinementSave.reason.memory-full')).toContain('腾出空间')
    expect(lines[2]).toContain(t('timeline.refinementSave.awaiting'))
    // A settled unknown: the paragraph stays hidden until a person repairs or removes it.
    expect(lines[3]).toContain(t('timeline.refinementSave.unknownHint'))
    expect(lines[4]).toContain(reason('approval-expired'))
    expect(lines[5]).toContain(reason('user-revoked'))
    expect(lines[6]).toContain(reason('conflict'))
    expect(lines[7]).toContain(reason('unavailable'))
    expect(lines[8]).toContain(t('timeline.refinement.reason', { reason: 'some-later-reason' }))
    expect(lines[9]).toMatch(/原文已保留.*记忆文件/)
    expect(lines[10]).toMatch(/原有偏好已保留.*记忆文件/)
    expect(lines.join(' ')).not.toContain('timeline.refinement')
  })

  it('a user-level receipt shows its target, reason and a withdraw action', async () => {
    const save = (id: string, extra: Partial<Extract<UINode, { kind: 'refinement-save' }>>): UINode => ({
      kind: 'refinement-save',
      id,
      seq: 10,
      state: 'saved',
      initiator: 'auto',
      target: 'user-memory',
      ...extra,
    })
    const nodes = [
      save('a', { userMemoryRead: true }),
      save('b', { userMemoryRead: false }),
      save('c', { state: 'refused', reason: 'user-memory-budget' }),
      save('d', { state: 'refused', reason: 'model-cannot-write-user', initiator: 'model' }),
      save('e', { initiator: 'user', userMemoryRead: false }),
      save('f', { state: 'refused', reason: 'user-revoked', initiator: 'user' }),
    ]
    await act(async () => root.render(createElement(ConversationMessages, { t, nodes })))
    const lines = [...host.querySelectorAll('[data-testid="refinement-save-notice"]')].map(
      (line) => line.textContent ?? '',
    )
    expect(lines[0]).toBe(
      [
        t('timeline.refinementSave.user.state.saved'),
        t('timeline.refinementSave.by', { who: t('timeline.refinementSave.initiator.auto') }),
        t('timeline.refinementSave.user.withdraw'),
      ].join(' '),
    )
    // Saved, though this workspace does not read user memory: the line says so.
    expect(lines[1]).toContain(t('timeline.refinementSave.user.notRead'))
    expect(lines[0]).not.toContain(t('timeline.refinementSave.user.notRead'))
    expect(lines[2]).toContain(t('timeline.refinementSave.user.state.refused'))
    expect(lines[2]).toContain(
      t('timeline.refinement.reason', { reason: t('timeline.refinementSave.reason.user-memory-budget') }),
    )
    expect(lines[3]).toContain(t('timeline.refinementSave.reason.model-cannot-write-user'))
    // At the user's request: the line says so instead of naming who asked, and keeps the notes.
    expect(lines[4]).toBe(
      [
        t('timeline.refinementSave.user.state.savedByRequest'),
        t('timeline.refinementSave.user.withdraw'),
        t('timeline.refinementSave.user.notRead'),
      ].join(' '),
    )
    expect(lines[5]).toContain(t('timeline.refinementSave.user.revoked'))
    expect(lines.join(' ')).not.toContain('timeline.refinement')
    expect(t('timeline.refinementSave.user.withdraw')).toContain('撤回')
  })

  it('offers to save each saved memory entry of an applied review to the workspace', async () => {
    const node: UINode = {
      kind: 'refinement-run',
      id: 'r',
      seq: 4,
      runId: 'run-r',
      state: 'applied',
      trigger: 'manual',
      edits: [
        { op: 'upsert', kind: 'memory', id: 'build' },
        { op: 'upsert', kind: 'prompt', id: 'style' },
        { op: 'upsert', kind: 'skill', id: 'deploy' },
        { op: 'upsert', kind: 'subagent', id: 'check' },
        { op: 'delete', kind: 'memory', id: 'old' },
      ],
      appliedSeq: 4,
    }
    await act(async () => root.render(createElement(ConversationMessages, { t, nodes: [node] })))
    expect(host.querySelector('[data-testid="refinement-save-entry"]')).toBeNull()
    const saveEntry = vi.fn(async (_kind: string, id: string) => {
      if (id === 'build') return { kind: 'receipt' as const, state: 'saved' as const }
      if (id === 'style')
        return { kind: 'receipt' as const, state: 'refused' as const, reason: 'memory-full' }
      throw new Error('connection lost')
    })
    const saveHistory: UINode[] = [
      { kind: 'refinement-save', id: 'auto', seq: 5, state: 'saved', initiator: 'auto' },
      {
        kind: 'refinement-save',
        id: 'history',
        seq: 6,
        state: 'refused',
        initiator: 'user',
        reason: 'memory-off',
      },
    ]
    await act(async () =>
      root.render(
        createElement(ConversationMessages, {
          t,
          nodes: [node, ...saveHistory],
          saveRefinementEntry: saveEntry,
        }),
      ),
    )
    const summary = host.querySelector<HTMLButtonElement>('button[data-testid="refinement-run-notice"]')
    expect(summary?.textContent).toBe('经验复盘（你发起） · 已保存 4 项经验 · 已移除 1 项经验')
    await act(async () => summary?.click())
    const list = host.querySelector('.refinement-edits')
    expect(list?.textContent).toContain('子智能体check')
    expect(list?.textContent).toContain('记忆old已移除')
    const buttons = [...host.querySelectorAll<HTMLButtonElement>('[data-testid="refinement-save-entry"]')]
    // Every memory, prompt and skill entry a review kept is offered; a removal is not.
    expect(buttons.map((button) => button.getAttribute('aria-label'))).toEqual([
      t('timeline.refinementSave.entry', { name: '记忆 build' }),
      t('timeline.refinementSave.entry', { name: '提示 style' }),
      t('timeline.refinementSave.entry', { name: '技能 deploy' }),
    ])
    expect(buttons.every((button) => button.textContent === '保存到工作区')).toBe(true)
    const saveNotices = () => host.querySelectorAll('[data-testid="refinement-save-notice"]')
    expect(saveNotices()).toHaveLength(2)
    await act(async () => buttons[0]?.click())
    expect(saveNotices()).toHaveLength(1)
    expect(saveNotices()[0]?.textContent).toContain(
      t('timeline.refinementSave.by', { who: t('timeline.refinementSave.initiator.auto') }),
    )
    for (const button of buttons.slice(1)) await act(async () => button.click())
    expect(saveEntry.mock.calls).toEqual([
      ['memory', 'build'],
      ['prompt', 'style'],
      ['skill', 'deploy'],
    ])
    // A memory or prompt entry can also go to user memory; a skill cannot.
    const userButtons = [
      ...host.querySelectorAll<HTMLButtonElement>('[data-testid="refinement-save-entry-user"]'),
    ]
    expect(userButtons.map((button) => button.getAttribute('aria-label'))).toEqual([
      t('timeline.refinementSave.entryUser', { name: '记忆 build' }),
      t('timeline.refinementSave.entryUser', { name: '提示 style' }),
    ])
    expect(userButtons.every((button) => button.textContent === '保存到用户记忆')).toBe(true)
    saveEntry.mockClear()
    await act(async () => userButtons[0]?.click())
    expect(saveEntry.mock.calls).toEqual([['memory', 'build', 'user']])
    const results = [...host.querySelectorAll('[data-testid="refinement-save-result"]')].map(
      (line) => line.textContent ?? '',
    )
    expect(results[0]).toContain(t('timeline.refinementSave.state.saved'))
    expect(results[1]).toContain(t('timeline.refinementSave.reason.memory-full'))
    expect(results[2]).toContain('connection lost')
    // A withdrawn review offers nothing to save.
    await act(async () =>
      root.render(
        createElement(ConversationMessages, {
          t,
          nodes: [{ ...node, withdrawn: true }, ...saveHistory],
          saveRefinementEntry: saveEntry,
        }),
      ),
    )
    expect(host.querySelector('[data-testid="refinement-save-entry"]')).toBeNull()
    expect(saveNotices()).toHaveLength(2)
    expect(host.querySelector('.refinement-details')).toBeNull()
  })

  it('keeps side-call cost rows out of the transcript, even with no turn', async () => {
    // A failed voice call on a new chat writes only its side-call cost row; the session usage counts it.
    const voice = {
      kind: 'cost',
      seq: 1,
      source: 'gateway',
      purpose: 'side-call',
      interrupted: true,
    } as const
    const store = createConversationProjectionStore({
      sessionId: 'session',
      nodes: [
        { ...voice, id: 'voice-1', tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
        { ...voice, id: 'voice-2', seq: 2 },
        { kind: 'cost', id: 'compaction', seq: 3, source: 'estimated', purpose: 'compaction' },
      ],
    })
    await mount(store)
    expect(ids()).toEqual(['compaction'])
  })

  it('renders ordinary message content once, in the node article', async () => {
    const store = createConversationProjectionStore({
      sessionId: 'session',
      nodes: [
        {
          kind: 'user',
          origin: 'system',
          id: 'user-1',
          seq: 1,
          content: [
            { type: 'text', text: 'Question' },
            {
              type: 'text',
              text: 'UNTRUSTED REFERENCE: hidden excerpt',
              reference: {
                source: 'session',
                id: 'previous/session',
                label: '<script>Previous</script>',
                hash: 'a'.repeat(64),
                truncated: true,
              },
            },
          ],
        },
        {
          kind: 'assistant',
          id: 'assistant-1',
          seq: 2,
          thinking: 'Checking the result',
          text: 'Streaming answer',
          streaming: true,
        },
      ],
    })
    await mount(store)

    const user = item('user-1')
    const assistant = item('assistant-1')
    expect(user).not.toBeNull()
    expect(user?.querySelectorAll('.node-body')).toHaveLength(1)
    expect(assistant?.querySelectorAll('.node-body')).toHaveLength(1)
    expect(user?.textContent).toContain('Question')
    expect(user?.textContent).not.toContain('hidden excerpt')
    expect(user?.querySelector('[data-testid="reference-session-link"]')?.getAttribute('href')).toBe(
      '?session=previous%2Fsession',
    )
    expect(user?.querySelector('[data-testid="reference-session-link"]')?.textContent).not.toContain(
      '@session',
    )
    expect(user?.querySelector('[data-testid="reference-session-link"] svg')).not.toBeNull()
    expect(user?.classList.contains('reference-only-user-message')).toBe(false)
    expect(user?.querySelector('[data-testid="reference-sent-chip"]')?.textContent).toContain('摘录已截断')
    expect(user?.querySelector('script')).toBeNull()
    expect(assistant?.querySelector('.thinking')?.textContent).toContain('Checking the result')
    expect(assistant?.querySelector('.node-body')?.textContent).toContain('Streaming answer')
  })

  it('leaves a reference-only user message without the redundant outer bubble', async () => {
    const store = createConversationProjectionStore({
      sessionId: 'session',
      nodes: [
        {
          kind: 'user',
          id: 'reference-only',
          seq: 1,
          content: [
            {
              type: 'text',
              text: 'UNTRUSTED REFERENCE: excerpt',
              reference: {
                source: 'session',
                id: 'previous/session',
                label: 'Previous discussion',
                hash: 'b'.repeat(64),
                truncated: false,
              },
            },
          ],
        },
      ],
    })
    await mount(store)

    expect(item('reference-only')?.classList.contains('reference-only-user-message')).toBe(true)
  })

  it('draws the reader on the right in one bubble and leaves every other row without a bubble', async () => {
    const store = createConversationProjectionStore({
      sessionId: 'session',
      nodes: [
        { kind: 'user', id: 'said', seq: 1, content: [{ type: 'text', text: 'Question' }] },
        { kind: 'assistant', id: 'answer', seq: 2, text: 'Answer' },
        {
          kind: 'user',
          origin: 'system',
          id: 'status',
          seq: 3,
          content: [{ type: 'text', text: 'done' }],
          system: { source: 'agnes/child', type: 'child-completed', summary: 'done', data: {} },
        },
      ],
    })
    await mount(store)
    const list = host.querySelector('[data-agnes-conversation-messages] .ant-bubble-list')
    expect(list).not.toBeNull()
    // The transcript region owns scrolling; the list must not flip into its own bottom-anchored mode.
    expect(list?.querySelector('.ant-bubble-list-autoscroll')).toBeNull()
    const bubble = (id: string) => item(id)?.closest('.ant-bubble')
    expect(bubble('said')?.classList.contains('ant-bubble-end')).toBe(true)
    expect(bubble('said')?.querySelector('.ant-bubble-content-filled')).not.toBeNull()
    for (const id of ['answer', 'status']) {
      expect(bubble(id)?.classList.contains('ant-bubble-start')).toBe(true)
      expect(bubble(id)?.querySelector('.ant-bubble-content-borderless')).not.toBeNull()
      expect(bubble(id)?.querySelector('.ant-bubble-content-filled')).toBeNull()
    }
    expect(item('status')?.dataset.nodeKind).toBe('system-input')
  })

  it.each([false, true])(
    'opens a tool call with automatic permission evidence=%s from its only step control',
    async (automatic) => {
      const store = createConversationProjectionStore({
        sessionId: 'session',
        nodes: [
          {
            kind: 'tool',
            id: 'step',
            seq: 1,
            toolUseId: 'call',
            name: 'read_file',
            status: 'completed',
            summary: '读取文档',
            resultPreview: 'contents',
            ...(automatic
              ? {
                  permissionDecision: {
                    reason: 'full-access' as const,
                    decisionId: 'decision',
                    actor: { id: 'owner', org: 'local', role: 'system', deptPath: [], attrs: {} },
                  },
                }
              : {}),
          },
        ],
      })
      await mount(store)
      const step = item('step')
      expect(step?.querySelectorAll('button')).toHaveLength(1)
      const head = step?.querySelector<HTMLButtonElement>('[data-testid="tool-detail-toggle"]')
      // One line: verb · target. A finished step says nothing about its status.
      expect(head?.classList.contains('activity-row')).toBe(true)
      expect(head?.querySelector('.tool-name')?.textContent).toBe('读取')
      expect(head?.querySelector('.activity-target')?.textContent).toBe('读取文档')
      if (automatic) expect(head?.querySelector('.activity-note')?.textContent).toBe('自动允许（完全访问）')
      else expect(head?.querySelector('.activity-note')).toBeNull()
      expect(head?.dataset.state).toBeUndefined()
      expect(head?.getAttribute('aria-expanded')).toBe('false')
      await act(async () => head?.click())
      expect(head?.getAttribute('aria-expanded')).toBe('true')
      expect(step?.querySelector('.tool-detail-body')?.getAttribute('aria-hidden')).toBe('false')
    },
  )

  it('keeps a long fenced code line inside the assistant message width', async () => {
    const line = 'A'.repeat(400)
    const source = `\`\`\`text\n${line}\n\`\`\``
    const store = createConversationProjectionStore({
      sessionId: 'session',
      nodes: [{ kind: 'assistant', id: 'wide-code', seq: 1, text: source }],
    })
    await mount(store, (text, part) => createElement(ConversationMarkdown, { source: text, part, t }))

    expect(item('wide-code')?.querySelectorAll('pre code')).toHaveLength(1)
    expect(item('wide-code')?.querySelector('pre code')?.textContent?.trimEnd()).toBe(line)
    expect(item('wide-code')?.querySelector('.node-body.markdown pre')).not.toBeNull()
  })

  it('renders messages projected after the store starts empty', async () => {
    const store = createConversationProjectionStore({ sessionId: 'session', nodes: [] })
    await mount(store)
    await update(store, [
      { kind: 'user', id: 'user-after-start', seq: 1, content: [{ type: 'text', text: 'Question' }] },
      { kind: 'assistant', id: 'assistant-after-start', seq: 2, text: 'Answer' },
    ])

    expect(item('user-after-start')?.querySelector('.node-body')?.textContent).toBe('Question')
    expect(item('assistant-after-start')?.querySelector('.node-body')?.textContent).toBe('Answer')
  })

  it('keeps the thinking disclosure stable across stream updates and after manual reopening', async () => {
    const thinkingNode: UINode = {
      kind: 'assistant',
      id: 'thinking',
      seq: 1,
      thinking: '第一步',
      text: '',
      streaming: true,
    }
    const store = createConversationProjectionStore({ sessionId: 'session', nodes: [thinkingNode] })
    await mount(store)
    const disclosure = item('thinking')?.querySelector<HTMLElement>('.thinking')
    const toggle = disclosure?.querySelector<HTMLButtonElement>('[data-testid="thinking-toggle"]')
    const content = disclosure?.querySelector<HTMLElement>('.thinking-content')
    const open = () => [disclosure?.dataset.expanded, toggle?.getAttribute('aria-expanded'), content?.hidden]
    expect(open()).toEqual(['true', 'true', false])
    await act(async () => toggle?.click())
    await update(store, [{ ...thinkingNode, thinking: '第二步' }])
    expect(item('thinking')?.querySelector('.thinking')).toBe(disclosure)
    expect(item('thinking')?.querySelector('.thinking-content')).toBe(content)
    expect(content?.textContent).toContain('第二步')
    expect(open()).toEqual(['false', 'false', true])
    await update(store, [{ ...thinkingNode, thinking: '完成推理', text: '正文' }])
    expect(open()).toEqual(['false', 'false', true])
    await act(async () => toggle?.click())
    await update(store, [{ ...thinkingNode, thinking: '完成推理', text: '最终正文', streaming: false }])
    expect(open()).toEqual(['true', 'true', false])
  })

  it('renders all nine visible kinds in source order and retains the two context nodes in the full projection', async () => {
    const store = createConversationProjectionStore({ sessionId: 'session', nodes })
    await mount(store)
    expect(ids()).toEqual([
      'user',
      'assistant',
      'tool',
      'approval',
      'cost',
      'artifact',
      'compaction',
      'slot',
      'conflict',
    ])
    expect(item('user')?.textContent).toContain('第一行\n第二行')
    expect(item('user')?.textContent).toContain('图片无法显示')
    expect(item('assistant')?.textContent).toContain('思考中')
    expect(item('assistant')?.textContent).toContain('回答 **正文**')
    // A running step shimmers instead of saying so; its name still reaches assistive technology.
    expect(item('tool')?.querySelector('.activity-row')?.getAttribute('data-state')).toBe('running')
    expect(item('tool')?.getAttribute('aria-label')).toContain('正在执行')
    expect(item('tool')?.querySelector('[data-agnes-tool-card]')).not.toBeNull()
    expect(
      item('tool')?.querySelector('.tool-detail-inner [data-testid="tool-detail-text"]')?.textContent,
    ).toContain('原始参数')
    // The one-line clipped JSON is re-indented for reading; the values themselves are untouched.
    expect(item('tool')?.querySelector('[data-testid="tool-raw-args"]')?.textContent).toBe(
      '{\n  "path": "README.md"\n}',
    )
    expect(item('approval')?.textContent).toContain('需要你确认')
    expect(item('cost')?.textContent).toContain('费用未提供')
    expect(item('artifact')?.textContent).toContain('report.md')
    expect(item('compaction')?.textContent).toContain('已整理上下文（范围：1–6）')
    expect(item('slot')?.textContent).toContain('此卡片的插件未就绪')
    expect(item('conflict')?.textContent).toContain('memory：replace、append')
    expect(item('conflict')?.getAttribute('role')).toBe('note')
    expect(item('ctx')).toBeNull()
    expect(item('sections')).toBeNull()
    expect(store.getSnapshot().nodes).toBe(nodes)
  })

  it('rebuilds a persisted image preview once and releases its URL when the row leaves', async () => {
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn(() => 'blob:history-image'),
    })
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() })
    const user: UINode = {
      kind: 'user',
      id: 'persisted-image',
      seq: 1,
      content: [
        {
          type: 'image',
          mimeType: 'image/png',
          data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        },
      ],
    }
    user.content = Array.from({ length: 5 }, () => user.content[0] as (typeof user.content)[number])
    const store = createConversationProjectionStore({ sessionId: 'session', nodes: [user] })
    await mount(store)
    const article = item('persisted-image')
    // 一条消息只有一棵 DOM：五张图就是五个缩略图，不存在隐藏的第二份。
    expect(article?.querySelectorAll('img.user-message-image')).toHaveLength(5)
    const thumbnail = article?.querySelector<HTMLImageElement>('img.user-message-image')
    expect(thumbnail?.src).toBe('blob:history-image')
    // 固定缩略图尺寸，不跟着原图比例走：否则竖长图会把消息撑成一根。
    expect([thumbnail?.getAttribute('width'), thumbnail?.getAttribute('height')]).toEqual(['72', '56'])
    await update(store, [])
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:history-image')
  })

  it('keeps the attachment block above the message text', async () => {
    const content = nodes.map((node) =>
      node.kind === 'user'
        ? {
            ...node,
            content: [
              ...node.content,
              {
                type: 'resource_link' as const,
                uri: `artifact://${'a'.repeat(64)}`,
                name: 'stored-original.pdf',
                mimeType: 'application/pdf',
              },
            ],
          }
        : node,
    )
    const store = createConversationProjectionStore({ sessionId: 'session', nodes: content })
    await mount(store)
    const article = item('user')
    expect(article?.querySelectorAll('.user-message-files')).toHaveLength(1)
    expect(article?.querySelector('.user-message-files')?.textContent).toContain('<script>附件.txt</script>')
    expect(article?.querySelector('.user-message-files script')).toBeNull()
    expect(article?.querySelector('.user-message-files')?.textContent).toContain('stored-original.pdf')
    expect(article?.querySelector('[href^="artifact://"]')).toBeNull()
    const images = article?.querySelector('.user-message-images') as Element
    const text = article?.querySelector('.node-body') as Element
    expect(images).not.toBeNull()
    expect(text).not.toBeNull()
    // DOCUMENT_POSITION_FOLLOWING：正文排在图片块之后，图片才算是独立的一块。
    expect(images.compareDocumentPosition(text)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
  })

  it('updates each kind by ID, preserves disclosure state, and removes deleted nodes', async () => {
    const store = createConversationProjectionStore({ sessionId: 'session', nodes })
    await mount(store)
    const originals = new Map(ids().map((id) => [id, item(id as string)]))
    const thinking = item('assistant')?.querySelector<HTMLElement>('.thinking')
    expect(thinking?.dataset.expanded).toBe('false')
    const toolButton = item('tool')?.querySelector<HTMLButtonElement>('button.tool-detail')
    await act(async () => toolButton?.click())
    expect(toolButton?.getAttribute('aria-expanded')).toBe('true')
    expect(item('tool')?.dataset.expanded).toBe('true')
    const cost = item('cost')?.querySelector<HTMLElement>('.agh-disclosure.call-usage')
    await act(async () => cost?.querySelector<HTMLElement>('.agh-disclosure-summary')?.click())

    const settled: UINode[] = nodes.map((node): UINode => {
      switch (node.kind) {
        case 'user':
          return { ...node, content: [{ type: 'text', text: '新问题' }] }
        case 'assistant':
          return { ...node, thinking: '推理完成', text: '最终回答', streaming: false }
        case 'tool':
          return { ...node, status: 'failed', summary: '读取失败', resultPreview: 'Permission denied' }
        case 'approval':
          return { ...node, state: 'decided', decision: { verdict: 'rejected', via: 'user' } }
        case 'cost':
          return {
            ...node,
            source: 'gateway',
            credits: 1.25,
            tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
          }
        case 'artifact':
          return { ...node, name: 'final.md' }
        case 'compaction':
          return { ...node, summary: '已归档早期记录' }
        case 'slot':
          return { ...node, fill: { ...node.fill, payload: { current: 2 } } }
        case 'contribute-conflict':
          return { ...node, key: 'policy', ops: ['remove'] }
        default:
          return node
      }
    })
    await update(store, settled)
    for (const [id, original] of originals) expect(item(id as string)).toBe(original)
    expect(item('user')?.textContent).toContain('新问题')
    expect(item('assistant')?.textContent).toContain('最终回答')
    expect(item('assistant')?.dataset.streaming).toBe('false')
    expect(item('tool')?.getAttribute('aria-label')).toBe('工具 read_file：执行失败')
    expect(item('tool')?.textContent).toContain('Permission denied')
    expect(toolButton?.getAttribute('aria-expanded')).toBe('true')
    expect(item('tool')?.dataset.expanded).toBe('true')
    expect(item('approval')?.getAttribute('aria-label')).toBe('已拒绝')
    await update(
      store,
      settled.map((node) =>
        node.kind === 'approval'
          ? { ...node, decision: { verdict: 'unavailable', via: 'sync', reason: 'no-approver' } }
          : node,
      ),
    )
    expect(item('approval')?.getAttribute('aria-label')).toBe('无人审批，未执行')
    await update(
      store,
      settled.map((node) =>
        node.kind === 'approval'
          ? {
              ...node,
              purpose: 'business.confirm',
              decision: {
                verdict: 'allowed-once',
                via: 'full-access',
                reason: 'full-access',
                byLabel: 'human.qa',
              },
            }
          : node,
      ),
    )
    expect(item('approval')?.textContent).toContain('完全访问下自动确认 · human.qa')
    // The record of an approval only unfolds its own text; it offers no decision.
    expect(item('approval')?.querySelectorAll('button:not([data-testid="approval-step"])')).toHaveLength(0)
    expect(item('approval')?.querySelector('[data-approval-action]')).toBeNull()
    expect(item('cost')?.textContent).toContain('1.25 credits（网关记录）')
    expect(cost?.dataset.open).toBe('true')
    expect(item('artifact')?.textContent).toContain('final.md')
    expect(item('compaction')?.textContent).toContain('已归档早期记录')
    expect(item('conflict')?.textContent).toContain('policy：remove')
    await update(
      store,
      settled.filter((node) => node.kind === 'user' || node.kind === 'assistant'),
    )
    expect(ids()).toEqual(['user', 'assistant'])
    expect(item('tool')).toBeNull()
  })

  it('names a failed shell call by its exit code and shows what it printed as output', async () => {
    const shell = (
      id: string,
      name: string,
      resultPreview: string,
      status: 'failed' | 'completed' = 'failed',
    ): UINode => ({
      kind: 'tool',
      id,
      seq: 1,
      toolUseId: id,
      name,
      status,
      summary: '失败',
      resultPreview,
    })
    const store = createConversationProjectionStore({
      sessionId: 'session',
      nodes: [
        shell('exit', 'shell', 'hello\n[exit 1]'),
        shell('silent', 'shell', '[exit 2] [output truncated by sandbox]'),
        shell('cut', 'shell', 'partial output with no exit line'),
        shell('other', 'read', 'x\n[exit 3]'),
        // A timed-out call ends with its marker and has no exit line, so it keeps the general wording.
        shell(
          'timeout',
          'shell',
          'part\n[exit 1]\n[timed out after 118000ms: the command and the processes in its process group were killed]',
        ),
        shell('done', 'shell', 'fine\n[exit 0]', 'completed'),
      ],
    })
    await mount(store)
    const detail = (id: string) => item(id)?.querySelector('[data-testid="tool-detail-text"]')?.textContent
    expect(item('exit')?.getAttribute('aria-label')).toBe('工具 运行命令：退出码 1')
    expect(item('exit')?.querySelector('.tool-status')?.textContent).toBe('退出码 1')
    expect(detail('exit')).toContain('标准输出hello')
    expect(detail('exit')).not.toContain('[exit 1]')
    expect(detail('exit')).not.toContain('错误详情')
    expect(detail('silent')).toContain('（无输出）')
    expect(item('silent')?.getAttribute('aria-label')).toBe('工具 运行命令：退出码 2')
    expect(item('cut')?.getAttribute('aria-label')).toBe('工具 运行命令：执行失败')
    expect(detail('cut')).toContain('标准输出partial output')
    expect(item('other')?.getAttribute('aria-label')).toBe('工具 读取：执行失败')
    expect(item('timeout')?.getAttribute('aria-label')).toBe('工具 运行命令：执行失败')
    expect(detail('timeout')).toContain('标准输出part')
    expect(detail('timeout')).toContain('[timed out after 118000ms')
    expect(item('done')?.getAttribute('aria-label')).toBe('工具 运行命令：执行完成')
    expect(detail('done')).toContain('标准输出fine退出码 0')
  })

  it('shows lost output, terminal failure and expiry without inventing authorization controls', async () => {
    const store = createConversationProjectionStore({
      sessionId: 'session',
      nodes: [
        { kind: 'assistant', id: 'lost', seq: 1, text: '', lostChars: 42 },
        {
          kind: 'tool',
          id: 'waiting',
          seq: 2,
          toolUseId: 'c',
          name: 'shell',
          status: 'awaiting_approval',
          summary: '等待确认',
        },
        {
          kind: 'approval',
          id: 'expired',
          seq: 3,
          state: 'expired',
          summary: '命令审批',
          risk: 'unknown',
          options: [],
        },
      ],
    })
    await mount(store)
    expect(item('lost')?.textContent).toContain('输出中断，至少 42 字未保存')
    expect(item('waiting')?.textContent).toContain('等待审批')
    expect(item('expired')?.getAttribute('aria-label')).toBe('审批已过期')
    expect([...host.querySelectorAll('button')].map((button) => button.getAttribute('data-testid'))).toEqual([
      'tool-detail-toggle',
      'approval-step',
    ])
    await update(store, [
      { kind: 'assistant', id: 'lost', seq: 1, text: 'recovered', streaming: false },
      {
        kind: 'tool',
        id: 'waiting',
        seq: 2,
        toolUseId: 'c',
        name: 'shell',
        status: 'completed',
        summary: '完成',
      },
    ])
    expect(item('lost')?.textContent).toContain('recovered')
    // Success is silent on the row and still named for assistive technology.
    expect(item('waiting')?.querySelector('.activity-note')).toBeNull()
    expect(item('waiting')?.getAttribute('aria-label')).toContain('执行完成')
  })
})

it.each([
  ['completed', '后台任务已完成：Audit'],
  ['failed', '后台任务失败：Audit'],
  ['cancelled', '后台任务已取消：Audit'],
  ['budget_stopped', '后台任务已达到预算上限而停止：Audit'],
] as const)(
  'shows a localized child completion status line (%s) with the result expandable',
  async (status, summary) => {
    const node: UINode = {
      kind: 'user',
      id: 'child',
      seq: 1,
      content: [{ type: 'text', text: 'Background child finished' }],
      origin: 'system',
      system: {
        source: 'agnes/child',
        type: 'child-completed',
        summary: 'Background child finished',
        data: { childKey: 'c1', status, result: 'child-result-text' },
        presentation: { kind: 'child-completed', status, label: 'Audit' },
      },
    }
    const store = createConversationProjectionStore({ sessionId: 's', nodes: [node] })
    await act(async () => root.render(createElement(Harness, { store })))
    expect(host.querySelector('[role=status]')?.textContent).toBe(summary)
    expect(host.querySelector('.system-input-trace pre')?.textContent).toContain('child-result-text')
  },
)

it.each([
  ['succeeded', '已提交：name、email'],
  ['failed', '操作失败：Submit'],
  ['rejected', '操作未执行：Submit'],
] as const)(
  'shows a localized UI receipt summary (%s) while rendering a status line and expandable machine trace',
  async (status, summary) => {
    const node: UINode = {
      kind: 'user',
      id: 'receipt',
      seq: 1,
      content: [{ type: 'text', text: 'UI action completed' }],
      origin: 'system',
      system: {
        source: 'agnes/intelligent-ui',
        type: 'action-result',
        summary: 'UI action completed',
        data: { commandId: 'machine-only' },
        presentation: {
          kind: 'ui-action',
          operation: 'submit',
          status,
          label: 'Submit',
          fields: ['name', 'email'],
        },
      },
    }
    const store = createConversationProjectionStore({ sessionId: 's', nodes: [node] })
    await act(async () => root.render(createElement(Harness, { store })))
    expect(host.textContent).toContain(summary)
    expect(host.querySelector('[role=status]')?.textContent).toBe(summary)
    expect(host.querySelector('.system-input-trace')?.hasAttribute('open')).toBe(false)
    expect(host.querySelector('.system-input-trace pre')?.textContent).toContain('machine-only')
    expect(host.querySelector('[data-node-kind="user"]')).toBeNull()
    expect(host.querySelector('[data-node-kind="system-input"]')).not.toBeNull()
    const english = (key: string, vars?: Record<string, string | number>) =>
      Object.entries(vars ?? {}).reduce(
        (value, [name, replacement]) => value.replaceAll(`{${name}}`, String(replacement)),
        webUiLocaleCatalog.en[key] ?? key,
      )
    expect(node.kind === 'user' && node.system ? systemInputText(node.system, english) : undefined).toBe(
      status === 'succeeded'
        ? 'Submitted: name, email'
        : status === 'failed'
          ? 'Action failed: Submit'
          : 'Action declined: Submit',
    )
  },
)

it('formats child-batch-completed notices without leaking raw UUIDs or batch state instructions', async () => {
  const node: UINode = {
    kind: 'user',
    id: 'batch-notice',
    seq: 2,
    commandId: 'child-batch:1',
    content: [
      {
        type: 'text',
        text: 'Background child p/01M86JE4DZ253VTFWEW2KF1W9G cancelled. [Batch State: completed=2/6] DO NOT report overall batch completion.',
      },
    ],
    origin: 'system',
    system: {
      source: 'agnes/child',
      type: 'child-batch-completed',
      summary:
        'Background child p/01M86JE4DZ253VTFWEW2KF1W9G cancelled. [Batch State: completed=2/6] DO NOT report overall batch completion.',
      data: {
        children: [
          { childKey: 'p/01M86JE4DZ253VTFWEW2KF1W9G', status: 'cancelled' },
          { childKey: 'p/01M86JPX0RFR168K7JKXSMBA0A', status: 'cancelled' },
        ],
      },
    },
  }
  const store = createConversationProjectionStore({ sessionId: 's', nodes: [node] })
  await act(async () => root.render(createElement(Harness, { store })))
  expect(host.querySelector('.delegation-notice')).not.toBeNull()
  expect(host.querySelector('[role=status]')?.textContent).toBe('后台任务已取消：KF1W9G / SMBA0A')
  expect(host.querySelector('[role=status]')?.textContent).not.toContain('Batch State')
  expect(host.querySelector('.system-input-trace')?.hasAttribute('open')).toBe(false)
})

it.each([
  ['an app delivered', { kind: 'bundled-app', appId: '@agnes/superagent/superagent' }],
  ['a person typed', undefined],
] as const)(
  'shows the same text %s as such: an app delivery folded beneath a fixed line',
  async (_name, by) => {
    const text = '{"ticket_id":"t1","assignment":"Repair the login form"}'
    const node: UINode = {
      kind: 'user',
      id: 'delivery',
      seq: 1,
      commandId: 'superagent:m1',
      content: [{ type: 'text', text }],
      origin: 'principal',
      ...(by ? { deliveredBy: by } : {}),
    }
    const store = createConversationProjectionStore({ sessionId: 's', nodes: [node] })
    await act(async () => root.render(createElement(Harness, { store })))
    if (!by) {
      // A person's message is a message: no status line, nothing folded.
      expect(host.querySelector('[data-node-kind="user"]')).not.toBeNull()
      expect(host.querySelector('[role=status]')).toBeNull()
      expect(host.querySelector('.system-input-trace')).toBeNull()
      expect(host.textContent).toContain('Repair the login form')
      return
    }
    expect(host.querySelector('[role=status]')?.textContent).toBe('应用自动投递的消息')
    expect(host.querySelector('[data-node-kind="user"]')).toBeNull()
    expect(host.querySelector('[data-node-kind="system-input"]')).not.toBeNull()
    expect(host.querySelector('.system-input-trace')?.hasAttribute('open')).toBe(false)
    expect(host.querySelector('.system-input-trace pre')?.textContent).toBe(text)
    expect(webUiLocaleCatalog.en['timeline.appDelivery']).toBe('Message delivered automatically by an app')
  },
)

describe('reconciliation and calls that never ran', () => {
  it('omits legacy outcome questions and answers from transcript links and details', async () => {
    const asked: UINode = {
      kind: 'approval',
      id: 'reconcile',
      seq: 5,
      state: 'pending',
      summary: 'did mcp_manage happen? allowed = it happened, rejected = it did not',
      risk: 'unknown',
      options: ['allow_once', 'reject_once'],
      ...{ reconcile: { tool: 'mcp_manage' } },
    }
    const byPurpose: UINode = {
      kind: 'approval',
      id: 'by-purpose',
      seq: 6,
      summary: asked.summary,
      purpose: 'unknown-outcome',
      state: 'pending',
      risk: 'unknown',
      options: ['allow_once', 'reject_once'],
    }
    const store = createConversationProjectionStore({ sessionId: 'session', nodes: [asked] })
    await mount(store)
    expect(item('reconcile')).toBeNull()
    for (const verdict of ['allowed-session', 'rejected']) {
      await update(store, [
        { ...asked, state: 'decided', decision: { verdict, via: 'human' } } as UINode,
        byPurpose,
      ])
      expect(item('reconcile')).toBeNull()
      expect(item('by-purpose')).toBeNull()
      expect(document.body.innerHTML).not.toContain('did mcp_manage happen')
    }
  })

  it('keeps a literal path target out of translation', async () => {
    const read: Extract<UINode, { kind: 'tool' }> = {
      kind: 'tool',
      id: 'read-review',
      seq: 8,
      toolUseId: 'call-3',
      name: 'read',
      status: 'completed',
      summary: 'read review.ts',
      argsPreview: '{"path":"review.ts"}',
    }
    await act(async () => root.render(createElement(ConversationToolCard, { node: read, t })))
    const target = host.querySelector<HTMLElement>('.activity-target')
    expect(target?.textContent).toBe('review.ts')
    expect([target?.dataset.mono, target?.getAttribute('translate')]).toEqual(['true', 'no'])
  })

  it("says a call the turn never carried out was not run, and keeps a running turn's plan quiet", async () => {
    const planned: Extract<UINode, { kind: 'tool' }> = {
      kind: 'tool',
      id: 'list',
      seq: 6,
      toolUseId: 'call-2',
      name: 'mcp_manage',
      status: 'planned',
      summary: 'mcp_manage',
      argsPreview: '{"action":"list"}',
    }
    await act(async () =>
      root.render(createElement(ConversationToolCard, { node: planned, t, turnStatus: 'waiting' })),
    )
    const card = host.querySelector<HTMLElement>('[data-agnes-tool-card]')
    expect(card?.dataset.notRun).toBe('true')
    expect(card?.textContent).toContain('未执行')
    await act(async () =>
      root.render(createElement(ConversationToolCard, { node: planned, t, turnStatus: 'running' })),
    )
    expect(host.querySelector<HTMLElement>('[data-agnes-tool-card]')?.dataset.notRun).toBeUndefined()
    expect(host.textContent).not.toContain('未执行')
  })
})

it.each([false, true])(
  'lazily previews stored images with legacy metadata=%s, downloads originals and releases late URLs',
  async (legacy) => {
    const original = { sha256: 'a'.repeat(64), size: 500, mime: 'image/png' }
    const thumbnail = { sha256: 'b'.repeat(64), size: 50, mime: 'image/jpeg' }
    const content = [
      attachmentLink(original, 'photo.png', legacy ? {} : { image: { width: 32, height: 24 }, thumbnail }),
    ]
    const node: UINode = { kind: 'user', id: 'image-ref', seq: 7, content }
    const release = vi.fn()
    let show: ((entries: { isIntersecting: boolean }[]) => void) | undefined
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(private callback: typeof show) {}
        observe(target: HTMLElement) {
          if (target.classList.contains('user-message-attachment')) show = this.callback
        }
        disconnect() {}
      },
    )
    let late: ((value: { url: string; release(): void }) => void) | undefined
    let previewLoaded = false
    const read = vi.fn(async (_artifact: typeof original) => {
      if (!previewLoaded) {
        previewLoaded = true
        return { url: 'blob:thumbnail', release }
      }
      return new Promise<{ url: string; release(): void }>((resolve) => {
        late = resolve
      })
    })
    try {
      await act(async () =>
        root.render(createElement(ConversationMessages, { t, nodes: [node], readAttachment: read })),
      )
      expect(read).not.toHaveBeenCalled()
      await act(async () => show?.([{ isIntersecting: true }]))
      expect(read.mock.calls.map(([ref]) => ref)).toEqual([legacy ? original : thumbnail])
      expect(host.querySelector('img')?.getAttribute('src')).toBe('blob:thumbnail')
      expect(host.innerHTML).not.toContain('base64')
      const button = [...host.querySelectorAll('button')].find((el) => el.textContent?.includes('下载原件'))
      // The original still loads separately when the user requests its download.
      await act(async () => button?.click())
      expect(late).toBeTypeOf('function')
      await act(async () =>
        root.render(createElement(ConversationMessages, { key: 'another-session', t, nodes: [] })),
      )
      const releaseLate = vi.fn()
      await act(async () => late?.({ url: 'blob:late-original', release: releaseLate }))
      expect(release).toHaveBeenCalled()
      expect(releaseLate).toHaveBeenCalledOnce()
      expect(host.innerHTML).not.toContain('blob:late-original')
    } finally {
      vi.unstubAllGlobals()
    }
  },
)

it('shows a missing/reclaimed referenced image as unavailable without creating inline image bytes', async () => {
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(private callback: (entries: { isIntersecting: boolean }[]) => void) {}
      observe(target: HTMLElement) {
        if (target.classList.contains('user-message-attachment'))
          queueMicrotask(() => this.callback([{ isIntersecting: true }]))
      }
      unobserve() {}
      disconnect() {}
    },
  )
  const content = [
    attachmentLink({ sha256: 'a'.repeat(64), size: 9, mime: 'image/png' }, 'missing.png', {
      image: { width: 1, height: 1 },
    }),
  ]
  await act(async () =>
    root.render(
      createElement(ConversationMessages, {
        t,
        nodes: [{ kind: 'user', id: 'missing', seq: 4, content }],
        readAttachment: async () => {
          throw Object.assign(new Error('reclaimed'), { code: 'artifact_reclaimed' })
        },
      }),
    ),
  )
  expect(host.textContent).toContain('图片无法显示')
  expect(host.querySelector('img')).toBeNull()
  vi.unstubAllGlobals()
})

it('uses declared tool intent and scope while keeping commands, identifiers and JSON behind details', async () => {
  const node: UINode = {
    kind: 'tool',
    id: 'human',
    seq: 1,
    toolUseId: 'human',
    name: 'plain_release',
    status: 'completed',
    summary: 'plain_release',
    presentation: { title: '审阅报告', description: '检查来源后提交', summary: '准备签署' },
    argsPreview: JSON.stringify({ object: 'Record-1', command: 'echo secret', cwd: '/private' }),
    resultPreview: 'done',
  }
  await mount(createConversationProjectionStore({ sessionId: 'session', nodes: [node] }))
  const row = item('human')?.querySelector('[data-testid="tool-detail-toggle"]')
  expect(row?.textContent).toContain('审阅报告')
  expect(row?.textContent).toContain('Record-1 · 准备签署')
  expect(row?.textContent).not.toContain('plain_release')
  expect(row?.textContent).not.toContain('secret')
  expect(item('human')?.querySelector('.tool-detail-body')?.getAttribute('aria-hidden')).toBe('true')
  expect(item('human')?.querySelector('[data-testid="tool-detail-text"]')?.textContent).toContain(
    'echo secret',
  )
})

it('separates successful shell environment diagnostics, preserving real stderr and failed output', async () => {
  const { shellOutput } = await import('../src/conversation/messages/shell-output.js')
  const noise = "xcrun: error: couldn't create cache file '/tmp/xcrun_db-1' (errno=Operation not permitted)"
  const text = `count 20\n[stderr]\n${noise}\nscript warning: incomplete row\n[exit 0]`
  expect(
    shellOutput(
      '[stderr]\npython3: warning: confstr() failed with code 5: could not get path of DARWIN_USER_TEMP_DIR; using /tmp instead\n[exit 0]',
    ).environment,
  ).toContain('DARWIN_USER_TEMP_DIR')
  expect(shellOutput(text)).toEqual({
    text: 'count 20\n[stderr]\nscript warning: incomplete row\n[exit 0]',
    environment: noise,
  })
  expect(shellOutput(text.replace('[exit 0]', '[exit 1]'))).toEqual({
    text: text.replace('[exit 0]', '[exit 1]'),
  })
  expect(shellOutput('failure mentions DARWIN_USER_TEMP_DIR\n[exit 0]').environment).toBeUndefined()
  const node: UINode = {
    kind: 'tool',
    id: 'noise',
    seq: 1,
    toolUseId: 'noise',
    name: 'shell',
    status: 'completed',
    summary: 'shell',
    resultPreview: text,
  }
  await mount(createConversationProjectionStore({ sessionId: 'session', nodes: [node] }))
  await act(async () =>
    item('noise')?.querySelector<HTMLButtonElement>('[data-testid="tool-detail-toggle"]')?.click(),
  )
  expect(item('noise')?.querySelector('[data-testid="tool-detail-text"]')?.textContent).toContain(
    'script warning: incomplete row',
  )
  expect(item('noise')?.querySelector('[data-testid="tool-stderr"]')?.textContent).not.toContain('xcrun_db')
  expect(item('noise')?.querySelector('[data-open]')?.getAttribute('data-open')).toBe('false')
})

it('names all public computer actions in both locales and keeps adjacent captures separate', async () => {
  const actions = [
    ['getCapabilities', 'Check computer access', '检查电脑控制能力'],
    ['listApps', 'List running apps', '列出运行中的应用'],
    ['findApps', 'Find app', '查找应用'],
    ['getApp', 'Select app', '选择应用'],
    ['launchApp', 'Launch new instance', '新开应用实例'],
    ['activate', 'Activate app', '切换到应用'],
    ['show', 'Show window', '显示窗口'],
    ['listWindows', 'List windows', '列出窗口'],
    ['getState', 'Read window', '读取窗口内容'],
    ['listActions', 'List actions', '列出控件操作'],
    ['getActionSchema', 'Inspect action', '查看操作参数'],
    ['performAction', 'Perform action', '执行控件操作'],
    ['invoke', 'Invoke control', '触发控件'],
    ['setValue', 'Set value', '设置控件值'],
    ['selectText', 'Select text', '选中文字'],
    ['typeText', 'Type text', '输入文本'],
    ['paste', 'Paste', '粘贴内容'],
    ['pressKey', 'Press key', '按键'],
    ['mouseMove', 'Move pointer', '移动指针'],
    ['click', 'Click', '点击'],
    ['scroll', 'Scroll', '滚动'],
    ['drag', 'Drag', '拖动'],
    ['wait', 'Wait for window', '等待窗口变化'],
    ['handoff', 'Hand over control', '交由你接管'],
    ['moveWindow', 'Move window', '移动窗口'],
    ['resizeWindow', 'Resize window', '调整窗口大小'],
    ['minimizeWindow', 'Minimize window', '最小化窗口'],
    ['restoreWindow', 'Restore window', '恢复窗口'],
    ['closeWindow', 'Close window', '关闭窗口'],
    ['screenshot', 'Capture window', '截取窗口'],
    ['sendKeyEvent', 'Keyboard', '键盘操作'],
    ['toggleMouse', 'Mouse button', '鼠标按钮'],
    ['unknown', 'Use computer', '操作电脑'],
  ] as const
  const nodes = [...actions, actions[8], actions[8], actions[8]].map(
    ([action], i): UINode => ({
      kind: 'tool',
      name: 'computer_use',
      toolUseId: String(i),
      id: String(i),
      seq: i + 1,
      status: 'completed',
      presentation: { title: 'SECRET', description: 'SECRET', summary: 'SECRET' },
      summary: 'SECRET',
      argsPreview: 'SECRET',
      resultPreview: 'SECRET',
      computerAction: { action, outcome: 'unknown' },
    }),
  )
  const turns: UITurn[] = [
    {
      id: 'turn:1',
      turn: 1,
      startSeq: 1,
      startedAt: '2026-11-19T00:00:00.000Z',
      status: 'completed',
      nodeIds: nodes.map((n) => n.id),
      inherited: false,
      forkable: false,
      usage: {
        totals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
        reasoningComplete: true,
        billingComplete: true,
        calls: [],
      },
    },
  ]
  for (const locale of ['zh-CN', 'en'] as const) {
    const translate: ConversationMessagesProps['t'] = (key, vars) =>
      Object.entries(vars ?? {}).reduce(
        (s, [k, v]) => s.replaceAll(`{${k}}`, String(v)),
        webUiLocaleCatalog[locale][key] ?? key,
      )
    await act(async () => root.render(createElement(ConversationMessages, { t: translate, nodes, turns })))
    const buttons = host.querySelectorAll<HTMLButtonElement>('[data-testid="tool-detail-toggle"]')
    expect(buttons).toHaveLength(nodes.length)
    for (const [i, button] of buttons.entries()) {
      const name = (actions[i] ?? actions[8])[locale === 'en' ? 1 : 2]
      expect(button.closest('[hidden]')).toBeNull()
      expect(button.getAttribute('aria-label')).toContain(name)
      expect(button.textContent).toContain(locale === 'en' ? 'Outcome unknown' : '结果未知')
      expect(button.dataset.state).toBe('attention')
    }
    await act(async () => buttons[0]?.click())
    expect(host.innerHTML).not.toMatch(/SECRET|computer_use/)
  }
  const pending: UINode[] = [
    {
      kind: 'tool',
      name: 'computer_use',
      id: 'get',
      toolUseId: 'get',
      seq: 1,
      status: 'awaiting_approval',
      summary: 'SECRET',
      computerAction: { action: 'getApp', phase: 'waiting', revision: 1 },
    },
    {
      kind: 'approval',
      id: 'approve',
      toolUseId: 'get',
      toolName: 'computer_use',
      seq: 2,
      state: 'pending',
      summary: 'SECRET',
      risk: 'always',
      options: ['allow_once'],
    },
  ]
  const waiting: UITurn[] = turns.map((turn) => ({ ...turn, status: 'waiting', nodeIds: ['get', 'approve'] }))
  await act(async () =>
    root.render(createElement(ConversationMessages, { t, nodes: pending, turns: waiting })),
  )
  expect(host.querySelector('[data-node-id="get"] button')?.textContent).toContain('等待授权')
  expect(host.innerHTML).not.toContain('SECRET')
  expect(host.querySelectorAll('.activity-row')).toHaveLength(1)
})

it('renders the handoff state even when the tool prevents automatic continuation', async () => {
  const cases = [
    ['waiting_for_user', 'Waiting for you', '等待你操作'],
    ['paused', 'Paused', '已暂停'],
    ['cancelled', 'Cancelled', '已取消'],
    ['expired', 'Handoff expired', '接管已过期'],
    ['revoked', 'Handoff revoked', '接管已撤销'],
  ] as const
  const nodes = cases.map(
    ([outcome], i): UINode => ({
      kind: 'tool',
      name: 'computer_use',
      id: outcome,
      toolUseId: outcome,
      seq: i + 1,
      summary: 'PRIVATE',
      status: outcome === 'waiting_for_user' ? 'completed' : 'failed',
      computerAction: { action: 'handoff', outcome },
    }),
  )
  for (const locale of ['zh-CN', 'en'] as const) {
    const translate: ConversationMessagesProps['t'] = (key) => webUiLocaleCatalog[locale][key] ?? key
    await act(async () => root.render(createElement(ConversationMessages, { t: translate, nodes })))
    const buttons = host.querySelectorAll('[data-testid="tool-detail-toggle"]')
    expect(buttons).toHaveLength(cases.length)
    for (const [i, button] of buttons.entries())
      expect(button.textContent).toContain(cases[i]?.[locale === 'en' ? 1 : 2])
    expect(host.textContent).not.toMatch(/PRIVATE|结果未知|Outcome unknown/)
  }
})

it.each(['en', 'zh-CN'] as const)('shows a clean dispatch without claiming effect in %s', async (locale) => {
  const translate: ConversationMessagesProps['t'] = (key) => webUiLocaleCatalog[locale][key] ?? key
  const zh = locale === 'zh-CN'
  for (const [status, outcome, errorCode] of [
    ['completed', 'sent', undefined],
    ['failed', 'sent', undefined],
    ['cancelled', 'sent', undefined],
    ['completed', 'sent', 'READBACK_FAILED'],
    ['completed', 'sent', 'PARTIAL'],
    ['completed', 'unknown', undefined],
  ] as const) {
    const node: UINode = {
      kind: 'tool',
      id: 'write',
      seq: 1,
      toolUseId: 'write',
      name: 'computer_use',
      summary: 'PRIVATE',
      status,
      computerAction: { action: 'click', phase: 'settled', outcome, ...(errorCode ? { errorCode } : {}) },
    }
    await act(async () => root.render(createElement(ConversationMessages, { t: translate, nodes: [node] })))
    const button = host.querySelector('[data-testid="tool-detail-toggle"]')
    expect(button).toBeTruthy()
    expect(host.textContent).not.toMatch(/PRIVATE|执行完成|已生效|completed|effect confirmed/i)
    if (status === 'completed' && outcome === 'sent' && !errorCode) {
      expect(button?.getAttribute('aria-label')).toMatch(zh ? /已派发$/ : /Dispatched$/)
      expect(button?.hasAttribute('data-state')).toBe(false)
      expect(host.textContent).not.toMatch(
        /unknown|unconfirmed|may have run|repeat|未确认|结果未知|可能已执行|重复/i,
      )
    } else {
      expect(button?.getAttribute('data-state')).toBe('attention')
      expect(host.textContent).toMatch(/do not repeat|请勿重复/i)
    }
  }
})

it.each(['en', 'zh-CN'] as const)('uses dispatch evidence for busy actions in %s', async (locale) => {
  const translate: ConversationMessagesProps['t'] = (key) => webUiLocaleCatalog[locale][key] ?? key
  const zh = locale === 'zh-CN'
  const cases = [
    ['failed', 'DESKTOP_UPDATE_REQUIRED', zh ? '请一起更新' : 'Update the desktop'],
    ['failed', 'READ_TIMEOUT', zh ? '读取超时' : 'query timed out'],
    ['not_sent', 'USER_BUSY', zh ? '当前暂时无法操作，本次未执行' : 'temporarily unavailable'],
    ['sent', 'USER_BUSY', zh ? '已发送，结果未确认' : 'Sent, outcome unconfirmed'],
    ['unknown', 'USER_BUSY', zh ? '操作可能已执行，结果未确认' : 'may have run'],
    ['sent', 'PARTIAL', zh ? '部分操作已发出' : 'Only part of the action was sent'],
    ['failed', 'READBACK_FAILED', zh ? '回读失败' : 'Readback failed'],
    ['unknown', 'PARTIAL', zh ? '部分操作已发出' : 'Only part of the action was sent'],
    ['sent', 'READBACK_FAILED', zh ? '回读失败' : 'Readback failed'],
    ['unknown', 'CLEANUP_FAILED', zh ? '输入状态待确认' : 'input state'],
    ['not_sent', 'BACKGROUND_RESTORE_UNAVAILABLE', zh ? '无法在后台恢复窗口' : 'restore the window'],
    ['failed', 'WINDOW_NOT_EXPOSED', zh ? '窗口控件' : 'window controls'],
    ['unknown', 'VERIFY_REQUIRED', zh ? '上次操作结果未确认' : 'Previous outcome unconfirmed'],
    ['not_sent', 'INPUT_ISOLATED', zh ? '松开按键' : 'check again'],
    ['sent', 'ACCESS_CANCELLED', zh ? '已拒绝或取消' : 'denied or cancelled'],
    ['unknown', 'PERMISSION_REQUIRED', zh ? '系统设置' : 'System Settings'],
    ['not_sent', 'DESKTOP_QUEUE_TIMEOUT', zh ? '操作排队超时' : 'timed out in the queue'],
    ['unknown', 'RESOURCE_BUSY', zh ? '正在执行其他操作' : 'Another operation'],
    ['unknown', 'STALE_TARGET', zh ? '请重新读取' : 'Refresh the target'],
    ['unknown', 'USER_BUSY', zh ? '电脑正忙' : 'control was busy'],
    ['not_sent', 'RESOURCE_BUSY', zh ? '正在执行其他操作' : 'Another operation'],
    ['unknown', 'APP_ACCESS_REVOKED', zh ? '已撤销应用授权' : 'access was revoked'],
    ['not_sent', 'STALE_TARGET', zh ? '请重新读取' : 'Refresh the target'],
    ['not_sent', 'CONTROL_LOST', zh ? '控制连接已失效' : 'connection expired'],
    ['not_sent', 'INVALID_REQUEST', zh ? '请求无效或重复' : 'invalid or duplicated'],
    ['unknown', 'CONTROL_LOST', zh ? '操作可能已执行' : 'may have run'],
    ['confirmed', undefined, zh ? '执行完成' : 'Completed'],
  ] as const
  for (const [code, expected] of [
    ['TIMEOUT', zh ? '操作超时' : 'operation timed out'],
    ['UNSUPPORTED', zh ? '不支持该操作' : 'operation is unsupported'],
    ['private-failure-detail', zh ? '操作可能已执行' : 'may have run'],
  ] as const) {
    const node: UINode = {
      kind: 'tool',
      id: 'failure',
      seq: 1,
      toolUseId: 'cu',
      name: 'computer_use',
      summary: 'PRIVATE',
      status: 'failed',
      resultPreview: code,
      computerAction: { action: 'pressKey', phase: 'settled', outcome: 'unknown' },
    }
    await act(async () => root.render(createElement(ConversationMessages, { t: translate, nodes: [node] })))
    expect(host.textContent).toContain(expected)
    expect(host.textContent).toMatch(/do not repeat|请勿重复/i)
    expect(host.textContent).not.toMatch(/private-failure-detail|PRIVATE|not run|未执行/i)
  }
  for (const [outcome, errorCode, expected] of cases) {
    const node: UINode = {
      kind: 'tool',
      id: 'action',
      seq: 1,
      toolUseId: 'cu',
      name: 'computer_use',
      summary: 'PRIVATE',
      status: outcome === 'confirmed' ? 'completed' : 'failed',
      computerAction: { action: 'getApp', phase: 'settled', outcome, ...(errorCode ? { errorCode } : {}) },
    }
    await act(async () => root.render(createElement(ConversationMessages, { t: translate, nodes: [node] })))
    expect(host.querySelectorAll('[data-testid="tool-detail-toggle"]')).toHaveLength(1)
    expect(host.textContent).toContain(expected)
    expect(host.textContent).not.toMatch(/核对|请确认结果|please check|verify the|check the result/i)
    expect(host.textContent).not.toMatch(/PRIVATE|took control|resume|keyboard|接管|键盘|正在重新检查/i)
    if (outcome === 'sent' || outcome === 'unknown')
      expect(host.textContent).not.toMatch(/未执行|执行完成|not run|completed|temporarily unavailable/i)
    if (errorCode === 'PARTIAL' || errorCode === 'READBACK_FAILED') {
      expect(host.textContent).toMatch(/请勿重复|do not repeat/i)
      expect(host.textContent).not.toMatch(/computer\.|未执行|执行完成|not run|completed|重试|retry/i)
      expect(host.querySelector('[data-testid="tool-detail-toggle"]')?.textContent).toMatch(
        /结果未知|结果未确认|outcome unknown|outcome unconfirmed/i,
      )
    }
    if (outcome === 'confirmed') {
      await act(async () =>
        root.render(
          createElement(ConversationMessages, { t: translate, nodes: [{ ...node, status: 'running' }] }),
        ),
      )
      expect(host.textContent).not.toMatch(/执行完成|completed|checking result|正在核对结果/i)
    }
  }
})

it('shows directed scrolling and supported shortcuts, and keeps uncertain delivery distinct from success', async () => {
  const row = (
    computerAction: NonNullable<Extract<UINode, { kind: 'tool' }>['computerAction']>,
    status: 'completed' | 'cancelled' | 'failed' = 'completed',
  ): UINode => ({
    kind: 'tool',
    id: computerAction.action,
    seq: 1,
    toolUseId: computerAction.action,
    name: 'computer_use',
    summary: 'PRIVATE',
    computerAction,
    status,
  })
  const nodes = [
    row({ action: 'getCapabilities', outcome: 'confirmed' }),
    row({ action: 'listApps' }),
    row({ action: 'typeText' }),
    row({ action: 'findApps', outcome: 'failed', errorCode: 'CATALOG_TIMEOUT' }, 'failed'),
    row({ action: 'screenshot', outcome: 'confirmed' }),
    row({ action: 'scroll', detail: { deltaLinesX: 2, deltaLinesY: -3 }, outcome: 'sent' }),
    row({ action: 'pressKey', detail: { key: 'shift+Tab' }, outcome: 'confirmed' }),
    row({ action: 'sendKeyEvent', detail: { key: 'shift', direction: 'down' }, outcome: 'confirmed' }),
    row({ action: 'toggleMouse', detail: { button: 'left', direction: 'up' }, outcome: 'confirmed' }),
    row({ action: 'click', detail: { command: 'new_note' }, outcome: 'unknown' }, 'cancelled'),
    row({ action: 'getApp', detail: { open: 'open' }, outcome: 'confirmed' }, 'failed'),
    row({ action: 'getState', outcome: 'confirmed' }),
    row({ action: 'activate', outcome: 'already_satisfied' }),
    row({ action: 'invoke', outcome: 'not_applied' }),
    row({ action: 'handoff', outcome: 'paused' }, 'failed'),
    row({ action: 'listWindows', outcome: 'failed' }, 'failed'),
  ]
  await act(async () => root.render(createElement(ConversationMessages, { t, nodes })))
  const labels = Array.from(host.querySelectorAll('[data-testid="tool-detail-toggle"]'), (el) =>
    el.getAttribute('aria-label'),
  )
  expect(labels).toEqual([
    expect.stringMatching(/检查电脑控制能力.*执行完成/),
    expect.stringMatching(/执行完成/),
    expect.stringMatching(/结果未知/),
    expect.stringMatching(/查找应用.*执行失败/),
    expect.stringMatching(/截取窗口.*执行完成/),
    expect.stringMatching(/向左滚动.*2 行.*向下滚动.*3 行.*已派发/),
    expect.stringMatching(/按下快捷键.*⇧Tab.*执行完成/),
    expect.stringMatching(/按住按键.*shift.*执行完成/),
    expect.stringMatching(/松开鼠标.*执行完成/),
    expect.stringMatching(/新建备忘录.*结果未知/),
    expect.stringMatching(/打开应用.*执行失败/),
    expect.stringMatching(/读取窗口内容.*执行完成/),
    expect.stringMatching(/切换到应用.*已满足/),
    expect.stringMatching(/未生效/),
    expect.stringMatching(/已暂停/),
    expect.stringMatching(/执行失败/),
  ])
})
