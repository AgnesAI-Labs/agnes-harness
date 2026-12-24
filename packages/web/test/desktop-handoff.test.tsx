// @vitest-environment happy-dom

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { Context } from '@agnes/cordis'
import { type ClientContext, conversationCards, SessionService, SlotRegistry } from '@agnes/web-client'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, onTestFinished, vi } from 'vitest'
import { apply } from '../../computer-use/cua-ui/src/index.js'
import { WebConversationMessages } from '../src/conversation-message-adapter.js'
import { zhLocaleService } from './helpers/locale.js'

it('mounts a paused handoff in the current running tool and retires the isolated buttons with the session', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const ctx = new Context()
  await ctx.plugin(SlotRegistry)
  const registry = (ctx as unknown as { slots: SlotRegistry }).slots
  registry.setSession('one')
  const session = new SessionService(ctx, 'one')
  session.setReadiness('ready', 'one')
  const availability = { availability: 'active', lifetime: 'profile', owner: 'owner', activationId: 'first' }
  let unregister = () => {}
  apply({
    module: { rowId: 'ext:agnes.computer-use/main', packageId: '@agnes/computer-use' },
    availability: { subscribe: () => () => {}, getSnapshot: () => availability },
    session,
    locale: { register: vi.fn() },
    settingsSections: { register: vi.fn() },
    conversationCards: {
      register: (card: Parameters<typeof conversationCards.register>[0]) => {
        unregister = conversationCards.register(card)
      },
    },
  } as unknown as ClientContext)
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const send = vi.fn()
  const location = new URL('http://localhost/?session=one')
  const timers = new Set<ReturnType<typeof setInterval>>()
  let receive!: (event: unknown, card: object) => void
  let shadow: ShadowRoot | undefined
  const attach = Element.prototype.attachShadow
  vi.spyOn(Element.prototype, 'attachShadow').mockImplementation(function (this: Element, opts) {
    const current = attach.call(this, opts)
    if (this.hasAttribute('data-agh-revision')) shadow = current
    return current
  })
  onTestFinished(async () => {
    for (const timer of timers) clearInterval(timer)
    await act(async () => root.unmount())
    host.remove()
    unregister()
    await ctx.fiber.dispose()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })
  runInNewContext(readFileSync(join(import.meta.dirname, '../../desktop/src/titlebar.cjs'), 'utf8'), {
    URL,
    location,
    document,
    window,
    getComputedStyle,
    CSSStyleSheet,
    MutationObserver,
    setInterval(fn: () => void, ms: number) {
      const timer = setInterval(fn, ms)
      timers.add(timer)
      return timer
    },
    clearInterval,
    process: { isMainFrame: true, argv: ['--agh-desktop-origin=http://localhost', '--agh-control'] },
    require: () => ({
      contextBridge: { exposeInMainWorld: vi.stubGlobal },
      ipcRenderer: {
        send,
        on: (name: string, cb: typeof receive) => {
          if (name === 'agh:handoff:card') receive = cb
        },
      },
    }),
  })
  const tool = {
    kind: 'tool' as const,
    id: 't',
    name: 'computer_use',
    seq: 2,
    toolUseId: 'call',
    summary: 'Computer Use',
    status: 'running' as const,
  }
  await import('../src/desktop-handoff.js')
  await act(async () =>
    root.render(
      <WebConversationMessages
        session={session}
        registry={registry}
        nodes={[tool]}
        locale={zhLocaleService()}
      />,
    ),
  )
  await vi.waitFor(() => expect(host.querySelector('[data-agh-handoff]')).toBeTruthy())
  const card = {
    session: 'one',
    toolUseId: 'call',
    revision: 2,
    state: 'paused',
    reason: 'login',
    appName: 'Editor',
    expiresAt: new Date(Date.now() + 30000).toISOString(),
    id: 'private',
    css: '',
  }
  async function present(value: object) {
    await act(async () => {
      receive(null, value)
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
  await present({ ...card, id: 'expired', expiresAt: new Date(0).toISOString() })
  expect(shadow).toBeUndefined()
  expect(send.mock.calls).toEqual([['agh:handoff:answer', { id: 'expired', revision: 2, choice: 'cancel' }]])
  send.mockClear()
  await present({ ...card, id: 'first', revision: 1, state: 'waiting_for_user' })
  await vi.waitFor(() => expect(shadow?.textContent).toContain('Recheck'))
  expect(shadow?.textContent).toContain('Pause')
  const first = shadow
  await present({ id: 'first', closed: true })
  expect(first?.querySelector('button')).toBeNull()
  await present(card)
  await vi.waitFor(() => expect(shadow?.textContent).toContain('Continue checking'))
  await present({ id: 'first', closed: true })
  expect(shadow?.textContent).toContain('Continue checking')
  expect(host.innerHTML).not.toContain('private')
  expect(shadow?.host.shadowRoot).toBeNull()
  shadow?.querySelectorAll('button').forEach((b) => {
    b.click()
  })
  expect(send).not.toHaveBeenCalled()
  await act(async () => session.setReadiness('history-only', 'one'))
  await vi.waitFor(() => expect(shadow?.querySelector('button')).toBeNull())
  expect(send.mock.calls).toEqual([['agh:handoff:answer', { id: 'private', revision: 2, choice: 'cancel' }]])
  await act(async () => session.setReadiness('ready', 'two'))
  expect(host.querySelector('[data-agh-revision]')).toBeNull()
})
