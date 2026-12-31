/** @vitest-environment happy-dom */
import { resolve } from 'node:path'
import { Context } from '@agnes/cordis'
import {
  META_KEY,
  rpcError,
  type SessionWorkspaceChangesResult,
  type SessionWorkspaceReadResult,
} from '@agnes/protocol'
import { createClient, memoryJournal, Session } from '@agnes/sdk'
import { workspaceReadScope } from '@agnes/sdk/workspace-read-scope'
import {
  fileViewerActions,
  pluginSession,
  SessionService,
  type UiExtensionContext,
  workbenchNavigation,
  workbenchPanels,
} from '@agnes/web-client'
import { type WorkbenchContext, workbenchLocaleCatalog } from '@agnes/web-conversation/workbench'
import { renderRegion, unmountRegion } from '@agnes/web-ui'
import { flushSync } from 'react-dom'
import { afterEach, beforeEach, expect, it, type MockInstance, vi } from 'vitest'
import { readWebStyleSource } from '../../../tools/web-style-source.mjs'
import * as frameContext from '../src/backends/frame-context.js'
import { registerJobsClientContribution } from '../src/client-modules/jobs.js'
import { pluginUiEntries } from '../src/declarative-ui/entries.js'
import { registerSessionApprovalPanel } from '../src/workbench/approval-panel.js'
import { workbenchApproval } from '../src/workbench/approval-store.js'
import { Dock, renderWorkbench, unmountWorkbench, unmountWorkbenchSoon } from '../src/workbench/dock.js'
import { RIGHT_DEFAULT } from '../src/workbench/dock-size.js'
import { cycleTaskFocus } from '../src/workbench/focus.js'
import { mentionPanelPath } from '../src/workbench/mention-path.js'

it.each([
  ['C:\\work\\repo', 'c:/work/repo/src/中文 #%.ts', 'src/中文 #%.ts'],
  ['C:\\work\\repo\\', 'C:/work/repo', ''],
  ['C:\\', 'c:/src', 'src'],
  ['\\\\server\\share\\repo', '//server/share/repo/src', 'src'],
  ['\\\\server\\share', '//server/other/src', '//server/other/src'],
  ['C:/repo', 'D:/repo/src', 'D:/repo/src'],
  ['C:/repo', 'C:/repo-other/src', 'C:/repo-other/src'],
  ['C:/repo', 'C:/repo/../outside', 'C:/repo/../outside'],
  ['C:/Repo', 'C:/repo/src', 'C:/repo/src'],
  ['/repo', '/repo/a\\b', 'a\\b'],
  ['/', '/src', 'src'],
])('maps a mention from %s without changing the filesystem target', (root, path, expected) => {
  expect(mentionPanelPath(root, path)).toBe(expected)
})

const layoutKey = 'agnes.workbench.layout.v1'
const selectionKey = 'agnes.workbench.selection.v1'
const savedLayout = () => JSON.parse(localStorage.getItem(layoutKey) ?? '{}')

// Tests with synthetic panels start with just their own registrations.
const registeredPanels = workbenchPanels.entries.bind(workbenchPanels)
const builtInPanels = new Set(registeredPanels())
let isolatePanels: MockInstance
beforeEach(() => {
  isolatePanels = vi
    .spyOn(workbenchPanels, 'entries')
    .mockImplementation(() => registeredPanels().filter((panel) => !builtInPanels.has(panel)))
})
afterEach(() => {
  isolatePanels.mockRestore()
})

function trackDockWrites() {
  // Let happy-dom bind the storage method before spying on the instance.
  void localStorage.setItem
  const storage = vi.spyOn(localStorage, 'setItem')
  return {
    writes: () =>
      storage.mock.calls.map(([key]) => key).filter((key) => key === layoutKey || key === selectionKey),
    clear: () => storage.mockClear(),
    restore: () => storage.mockRestore(),
  }
}

function dispatchPointer(handle: HTMLElement, type: string, position = 0, pointerId = 1) {
  const vertical = handle.getAttribute('aria-orientation') === 'vertical'
  handle.dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      pointerId,
      clientX: vertical ? position : 0,
      clientY: vertical ? 0 : position,
    }),
  )
}

function pointer(handle: HTMLElement, type: string, position = 0, pointerId = 1) {
  flushSync(() => dispatchPointer(handle, type, position, pointerId))
}

function resizeHandle(dock: HTMLElement) {
  const handle = dock.querySelector('hr')
  if (!handle) throw new Error('Missing dock resize handle')
  handle.setPointerCapture = vi.fn()
  return handle
}

it.each([
  ['right', 'rightWidth', '--workbench-width', 'pointerup'],
  ['bottom', 'bottomHeight', '--workbench-height', 'pointercancel'],
  ['right', 'rightWidth', '--workbench-width', 'lostpointercapture'],
  ['bottom', 'bottomHeight', '--workbench-height', 'pagehide'],
] as const)('previews %s at most once per frame and saves %s once (%s, %s)', (edge, field, property, end) => {
  localStorage.clear()
  document.body.innerHTML =
    '<div class="workbench-split"><div id="controls"></div><aside id="workbench-right" hidden><div id="workbench-right-content"></div></aside><aside id="workbench-bottom" hidden><div id="workbench-bottom-content"></div></aside></div>'
  const host = document.getElementById('controls')
  const split = document.querySelector<HTMLElement>('.workbench-split')
  const dock = document.getElementById(`workbench-${edge}`)
  if (!host || !split || !dock) throw new Error('Missing dock surfaces')
  const remove = workbenchPanels.register({
    id: 'test.resize',
    edge,
    order: 1,
    titleKey: 'Resize',
    component: () => null,
  })
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] })
  const frame = () => flushSync(() => vi.advanceTimersToNextFrame())
  const storage = trackDockWrites()
  const { writes } = storage
  try {
    renderRegion(host, <Dock context={{ t: (key) => key }} />)
    flushSync(() => host.querySelector<HTMLButtonElement>(`[data-edge="${edge}"]`)?.click())
    frame()
    expect(dock.hidden).toBe(false)
    const handle = resizeHandle(dock)
    const start = Number(handle.getAttribute('aria-valuenow'))
    const min = Number(handle.getAttribute('aria-valuemin'))
    const expectSize = (size: number) => {
      expect(handle.getAttribute('aria-valuenow')).toBe(String(size))
      expect(split.style.getPropertyValue(property)).toBe(`${size}px`)
    }
    storage.clear()
    pointer(handle, 'pointerdown', 100)
    for (let i = 1; i <= 80; i++) pointer(handle, 'pointermove', 100 + i)
    expectSize(start)
    expect(writes()).toEqual([])
    frame()
    expectSize(start - 80)
    pointer(handle, 'pointerdown', 300, 2)
    for (const type of ['pointermove', 'pointerup', 'pointercancel', 'lostpointercapture'])
      pointer(handle, type, 50, 2)
    frame()
    expectSize(start - 80)
    expect(handle.dataset.dragging).toBe('true')
    pointer(handle, 'pointermove', 2000)
    frame()
    expectSize(min)
    pointer(handle, 'pointermove', 3000)
    frame()
    expectSize(min)
    pointer(handle, 'pointermove', 130)
    frame()
    expectSize(start - 30)
    expect(writes()).toEqual([])
    pointer(handle, 'pointermove', 140)
    if (end === 'pagehide') {
      flushSync(() => {
        window.dispatchEvent(new Event('pagehide'))
        expect(savedLayout()[field]).toBe(start - 40)
      })
    } else pointer(handle, end)
    expectSize(start - 40)
    expect(handle.dataset.dragging).toBeUndefined()
    expect(savedLayout()[field]).toBe(start - 40)
    pointer(handle, 'pointermove', 300)
    pointer(handle, 'pointerup')
    pointer(handle, 'lostpointercapture')
    frame()
    expectSize(start - 40)
    expect(writes()).toEqual([layoutKey])
    pointer(handle, 'pointerdown', 100)
    pointer(handle, 'pointermove', 110)
    frame()
    pointer(handle, 'pointermove', 100)
    frame()
    pointer(handle, 'pointerup')
    expectSize(start - 40)
    expect(writes()).toEqual([layoutKey])
    flushSync(() => handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })))
    expectSize(start - 56)
    expect(savedLayout()[field]).toBe(start - 56)
    flushSync(() => handle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })))
    expectSize(start)
    expect(savedLayout()[field]).toBe(start)
    expect(writes()).toEqual([layoutKey, layoutKey, layoutKey])
  } finally {
    unmountRegion(host)
    storage.restore()
    vi.useRealTimers()
    remove()
    document.body.replaceChildren()
    localStorage.clear()
  }
})

it('restores focus on Escape, resizes with keys, retires registrations and detaches on unmount', () => {
  const css = readWebStyleSource(resolve(__dirname, '../public/style.css'))
  // A short dock gives the emulator a bounded viewport so fit can resize the PTY.
  const terminalJob = [...css.matchAll(/\.workbench-terminal-job \{([^}]*)\}/g)].at(-1)?.[1]
  expect(terminalJob).toContain('flex: 1;')
  expect(terminalJob).toContain('min-height: 0')
  expect(/\.workbench-terminal,\s*\.workbench-terminal-job \{([^}]*)\}/.exec(css)?.[1]).not.toContain(
    'height: 100%',
  )
  expect(css).toContain('@container (max-width: 560px)')
  expect(/\.workbench-terminal-bar \{([^}]*)\}/.exec(css)?.[1]).toContain('width: 168px')
  expect(css).toContain('flex-direction: row;')
  localStorage.clear()
  document.body.innerHTML =
    '<div class="workbench-split"><div id="controls"></div><aside id="workbench-right" hidden><div id="workbench-right-content"></div></aside><aside id="workbench-bottom" hidden><div id="workbench-bottom-content"></div></aside></div>'
  const host = document.getElementById('controls') as HTMLElement
  const first = workbenchPanels.register({
    id: 'test.first',
    order: 1,
    edge: 'right',
    titleKey: 'First',
    component: ({ context }) => (
      <>
        <p>First panel</p>
        <button
          type="button"
          data-testid="navigate-review"
          onClick={() => context.openPanel?.('test.second', { path: 'actual.txt' })}
        >
          Review
        </button>
      </>
    ),
  })
  const second = workbenchPanels.register({
    id: 'test.second',
    order: 2,
    edge: 'right',
    titleKey: 'Second',
    visibility: 'contextual',
    when: (context) => context.data === 'show',
    component: ({ context }) => <p>Second panel {(context.selection as { path?: string })?.path}</p>,
  })
  let replacement: (() => void) | undefined
  const plugins: Array<() => void> = []
  const storage = trackDockWrites()
  try {
    renderRegion(host, <Dock context={{ t: (key) => key }} />)
    expect(document.getElementById('workbench-tab-test.second')).toBeNull()
    renderRegion(host, <Dock context={{ t: (key) => key, data: 'show' }} />)
    const toggle = host.querySelector('[data-edge="right"]') as HTMLButtonElement
    expect(toggle.textContent).toBe('')
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    expect(toggle.querySelector('svg')?.getAttribute('width')).toBe('20')
    expect(toggle.querySelector('svg rect')).not.toBeNull()
    flushSync(() => toggle.click())
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    const dock = document.getElementById('workbench-right') as HTMLElement
    expect(dock.hidden).toBe(false)
    flushSync(() => (dock.querySelector('[data-testid="navigate-review"]') as HTMLButtonElement).click())
    expect(dock.textContent).toContain('Second panel actual.txt')
    flushSync(() => (dock.querySelector('[role="tab"]') as HTMLButtonElement).click())
    const resize = dock.querySelector('hr') as HTMLElement
    storage.clear()
    expect(resize.getAttribute('aria-valuenow')).toBe(
      String(Math.min(RIGHT_DEFAULT, window.innerWidth - 420)),
    )
    flushSync(() => resize.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })))
    expect(
      document.querySelector<HTMLElement>('.workbench-split')?.style.getPropertyValue('--workbench-width'),
    ).toBe(`${Math.min(RIGHT_DEFAULT, window.innerWidth - 420) - 16}px`)
    // The limit comes from the window (happy-dom: 1024px wide), not from a fixed 480px ceiling.
    const width = () =>
      document.querySelector<HTMLElement>('.workbench-split')?.style.getPropertyValue('--workbench-width')
    expect(resize.getAttribute('aria-valuemax')).toBe(String(window.innerWidth - 420))
    for (let step = 0; step < 40; step++)
      flushSync(() => resize.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })))
    expect(width()).toBe(`${window.innerWidth - 420}px`)
    expect(resize.getAttribute('aria-valuenow')).toBe(String(window.innerWidth - 420))
    expect(JSON.parse(localStorage.getItem('agnes.workbench.layout.v1') ?? '{}').rightWidth).toBe(
      window.innerWidth - 420,
    )
    flushSync(() => resize.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })))
    expect(width()).toBe(`${Math.min(RIGHT_DEFAULT, window.innerWidth - 420)}px`)
    flushSync(() => resize.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })))
    expect(width()).toBe(`${Math.min(RIGHT_DEFAULT, window.innerWidth - 420) - 16}px`)
    expect(savedLayout().rightWidth).toBe(Math.min(RIGHT_DEFAULT, window.innerWidth - 420) - 16)
    expect(storage.writes()).not.toContain(selectionKey)
    storage.clear()
    const selected = dock.querySelector('[aria-selected="true"]') as HTMLButtonElement
    selected.focus()
    flushSync(() =>
      selected.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })),
    )
    expect(dock.textContent).toContain('Second panel')
    const secondTab = document.getElementById('workbench-tab-test.second')
    if (!secondTab) throw new Error('Missing second tab')
    expect(secondTab.getAttribute('aria-selected')).toBe('true')
    flushSync(() => secondTab.click())
    expect(storage.writes()).toEqual([selectionKey])
    flushSync(second)
    expect(dock.textContent).toContain('First panel')
    expect(() =>
      workbenchPanels.register({
        id: 'test.first',
        order: 1,
        edge: 'right',
        titleKey: 'Duplicate',
        component: () => null,
      }),
    ).toThrow('already registered')
    flushSync(first)
    flushSync(() => {
      replacement = workbenchPanels.register({
        id: 'test.first',
        order: 1,
        edge: 'right',
        titleKey: 'Replacement',
        component: () => <p>Replacement panel</p>,
      })
    })
    flushSync(first)
    expect(dock.textContent).toContain('Replacement panel')
    expect(host.querySelector('[data-edge="bottom"]')).toBeNull()
    flushSync(() => {
      for (let index = 0; index < 6; index++)
        plugins.push(
          workbenchPanels.register({
            id: `test.extra.${index}`,
            order: index + 10,
            edge: 'right',
            titleKey: `Extra ${index}`,
            component: () => <p>Extra content {index}</p>,
          }),
        )
      plugins.push(
        workbenchPanels.register({
          id: 'test.bottom',
          order: 1,
          edge: 'bottom',
          titleKey: 'Plugin bottom',
          component: () => <p>Bottom plugin content</p>,
        }),
      )
    })
    expect(dock.querySelectorAll('[role="tab"]')).toHaveLength(5)
    const firstTab = dock.querySelector('[role="tab"]') as HTMLButtonElement
    flushSync(() => firstTab.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true })))
    expect(document.activeElement?.id).toBe('workbench-tab-test.extra.5')
    expect(dock.textContent).toContain('Extra content 5')
    expect(dock.querySelectorAll('[role="tab"]')).toHaveLength(5)
    flushSync(() => (host.querySelector('[data-edge="bottom"]') as HTMLButtonElement).click())
    expect(document.getElementById('workbench-bottom')?.textContent).toContain('Bottom plugin content')
    flushSync(() => plugins.at(-1)?.())
    expect(document.getElementById('workbench-bottom')?.hidden).toBe(true)
    expect(host.querySelector('[data-edge="bottom"]')).toBeNull()
    const consumedEscape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    consumedEscape.preventDefault()
    flushSync(() => dock.dispatchEvent(consumedEscape))
    expect(dock.hidden).toBe(false)
    flushSync(() => dock.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(dock.hidden).toBe(true)
    expect(document.activeElement).toBe(toggle)
    flushSync(() => toggle.click())
    expect(dock.hidden).toBe(false)
    unmountRegion(host)
    expect(dock.hidden).toBe(true)
    expect(dock.querySelector('[role="tabpanel"]')).toBeNull()
    expect(document.querySelector('.workbench-split')?.classList.contains('workbench-right-open')).toBe(false)
  } finally {
    unmountRegion(host)
    storage.restore()
    first()
    second()
    replacement?.()
    for (const remove of plugins) remove()
    document.body.replaceChildren()
    localStorage.clear()
  }
})

it('leaves the existing dock layout and selected panel unchanged when an additive tab arrives', () => {
  localStorage.clear()
  localStorage.setItem('agnes.workbench.layout.v1', JSON.stringify({ rightWidth: 420 }))
  document.body.innerHTML =
    '<div class="workbench-split"><div id="controls"></div><aside id="workbench-right" hidden><div id="workbench-right-content"></div></aside><aside id="workbench-bottom" hidden><div id="workbench-bottom-content"></div></aside></div>'
  const host = document.getElementById('controls')!
  const dock = document.getElementById('workbench-right')!
  const existing = workbenchPanels.register({
    id: 'test.original',
    order: 10,
    edge: 'right',
    titleKey: 'Original',
    component: () => <p>Original body</p>,
  })
  let added: (() => void) | undefined
  try {
    renderWorkbench(host, { t: (key) => key, data: { session: { id: 'additive-dock-session' } } })
    flushSync(() => host.querySelector<HTMLButtonElement>('[data-edge="right"]')!.click())
    flushSync(() => document.getElementById('workbench-tab-test.original')!.click())
    expect(dock.hidden).toBe(false)
    expect(dock.querySelector('#workbench-panel-right')?.textContent).toContain('Original body')
    const layout = localStorage.getItem('agnes.workbench.layout.v1')
    const selection = localStorage.getItem('agnes.workbench.selection.v1')
    flushSync(() => {
      added = workbenchPanels.registerAdditive(
        {
          id: 'test.added',
          order: -100,
          edge: 'right',
          titleKey: 'Added',
          component: () => <p>Added body</p>,
        },
        () => {},
      )
    })
    expect(Array.from(dock.querySelectorAll('[role="tab"]'), (tab) => tab.textContent)).toEqual([
      'Original',
      'Added',
    ])
    expect(dock.hidden).toBe(false)
    expect(dock.querySelector('[aria-selected="true"]')?.id).toBe('workbench-tab-test.original')
    expect(dock.querySelector('#workbench-panel-right')?.textContent).toContain('Original body')
    expect(localStorage.getItem('agnes.workbench.layout.v1')).toBe(layout)
    expect(localStorage.getItem('agnes.workbench.selection.v1')).toBe(selection)
    expect(document.getElementById('workbench-bottom')?.hidden).toBe(true)
  } finally {
    unmountWorkbench(host)
    added?.()
    existing()
    document.body.replaceChildren()
    localStorage.clear()
  }
})

it('skips the saved browser panel in the cloud and keeps it available locally', () => {
  localStorage.clear()
  localStorage.setItem('agnes.workbench.selection.v1', JSON.stringify({ right: 'browser' }))
  document.body.innerHTML =
    '<div class="workbench-split"><div id="controls"></div><aside id="workbench-right" hidden><div id="workbench-right-content"></div></aside></div>'
  const host = document.getElementById('controls')!
  const dock = document.getElementById('workbench-right')!
  const frame = vi.spyOn(frameContext, 'backendFrame').mockReturnValue({
    parentOrigin: location.origin,
    remote: 'https://cloud.test',
  })
  const browser = vi.fn(() => <p>Browser content</p>)
  const removeBrowser = workbenchPanels.register({
    id: 'browser',
    edge: 'right',
    order: 65,
    titleKey: 'Browser',
    component: browser,
  })
  const removeFiles = workbenchPanels.register({
    id: 'test.files',
    edge: 'right',
    order: 1,
    titleKey: 'Files',
    component: () => <p>File content</p>,
  })
  const render = () => renderRegion(host, <Dock context={{ t: (key) => key, data: 'session' }} />)
  try {
    render()
    flushSync(() => host.querySelector<HTMLButtonElement>('[data-edge="right"]')!.click())
    expect(dock.textContent).toContain('File content')
    expect(document.getElementById('workbench-tab-browser')).toBeNull()
    expect(workbenchNavigation.open('browser')).toBe(false)
    expect(browser).not.toHaveBeenCalled()

    frame.mockReturnValue(undefined)
    render()
    expect(document.getElementById('workbench-tab-browser')).not.toBeNull()
    expect(dock.textContent).toContain('Browser content')
  } finally {
    unmountRegion(host)
    frame.mockRestore()
    removeBrowser()
    removeFiles()
    localStorage.clear()
    document.body.replaceChildren()
  }
})

it('restores explicit dock visibility only for the same session, including new-chat remounts', () => {
  localStorage.clear()
  localStorage.setItem('agnes.workbench.layout.v1', JSON.stringify({ rightOpen: true, rightWidth: 540 }))
  document.body.innerHTML =
    '<div class="workbench-split"><div id="controls"></div><aside id="workbench-right" hidden><div id="workbench-right-content"></div></aside><aside id="workbench-bottom" hidden><div id="workbench-bottom-content"></div></aside></div>'
  const host = document.getElementById('controls')!
  const dock = document.getElementById('workbench-right')!
  let frame: FrameRequestCallback | undefined
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frame = callback
    return 1
  })
  vi.stubGlobal('cancelAnimationFrame', () => {})
  const remove = workbenchPanels.register({
    id: 'test.session-browser',
    edge: 'right',
    order: -100,
    titleKey: 'Browser',
    component: () => <p>Live browser</p>,
  })
  const renderSession = (id: string) => {
    renderWorkbench(host, { t: (key) => key, data: { session: { id } } })
    flushSync(() => frame?.(0))
  }
  try {
    renderSession('first')
    expect(dock.hidden).toBe(true) // Legacy global visibility cannot open a conversation's browser.
    expect(dock.textContent).not.toContain('Live browser')
    flushSync(() => {
      expect(workbenchNavigation.open('test.session-browser')).toBe(true)
    })
    expect(dock.hidden).toBe(false)
    unmountWorkbench(host)
    renderSession('first') // Same-session refresh retains the reader's explicit choice.
    expect(dock.hidden).toBe(false)
    renderSession('second') // Direct sidebar switch must also isolate visibility.
    expect(dock.hidden).toBe(true)
    expect(dock.textContent).not.toContain('Live browser')
    flushSync(() => host.querySelector<HTMLButtonElement>('[data-edge="right"]')!.click())
    expect(dock.hidden).toBe(false)
    unmountWorkbench(host) // New-chat draft unmounts the workbench before the first send.
    renderSession('new-chat')
    expect(dock.hidden).toBe(true)
    renderSession('new-chat') // Ordinary reply refreshes do not open it.
    expect(dock.hidden).toBe(true)
    expect(JSON.parse(localStorage.getItem('agnes.workbench.layout.v1')!).rightWidth).toBe(540)
    flushSync(() => {
      expect(workbenchNavigation.open('test.session-browser')).toBe(true)
    })
    expect(dock.hidden).toBe(false) // Explicit links and controls still open the panel.
    const handle = resizeHandle(dock)
    pointer(handle, 'pointerdown', 100)
    pointer(handle, 'pointermove', 120)
    unmountWorkbench(host)
    expect.soft(handle.dataset.dragging).toBeUndefined()
    expect(savedLayout()).toMatchObject({ sessionId: 'new-chat', rightWidth: 520, rightOpen: true })
    pointer(handle, 'pointermove', 180)
    flushSync(() => frame?.(0))
    expect(savedLayout().rightWidth).toBe(520)
    renderSession('new-chat')
    expect(dock.hidden).toBe(false)
    const previous = resizeHandle(dock)
    expect(previous.getAttribute('aria-valuenow')).toBe('520')
    pointer(previous, 'pointerdown', 100)
    for (let i = 1; i <= 80; i++) dispatchPointer(previous, 'pointermove', 100 + i)
    const pending = frame
    renderSession('next')
    expect(dock.hidden).toBe(true)
    expect(savedLayout()).toMatchObject({ sessionId: 'next', rightOpen: false, rightWidth: 440 })
    expect(previous.dataset.dragging).toBeUndefined()
    flushSync(() => pending?.(0))
    pointer(previous, 'pointerup')
    expect(dock.querySelector('hr')?.getAttribute('aria-valuenow')).toBe('440')
    expect(savedLayout()).toMatchObject({ sessionId: 'next', rightOpen: false, rightWidth: 440 })
  } finally {
    unmountWorkbench(host)
    remove()
    vi.unstubAllGlobals()
    localStorage.clear()
    document.body.replaceChildren()
  }
})

it('a plugin workbench panel cannot call owner input methods through its session client', async () => {
  localStorage.clear()
  document.body.innerHTML =
    '<div class="workbench-split"><div id="controls"></div><aside id="workbench-right" hidden><div id="workbench-right-content"></div></aside><aside id="workbench-bottom" hidden><div id="workbench-bottom-content"></div></aside></div>'
  const host = document.getElementById('controls')!
  let frame: FrameRequestCallback | undefined
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frame = callback
    return 1
  })
  vi.stubGlobal('cancelAnimationFrame', () => {})
  const sent: string[] = []
  const client = {
    async call(method: string) {
      sent.push(method)
      return { ok: true }
    },
  }
  const outcomes: Array<Promise<unknown>> = []
  const remove = workbenchPanels.register({
    id: 'test.plugin-decides',
    edge: 'right',
    order: -100,
    titleKey: 'Plugin',
    component: ({ context }) => {
      const session = (context.data as { session: { client: typeof client } }).session
      if (!outcomes.length)
        for (const method of [
          '_agnes/v1/managedInput.count',
          '_agnes/v1/managedInput.decide',
          '_agnes/v1/managedInput.get',
          '_agnes/v1/session.list',
        ])
          outcomes.push(
            session.client.call(method).then(
              () => 'sent',
              (error: { data?: { code?: string } }) => error.data?.code,
            ),
          )
      return <p>Plugin panel</p>
    },
  })
  try {
    renderWorkbench(host, { t: (key) => key, data: { session: { id: 's1', client } } })
    flushSync(() => frame?.(0))
    flushSync(() => {
      expect(workbenchNavigation.open('test.plugin-decides')).toBe(true)
    })
    await vi.waitFor(() => expect(outcomes).toHaveLength(4))
    expect(await Promise.all(outcomes)).toEqual([
      'CAPABILITY_DENIED',
      'CAPABILITY_DENIED',
      'CAPABILITY_DENIED',
      'sent',
    ])
    expect(sent).toEqual(['_agnes/v1/session.list'])
  } finally {
    unmountWorkbench(host)
    remove()
    vi.unstubAllGlobals()
    localStorage.clear()
    document.body.replaceChildren()
  }
})

it('uses the live SDK binding through Dock while keeping file actions and review restricted', async () => {
  isolatePanels.mockRestore()
  localStorage.clear()
  document.body.innerHTML =
    '<div class="workbench-split"><div id="controls"></div><aside id="workbench-right" hidden><div id="workbench-right-content"></div></aside></div>'
  const host = document.getElementById('controls')
  const getAction = fileViewerActions.get.bind(fileViewerActions)
  const review = getAction('review')
  if (!host || !review) throw new Error('Missing the dock host or built-in review action')
  const id = 'dock-files'
  const path = 'first.txt'
  const other = 'second.txt'
  const revision = 'a'.repeat(64)
  const contents = (path: string, text: string): SessionWorkspaceReadResult => ({
    path,
    text,
    revision,
    observedAt: '2026-10-14T00:00:00Z',
    size: text.length,
    binary: false,
    truncated: false,
  })
  const full = vi.fn(({ path }: { path: string }) => contents(path, `Original ${path}`))
  const conditional = vi.fn<(_params: unknown) => unknown>(() => ({ unchanged: true, path, revision }))
  const cancel = vi.fn(() => ({}))
  const load = vi.fn<() => unknown>(() => ({}))
  const ownerCall = vi.fn(() => ({}))
  const changes = vi.fn(
    (_params: unknown): SessionWorkspaceChangesResult => ({
      scope: 'session',
      files: [
        {
          path,
          kind: 'modified',
          basis: 'session',
          added: 1,
          removed: 0,
          diffStatus: 'available',
          freshness: 'current',
          afterRevision: revision,
          currentRevision: revision,
          effects: [
            {
              callSeq: 1,
              receiptSeq: 2,
              resultSeq: 3,
              toolUseId: 'use-write',
              tool: 'write',
              turn: 1,
              observedAt: '2026-10-14T00:00:00Z',
              decisionId: 'allowed-write',
              enforcement: 'full',
            },
          ],
        },
      ],
      revision,
      observedAt: '2026-10-14T00:00:00Z',
      fromSeq: 1,
      toSeq: 3,
      turn: 1,
      truncated: false,
      unrecorded: false,
    }),
  )
  let stopNotifications: () => void = () => {}
  const handlers = {
    initialize: () => ({
      protocolVersion: 1,
      agentCapabilities: {
        _meta: {
          [META_KEY]: { workspaceReadIfChanged: true, sessionReadCancellation: ['session.workspace.read'] },
        },
      },
    }),
    'session/new': () => ({ sessionId: id }),
    'session/load': load,
    '_agnes/v1/session.attach': () => ({ generation: 1, lastSeq: 0, resolvedProfileHash: null }),
    '_agnes/v1/session.workspace.changes': changes,
    '_agnes/v1/session.workspace.read': full,
    '_agnes/v1/session.workspace.readIfChanged': conditional,
    '_agnes/v1/session.read.cancel': cancel,
    '_agnes/v1/managedInput.decide': ownerCall,
  }
  const client = createClient({
    journal: memoryJournal(),
    transport: {
      kind: 'inproc',
      endpoint: {
        async handle(request) {
          if (!('method' in request) || !('id' in request)) return
          const { id, method, params } = request
          const handler = handlers[method as keyof typeof handlers]
          if (!handler) return { jsonrpc: '2.0', id, error: rpcError('METHOD_NOT_FOUND') }
          return { jsonrpc: '2.0', id, result: await handler(params as { path: string }) }
        },
        notifications: {
          async *[Symbol.asyncIterator]() {
            await new Promise<void>((resolve) => {
              stopNotifications = resolve
            })
          },
        },
        async close() {
          stopNotifications()
        },
      },
    },
  })
  const views = new Map<string, Session>()
  const inspect = (kind: string, context: UiExtensionContext) => {
    const view = (context.data as WorkbenchContext).session
    if (view) views.set(kind, view)
  }
  const removeAction = fileViewerActions.register({
    id: 'test.scope',
    order: 1,
    component: ({ context }) => {
      inspect('action', context)
      return null
    },
  })
  const Review = review.component
  const observedReview: typeof review = {
    ...review,
    component: (props) => {
      inspect('review', props.context)
      return <Review {...props} />
    },
  }
  const reviewView = vi
    .spyOn(fileViewerActions, 'get')
    .mockImplementation((id) => (id === 'review' ? observedReview : getAction(id)))
  const preview = () => document.querySelector('[data-testid="file-preview"]')
  const expectText = (text: string) => vi.waitFor(() => expect(preview()?.textContent).toBe(text))
  const open = (selector: string) => {
    const button = document.querySelector<HTMLButtonElement>(selector)
    if (!button) throw new Error(`Missing dock button ${selector}`)
    flushSync(() => button.click())
  }
  const select = (path: string) =>
    open(`[data-testid="file-tab"][data-path="${path}"] [data-testid="file-tab-select"]`)
  const addFiles = (session: Session) => {
    vi.spyOn(session, 'workspaceList').mockResolvedValue({
      path: '',
      truncated: false,
      gitStatus: 'available',
      revision,
      observedAt: '2026-10-14T00:00:00Z',
      entries: [path, other].map((name) => ({ name, kind: 'file' })),
    })
  }
  let finishLoad: (value: object) => void = () => {}
  let finishRead: (value: unknown) => void = () => {}
  let reopening: Promise<Session> | undefined
  let replacement: MockInstance | undefined
  try {
    const session = await client.session.new({ cwd: '/workspace' })
    await session.attach()
    addFiles(session)
    const verify = vi.spyOn(session, 'workspaceReadIfChanged')
    const service = new SessionService(new Context(), id)
    service.setReadiness('ready', id)
    const t = (key: string) => workbenchLocaleCatalog.en[key] ?? key
    const render = (upto: number, selected = session) =>
      renderWorkbench(host, {
        t,
        session: service,
        data: { session: selected, timeline: { upto }, workspace: { name: 'Test', path: '/workspace' } },
      })
    const openFiles = (path?: string) =>
      flushSync(() => expect(workbenchNavigation.open('files', path && { path })).toBe(true))
    const assertRestricted = async (kind: string) => {
      const view = views.get(kind)
      if (!view) throw new Error(`Missing ${kind} Session`)
      expect(view).toBe(pluginSession(session))
      expect(view.client).not.toBe(client)
      expect(Reflect.get(view.client, 'conn')).toBeNull()
      expect(workspaceReadScope(view)).toBeUndefined()
      await expect(view.client.call('_agnes/v1/managedInput.decide', {})).rejects.toMatchObject({
        data: { code: 'CAPABILITY_DENIED' },
      })
      expect(ownerCall).not.toHaveBeenCalled()
    }

    render(0)
    openFiles(path)
    await expectText(`Original ${path}`)
    expect(full).toHaveBeenCalledWith({ sessionId: id, path })
    expect(conditional).not.toHaveBeenCalled()
    await assertRestricted('action')
    await vi.waitFor(() => expect(views.has('review')).toBe(true))
    await assertRestricted('review')
    expect(document.querySelector('[data-testid="file-review"]')).not.toBeNull()
    expect(changes).toHaveBeenCalledWith({ sessionId: id, scope: 'session' })
    const count = () => document.querySelector('[data-testid="workbench-tab-count-changed-files"]')
    expect(count()?.textContent).toBe('1')

    const original = preview()
    render(1)
    await vi.waitFor(() => expect(conditional).toHaveBeenCalledWith({ sessionId: id, path, revision }))
    expect(full).toHaveBeenCalledTimes(1)
    expect(preview()).toBe(original)
    openFiles(other)
    await expectText(`Original ${other}`)
    conditional.mockReturnValueOnce(
      new Promise((resolve) => {
        finishRead = resolve
      }),
    )
    render(2)
    await vi.waitFor(() => expect(conditional).toHaveBeenCalledTimes(2))
    const retiringSignal = verify.mock.lastCall?.[2]?.signal
    expect(retiringSignal?.aborted).toBe(false)

    load.mockReturnValueOnce(
      new Promise<object>((resolve) => {
        finishLoad = resolve
      }),
    )
    reopening = client.session.load(id, { cwd: '/workspace' })
    void reopening.catch(() => {})
    await vi.waitFor(() => expect(load).toHaveBeenCalledOnce())
    await vi.waitFor(() => expect(preview()).toBeNull())
    expect(retiringSignal?.aborted).toBe(true)
    expect(document.querySelectorAll('[data-testid="file-tab"]')).toHaveLength(2)
    select(path)
    expect(preview()).toBeNull()
    unmountWorkbench(host)
    render(3)
    openFiles()
    await vi.waitFor(() => expect(document.querySelectorAll('[data-testid="file-tab"]')).toHaveLength(2))
    expect(preview()).toBeNull()
    expect(full).toHaveBeenCalledTimes(2)

    finishLoad({})
    expect(await reopening).toBe(session)
    expect(preview()).toBeNull()
    full.mockReturnValueOnce(contents(path, 'Recovered text'))
    render(4)
    await expectText('Recovered text')
    expect(full).toHaveBeenLastCalledWith({ sessionId: id, path })
    expect(conditional).toHaveBeenCalledTimes(2)
    finishRead({ unchanged: false, file: contents(other, 'Late text') })

    full.mockReturnValueOnce(contents(path, 'New readiness epoch'))
    flushSync(() => {
      service.setReadiness('no-session')
      service.setReadiness('ready', id)
    })
    await expectText('New readiness epoch')
    expect(full).toHaveBeenCalledTimes(4)
    expect(conditional).toHaveBeenCalledTimes(2)

    conditional.mockReturnValueOnce(
      new Promise((resolve) => {
        finishRead = resolve
      }),
    )
    render(5)
    await vi.waitFor(() => expect(conditional).toHaveBeenCalledTimes(3))
    const switchingSignal = verify.mock.lastCall?.[2]?.signal
    expect(switchingSignal?.aborted).toBe(false)
    const replacementSession = new Session(client, id, '/workspace')
    addFiles(replacementSession)
    await replacementSession.attach()
    full.mockReturnValueOnce(contents(path, 'Different session object'))
    render(6, replacementSession)
    await expectText('Different session object')
    expect(switchingSignal?.aborted).toBe(true)
    await vi.waitFor(() =>
      expect(cancel).toHaveBeenCalledWith({ sessionId: id, requestId: expect.any(String) }),
    )
    expect(full).toHaveBeenCalledTimes(5)
    expect(conditional).toHaveBeenCalledTimes(3)
    finishRead({ unchanged: false, file: contents(path, 'Late from previous object') })
    expect(preview()?.textContent).toBe('Different session object')

    const refresh = '[aria-label="Refresh workspace files"]'
    const fileReview = () => document.querySelector('[data-testid="file-review"]')
    await vi.waitFor(() => expect(fileReview()).not.toBeNull())
    expect(count()?.textContent).toBe('1')
    const changeReads = changes.mock.calls.length
    const snapshot = changes.mock.results.at(-1)?.value
    if (!snapshot) throw new Error('Missing changes snapshot')
    changes.mockReturnValueOnce({ ...snapshot, files: [] })
    open(refresh)
    await vi.waitFor(() => expect(fileReview()).toBeNull())
    expect(count()).toBeNull()
    expect(changes).toHaveBeenCalledTimes(changeReads + 1)
    open(refresh)
    await vi.waitFor(() => expect(count()?.textContent).toBe('1'))
    expect(fileReview()).not.toBeNull()
    expect(changes).toHaveBeenCalledTimes(changeReads + 2)

    const entries = workbenchPanels.entries()
    replacement = vi.spyOn(workbenchPanels, 'entries').mockReturnValue(
      entries.map((entry) =>
        entry.id === 'files'
          ? {
              ...entry,
              component: ({ context }) => {
                inspect('replacement', context)
                return <p>Replacement panel</p>
              },
            }
          : entry,
      ),
    )
    unmountWorkbench(host)
    render(7)
    openFiles()
    await vi.waitFor(() => expect(views.has('replacement')).toBe(true))
    await assertRestricted('replacement')
  } finally {
    finishLoad({})
    finishRead({ unchanged: true, path: other, revision })
    unmountWorkbench(host)
    replacement?.mockRestore()
    reviewView.mockRestore()
    removeAction()
    await client.close()
    localStorage.clear()
    document.body.replaceChildren()
  }
})

it('cycles visible trace and plugin docks in both directions and leaves modal focus intact', () => {
  document.body.innerHTML = `
    <aside class="sidebar"><button id="sidebar-action">New session</button></aside>
    <section class="conversation-shell" hidden><button>Hidden conversation</button></section>
    <aside id="trace-panel"><select aria-label="Trace type"><option>All</option></select></aside>
    <aside id="workbench-right" hidden><button>Hidden dock</button></aside>
    <aside id="rightbar-panel"><button id="plugin-action">Plugin action</button></aside>
    <aside id="workbench-bottom"><button id="bottom-action">Terminal</button></aside>
    <form id="composer"><textarea aria-label="Task content"></textarea></form>`
  const geometry = vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(function (
    this: HTMLElement,
  ) {
    return (this.closest('[hidden]') ? [] : [{}]) as unknown as DOMRectList
  })
  try {
    const selectors = [
      '#sidebar-action',
      '#trace-panel select',
      '#plugin-action',
      '#bottom-action',
      '#composer textarea',
    ]
    document.querySelector<HTMLElement>(selectors[0]!)!.focus()
    for (const reverse of [false, true]) {
      const expected = reverse ? [...selectors].reverse() : [...selectors.slice(1), selectors[0]!]
      for (const selector of expected) {
        cycleTaskFocus(new KeyboardEvent('keydown', { key: 'F6', shiftKey: reverse, cancelable: true }))
        expect(document.activeElement).toBe(document.querySelector(selector))
      }
    }
    const bottom = document.getElementById('workbench-bottom')!
    bottom.style.position = 'fixed'
    bottom.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') bottom.hidden = true
    })
    document.getElementById('bottom-action')!.focus()
    cycleTaskFocus(new KeyboardEvent('keydown', { key: 'F6', cancelable: true }))
    expect(bottom.hidden).toBe(true)
    expect(document.activeElement).toBe(document.querySelector('#composer textarea'))
    const right = document.getElementById('workbench-right')!
    right.hidden = false
    right.style.position = 'absolute'
    right.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') right.hidden = true
    })
    right.querySelector('button')!.focus()
    const originalWidth = window.innerWidth
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 900 })
    try {
      // An overlay closes when focus leaves it; from 901px on the dock is a column and stays.
      cycleTaskFocus(new KeyboardEvent('keydown', { key: 'F6', cancelable: true }))
      expect(right.hidden).toBe(true)
      expect(document.activeElement).toBe(document.getElementById('plugin-action'))
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 901 })
      right.hidden = false
      right.querySelector('button')!.focus()
      cycleTaskFocus(new KeyboardEvent('keydown', { key: 'F6', cancelable: true }))
      expect(right.hidden).toBe(false)
      expect(document.activeElement).toBe(document.getElementById('plugin-action'))
      cycleTaskFocus(new KeyboardEvent('keydown', { key: 'F6', shiftKey: true, cancelable: true }))
      expect(document.activeElement).toBe(right.querySelector('button'))
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalWidth })
    }
    const modal = document.createElement('div')
    modal.setAttribute('role', 'dialog')
    modal.setAttribute('aria-modal', 'true')
    modal.innerHTML = '<button>Close</button>'
    document.body.append(modal)
    const close = modal.querySelector('button')!
    close.focus()
    cycleTaskFocus(new KeyboardEvent('keydown', { key: 'F6', cancelable: true }))
    expect(document.activeElement).toBe(close)
  } finally {
    geometry.mockRestore()
    document.body.replaceChildren()
  }
})

it('batches controller refreshes and isolates a failed right panel from the bottom panel and controls', () => {
  localStorage.clear()
  document.body.innerHTML =
    '<div class="workbench-split"><div id="controls"></div><aside id="workbench-right" hidden><div id="workbench-right-content"></div></aside><aside id="workbench-bottom" hidden><div id="workbench-bottom-content"></div></aside></div>'
  const host = document.getElementById('controls') as HTMLElement
  let fail = false
  let frame: FrameRequestCallback | undefined
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frame = callback
    return 1
  })
  vi.stubGlobal('cancelAnimationFrame', () => {})
  const diagnostics = vi.spyOn(console, 'error').mockImplementation(() => {})
  const right = workbenchPanels.register({
    id: 'test.error-right',
    edge: 'right',
    order: -100,
    titleKey: 'Right',
    component: ({ context }) => {
      if (fail) throw new Error('synthetic right panel failure')
      return <p>Right {(context.data as { progress: number }).progress}</p>
    },
  })
  const bottom = workbenchPanels.register({
    id: 'test.safe-bottom',
    edge: 'bottom',
    order: -100,
    titleKey: 'Bottom',
    component: ({ context }) => <p>Bottom {(context.data as { progress: number }).progress}</p>,
  })
  try {
    renderWorkbench(host, { t: (key) => key, data: { progress: 0 } })
    flushSync(() => {
      host.querySelector<HTMLButtonElement>('[data-edge="right"]')?.click()
      host.querySelector<HTMLButtonElement>('[data-edge="bottom"]')?.click()
    })
    const rightHost = document.getElementById('workbench-right-content')!
    const bottomHost = document.getElementById('workbench-bottom-content')!
    expect(rightHost.textContent).toContain('Right 0')
    expect(bottomHost.textContent).toContain('Bottom 0')
    for (let progress = 1; progress <= 100; progress++)
      renderWorkbench(host, { t: (key) => key, data: { progress } })
    expect(bottomHost.textContent).toContain('Bottom 0')
    flushSync(() => frame?.(0))
    expect(bottomHost.textContent).toContain('Bottom 100')
    fail = true
    renderWorkbench(host, { t: (key) => key, data: { progress: 101 } })
    flushSync(() => frame?.(0))
    expect(rightHost.querySelector('[data-agnes-region-error="workbench-right"]')).not.toBeNull()
    expect(bottomHost.textContent).toContain('Bottom 101')
    expect(host.querySelector('[data-edge="right"]')).not.toBeNull()
    expect(rightHost.querySelector('[role=tab]')).not.toBeNull()
    const expand = rightHost.querySelector<HTMLButtonElement>('[aria-label="workbench.expand"]')
    const close = rightHost.querySelector<HTMLButtonElement>('[aria-label="workbench.close"]')
    expect(expand).not.toBeNull()
    expect(close).not.toBeNull()
    if (!expand || !close) throw new Error('Missing workbench chrome')
    flushSync(() => expand.click())
    expect(expand.getAttribute('aria-pressed')).toBe('true')
    // happy-dom's window is 1024px wide: the enlarged dock leaves the composer its 420px.
    expect(
      document.querySelector<HTMLElement>('.workbench-split')?.style.getPropertyValue('--workbench-width'),
    ).toBe('min(60vw, 604px)')
    flushSync(() => close.click())
    expect(document.getElementById('workbench-right')?.hidden).toBe(true)
    flushSync(() => host.querySelector<HTMLButtonElement>('[data-edge="right"]')?.click())
    fail = false
    flushSync(() => rightHost.querySelector<HTMLButtonElement>('[data-agnes-region-error] button')?.click())
    expect(rightHost.textContent).toContain('Right 101')
  } finally {
    unmountWorkbench(host)
    right()
    bottom()
    diagnostics.mockRestore()
    vi.unstubAllGlobals()
    document.body.replaceChildren()
  }
})

it('shows a tab count beside the title and re-reads it when its source notifies', () => {
  localStorage.clear()
  document.body.innerHTML =
    '<div class="workbench-split"><div id="controls"></div><aside id="workbench-right" hidden><div id="workbench-right-content"></div></aside><aside id="workbench-bottom" hidden><div id="workbench-bottom-content"></div></aside></div>'
  const host = document.getElementById('controls') as HTMLElement
  const listeners = new Set<() => void>()
  let value: number | undefined = 3
  const remove = workbenchPanels.register({
    id: 'test.counted',
    order: 1,
    edge: 'right',
    titleKey: 'Changes',
    count: {
      subscribe: (listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      read: (context) => (context.data === 'session' ? value : undefined),
    },
    component: () => <p>Counted</p>,
  })
  try {
    renderRegion(host, <Dock context={{ t: (key) => key, data: 'session' }} />)
    flushSync(() => (host.querySelector('[data-edge="right"]') as HTMLButtonElement).click())
    const tab = document.getElementById('workbench-tab-test.counted')
    expect(tab?.querySelector('[data-testid="workbench-tab-count-test.counted"]')?.textContent).toBe('3')
    value = 0
    flushSync(() => {
      for (const listener of listeners) listener()
    })
    expect(tab?.querySelector('.workbench-tab-count')).toBeNull()
    value = 12
    flushSync(() => {
      for (const listener of listeners) listener()
    })
    expect(tab?.textContent).toBe('Changes12')
  } finally {
    unmountRegion(host)
    remove()
    expect(listeners.size).toBe(0)
    localStorage.clear()
  }
})

it('keeps the terminal dock registered until its owning Jobs contribution is released', () => {
  const release = registerJobsClientContribution()
  const releaseDuplicate = registerJobsClientContribution()
  releaseDuplicate()
  expect(workbenchPanels.get('terminal')?.titleKey).toBe('workbench.terminal.title')
  release()
  expect(workbenchPanels.get('terminal')).toBeUndefined()
})

it('defers a session-switch unmount past the current task and cancels it when the dock renders again', async () => {
  document.body.innerHTML =
    '<div class="workbench-split"><div id="controls"></div><aside id="workbench-right" hidden><div id="workbench-right-content"></div></aside><aside id="workbench-bottom" hidden><div id="workbench-bottom-content"></div></aside></div>'
  const host = document.getElementById('controls')!
  const nextTask = () => new Promise((resolve) => setTimeout(resolve, 0))
  try {
    renderWorkbench(host, { t: (key) => key, data: { session: { id: 'first' } } })
    const mounted = host.innerHTML
    expect(mounted).not.toBe('')
    // Switching sessions: the click task does not pay for tearing the dock down.
    unmountWorkbenchSoon(host)
    expect(host.innerHTML).toBe(mounted)
    await nextTask()
    expect(host.innerHTML).toBe('')
    // A dock rendered again before the deferred unmount runs stays mounted.
    renderWorkbench(host, { t: (key) => key, data: { session: { id: 'second' } } })
    unmountWorkbenchSoon(host)
    renderWorkbench(host, { t: (key) => key, data: { session: { id: 'second' } } })
    await nextTask()
    expect(host.innerHTML).not.toBe('')
  } finally {
    unmountWorkbench(host)
    document.body.replaceChildren()
  }
})

it('shows an approval dock without application tabs and focuses the sole conversation gate', () => {
  document.body.innerHTML =
    '<div class="workbench-split"><div id="controls"></div><aside id="workbench-right" hidden><div id="workbench-right-content"></div></aside><aside id="workbench-bottom" hidden><div id="workbench-bottom-content"></div></aside></div><div id="approval-content"><div data-approval-key="child-gate"><button data-approval-action="allow">Allow once</button></div></div>'
  const host = document.getElementById('controls')!
  const release = registerSessionApprovalPanel()
  try {
    renderWorkbench(host, { t: (key) => key, data: { session: { id: 'parent' } } })
    flushSync(() => host.querySelector<HTMLButtonElement>('[data-edge="right"]')?.click())
    expect(document.getElementById('workbench-tab-approvals')).toBeNull()
    const confirm = vi.fn()
    flushSync(() =>
      workbenchApproval.set({
        key: 'child-gate',
        title: 'Human approval',
        summary: 'Role requirements · child parent/child · write docs/SRS.md · taint',
        impact: 'Write file',
        actions: [{ id: 'live:allow_once', label: 'Allow once', onSelect: confirm }],
        disabled: false,
      }),
    )
    const tab = document.getElementById('workbench-tab-approvals')!
    expect(tab).not.toBeNull()
    flushSync(() => tab.click())
    const panel = document.getElementById('workbench-right-content')!
    expect(panel.textContent).toContain('Role requirements · child parent/child · write docs/SRS.md · taint')
    expect(panel.querySelector('[data-approval-action]')).toBeNull()
    flushSync(() =>
      [...panel.querySelectorAll<HTMLButtonElement>('button')]
        .find((button) => button.textContent === 'Go to confirmation')!
        .click(),
    )
    expect(document.activeElement).toBe(document.querySelector('[data-approval-action]'))
    expect(confirm).not.toHaveBeenCalled()
    const region = document.createElement('section')
    region.id = 'approval'
    const slot = document.createElement('div')
    slot.dataset.computerApproval = 'parent'
    region.append(slot)
    document.body.append(region)
    const focus = vi.fn()
    slot.addEventListener('agh-approval-focus', focus)
    flushSync(() => workbenchApproval.set({ kind: 'computer-access' }))
    expect(panel.textContent).toContain('Computer Use')
    expect(panel.querySelector('[data-approval-action]')).toBeNull()
    const goTo = [...panel.querySelectorAll('button')].find(
      (button) => button.textContent === 'Go to confirmation',
    )
    goTo?.click()
    expect(focus).toHaveBeenCalled()
    flushSync(() => workbenchApproval.set(undefined))
    expect(document.getElementById('workbench-tab-approvals')).toBeNull()
  } finally {
    unmountWorkbench(host)
    release()
    workbenchApproval.set(undefined)
    localStorage.clear()
    document.body.replaceChildren()
  }
  expect(workbenchPanels.get('approvals')).toBeUndefined()
})

it('opens a panel at the selection a link carries', () => {
  localStorage.clear()
  document.body.innerHTML =
    '<div class="workbench-split"><div id="controls"></div><aside id="workbench-right" hidden><div id="workbench-right-content"></div></aside><aside id="workbench-bottom" hidden><div id="workbench-bottom-content"></div></aside></div>'
  const host = document.getElementById('controls') as HTMLElement
  const dock = document.getElementById('workbench-right') as HTMLElement
  const remove = workbenchPanels.register({
    id: 'test.terminal-job',
    order: -100,
    edge: 'right',
    titleKey: 'Terminal job',
    component: ({ context }) => <p>Job {(context.selection as { childId?: string } | undefined)?.childId}</p>,
  })
  try {
    renderWorkbench(host, { t: (key) => key, data: { session: { id: 'first' } } })
    flushSync(() => {
      expect(workbenchNavigation.open('test.terminal-job', { childId: 'c1' })).toBe(true)
    })
    expect(dock.hidden).toBe(false)
    expect(dock.textContent).toContain('Job c1')
  } finally {
    unmountWorkbench(host)
    remove()
    localStorage.clear()
    document.body.replaceChildren()
  }
})

it.each([
  ['right', 'bottom', 390],
  ['right', 'right', 1440],
  ['bottom', 'bottom', 1440],
] as const)(
  'keeps the %s panel mounted but inactive under a %s extension at %i px',
  async (edge, extension, width) => {
    localStorage.clear()
    document.body.innerHTML =
      '<div class="workbench-split"><div id="controls"></div><aside id="workbench-right" hidden><div id="workbench-right-content"></div></aside><aside id="workbench-bottom" hidden><div id="workbench-bottom-content"></div></aside></div>'
    const host = document.getElementById('controls')
    const native = document.getElementById(`workbench-${edge}`)
    const overlay = document.getElementById(`workbench-${extension}`)
    if (!host || !native || !overlay) throw new Error('Missing dock surface')
    const separate = edge !== extension
    const remove = workbenchPanels.register({
      id: 'test.native',
      order: 1,
      edge,
      titleKey: 'Native tab',
      component: ({ context }) => (
        <input aria-label="Draft" data-visible={(context.data as WorkbenchContext).panelVisible} />
      ),
    })
    const click = (element: Element | null | undefined) => flushSync(() => (element as HTMLElement).click())
    vi.stubGlobal('innerWidth', width)
    pluginUiEntries.setScope(true, 'local')
    try {
      await pluginUiEntries.refresh(async () => ({
        entries: [
          {
            id: 'notes',
            placement: `workbench.${extension}`,
            packageId: 'my-plugin',
            rowId: 'my-plugin',
            integrity: `sha256-${'a'.repeat(64)}`,
            title: { en: 'Extension notes' },
            markdown: { en: '**Owned by the host**' },
          },
        ],
      }))
      renderRegion(host, <Dock context={{ t: (key) => key, data: { panelVisible: true } }} />)
      expect(overlay.hidden).toBe(true)
      if (separate) expect(host.querySelector('[data-edge="bottom"]')).toBeNull()
      click(host.querySelector(`[data-edge="${edge}"]`))
      const tab = native.querySelector('[aria-selected="true"]')
      expect(tab?.textContent).toBe('Native tab')
      const draft = native.querySelector('input')
      if (!draft) throw new Error('Missing draft input')
      draft.value = 'unfinished'
      expect(draft.dataset.visible).toBe('true')
      const layout = localStorage.getItem(layoutKey)
      const selection = localStorage.getItem(selectionKey)
      click(native.querySelector(`button[aria-label="${separate ? 'Bottom extensions' : 'Extensions'}"]`))
      const choice = await vi.waitFor(() => {
        const item = document.querySelector(`[data-testid="declarative-ui-workbench-${extension}-notes"]`)
        expect(item).not.toBeNull()
        return item
      })
      click(choice)
      expect(native.hidden).toBe(separate)
      expect(overlay.hidden).toBe(false)
      expect(overlay.querySelector('h2')?.textContent).toBe('Extension notes')
      if (separate) expect(overlay.querySelector('[role="tab"]')).toBeNull()
      expect(draft.dataset.visible).toBe('false')
      if (separate) flushSync(() => pluginUiEntries.packageChanged('my-plugin'))
      else click(overlay.querySelector('.declarative-ui-content button'))
      expect(overlay.hidden).toBe(separate)
      expect(native.hidden).toBe(false)
      expect(native.querySelector('[aria-selected="true"]')).toBe(tab)
      expect(native.querySelector('input')).toBe(draft)
      expect(draft.value).toBe('unfinished')
      expect(draft.dataset.visible).toBe('true')
      expect(localStorage.getItem(layoutKey)).toBe(layout)
      expect(localStorage.getItem(selectionKey)).toBe(selection)
    } finally {
      unmountRegion(host)
      remove()
      pluginUiEntries.setScope(false, '')
      document.body.replaceChildren()
      localStorage.clear()
      vi.unstubAllGlobals()
    }
  },
)
