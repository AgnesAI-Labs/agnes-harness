import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { Window } from 'happy-dom'
import { beforeAll, onTestFinished, vi } from 'vitest'
import { buildComputerPreload } from '../../web/tools/build-computer-preload.js'

let source: string
beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agh-preload-'))
  try {
    source = readFileSync(await buildComputerPreload(join(dir, 'titlebar.cjs')), 'utf8')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 30000)

// Isolated preload with a synthetic Electron boundary. Inspect the closed
// shadow root only here. Browser-generated clicks are tested separately.
export function preload(lang = 'en') {
  const dom = new Window({ url: 'http://localhost/?session=one' })
  const { document } = dom
  document.documentElement.lang = lang
  document.body.innerHTML =
    '<section id="approval" data-computer-session="one"><div data-computer-approval="one"></div></section>'
  const send = vi.fn()
  let receive!: (event: unknown, card: object) => void
  let refresh!: () => void
  let root!: ReturnType<typeof dom.Element.prototype.attachShadow>
  const attach = dom.Element.prototype.attachShadow
  vi.spyOn(dom.Element.prototype, 'attachShadow').mockImplementation(function (
    this: typeof document.body,
    init,
  ) {
    root = attach.call(this, init)
    return root
  })
  const timers = new Set<ReturnType<typeof setInterval>>()
  onTestFinished(() => {
    for (const timer of timers) clearInterval(timer)
    vi.restoreAllMocks()
    return dom.happyDOM.close()
  })
  runInNewContext(source, {
    console,
    TextEncoder,
    TextDecoder,
    setTimeout,
    clearTimeout,
    navigator: dom.navigator,
    Node: dom.Node,
    Element: dom.Element,
    HTMLElement: dom.HTMLElement,
    HTMLButtonElement: dom.HTMLButtonElement,
    requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
    cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
    Event: dom.Event,
    KeyboardEvent: dom.KeyboardEvent,
    ShadowRoot: dom.ShadowRoot,
    SVGElement: dom.SVGElement,
    URL,
    document,
    getComputedStyle: dom.getComputedStyle.bind(dom),
    MutationObserver: dom.MutationObserver,
    location: dom.location,
    window: dom,
    CSSStyleSheet: dom.CSSStyleSheet,
    setInterval(fn: () => void, ms: number) {
      const timer = setInterval(fn, ms)
      timers.add(timer)
      return timer
    },
    clearInterval,
    process: { isMainFrame: true, argv: ['--agh-desktop-origin=http://localhost', '--agh-control'] },
    require: () => ({
      ipcRenderer: {
        on: (channel: string, handler: typeof receive) => {
          if (channel === 'agh:control:card') receive = handler
          if (channel === 'agh:control:refresh') refresh = () => handler(null, {})
        },
        send,
      },
      contextBridge: { exposeInMainWorld() {} },
    }),
  })
  const show = (fields = {}) => {
    receive(null, {
      id: 'a',
      mode: 'app',
      reason: 'app',
      phase: 'pending',
      deadline: Date.now() + 60000,
      allowedTerms: ['cancel', 'session', 'persistent'],
      app: { name: 'Editor', bundle: 'org.editor', strong: true, publisher: 'Fixture Signer' },
      revision: 3,
      viewGeneration: 5,
      session: 'one',
      ...fields,
    })
    return root
  }
  return { show, send, dom, receive, refresh, shadow: () => root }
}

export function platformInput(
  dom: Window,
  root: ReturnType<typeof dom.Element.prototype.attachShadow>,
  button: InstanceType<typeof dom.HTMLButtonElement>,
  activation: string,
  covered = () => false,
) {
  const { document } = dom
  // Emulate the browser's read-only input/layout facts in the synthetic DOM.
  Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => true })
  Object.defineProperty(document, 'hidden', { configurable: true, value: false })
  Object.defineProperty(root, 'activeElement', { configurable: true, value: button })
  Object.defineProperty(button, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({ x: 0, y: 0, width: 100, height: 20 }),
  })
  for (const node of [button, root.host])
    Object.defineProperty(node, 'checkVisibility', { configurable: true, value: () => true })

  Object.defineProperty(document, 'elementFromPoint', {
    configurable: true,
    value: () => (covered() ? document.body : root.host),
  })
  Object.defineProperty(root, 'elementFromPoint', { configurable: true, value: () => button })
  return () => {
    const event =
      activation === 'Escape'
        ? new dom.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
        : new dom.MouseEvent('click', {
            detail: activation === 'mouse' ? 1 : 0,
            bubbles: true,
            button: 0,
            clientX: 20,
            clientY: 10,
          })
    Object.defineProperty(event, 'isTrusted', { configurable: true, value: true })
    button.dispatchEvent(event)
  }
}
