/** @vitest-environment happy-dom */

import { Context } from '@agnes/cordis'
import type { UINode, UITurn } from '@agnes/protocol'
import { applicationIdentity, conversationCards, SlotRegistry } from '@agnes/web-client'
import { costDetails } from '@agnes/web-conversation/usage'
import { createExternalStore, type SnapshotSource, unmountApplication } from '@agnes/web-ui'
import { act, createElement, type ReactNode, useEffect, useState } from 'react'
import { afterEach, aroundEach, describe, expect, it, vi } from 'vitest'
import { mountTranscriptRegion } from '../src/region-slots.js'
import { zhLocaleService, zhT } from './helpers/locale.js'
import { withReactActEnvironment } from './helpers/react-act.js'

const contexts: Context[] = []
const mounts: Array<ReturnType<typeof mountTranscriptRegion>> = []

const setup = (
  options: {
    onFork?: (turn: UITurn) => Promise<void>
    pendingPrompt?: SnapshotSource<string | undefined>
  } = {},
) =>
  act(async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SlotRegistry)
    const registry = (ctx as unknown as { slots: SlotRegistry }).slots
    registry.setSession('session-a')
    const transcript = document.createElement('section')
    transcript.id = 'transcript'
    transcript.tabIndex = -1
    const button = document.createElement('button')
    document.body.append(transcript, button)
    const locale = zhLocaleService(ctx)
    const mount = mountTranscriptRegion(registry, transcript, {
      newContentButton: button,
      claim: (entry, extId) => entry.owner === extId,
      locale,
      ...options,
    })
    mounts.push(mount)
    return { registry, transcript, button, mount, locale }
  })

function measureTranscript(transcript: HTMLElement) {
  let top = 0
  let viewportHeight = 100
  const height = () => transcript.querySelectorAll('[data-node-id]').length * 100
  Object.defineProperties(transcript, {
    scrollHeight: { configurable: true, get: height },
    clientHeight: { configurable: true, get: () => viewportHeight },
    scrollTop: {
      configurable: true,
      get: () => Math.min(top, Math.max(0, height() - viewportHeight)),
      set(value: number) {
        top = Math.min(Math.max(0, value), Math.max(0, height() - viewportHeight))
      },
    },
  })
  return {
    resize(value: number) {
      viewportHeight = value
    },
  }
}

const user: UINode = {
  kind: 'user',
  id: 'user',
  seq: 1,
  content: [{ type: 'text', text: 'hello' }],
}
const say = (id: string, seq: number, text = id): UINode => ({ kind: 'assistant', id, seq, text })
const slot = (value: number): UINode =>
  ({
    kind: 'slot',
    id: 'slot',
    seq: 2,
    fill: { slot: 'tool.card.inline', extId: 'plugin-a', payload: { value } },
  }) as UINode
const tool = (status: 'running' | 'failed'): UINode =>
  ({
    kind: 'tool',
    id: 'tool',
    seq: 3,
    toolUseId: 'call-1',
    name: 'bash',
    status,
    summary: status,
  }) as UINode

const item = (transcript: HTMLElement, id: string) =>
  transcript.querySelector<HTMLElement>(`[data-node-id="${id}"]`)

const turn = (changes: Partial<UITurn> = {}): UITurn => ({
  id: 'turn:1',
  turn: 1,
  startSeq: 1,
  startedAt: '2026-09-25T00:00:00.000Z',
  status: 'running',
  nodeIds: ['user', 'assistant'],
  usage: {
    totals: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
    reasoningComplete: true,
    billingComplete: true,
    calls: [],
  },
  inherited: false,
  forkable: false,
  ...changes,
})

aroundEach(withReactActEnvironment)
afterEach(async () => {
  await act(async () => {
    while (mounts.length) mounts.pop()?.dispose()
    unmountApplication(document)
    while (contexts.length) await contexts.pop()?.fiber.dispose()
    document.body.replaceChildren()
    applicationIdentity.set(undefined)
  })
})

describe('W4a opt-in transcript node host', () => {
  it('uses only the new session’s bookmarks while a previous save is pending', async () => {
    const { transcript, registry, mount } = await setup()
    transcript.getBoundingClientRect = () => new DOMRect(0, 0, 1024, 600)
    transcript.getClientRects = () => [transcript.getBoundingClientRect()] as unknown as DOMRectList
    let finishPrevious!: () => void
    const previous = vi.fn(
      () =>
        new Promise<void>((done) => {
          finishPrevious = done
        }),
    )
    const save = vi.fn(async (_next: readonly string[]) => {})
    const other: UINode = { ...user, id: 'other', seq: 2 }
    const clickBookmark = async (index: number) => {
      const messages = transcript.querySelector<HTMLElement>('[data-agnes-conversation-messages]')
      if (!messages) throw new Error('Missing conversation')
      messages.getBoundingClientRect = () => new DOMRect(120, 0, 750, 600)
      await act(async () => {
        window.dispatchEvent(new Event('resize'))
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
      })
      const tick = await vi.waitFor(() => {
        const found = transcript.parentElement?.querySelectorAll<HTMLButtonElement>('.turn-nav-tick')[index]
        if (!found) throw new Error('Missing prompt in the navigator')
        return found
      })
      await act(async () => tick.focus())
      await act(async () => {
        const button = transcript.parentElement?.querySelector<HTMLButtonElement>(
          '[data-testid="turn-nav-bookmark"]',
        )
        if (!button) throw new Error('Missing bookmark action')
        button.click()
      })
    }
    await act(async () =>
      mount.render([user, other], undefined, { hasEarlier: false, bookmarks: [], setBookmarks: previous }),
    )
    await clickBookmark(0)
    expect(previous).toHaveBeenCalledWith(['user'])
    await act(async () => {
      registry.setSession('session-b')
      mount.render([user, other], undefined, { hasEarlier: false, bookmarks: ['other'], setBookmarks: save })
    })
    await clickBookmark(0)
    expect(save).toHaveBeenCalledWith(['other', 'user'])
    await act(async () => finishPrevious())
  })

  it('owns creation, in-place update, order, deletion and reset in one React tree', async () => {
    const pendingPrompt = createExternalStore<string | undefined>('hello')
    const { transcript, mount } = await setup({ pendingPrompt })
    const preview = () => transcript.querySelector('[data-testid="pending-first-prompt"]')
    expect(preview()?.textContent).toBe('hello')
    expect(item(transcript, 'user')).toBeNull()
    await act(async () => mount.render([slot(1), tool('running')]))
    const content = transcript.querySelector('#transcript-content')
    expect(content?.querySelector('[data-agnes-conversation-messages]')).toBeTruthy()
    const original = item(transcript, 'slot')
    expect(original?.querySelector('[data-slot-node="tool.card.inline"]')).toBeTruthy()
    await act(async () => mount.render([user, slot(2), tool('failed')]))
    expect(preview()).toBeNull()
    await act(async () => pendingPrompt.set(undefined))
    expect(item(transcript, 'slot')).toBe(original)
    expect(
      Array.from(content?.querySelectorAll('[data-node-id]') ?? []).map((el) =>
        el.getAttribute('data-node-id'),
      ),
    ).toEqual(['user', 'slot', 'tool'])
    expect(item(transcript, 'tool')?.dataset.status).toBe('failed')
    expect(item(transcript, 'tool')?.getAttribute('aria-label')).toContain(zhT('tool.status.failed'))
    await act(async () => mount.render([user, slot(2)]))
    expect(item(transcript, 'tool')).toBeNull()
    await act(async () => mount.reset())
    expect(content?.querySelectorAll('[data-node-id]')).toHaveLength(0)
  })

  it('preserves the slot card through updates, then unmounts on deletion and region disposal', async () => {
    const { registry, transcript, mount } = await setup()
    const lifecycle: string[] = []
    function Card({ fill }: { fill: { payload: { value: number } } }) {
      const [count, setCount] = useState(0)
      useEffect(() => {
        lifecycle.push('mount')
        return () => {
          lifecycle.push('unmount')
        }
      }, [])
      return createElement(
        'button',
        { type: 'button', onClick: () => setCount(count + 1) },
        `${fill.payload.value}:${count}`,
      )
    }
    await act(async () => mount.render([slot(1)]))
    const host = item(transcript, 'slot')?.querySelector<HTMLElement>('[data-agnes-region="slot-card"]')
    expect(host?.textContent).toContain('此卡片的插件未就绪')
    const wrongOwner = await act(async () =>
      registry.register('tool.card.inline', Card as never, { owner: 'plugin-b', id: 'wrong-owner' }),
    )
    expect(host?.textContent).toContain('此卡片的插件未就绪')
    const off = await act(async () => {
      wrongOwner()
      return registry.register('tool.card.inline', Card as never, { owner: 'plugin-a', id: 'card' })
    })
    expect(host?.querySelector('button')?.textContent).toBe('1:0')
    const button = host?.querySelector('button')
    await act(async () => button?.click())
    await act(async () => mount.render([user, slot(2)]))
    expect(item(transcript, 'slot')?.querySelector('[data-agnes-region="slot-card"]')).toBe(host)
    expect(host?.querySelector('button')).toBe(button)
    expect(button?.textContent).toBe('2:1')
    await act(async () => off())
    expect(host?.textContent).toContain('此卡片的插件未就绪')
    expect(lifecycle).toEqual(['mount', 'unmount'])
    await act(async () => mount.render([user]))
    expect(item(transcript, 'slot')).toBeNull()
    const offAgain = await act(async () => {
      const unregister = registry.register('tool.card.inline', Card as never, {
        owner: 'plugin-a',
        id: 'again',
      })
      mount.render([slot(3)])
      return unregister
    })
    expect(lifecycle).toEqual(['mount', 'unmount', 'mount'])
    await act(async () => mount.reset())
    expect(lifecycle).toEqual(['mount', 'unmount', 'mount', 'unmount'])
    await act(async () => mount.render([slot(4)]))
    expect(lifecycle).toEqual(['mount', 'unmount', 'mount', 'unmount', 'mount'])
    await act(async () => mount.dispose())
    expect(lifecycle).toEqual(['mount', 'unmount', 'mount', 'unmount', 'mount', 'unmount'])
    await act(async () => offAgain())
  })

  it('exposes native, parent and child DSH datasets and restores native fallback', async () => {
    const { registry, transcript, mount } = await setup()
    await act(async () => mount.render([tool('running')]))
    const article = item(transcript, 'tool')
    expect(article?.querySelector('[data-agnes-timeline-native]')).toBeTruthy()
    expect(article?.querySelector('[data-agnes-dsh-slot="tool.call.toolview"]')).toBeTruthy()
    expect(article?.querySelector('[data-agnes-dsh-children="tool.call.toolview"]')).toBeTruthy()
    const off = await act(async () =>
      registry.register(
        { name: 'tool.call.toolview', key: 'bash', id: 'view' },
        ({ owner }: { owner: { block: { status: string } } }) =>
          createElement('div', { id: 'view' }, owner.block.status),
      ),
    )
    expect(article?.querySelector('#view')?.textContent).toBe('running')
    await act(async () => mount.render([tool('failed')]))
    expect(article?.querySelector('#view')?.textContent).toBe('failed')
    await act(async () => off())
    expect(article?.querySelector('#view')).toBeNull()
    expect(article?.querySelector<HTMLElement>('[data-agnes-timeline-native]')?.hidden).toBe(false)
    const offChild = await act(async () =>
      registry.register({ name: 'tool.view.cordis', key: 'bash', id: 'child' }, () =>
        createElement('div', { id: 'child' }, 'child'),
      ),
    )
    expect(article?.querySelector('#child')?.textContent).toBe('child')
    await act(async () => offChild())
    expect(article?.querySelector('#child')).toBeNull()
    await act(async () => mount.render([{ kind: 'assistant', id: 'assistant', seq: 4, text: 'answer' }]))
    const assistant = item(transcript, 'assistant')
    expect(assistant?.querySelector('[data-agnes-dsh-slot="conversation.chat.node"]')).toBeTruthy()
    expect(assistant?.querySelector('[data-agnes-dsh-children="conversation.chat.node"]')).toBeTruthy()
    const offActions = await act(async () =>
      registry.register({ name: 'conversation.chat.assistant-actions', id: 'actions' }, () =>
        createElement('button', { id: 'actions', type: 'button' }, 'action'),
      ),
    )
    expect(assistant?.querySelector('#actions')?.textContent).toBe('action')
    await act(async () => offActions())
  })

  it('projects turn status, process, attention, final answer and orphan order', async () => {
    const { transcript, mount } = await setup()
    const assistant: UINode = {
      kind: 'assistant',
      id: 'assistant',
      seq: 2,
      text: '',
      thinking: '分析中',
      streaming: true,
    }
    const approval: UINode = {
      kind: 'approval',
      id: 'approval',
      seq: 3,
      state: 'pending',
      summary: '需要授权',
      risk: 'unknown',
      options: ['allow_once', 'reject_once'],
    }
    const orphan: UINode = { kind: 'assistant', id: 'orphan', seq: 4, text: '游离消息' }
    const nodes = [user, assistant, approval, orphan]
    const running = turn({ nodeIds: ['user', 'assistant', 'approval'] })
    await act(async () => mount.render(nodes, [running]))
    const shell = transcript.querySelector<HTMLElement>('.conversation-turn')
    expect(shell?.dataset.turnId).toBe(running.id)
    expect(shell?.dataset.status).toBe('running')
    expect(shell?.querySelector('.turn-process .agh-disclosure-summary')?.textContent).toContain('等待审批')
    expect(shell?.querySelector('.turn-attention')?.textContent).toContain('需要授权')
    expect(transcript.querySelector('.timeline-unassigned')?.textContent).toContain('游离消息')
    expect(
      [...transcript.querySelectorAll('[data-node-id]')].map((el) => el.getAttribute('data-node-id')),
    ).toEqual(['user', 'assistant', 'approval', 'orphan'])
    await act(async () =>
      mount.render(
        [user, assistant, tool('running')],
        [turn({ status: 'waiting', nodeIds: ['user', 'assistant', 'tool'] })],
      ),
    )
    expect(shell?.querySelector('.turn-process .agh-disclosure-summary')?.textContent).toContain('等待处理')
    await act(async () =>
      mount.render([user, assistant, tool('running')], [turn({ nodeIds: ['user', 'assistant', 'tool'] })]),
    )
    expect(shell?.querySelector('.turn-process .agh-disclosure-summary')?.textContent).toContain(
      '正在执行工具',
    )
    for (const status of ['completed', 'failed', 'cancelled'] as const) {
      await act(async () =>
        mount.render(
          [user, { ...assistant, text: '最终回答', streaming: false }, tool('failed')],
          [turn({ status, nodeIds: ['user', 'assistant', 'tool'], finalAssistantId: 'assistant' })],
        ),
      )
      expect(shell?.dataset.status).toBe(status)
      expect(shell?.querySelector('.turn-final')?.textContent).toContain('最终回答')
      expect(shell?.querySelector('.turn-step .thinking-content')?.textContent).toContain('分析中')
      expect(shell?.querySelectorAll('.thinking')).toHaveLength(1)
    }
  })

  it('shows each windowed node once under its last declared turn owner', async () => {
    const { transcript, mount } = await setup()
    const shared = say('shared', 2, 'shared answer')
    const orphan = say('orphan', 3, 'outside every turn')
    await act(async () =>
      mount.render(
        [user, shared, orphan],
        [
          turn({ id: 'turn:1', nodeIds: ['user', 'shared'] }),
          turn({ id: 'turn:2', turn: 2, startSeq: 2, nodeIds: ['shared', 'outside-window'] }),
        ],
      ),
    )
    expect(transcript.querySelector('[data-turn-id="turn:1"] [data-node-id="shared"]')).toBeNull()
    expect(transcript.querySelector('[data-turn-id="turn:2"] [data-node-id="shared"]')).toBeTruthy()
    expect(transcript.querySelector('[data-node-id="outside-window"]')).toBeNull()
    expect(transcript.querySelector('.timeline-unassigned [data-node-id="orphan"]')).toBeTruthy()
    expect(
      [...transcript.querySelectorAll('[data-node-id]')].map((node) => node.getAttribute('data-node-id')),
    ).toEqual(['user', 'shared', 'orphan'])
    await act(async () =>
      mount.render(
        [user, shared, orphan],
        [
          turn({ id: 'turn:1', nodeIds: ['user', 'shared'] }),
          turn({ id: 'turn:2', turn: 2, startSeq: 2, nodeIds: ['outside-window'] }),
        ],
      ),
    )
    expect(transcript.querySelector('[data-turn-id="turn:1"] [data-node-id="shared"]')).toBeTruthy()
    expect(transcript.querySelectorAll('[data-node-id="shared"]')).toHaveLength(1)
  })

  it('keeps the final article, selection, focus and manual process preference across settlement', async () => {
    const { transcript, mount } = await setup()
    const assistant: UINode = {
      kind: 'assistant',
      id: 'assistant',
      seq: 2,
      text: '稳定段落\n\n后续输出',
      streaming: true,
    }
    const running = turn()
    await act(async () => mount.render([user, assistant], [running]))
    const article = item(transcript, 'assistant')
    const paragraph = article?.querySelector('.node-body p')
    const summary = transcript.querySelector<HTMLElement>('.turn-process .agh-disclosure-summary')
    const details = transcript.querySelector<HTMLElement>('.turn-process')
    expect(details?.dataset.open).toBe('true')
    await act(async () => summary?.click())
    expect(details?.dataset.open).toBe('false')
    await act(async () => mount.render([user, assistant], [running]))
    expect(details?.dataset.open).toBe('false')
    const range = document.createRange()
    range.selectNodeContents(paragraph?.firstChild ?? transcript)
    await act(async () => {
      document.getSelection()?.removeAllRanges()
      document.getSelection()?.addRange(range)
      summary?.focus()
    })
    await act(async () =>
      mount.render(
        [user, { ...assistant, streaming: false }],
        [turn({ status: 'completed', finalAssistantId: 'assistant', endedAt: '2026-09-25T00:00:01.000Z' })],
      ),
    )
    expect(item(transcript, 'assistant')).toBe(article)
    expect(transcript.querySelector('.turn-final .node-body p')).toBe(paragraph)
    expect(document.getSelection()?.toString()).toBe('稳定段落')
    expect(document.activeElement).toBe(summary)
    expect(details?.dataset.open).toBe('false')
    await act(async () => summary?.click())
    await act(async () =>
      mount.render(
        [user, { ...assistant, streaming: false }],
        [turn({ status: 'completed', finalAssistantId: 'assistant' })],
      ),
    )
    expect(details?.dataset.open).toBe('true')
  })

  it('keeps selected thinking in place when the turn settles: reasoning is its own step', async () => {
    const { transcript, mount } = await setup()
    const thinking: UINode = {
      kind: 'assistant',
      id: 'assistant',
      seq: 2,
      text: '',
      thinking: '分析中',
      streaming: true,
    }
    await act(async () => mount.render([user, thinking], [turn()]))
    const article = item(transcript, 'assistant')
    // The thought is a step of the process, beside the article it belongs to, from the start.
    expect(article?.querySelector('.thinking-content')).toBeNull()
    const step = transcript.querySelector<HTMLElement>('.turn-step .thinking')
    const toggle = step?.querySelector<HTMLButtonElement>('[data-testid="thinking-toggle"]')
    expect(toggle?.dataset.state).toBe('running')
    expect(toggle?.querySelector('.activity-target')?.textContent).toBe('分析中')
    await act(async () => toggle?.click())
    expect(toggle?.getAttribute('aria-expanded')).toBe('true')
    const thought = step?.querySelector<HTMLElement>('.thinking-content p')
    const selection = document.getSelection()
    const range = document.createRange()
    range.selectNodeContents(thought?.firstChild ?? transcript)
    await act(async () => {
      selection?.removeAllRanges()
      selection?.addRange(range)
    })
    await act(async () =>
      mount.render(
        [user, { ...thinking, text: '最终回答', streaming: false }],
        [turn({ status: 'completed', finalAssistantId: 'assistant' })],
      ),
    )
    expect(item(transcript, 'assistant')).toBe(article)
    expect(transcript.querySelector('.turn-step .thinking')).toBe(step)
    expect(step?.querySelector('.thinking-content p')).toBe(thought)
    expect(selection?.toString()).toBe('分析中')
    expect(toggle?.getAttribute('aria-expanded')).toBe('true')
    expect(toggle?.dataset.state).toBeUndefined()
    await act(async () => {
      selection?.removeAllRanges()
      document.dispatchEvent(new Event('selectionchange'))
    })
    expect(transcript.querySelectorAll('.thinking')).toHaveLength(1)
    expect(article?.querySelector('.thinking-content')).toBeNull()
    expect(article?.textContent).toContain('最终回答')
  })

  it('reuses Web message actions for settled copy and fork availability', async ({ onTestFinished }) => {
    let finishFork: (() => void) | undefined
    const onFork = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishFork = resolve
        }),
    )
    const writeText = vi.fn(async () => undefined)
    const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    onTestFinished(() => {
      if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard)
      else Reflect.deleteProperty(navigator, 'clipboard')
    })
    const { transcript, mount } = await setup({ onFork })
    const assistant: UINode = { kind: 'assistant', id: 'assistant', seq: 2, text: '复制这段' }
    const running = turn({ finalAssistantId: 'assistant', forkable: true })
    await act(async () => mount.render([user, assistant], [running]))
    const footer = transcript.querySelector<HTMLElement>('.turn-footer')
    const copy = footer?.querySelector<HTMLButtonElement>('[aria-label="复制回答"]')
    const fork = footer?.querySelector<HTMLButtonElement>('[aria-label="分支到新聊天"]')
    expect(footer?.hidden).toBe(true)
    expect(copy?.disabled).toBe(false)
    await act(async () =>
      mount.render(
        [user, assistant],
        [
          turn({
            status: 'completed',
            finalAssistantId: 'assistant',
            forkable: true,
            endedAt: '2026-09-25T00:00:01.000Z',
            durationMs: 1000,
          }),
        ],
      ),
    )
    expect(footer?.hidden).toBe(false)
    expect(copy?.disabled).toBe(false)
    expect(fork?.disabled).toBe(false)
    await act(async () => copy?.click())
    expect(writeText).toHaveBeenCalledWith('复制这段')
    await act(async () => fork?.click())
    expect(onFork).toHaveBeenCalledTimes(1)
    expect(fork?.disabled).toBe(true)
    await act(async () => finishFork?.())
    expect(fork?.disabled).toBe(false)
    await act(async () =>
      mount.render(
        [user, assistant],
        [
          turn({
            status: 'failed',
            finalAssistantId: 'assistant',
            forkable: false,
          }),
        ],
      ),
    )
    expect(copy?.disabled).toBe(false)
    expect(fork?.hidden).toBe(true)
    await act(async () =>
      mount.render([user], [turn({ status: 'cancelled', finalAssistantId: 'assistant' })]),
    )
    expect(copy?.disabled).toBe(true)
    const withoutCallback = await setup()
    await act(async () =>
      withoutCallback.mount.render(
        [user, assistant],
        [
          turn({
            status: 'completed',
            finalAssistantId: 'assistant',
            forkable: true,
          }),
        ],
      ),
    )
    const unavailable = withoutCallback.transcript.querySelector<HTMLButtonElement>(
      '[aria-label="分支到新聊天"]',
    )
    expect(unavailable?.hidden).toBe(false)
    expect(unavailable?.disabled).toBe(true)
  })

  it('stops the active clock on terminal state, reset and unmount, and retains no-turn display', async () => {
    const setClock = vi.spyOn(globalThis, 'setInterval')
    const clearClock = vi.spyOn(globalThis, 'clearInterval')
    const visibility = vi.spyOn(document, 'visibilityState', 'get')
    const now = vi.spyOn(Date, 'now')
    try {
      const { transcript, mount } = await setup()
      await act(async () => mount.render([user], [turn({ nodeIds: ['user'] })]))
      const activeLabel = transcript.querySelector('.turn-status')?.textContent
      const tick = setClock.mock.calls.find(([, delay]) => delay === 1000)?.[0]
      now.mockReturnValue(Date.parse('2026-09-25T00:00:10.000Z'))
      visibility.mockReturnValue('hidden')
      await act(async () => tick?.())
      expect(transcript.querySelector('.turn-status')?.textContent).toBe(activeLabel)
      visibility.mockReturnValue('visible')
      await act(async () => tick?.())
      expect(transcript.querySelector('.turn-status')?.textContent).toMatch(/ · 10 秒$/)
      const clock = setClock.mock.results.find(
        (result, index) => setClock.mock.calls[index]?.[1] === 1000 && result.type === 'return',
      )?.value
      expect(clock).toBeDefined()
      await act(async () => mount.render([user], [turn({ status: 'completed', nodeIds: ['user'] })]))
      expect(clearClock).toHaveBeenCalledWith(clock)
      await act(async () => mount.render([user]))
      expect(transcript.querySelector('.conversation-turn')).toBeNull()
      expect(item(transcript, 'user')).toBeTruthy()
      await act(async () => mount.render([user], [turn({ nodeIds: ['user'] })]))
      const nextClock = setClock.mock.results.at(-1)?.value
      await act(async () => mount.reset())
      expect(clearClock).toHaveBeenCalledWith(nextClock)
      await act(async () => mount.render([user], [turn({ nodeIds: ['user'] })]))
      const lastClock = setClock.mock.results.at(-1)?.value
      await act(async () => mount.dispose())
      expect(clearClock).toHaveBeenCalledWith(lastClock)
    } finally {
      now.mockRestore()
      visibility.mockRestore()
      setClock.mockRestore()
      clearClock.mockRestore()
    }
  })

  it('keeps an empty streaming assistant and a terminal turn without a final answer non-actionable', async () => {
    const { transcript, mount } = await setup()
    const empty: UINode = { kind: 'assistant', id: 'assistant', seq: 2, text: '', streaming: true }
    await act(async () => mount.render([user, empty], [turn()]))
    expect(item(transcript, 'assistant')?.hidden).toBe(true)
    expect(transcript.querySelector<HTMLElement>('.turn-status')?.hidden).toBe(false)
    expect(transcript.querySelector<HTMLElement>('.turn-footer')?.hidden).toBe(true)
    await act(async () => mount.render([user, { ...empty, streaming: false }], [turn({ status: 'failed' })]))
    expect(transcript.querySelector<HTMLElement>('.conversation-turn')?.dataset.status).toBe('failed')
    expect(transcript.querySelector<HTMLElement>('.turn-footer')?.hidden).toBe(true)
    expect(transcript.querySelectorAll('[data-node-id="assistant"]')).toHaveLength(0)
    const terminal = turn({ status: 'completed', finalAssistantId: 'assistant' })
    await act(async () => mount.render([user], [terminal]))
    expect(transcript.querySelector<HTMLButtonElement>('[aria-label="复制回答"]')?.disabled).toBe(true)
    await act(async () => mount.render([user, say('assistant', 2, '迟到的最终正文')], [terminal]))
    expect(transcript.querySelector('.turn-final')?.textContent).toContain('迟到的最终正文')
    expect(transcript.querySelector<HTMLButtonElement>('[aria-label="复制回答"]')?.disabled).toBe(false)
    expect(transcript.querySelectorAll('[data-node-id="assistant"]')).toHaveLength(1)
  })

  it('refreshes global turn-tail contributions while an unrelated historical turn stays mounted', async () => {
    const { registry, transcript, mount } = await setup()
    let historyRenders = 0
    const removeProbe = await act(async () =>
      conversationCards.register({
        id: 'history-render-probe',
        order: -1,
        matches: (card) => card.kind === 'conversation.node' && (card.data as UINode).id === 'old',
        component: ({ context }) => {
          historyRenders++
          return context.data as ReactNode
        },
      }),
    )
    const remove = await act(async () =>
      registry.register(
        {
          name: 'conversation.chat.turnTail',
          id: 'global-history',
          select: (owner) => owner,
        },
        ({ selected }: { selected: unknown }) => {
          const view = selected as { turn: UITurn; nodes: readonly UINode[] }
          return createElement(
            'output',
            { 'data-history-tail': view.turn.id },
            view.nodes
              .filter((node) => node.kind === 'assistant')
              .map((node) => node.text)
              .join('|'),
          )
        },
      ),
    )
    try {
      const history = turn({ status: 'completed', nodeIds: ['user', 'old'], finalAssistantId: 'old' })
      const live = turn({ id: 'turn:2', turn: 2, nodeIds: ['live'] })
      await act(async () =>
        mount.render([user, say('old', 2, 'history'), say('live', 3, 'one')], [history, live]),
      )
      const old = item(transcript, 'old')
      const tail = transcript.querySelector('[data-history-tail="turn:1"]')
      expect(tail?.textContent).toBe('history|one')
      const renders = historyRenders
      await act(async () =>
        mount.render(
          structuredClone([user, say('old', 2, 'history'), say('live', 3, 'two')]),
          structuredClone([history, live]),
        ),
      )
      expect(item(transcript, 'old')).toBe(old)
      expect(transcript.querySelector('[data-history-tail="turn:1"]')).toBe(tail)
      expect(tail?.textContent).toBe('history|two')
      expect(historyRenders).toBe(renders)
      await act(async () =>
        mount.render(
          [user, say('old', 2, 'history'), say('live', 3, 'two'), say('new-answer', 4, 'three')],
          [
            history,
            live,
            turn({
              id: 'turn:3',
              turn: 3,
              status: 'completed',
              nodeIds: ['new-answer'],
              finalAssistantId: 'new-answer',
            }),
          ],
        ),
      )
      expect(tail?.textContent).toBe('history|two|three')
      expect(historyRenders).toBe(renders)
      await act(async () => {
        applicationIdentity.set({
          revision: 1,
          status: 'active',
          assets: {},
          selection: null,
          candidates: [],
          effective: { id: 'updated', brand: { name: { en: 'Updated Harness' } } },
        })
      })
      expect(transcript.querySelector('.process-name')?.textContent).toBe('Updated Harness')
      await act(async () => applicationIdentity.set(undefined))
    } finally {
      await act(async () => {
        remove()
        removeProbe()
      })
    }
  })

  it('keeps a claimed process card mounted while a streamed answer becomes final', async () => {
    const { registry, transcript, mount } = await setup()
    const lifecycle: string[] = []
    function Card() {
      const [count, setCount] = useState(0)
      useEffect(() => {
        lifecycle.push('mount')
        return () => {
          lifecycle.push('unmount')
        }
      }, [])
      return createElement('button', { type: 'button', onClick: () => setCount(count + 1) }, `${count}`)
    }
    const off = await act(async () =>
      registry.register('tool.card.inline', Card as never, { owner: 'plugin-a', id: 'card' }),
    )
    const assistant: UINode = {
      kind: 'assistant',
      id: 'assistant',
      seq: 3,
      text: '最终回答',
      streaming: true,
    }
    const active = turn({ nodeIds: ['user', 'slot', 'assistant'] })
    await act(async () => mount.render([user, slot(1), assistant], [active]))
    const card = item(transcript, 'slot')?.querySelector<HTMLButtonElement>('button')
    const answer = item(transcript, 'assistant')
    await act(async () => card?.click())
    expect(card?.textContent).toBe('1')
    await act(async () =>
      mount.render(
        [user, slot(2), { ...assistant, streaming: false }],
        [
          turn({
            status: 'completed',
            nodeIds: ['user', 'slot', 'assistant'],
            finalAssistantId: 'assistant',
          }),
        ],
      ),
    )
    expect(item(transcript, 'slot')?.querySelector('button')).toBe(card)
    expect(card?.textContent).toBe('1')
    expect(item(transcript, 'assistant')).toBe(answer)
    expect(lifecycle).toEqual(['mount'])
    await act(async () => mount.reset())
    expect(lifecycle).toEqual(['mount', 'unmount'])
    await act(async () => off())
  })

  it('renders a node claimed by two turn records only once in the last owning turn', async () => {
    const { transcript, mount } = await setup()
    const assistant: UINode = { kind: 'assistant', id: 'assistant', seq: 2, text: '唯一回答' }
    await act(async () =>
      mount.render(
        [user, assistant],
        [
          turn({ id: 'turn:old', nodeIds: ['user', 'assistant'] }),
          turn({
            id: 'turn:new',
            turn: 2,
            nodeIds: ['assistant'],
            finalAssistantId: 'assistant',
            status: 'completed',
          }),
        ],
      ),
    )
    expect(transcript.querySelectorAll('[data-node-id="assistant"]')).toHaveLength(1)
    expect(transcript.querySelector('[data-turn-id="turn:new"] .turn-final')?.textContent).toContain(
      '唯一回答',
    )
  })

  it('follows the bottom until a reader scrolls away, then offers and clears new content', async () => {
    const { transcript, button, mount } = await setup()
    measureTranscript(transcript)
    const tail = [say('b', 2), say('c', 3)]
    await act(async () => mount.render(tail))
    expect(transcript.scrollTop).toBe(100)
    transcript.scrollTop = 60
    await act(async () => transcript.dispatchEvent(new Event('scroll')))
    const history = [say('a', 1), ...tail]
    await act(async () => mount.render(history))
    expect(transcript.scrollTop).toBe(200)
    expect(button.hidden).toBe(true)
    transcript.scrollTop = 20
    await act(async () => transcript.dispatchEvent(new Event('scroll')))
    expect(button.hidden).toBe(false)
    const live: UINode = { kind: 'assistant', id: 'd', seq: 4, text: 'one', streaming: true }
    await act(async () => mount.render([...history, live]))
    expect(transcript.scrollTop).toBe(20)
    await act(async () => mount.render([...history, { ...live, text: 'one two' }]))
    expect(transcript.scrollTop).toBe(20)
    expect(button.hidden).toBe(false)
    await act(async () => button.click())
    expect(transcript.scrollTop).toBe(300)
    expect(button.hidden).toBe(true)
    expect(document.activeElement).toBe(transcript)
    await act(async () => mount.render([say('a', 1), say('b', 2), say('c', 3), say('d', 4), say('e', 5)]))
    expect(transcript.scrollTop).toBe(400)
    transcript.scrollTop = 250
    await act(async () => transcript.dispatchEvent(new Event('scroll')))
    expect(button.hidden).toBe(false)
    transcript.scrollTop = 400
    await act(async () => transcript.dispatchEvent(new Event('scroll')))
    expect(button.hidden).toBe(true)
    await act(async () =>
      mount.render([say('a', 1), say('b', 2), say('c', 3), say('d', 4), say('e', 5), say('f', 6)]),
    )
    expect(transcript.scrollTop).toBe(500)
  })

  it('keeps following after an external approval or panel changes the viewport', async () => {
    const { transcript, mount } = await setup()
    const measured = measureTranscript(transcript)
    await act(async () => mount.render([say('a', 1), say('b', 2), say('c', 3)]))
    expect(transcript.scrollTop).toBe(200)
    measured.resize(50)
    await act(async () => mount.pinToBottom())
    expect(transcript.scrollTop).toBe(250)
    await act(async () => mount.render([say('a', 1), say('b', 2), say('c', 3), say('d', 4)]))
    expect(transcript.scrollTop).toBe(350)
  })

  it('loads one earlier page at a time and preserves the reader anchor across prepend and replay', async () => {
    const { transcript, button, mount } = await setup()
    measureTranscript(transcript)
    let finishLoad: (() => void) | undefined
    const loadEarlier = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishLoad = resolve
        }),
    )
    const tail = [say('c', 3), say('d', 4), say('e', 5)]
    await act(async () => mount.render(tail, [], { hasEarlier: true, loadEarlier }))
    const earlier = transcript.querySelector<HTMLElement>('.transcript-earlier')
    const loadButton = earlier?.querySelector<HTMLButtonElement>('button')
    expect(earlier?.hidden).toBe(false)
    transcript.scrollTop = 20
    await act(async () => {
      transcript.dispatchEvent(new Event('scroll'))
      loadButton?.click()
      loadButton?.click()
    })
    await act(async () => mount.render(tail, [], { hasEarlier: true, loadEarlier }))
    await act(async () => loadButton?.click())
    expect(loadEarlier).toHaveBeenCalledTimes(1)
    await act(async () => finishLoad?.())
    const old = item(transcript, 'c')
    const all = [say('a', 1), say('b', 2), ...tail]
    await act(async () => mount.render(all, [], { hasEarlier: false }))
    expect(earlier?.hidden).toBe(true)
    expect(transcript.scrollTop).toBe(220)
    expect(item(transcript, 'c')).toBe(old)
    expect(
      [...transcript.querySelectorAll('[data-node-id]')].map((node) => node.getAttribute('data-node-id')),
    ).toEqual(['a', 'b', 'c', 'd', 'e'])
    await act(async () => mount.render(all, [], { hasEarlier: false }))
    expect(transcript.querySelectorAll('[data-node-id]')).toHaveLength(5)
    expect(transcript.scrollTop).toBe(220)
    expect(button.hidden).toBe(false)
  })

  it('restores the reader position after a prepend without a smooth-scroll animation', async () => {
    const { transcript, mount } = await setup()
    measureTranscript(transcript)
    // A skin may enable smooth scrolling on the transcript.
    transcript.style.scrollBehavior = 'smooth'
    const measured = Object.getOwnPropertyDescriptor(transcript, 'scrollTop')
    const writes: { top: number; behavior: string }[] = []
    Object.defineProperty(transcript, 'scrollTop', {
      configurable: true,
      get: () => measured?.get?.call(transcript),
      set(value: number) {
        writes.push({ top: value, behavior: transcript.style.scrollBehavior })
        measured?.set?.call(transcript, value)
      },
    })
    const tail = [say('c', 3), say('d', 4), say('e', 5)]
    await act(async () => mount.render(tail, [], { hasEarlier: true, loadEarlier: vi.fn() }))
    transcript.scrollTop = 20
    await act(async () => transcript.dispatchEvent(new Event('scroll')))
    writes.length = 0
    await act(async () => mount.render([say('a', 1), say('b', 2), ...tail], [], { hasEarlier: false }))
    expect(writes).toEqual([{ top: 220, behavior: 'auto' }])
    expect(transcript.style.scrollBehavior).toBe('smooth')
  })

  it('keeps a new history request locked when a pre-reset request settles', async () => {
    const { transcript, mount } = await setup()
    let finishOld: (() => void) | undefined
    let finishNew: (() => void) | undefined
    const oldLoad = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishOld = resolve
        }),
    )
    const newLoad = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishNew = resolve
        }),
    )
    await act(async () => mount.render([say('old', 1)], [], { hasEarlier: true, loadEarlier: oldLoad }))
    await act(async () => transcript.querySelector<HTMLButtonElement>('.transcript-earlier button')?.click())
    expect(oldLoad).toHaveBeenCalledTimes(1)
    await act(async () => mount.reset())
    await act(async () => mount.render([say('new', 1)], [], { hasEarlier: true, loadEarlier: newLoad }))
    const button = transcript.querySelector<HTMLButtonElement>('.transcript-earlier button')
    await act(async () => button?.click())
    expect(newLoad).toHaveBeenCalledTimes(1)
    await act(async () => finishOld?.())
    await act(async () => button?.click())
    expect(newLoad).toHaveBeenCalledTimes(1)
    await act(async () => finishNew?.())
    await act(async () => button?.click())
    expect(newLoad).toHaveBeenCalledTimes(2)
    await act(async () => finishNew?.())
  })

  it('keeps a fire-and-forget history callback locked until another projection arrives', async () => {
    const { transcript, mount } = await setup()
    const loadEarlier = vi.fn(() => undefined)
    const nodes = [say('c', 3)]
    await act(async () => mount.render(nodes, [], { hasEarlier: true, loadEarlier }))
    const button = transcript.querySelector<HTMLButtonElement>('.transcript-earlier button')
    await act(async () => button?.click())
    await act(async () => button?.click())
    expect(loadEarlier).toHaveBeenCalledTimes(1)
    await act(async () => mount.render(nodes, [], { hasEarlier: true, loadEarlier }))
    await act(async () => button?.click())
    expect(loadEarlier).toHaveBeenCalledTimes(2)
  })

  it('releases the history lock after a failed page and cleans the observer on unmount', async () => {
    const observed: Array<{ disconnect: ReturnType<typeof vi.fn>; notify: () => void }> = []
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        disconnect = vi.fn()
        notify: () => void
        constructor(callback: IntersectionObserverCallback) {
          this.notify = () => callback([{ isIntersecting: true } as IntersectionObserverEntry], this as never)
          observed.push(this)
        }
        observe() {}
      },
    )
    try {
      const { transcript, button, mount } = await setup()
      const loadEarlier = vi
        .fn()
        .mockRejectedValueOnce(new Error('temporary history failure'))
        .mockResolvedValueOnce(undefined)
      await act(async () => mount.render([say('a', 1)], [], { hasEarlier: true, loadEarlier }))
      // The history sentinel is one of the observers; the others ignore a foreign entry.
      await act(async () => {
        for (const observer of observed) observer.notify()
      })
      await act(async () =>
        transcript.querySelector<HTMLButtonElement>('.transcript-earlier button')?.click(),
      )
      expect(loadEarlier).toHaveBeenCalledTimes(2)
      await act(async () => mount.dispose())
      expect(observed.length).toBeGreaterThan(0)
      for (const observer of observed) expect(observer.disconnect).toHaveBeenCalledTimes(1)
      const focus = vi.spyOn(transcript, 'focus')
      await act(async () => button.click())
      expect(focus).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('resets history, follow state and reused node IDs when the selected session changes', async () => {
    const { registry, transcript, button, mount } = await setup()
    measureTranscript(transcript)
    await act(async () =>
      mount.render([say('same', 1, 'old'), say('b', 2), say('c', 3)], [], {
        hasEarlier: true,
        loadEarlier: () => undefined,
      }),
    )
    const previous = item(transcript, 'same')
    transcript.scrollTop = 20
    await act(async () => transcript.dispatchEvent(new Event('scroll')))
    expect(button.hidden).toBe(false)
    await act(async () => {
      registry.setSession('session-b')
      mount.reset()
    })
    await act(async () => mount.render([say('same', 1, 'new')], [], { hasEarlier: false }))
    expect(item(transcript, 'same')).not.toBe(previous)
    expect(item(transcript, 'same')?.textContent).toContain('new')
    expect(transcript.querySelectorAll('[data-node-id]')).toHaveLength(1)
    expect(transcript.querySelector<HTMLElement>('.transcript-earlier')?.hidden).toBe(true)
    expect(transcript.scrollTop).toBe(0)
    expect(button.hidden).toBe(true)
  })
})

it('preserves complete React cost details, focus and order through the opt-in timeline and resets session state', async () => {
  const { registry, transcript, mount } = await setup()
  const cost: Extract<UINode, { kind: 'cost' }> = {
    kind: 'cost',
    id: 'cost',
    seq: 3,
    source: 'estimated',
    purpose: 'inference',
    tokens: { input: 1234, output: 20, cacheRead: 10, cacheWrite: 0, reasoning: 5 },
    billing: { usdMicros: 125, source: 'estimated', subscription: false },
    credits: 0.25,
    model: 'model',
    timing: { ttftMs: 0, durationMs: 2000 },
  }
  type Usage = NonNullable<UITurn['usage']>
  const call: Usage['calls'][number] = {
    id: 'call:1',
    seq: 3,
    purpose: 'inference' as const,
    model: 'model',
    creditSource: 'estimated' as const,
    ...(cost.tokens ? { tokens: cost.tokens } : {}),
    ...(cost.billing ? { billing: cost.billing } : {}),
    ...(cost.credits === undefined ? {} : { credits: cost.credits }),
    ...(cost.timing ? { timing: cost.timing } : {}),
  }
  const disclosed = (
    next: typeof call,
    source: 'estimated' | 'gateway',
  ): Extract<UINode, { kind: 'cost' }> => ({
    kind: 'cost',
    id: next.id,
    seq: next.seq,
    source,
    purpose: next.purpose,
    model: next.model,
    ...(next.tokens ? { tokens: next.tokens } : {}),
    ...(next.billing ? { billing: next.billing } : {}),
    ...(next.credits === undefined ? {} : { credits: next.credits }),
    ...(next.timing ? { timing: next.timing } : {}),
    ...('interrupted' in next && next.interrupted ? { interrupted: true } : {}),
  })
  const usageFor = (next: typeof call): Usage => ({
    totals: { input: 1234, output: 20, cacheRead: 10, cacheWrite: 0, reasoning: 5 },
    reasoningComplete: true,
    billingComplete: true,
    calls: [next],
    ...(next.billing ? { cost: next.billing } : {}),
    ...(next.credits === undefined || next.creditSource === 'unknown'
      ? {}
      : { credits: { amount: next.credits, source: next.creditSource, complete: true } }),
  })
  const running = turn({ nodeIds: ['user', 'assistant', 'cost'], usage: usageFor(call) })
  await act(async () => mount.render([user, say('assistant', 2), cost], [running]))
  expect(item(transcript, 'cost')).toBeNull()
  const completed = {
    ...running,
    status: 'completed' as const,
    finalAssistantId: 'assistant',
    usage: usageFor(call),
  }
  await act(async () => mount.render([user, say('assistant', 2, 'final answer'), cost], [completed]))
  expect(transcript.querySelector('.turn-footer .turn-usage-panel')).toBeNull()
  expect(transcript.querySelector('.turn-footer .call-usage')).toBeNull()
  const meta = transcript.querySelector<HTMLElement>('.turn-footer .turn-meta')
  if (!meta) throw new Error('missing turn usage summary')
  await act(async () => meta.click())
  expect(meta.getAttribute('aria-expanded')).toBe('true')
  const details = transcript.querySelector<HTMLElement>('.turn-footer .agh-disclosure.call-usage')
  const summary = details?.querySelector<HTMLElement>('.agh-disclosure-summary')
  if (!details || !summary) throw new Error('missing cost disclosure')
  expect(details.querySelector('.usage-grid')).toBeNull()
  await act(async () => summary.click())
  expect(summary.getAttribute('aria-expanded')).toBe('true')
  expect(details.querySelector('.usage-grid')).toBeTruthy()
  await act(async () => summary.focus())
  const gateway = {
    ...call,
    creditSource: 'gateway' as const,
    interrupted: true,
    model: '<svg onload=alert(1)> **literal**',
    billing: { usdMicros: 0, source: 'gateway' as const, subscription: false },
    credits: 0,
  }
  for (const next of [gateway, { ...gateway }]) {
    await act(async () =>
      mount.render(
        [user, say('assistant', 2, 'final answer'), cost],
        [{ ...completed, usage: usageFor(next) }],
      ),
    )
    const article = transcript.querySelector('.turn-footer .agh-disclosure.call-usage')
    expect(article).toBe(details)
    expect(article?.querySelector<HTMLElement>('.agh-disclosure-summary')).toBe(summary)
    expect(details.dataset.open).toBe('true')
    expect(document.activeElement).toBe(summary)
    // One call: the panel names its details; the totals above already say in/out/cost.
    expect(summary.textContent).toBe('调用细节')
    expect(
      Array.from(article?.querySelectorAll('dt') ?? []).map((term) => [
        term.textContent,
        term.nextElementSibling?.textContent,
      ]),
    ).toEqual(
      // The usage panel prints every cost with the total's six decimals.
      costDetails(disclosed(next, next.creditSource), zhT, (usdMicros) => `$${(usdMicros / 1e6).toFixed(6)}`),
    )
    // Model text never becomes markup; the only drawing is the panel's own chevron.
    expect(article?.querySelector('svg:not(.turn-usage-chevron), strong, img')).toBeNull()
    expect(transcript.querySelector('[data-node-id="cost"]')).toBeNull()
    expect(transcript.querySelectorAll('.turn-process-body [data-node-id]')).toHaveLength(0)
    expect(item(transcript, 'assistant')?.textContent).toContain('final answer')
  }
  await act(async () =>
    mount.render(
      [user, say('assistant', 2, 'final answer')],
      [{ ...completed, usage: { ...usageFor(call), calls: [] } }],
    ),
  )
  expect(transcript.querySelector('.turn-footer .agh-disclosure.call-usage')).toBeNull()
  expect(details.isConnected).toBe(false)
  await act(async () => {
    registry.setSession('session-b')
    mount.reset()
    mount.render([cost])
  })
  const fresh = item(transcript, 'cost')?.querySelector<HTMLElement>('.agh-disclosure')
  expect(fresh).not.toBe(details)
  expect(fresh?.dataset.open).toBe('false')
  await act(async () => mount.dispose())
  expect(fresh?.isConnected).toBe(false)
})
