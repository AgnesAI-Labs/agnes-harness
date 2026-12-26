import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { Window } from 'happy-dom'
import { expect, test, vi } from 'vitest'
import { installMhsPresentation } from '../src/mhs-presentation.mjs'

const { fromId } = vi.hoisted(() => ({ fromId: vi.fn() }))
vi.mock('electron', () => ({ webFrameMain: { fromId } }))

const workbenchOrigin = 'http://127.0.0.1:4182'
const siteOrigin = 'https://agh.agnes-ai.cn'
const workbenchUrl = `${workbenchOrigin}/?page=mhs`

function harness() {
  const mainFrame = { url: workbenchUrl }
  const contents = Object.assign(new EventEmitter(), { mainFrame, isDestroyed: () => false })
  const frame = Object.assign(new EventEmitter(), {
    parent: mainFrame,
    name: 'agnes-harness-mhs',
    origin: siteOrigin,
    url: `${siteOrigin}/en/delivery/#contact`,
    detached: false,
    isDestroyed: () => false,
    executeJavaScript: vi.fn().mockResolvedValue(undefined),
  })
  fromId.mockReturnValue(frame)
  installMhsPresentation(contents, workbenchOrigin)
  const complete = (main = false) => contents.emit('did-frame-finish-load', {}, main, 20, 42)
  const domReady = () => {
    contents.emit('frame-created', {}, { frame })
    frame.emit('dom-ready')
  }
  return { complete, domReady, frame, mainFrame }
}

test('loads the bundled presentation on each completed document in the MHS frame', () => {
  const { complete, frame } = harness()
  complete()
  frame.url = `${siteOrigin}/collaboration/`
  complete()
  expect(frame.executeJavaScript).toHaveBeenCalledTimes(2)
  const [payload, userGesture] = frame.executeJavaScript.mock.calls[0] ?? []
  expect(payload).toContain('data-agh-mhs-desktop')
  expect(payload).toContain('.hero-header')
  expect(userGesture).toBeUndefined()
})

test('injects one stylesheet and one icon, preserves product names and accepts only parent colors', async () => {
  const { complete, frame } = harness()
  frame.url = `${siteOrigin}/`
  complete()
  const [payload] = frame.executeJavaScript.mock.calls[0] ?? []
  const window = new Window({ url: frame.url })
  const { document } = window
  try {
    const root = document.documentElement
    root.lang = 'zh-CN'
    root.dataset.sitePage = 'home'
    document.body.innerHTML = `
      <header class="hero-header"><nav class="primary-navigation"></nav></header>
      <div class="hero-description"><span>搭建 AGH Agent Loop</span><span>双 Loop RSI 测试</span></div>
      <div class="hero-action"><button class="button">开始</button></div>`
    const post = vi.spyOn(window.parent, 'postMessage').mockImplementation(() => {})
    const context = {
      window,
      document,
      location: window.location,
      CSSStyleSheet: window.CSSStyleSheet,
      CSS: window.CSS,
      MutationObserver: window.MutationObserver,
    }
    runInNewContext(payload, context)
    runInNewContext(payload, context)
    expect(post).toHaveBeenCalledWith('agh:mhs-presentation-ready', workbenchOrigin)
    expect(document.adoptedStyleSheets).toHaveLength(1)
    expect(document.querySelectorAll('.hero-action .agh-mhs-icon')).toHaveLength(1)
    expect(document.querySelector('.hero-description span')?.textContent).toBe('搭建 AGH Agent Loop')
    const send = (origin: string) =>
      window.dispatchEvent(
        new window.MessageEvent('message', {
          origin,
          source: window.parent,
          data: { type: 'agh:mhs-colors', colors: { '--agnes-text-primary': 'red' } },
        }),
      )
    send('https://unrelated.test')
    expect(root.style.getPropertyValue('--agnes-text-primary')).toBe('')
    send(workbenchOrigin)
    expect(post).toHaveBeenCalledWith('agh:mhs-colors-applied', workbenchOrigin)
    root.removeAttribute('style')
    root.removeAttribute('data-agh-mhs-desktop')
    document.dispatchEvent(new window.Event('astro:after-swap'))
    expect(root.hasAttribute('data-agh-mhs-desktop')).toBe(true)
    expect(root.style.getPropertyValue('--agnes-text-primary')).toBe('red')
  } finally {
    await window.happyDOM.close()
  }
})

test('applies the presentation as soon as the trusted document is ready', () => {
  const { domReady, frame } = harness()
  domReady()
  expect(frame.executeJavaScript).toHaveBeenCalledOnce()
})

test('styles the retained MHS frame when it finishes loading behind another page', () => {
  const { complete, frame, mainFrame } = harness()
  mainFrame.url = `${workbenchOrigin}/?page=plugins`
  complete()
  mainFrame.url = workbenchUrl
  expect(frame.executeJavaScript).toHaveBeenCalledOnce()
})

test('keeps the styling out of the main window, sibling frames, unrelated routes and other origins', () => {
  const { complete, frame, mainFrame } = harness()
  complete(true)

  mainFrame.url = `${workbenchOrigin}/unrelated?page=mhs`
  complete()
  mainFrame.url = 'http://127.0.0.1:4183/?page=mhs'
  complete()
  mainFrame.url = workbenchUrl

  frame.name = 'other-frame'
  complete()
  frame.name = 'agnes-harness-mhs'

  frame.parent = { url: workbenchUrl }
  complete()
  frame.parent = mainFrame

  for (const url of [
    'https://mhs.agnes-ai.cn/',
    'https://agh.agnes-ai.cn.example.org/',
    'http://127.0.0.1:4321/',
    `${siteOrigin}/unknown/`,
  ]) {
    frame.url = url
    frame.origin = new URL(url).origin
    complete()
  }

  frame.url = `${siteOrigin}/`
  frame.origin = siteOrigin
  frame.detached = true
  complete()

  expect(frame.executeJavaScript).not.toHaveBeenCalled()
})

test('mounts the macOS caption when preload runs before the document root exists', async () => {
  const preload = readFileSync(new URL('../src/titlebar.cjs', import.meta.url), 'utf8')
  const window = new Window({ url: workbenchUrl })
  const { document } = window
  const root = document.documentElement
  root.remove()
  Object.defineProperty(document, 'readyState', { value: 'loading', configurable: true })
  try {
    runInNewContext(preload, {
      require: () => ({ contextBridge: { exposeInMainWorld() {} }, ipcRenderer: new EventEmitter() }),
      process: { isMainFrame: true, platform: 'darwin', argv: [`--agh-desktop-origin=${workbenchOrigin}`] },
      location: window.location,
      window,
      document,
      getComputedStyle: window.getComputedStyle.bind(window),
      MutationObserver: window.MutationObserver,
    })
    document.append(root)
    document.dispatchEvent(new window.Event('DOMContentLoaded'))
    expect(document.body.firstElementChild?.id).toBe('agh-desktop-chrome')
    expect(root.dataset.aghDesktopChrome).toBe('mac')
  } finally {
    await window.happyDOM.close()
  }
})

test('sends referrer-free links and programmatic link buttons through the main-frame preload', () => {
  const preload = readFileSync(new URL('../src/titlebar.cjs', import.meta.url), 'utf8')
  const listeners = new EventEmitter()
  const send = vi.fn()
  const userActivation = { isActive: true }
  const window = {
    agnesDesktopOpenLink: undefined as ((href: string) => void) | undefined,
    addEventListener: listeners.on.bind(listeners),
    navigator: { userActivation },
  }
  class Link {
    href = 'https://example.test/docs'
    target = '_blank'
    rel = 'noopener noreferrer'
    hasAttribute(name: string) {
      return name === 'href' || name === 'rel'
    }
  }
  const run = (isMainFrame: boolean) =>
    runInNewContext(preload, {
      require: () => ({
        contextBridge: {
          exposeInMainWorld: (key: string, value: unknown) => Object.assign(window, { [key]: value }),
        },
        ipcRenderer: { send },
      }),
      process: { isMainFrame, platform: 'darwin', argv: [`--agh-desktop-origin=${workbenchOrigin}`] },
      location: new URL(workbenchUrl),
      window,
      document: { baseURI: workbenchUrl, readyState: 'loading', addEventListener() {} },
      URL,
      HTMLAnchorElement: Link,
    })
  run(false)
  expect(listeners.listenerCount('click')).toBe(0)
  expect(window.agnesDesktopOpenLink).toBeUndefined()
  run(true)
  const event = {
    type: 'click',
    button: 0,
    isTrusted: true,
    preventDefault: vi.fn(),
    composedPath: () => [new Link()],
  }
  listeners.emit('click', { ...event, isTrusted: false })
  expect(send).not.toHaveBeenCalled()
  listeners.emit('click', event)
  expect(event.preventDefault).toHaveBeenCalledOnce()
  expect(send).toHaveBeenLastCalledWith('agh:desktop:open-link', 'https://example.test/docs')

  window.agnesDesktopOpenLink?.('https://example.test/package')
  expect(send).toHaveBeenLastCalledWith('agh:desktop:open-link', 'https://example.test/package')
  userActivation.isActive = false
  window.agnesDesktopOpenLink?.('https://example.test/no-gesture')
  expect(send).toHaveBeenCalledTimes(2)
})

test('reveals only the retained MHS frame on trusted readiness or the load fallback', () => {
  const preload = readFileSync(new URL('../src/titlebar.cjs', import.meta.url), 'utf8')
  const listeners = new EventEmitter()
  class Frame {
    contentWindow = { postMessage: vi.fn() }
    isConnected = true
    ready = false
    matches(selector: string) {
      return !selector.includes('[data-home-page=') && selector.includes(this.name)
    }
    name = 'agnes-harness-mhs'
    hasAttribute(name: string) {
      return name === 'data-agh-mhs-ready' && this.ready
    }
    setAttribute(name: string) {
      if (name === 'data-agh-mhs-ready') this.ready = true
    }
  }
  const frame = new Frame()
  vi.useFakeTimers()
  try {
    runInNewContext(preload, {
      require: () => ({ contextBridge: { exposeInMainWorld() {} } }),
      process: { isMainFrame: true, argv: [`--agh-desktop-origin=${workbenchOrigin}`] },
      location: new URL(`${workbenchOrigin}/?page=plugins`),
      HTMLIFrameElement: Frame,
      MutationObserver: class {
        observe() {}
      },
      document: {
        readyState: 'loading',
        addEventListener() {},
        querySelector: (selector: string) => (frame.matches(selector) ? frame : null),
      },
      window: {
        addEventListener: listeners.on.bind(listeners),
        getComputedStyle: () => ({ getPropertyValue: () => 'CanvasText' }),
        setTimeout,
        clearTimeout,
      },
    })
    const ready = { data: 'agh:mhs-presentation-ready', source: frame.contentWindow, origin: siteOrigin }
    listeners.emit('load', { target: frame })
    listeners.emit('message', { ...ready, origin: 'https://example.org' })
    listeners.emit('message', { ...ready, source: {} })
    expect(frame.ready).toBe(false)
    listeners.emit('message', ready)
    expect(frame.ready).toBe(false)
    listeners.emit('message', { ...ready, data: 'agh:mhs-colors-applied' })
    expect(frame.ready).toBe(true)
    expect(frame.contentWindow.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'agh:mhs-colors' }),
      siteOrigin,
    )
    expect(vi.getTimerCount()).toBe(0)

    const fallback = new Frame()
    listeners.emit('load', { target: fallback })
    vi.advanceTimersByTime(750)
    expect(fallback.ready).toBe(true)
    const removed = new Frame()
    listeners.emit('load', { target: removed })
    removed.isConnected = false
    vi.advanceTimersByTime(750)
    expect(removed.ready).toBe(false)
  } finally {
    vi.useRealTimers()
  }
})
