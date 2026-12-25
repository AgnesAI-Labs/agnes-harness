// @vitest-environment happy-dom

import type { UINode, UITurn } from '@agnes/protocol'
import { createElement } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it } from 'vitest'
import { createTraceViewMemory, TRACE_VIEWS_STORAGE_KEY } from '../../web-units/src/trace-view-memory.js'
import { TRACE_PANEL_STORAGE_KEY, Trace, type TraceHandle } from '../src/trace-panel.js'

const roots: Array<ReturnType<typeof createRoot>> = []
afterEach(() => {
  while (roots.length) roots.pop()?.unmount()
  document.body.replaceChildren()
  document.body.className = ''
  sessionStorage.clear()
})

const at = '2026-10-15T00:00:00.000Z'
const recorded: UINode[] = [
  { kind: 'user', id: 'u1', seq: 1, content: [{ type: 'text', text: '帮我安装 mcp' }] },
]
const turns: UITurn[] = [
  {
    id: 'turn:1',
    turn: 1,
    startSeq: 1,
    startedAt: at,
    status: 'completed',
    nodeIds: ['u1'],
    usage: {
      totals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
      reasoningComplete: true,
      billingComplete: true,
      calls: [],
    },
    inherited: false,
    forkable: true,
  },
]

function mount(store?: Pick<Storage, 'getItem' | 'setItem'>) {
  const root = document.createElement('aside')
  const toggle = document.createElement('button')
  const chat = document.createElement('button')
  const conversation = document.createElement('div')
  toggle.setAttribute('role', 'tab')
  chat.setAttribute('role', 'tab')
  document.body.append(root, toggle, chat, conversation)
  const handle = { current: null as TraceHandle | null }
  const reactRoot = createRoot(root)
  roots.push(reactRoot)
  flushSync(() =>
    reactRoot.render(
      createElement(Trace, {
        ref: handle,
        root,
        options: { toggle, chatToggle: chat, conversation, ...(store && { store }) },
      }),
    ),
  )
  const panel = handle.current as TraceHandle
  /** What the person sees: the trace (true) or the conversation with its composer (false). */
  const showingTrace = () => {
    const trace = !root.hidden
    expect(conversation.hidden).toBe(trace)
    expect(toggle.getAttribute('aria-selected')).toBe(String(trace))
    expect(chat.getAttribute('aria-selected')).toBe(String(!trace))
    expect(document.body.classList.contains('trace-open')).toBe(trace)
    if (trace) expect(root.querySelector('.trace-row')?.textContent).toContain('帮我安装 mcp')
    return trace
  }
  return { panel, toggle, chat, showingTrace }
}

it('starts a new session on the conversation even when the trace was showing', () => {
  const { panel, toggle, showingTrace } = mount()
  panel.render(recorded, turns, { hasEarlier: false, sessionId: 'mcp' })
  flushSync(() => toggle.click())
  expect(showingTrace()).toBe(true)
  // A new draft: the app renders the trace with nothing in it and no session.
  panel.render([], [])
  expect(showingTrace()).toBe(false)
  // Its first records arrive under its new id: still the conversation, which the person is using.
  panel.render(recorded, turns, { hasEarlier: false, sessionId: 'fresh' })
  expect(showingTrace()).toBe(false)
})

it('opens an older session with nothing recorded on the conversation', () => {
  const { panel, toggle, showingTrace } = mount()
  panel.render(recorded, turns, { hasEarlier: false, sessionId: 'mcp' })
  flushSync(() => toggle.click())
  panel.render([], [], { hasEarlier: false, sessionId: 'empty' })
  expect(showingTrace()).toBe(false)
})

it.each([
  ['default', undefined],
  ['getter', undefined],
  ['read', undefined],
  ['write', undefined],
  ['read', TRACE_PANEL_STORAGE_KEY],
  ['write', TRACE_PANEL_STORAGE_KEY],
  ['read', TRACE_VIEWS_STORAGE_KEY],
  ['write', TRACE_VIEWS_STORAGE_KEY],
] as const)('returns each session with records to the view it was left in (%s, %s)', (denied, key) => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
  const deny = () => {
    throw new DOMException('Storage denied', 'SecurityError')
  }
  const saved = new Map([
    [TRACE_PANEL_STORAGE_KEY, 'open'],
    [TRACE_VIEWS_STORAGE_KEY, JSON.stringify([['restored', true]])],
  ])
  const store = {
    getItem(item: string) {
      if (denied === 'read' && (!key || key === item)) deny()
      return saved.get(item) ?? null
    },
    setItem(item: string, value: string) {
      if (denied === 'write' && (!key || key === item)) deny()
      saved.set(item, value)
    },
  }
  try {
    if (denied === 'getter')
      Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, get: deny })
    const injected = denied === 'read' || denied === 'write'
    const { panel, toggle, chat, showingTrace } = mount(injected ? store : undefined)
    const show = (sessionId: string) => panel.render(recorded, turns, { hasEarlier: false, sessionId })
    show('first')
    expect(showingTrace()).toBe(injected && (denied !== 'read' || key === TRACE_VIEWS_STORAGE_KEY))
    show('restored')
    expect(showingTrace()).toBe(injected && (denied !== 'read' || key === TRACE_PANEL_STORAGE_KEY))
    show('traced')
    expect(showingTrace()).toBe(false)
    flushSync(() => toggle.click())
    expect(showingTrace()).toBe(true)
    panel.render([], [])
    expect(showingTrace()).toBe(false)
    show('chatted')
    expect(showingTrace()).toBe(false)
    flushSync(() => toggle.click())
    expect(showingTrace()).toBe(true)
    flushSync(() => chat.click())
    expect(showingTrace()).toBe(false)
    show('traced')
    expect(showingTrace()).toBe(true)
    show('chatted')
    expect(showingTrace()).toBe(false)
    // A loading session returns to its remembered view when records arrive.
    panel.render([], [], { hasEarlier: false, sessionId: 'traced' })
    expect(showingTrace()).toBe(false)
    show('traced')
    expect(showingTrace()).toBe(true)
    if (injected && (denied !== 'write' || key === TRACE_VIEWS_STORAGE_KEY))
      expect(saved.get(TRACE_PANEL_STORAGE_KEY)).toBe('closed')
    if (injected && (denied !== 'write' || key === TRACE_PANEL_STORAGE_KEY))
      expect(JSON.parse(saved.get(TRACE_VIEWS_STORAGE_KEY) ?? '[]')).toContainEqual(['traced', true])
  } finally {
    if (denied === 'getter') {
      if (descriptor) Object.defineProperty(globalThis, 'sessionStorage', descriptor)
      else Reflect.deleteProperty(globalThis, 'sessionStorage')
    }
  }
})

it('remembers views per session in this tab and survives a reload', () => {
  const memory = createTraceViewMemory(sessionStorage, undefined)
  memory.remember('a', true)
  memory.remember('b', false)
  expect(JSON.parse(sessionStorage.getItem(TRACE_VIEWS_STORAGE_KEY) ?? '[]')).toEqual([
    ['a', true],
    ['b', false],
  ])
  const reloaded = createTraceViewMemory(sessionStorage, undefined)
  expect(reloaded.viewFor('a', true)).toBe(true)
  expect(reloaded.viewFor('b', true)).toBe(false)
  expect(reloaded.viewFor('a', false)).toBe(false)
  expect(reloaded.viewFor('unknown', true)).toBe(false)
  // Broken storage is ignored rather than trusted.
  sessionStorage.setItem(TRACE_VIEWS_STORAGE_KEY, '{oops')
  expect(createTraceViewMemory(sessionStorage, undefined).viewFor('a', true)).toBe(false)
  // The single choice from before a reload only answers the first decision.
  sessionStorage.setItem(TRACE_PANEL_STORAGE_KEY, 'open')
  const legacy = createTraceViewMemory(sessionStorage, true)
  expect(legacy.viewFor(undefined, true)).toBe(true)
  expect(legacy.viewFor('other', true)).toBe(false)
})
