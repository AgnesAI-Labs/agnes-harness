import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { Window } from 'happy-dom'
import { expect, onTestFinished, vi } from 'vitest'

// Execute the isolated preload with a synthetic DOM and event source. No
// Electron, keyboard, system click, or permission change is involved.
export const summary = 'Mac · 外发消息 · 仅可在本机核对后提交一次 · ' + 'a'.repeat(64)
export const ref = { id: 'one', revision: 1, summary }
export const preview = () => ({
  ...ref,
  expires: Date.now() + 5000,
  fields: {
    app: 'synthetic',
    account: 'account',
    kind: 'person' as const,
    recipient: 'person',
    content: '<script>danger()</script>[allow](javascript:bad)',
    action: 'invoke' as const,
    version: 1,
    attachments: 0 as const,
  },
})

export async function preload(
  session: string,
  read: (ref: unknown) => unknown,
  click: (ref: unknown) => void,
  argument = '--agh-sample-review',
) {
  const release = argument === '--agh-release-review'
  const href = 'http://localhost/?session=' + encodeURIComponent(session)
  const dom = new Window({ url: href })
  onTestFinished(() => dom.happyDOM.close())
  dom.document.body.innerHTML = `
    <div id="approval-content" data-agnes-region-owner="builtin" data-agnes-region-unit="approval">
      <div data-approval-key="one"><div data-local-review></div><div class="approval-actions">
        <button data-approval-action="durable:allowed-once"><span>Allow once</span></button>
        <button data-approval-action="durable:rejected">Reject</button>
      </div></div>
    </div>`
  Object.defineProperty(dom.document, 'readyState', { value: 'loading' })
  const slot = dom.document.querySelector('[data-local-review]')
  if (!slot) throw Error('missing review slot')
  slot.setAttribute('data-local-review', JSON.stringify([session, 'one', 1, summary]))
  const shadow = vi.spyOn(slot, 'attachShadow')
  const ready = vi.fn()
  let notify!: (event: unknown, id?: string) => void
  slot.addEventListener('agh-preview-ready', ready)
  for (const k of ['clientHeight', 'clientWidth'])
    Object.defineProperty(dom.HTMLElement.prototype, k, { get: () => 100, configurable: true })
  let listener!: (event: object) => void
  const send = vi.fn((channel: string, value: unknown) => {
    expect(channel).toBe(release ? 'agh:control:review-click' : 'agh:control:sample-click')
    click(value)
  })
  runInNewContext(readFileSync(new URL('../src/titlebar.cjs', import.meta.url), 'utf8'), {
    URL,
    location: new URL(href),
    Element: dom.Element,
    document: dom.document,
    Event: dom.Event,
    CSSStyleSheet: dom.CSSStyleSheet,
    MutationObserver: dom.MutationObserver,
    setTimeout: dom.setTimeout.bind(dom),
    clearTimeout: dom.clearTimeout.bind(dom),
    process: {
      isMainFrame: true,
      argv: ['--agh-desktop-origin=http://localhost', '--agh-control', argument],
    },
    require: () => ({
      ipcRenderer: {
        on(name: string, handler: typeof notify) {
          if (name === 'agh:control:preview-changed') notify = handler
        },
        send,
        invoke: (_: string, r: unknown) => read(r),
      },
      contextBridge: { exposeInMainWorld() {} },
    }),
    window: {
      addEventListener(event: string, fn: typeof listener, capture: boolean) {
        if (event === 'click' && capture) listener = fn
      },
    },
  })
  function press(selector: string, extra = {}) {
    listener({
      target: dom.document.querySelector(selector),
      isTrusted: true,
      button: 0,
      detail: 1,
      preventDefault() {},
      stopImmediatePropagation() {},
      ...extra,
    })
  }
  await vi.waitFor(() => expect(ready).toHaveBeenCalledOnce())
  expect(slot.shadowRoot).toBeNull()
  expect(dom.document.body.textContent).not.toContain('danger')
  const root = shadow.mock.results[0]?.value
  return { press, send, update: (id?: string) => notify({}, id), displayed: () => root.textContent }
}

export const editPreview = () => ({
  ...ref,
  expires: Date.now() + 5000,
  summary: 'Computer Use · 本机核对正文 · ' + 'b'.repeat(64),
  fields: {
    kind: 'edit' as const,
    app: 'app:test',
    window: 'w',
    source: 'proposal' as const,
    content: '晨灯\n👩🏿‍🚀 <script>danger()</script>',
    action: 'typeText' as const,
    format: 'text' as const,
  },
})
