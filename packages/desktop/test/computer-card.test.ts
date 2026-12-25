import { EventEmitter } from 'node:events'
import { expect, it, onTestFinished, vi } from 'vitest'
import { platformInput, preload } from './computer-preload.js'

it.each([
  ['en', 'new instance', 'may show a new window', 'Allow once'],
  ['zh-CN', '再打开一个', '可能显示新窗口', '仅本次允许'],
])('distinguishes the one-time launch purpose in %s', (lang, purpose, effect, start) => {
  const { show } = preload(lang)
  const instance = show({ reason: 'newInstance', allowedTerms: ['cancel', 'once'] })
  expect(instance.host.parentElement?.id).toBe('approval')
  expect(instance.querySelector('h2')?.textContent).toContain(purpose)
  expect(instance.textContent).toContain(effect)
  expect(instance.textContent).toContain('Fixture Signer')
  expect(instance.querySelectorAll('button')).toHaveLength(2)
  expect(instance.querySelector('button:last-child')?.textContent).toBe(start)
})

it('uses the shared approval, rejects synthetic clicks and freezes all choices during verification', () => {
  const { show, send } = preload()
  const root = show()
  expect(root.querySelector('[data-kind="computer-access"]')).toBeTruthy()
  expect(root.host.shadowRoot).toBeNull()
  expect(root.querySelector('dialog,input,select')).toBeNull()
  expect(root.textContent).toContain('screenshots')
  expect(root.textContent).toContain('all sites')
  expect(root.querySelector('button')?.textContent).toBe('Reject')
  expect(root.querySelectorAll('button')).toHaveLength(3)
  root.querySelector('button:last-child')?.click()
  expect(send).not.toHaveBeenCalledWith('agh:control:answer', expect.anything())
  show({ phase: 'verifying' })
  expect(root.querySelectorAll('button:enabled')).toHaveLength(0)
  expect(root.textContent).toContain('Verifying')
  show({ phase: 'closed' })
  expect(root.querySelector('button')).toBeNull()
})

it.each(['mouse', 'keyboard', 'Escape'])(
  'accepts a single visible focused %s activation inside the isolated tree',
  async (activation) => {
    const { bindComputerCards } = await import('../src/main.mjs')
    const { receive, send, dom, shadow } = preload()
    const ipc = new EventEmitter()
    const sender = {
      mainFrame: {},
      isDestroyed: () => false,
      send(channel: string, card: object) {
        if (channel === 'agh:control:card') receive(null, structuredClone(card))
      },
    }
    const win = {
      webContents: sender,
      isFocused: () => true,
      isVisible: () => true,
      isMinimized: () => false,
    }
    const cards = bindComputerCards(
      ipc,
      () => win,
      () => true,
      (id: string) => id === 'one',
    )
    const forward = (name: string, value: unknown) =>
      ipc.emit(name, { sender, senderFrame: sender.mainFrame }, value)
    send.mockImplementation(forward)
    for (const [name, value] of send.mock.calls) forward(name, value)
    const lifetime = new AbortController()
    const decision = cards.ask(
      {
        id: 'a',
        session: 'one',
        revision: 3,
        reason: 'app',
        mode: 'app',
        allowedTerms: ['cancel', 'session', 'persistent'],
        choices: [{ name: 'Editor', bundle: 'org.editor', strong: true, index: 7 }],
      },
      lifetime.signal,
    )
    const root = shadow()
    const button = root.querySelector('button:last-child')
    if (!button) throw Error('Missing approval action')
    let covered = true
    const press = platformInput(dom, root, button, activation, () => covered)
    press()
    const answers = () => send.mock.calls.filter(([name]) => name === 'agh:control:answer')
    expect(answers()).toHaveLength(0)
    covered = false
    press()
    press()
    expect(answers()).toEqual([
      [
        'agh:control:answer',
        {
          id: 'a',
          revision: 3,
          viewGeneration: expect.any(Number),
          term: activation === 'Escape' ? 'cancel' : 'persistent',
        },
      ],
    ])
    expect(await decision).toEqual({ term: activation === 'Escape' ? 'cancel' : 'persistent', index: 7 })
    expect(root.querySelectorAll('button:enabled')).toHaveLength(0)
    lifetime.abort()
    expect(root.querySelector('button')).toBeNull()
  },
)

it('unmounts for ordinary approvals, ignores remote views and returns with a fresh mount', async () => {
  const { show, send, dom } = preload()
  const root = show()
  const region = dom.document.getElementById('approval')
  if (!region) throw Error('Missing approval region')
  delete region.dataset.computerSession
  await vi.waitFor(() => expect(root.querySelector('button')).toBeNull())
  expect(send).not.toHaveBeenCalledWith('agh:control:answer', expect.anything())
  dom.history.replaceState(null, '', '/?session=one&remote=yes')
  region.dataset.computerSession = 'one'
  show({ viewGeneration: 6 })
  expect(root.querySelector('button')).toBeNull()
  dom.history.replaceState(null, '', '/admin?session=one')
  region.dataset.computerSession = 'one'
  await dom.happyDOM.waitUntilComplete()
  show({ viewGeneration: 6 })
  expect(root.querySelector('button')).toBeNull()
  dom.history.replaceState(null, '', '/?session=one')
  region.dataset.computerSession = 'one'
  await vi.waitFor(() => expect(send.mock.calls.at(-1)).toEqual(['agh:control:view', 'one']))
  show({ viewGeneration: 7 })
  show({ phase: 'closed', viewGeneration: 5 })
  expect(root.querySelectorAll('button')).toHaveLength(3)
})

it.each([
  ['resume', 'Resume'],
  ['resume', '继续控制', 'zh-CN'],
  ['paste', 'clipboard'],
  ['closeWindow', 'Close'],
  ['step', 'Editor'],
  ['login', 'Sign in'],
  ['verification', 'verification'],
])('keeps %s separate from app grants (%s)', (reason, phrase, locale) => {
  const { show } = preload(locale)
  const root = show({ reason, allowedTerms: ['cancel', 'once'] })
  expect(root.textContent).toContain(phrase)
  if (reason === 'resume') {
    expect(root.textContent).toMatch(
      locale === 'zh-CN' ? /中断.*重新检查.*不会重复/ : /interrupted.*recheck.*will not repeat/i,
    )
    expect(root.textContent).not.toMatch(/after takeover|you took control|你已接管/i)
    expect(root.textContent).not.toMatch(/核对上次|是否执行|verify the (last|previous)|did .* run/i)
  }
  expect(root.textContent).not.toMatch(/Always allow|始终允许/)
  expect(root.querySelectorAll('button')).toHaveLength(2)
})

it('treats hostile labels as text and never upgrades weak identity', () => {
  const { show } = preload()
  const root = show({ app: { name: '<em>Editor</em>\u202e', bundle: 'org.editor', strong: false } })
  expect(root.querySelector('em')).toBeNull()
  expect(root.textContent).not.toContain('\u202e')
  expect(root.textContent).not.toContain('Always allow')
})

// Import the real IPC binding without starting an Electron application.
vi.mock('electron', () => ({
  app: { setName() {}, setAppUserModelId() {}, requestSingleInstanceLock: () => false, quit() {} },
  safeStorage: { isEncryptionAvailable: () => true },
}))

it('binds replies to one visible session, frame, revision and mount through switches, reload and abort', async () => {
  const { bindComputerCards } = await import('../src/main.mjs')
  expect(bindComputerCards).toBeTypeOf('function')
  vi.useFakeTimers()
  onTestFinished(() => {
    vi.useRealTimers()
  })
  const ipc = new EventEmitter()
  const send = vi.fn()
  const sender = { send, mainFrame: {}, isDestroyed: () => false }
  const win = { webContents: sender, isFocused: () => true, isVisible: () => true, isMinimized: () => false }
  let session = 'one'
  const event = () => ({ sender, senderFrame: sender.mainFrame })
  const cards = bindComputerCards(
    ipc,
    () => win,
    (e: ReturnType<typeof event>) => e.sender === sender && e.senderFrame === sender.mainFrame,
    (id: string) => session === id,
  )
  const show = (id: string) => {
    session = id
    cards.navigate()
    ipc.emit('agh:control:view', event(), id)
  }
  const a = new AbortController(),
    b = new AbortController()
  const request = {
    session: 'one',
    id: 'a',
    revision: 3,
    toolUseId: 'tool',
    expiresAt: new Date(Date.now() + 360000).toISOString(),
    reason: 'app',
    allowedTerms: ['cancel', 'session'],
    choices: [{ name: 'Editor', bundle: 'org.editor', strong: true, index: 9, secret: 'private' }],
  }
  const answer = (card: typeof request & { viewGeneration: number }, extra = {}, from = event()) =>
    ipc.emit('agh:control:answer', from, {
      id: card.id,
      revision: card.revision,
      viewGeneration: card.viewGeneration,
      term: 'session',
      ...extra,
    })
  expect(() => cards.ask(request, a.signal)).toThrow('APP_APPROVAL_UNAVAILABLE')
  show('one')
  expect(() =>
    cards.ask({ ...request, choices: [...request.choices, ...request.choices] }, a.signal),
  ).toThrow('APP_APPROVAL_UNAVAILABLE')
  expect(() => cards.ask({ ...request, allowedTerms: undefined }, a.signal)).toThrow(
    'APP_APPROVAL_UNAVAILABLE',
  )
  const done = vi.fn()
  const first = cards.ask(request, a.signal).then(done)
  const latest = () => send.mock.calls.filter(([channel]) => channel === 'agh:control:card').at(-1)?.[1]
  const old = latest()
  expect(old.app).not.toHaveProperty('secret')
  expect(old).not.toHaveProperty('choices')
  show('two')
  const second = cards.ask({ ...request, session: 'two' }, b.signal)
  const other = latest()
  answer(old)
  vi.advanceTimersByTime(300000)
  show('one')
  const beforeReload = latest()
  sender.mainFrame = {}
  show('one')
  const current = latest()
  expect(current.deadline).toBe(old.deadline)
  for (const stale of [old, other, beforeReload]) answer(stale)
  answer(current, { revision: 2 })
  answer(current, { term: 'persistent' })
  answer(current, { index: 0 })
  answer(current, {}, { sender, senderFrame: {} })
  answer(current, {}, { sender: { ...sender }, senderFrame: sender.mainFrame })
  await Promise.resolve()
  expect(done).not.toHaveBeenCalled()
  answer(current)
  answer(current, { term: 'cancel' })
  await first
  expect(done).toHaveBeenCalledWith(expect.objectContaining({ term: 'session', index: 9 }))
  expect(latest().phase).toBe('verifying')
  a.abort()
  expect(latest().phase).toBe('closed')
  show('two')
  const stopped = latest()
  b.abort()
  answer(stopped)
  expect(await second).toBeNull()
  const expired = cards.ask({ ...request, session: 'two', id: 'c' }, new AbortController().signal)
  vi.advanceTimersByTime(60001)
  answer(latest())
  expect(await expired).toBeNull()
  // An ordinary review owns the region. New CU requests remain dormant until it leaves.
  ipc.emit('agh:control:view', event(), undefined)
  const deferred = cards.ask(
    {
      ...request,
      session: 'two',
      id: 'e',
      reason: 'paste',
      allowedTerms: ['cancel', 'once'],
      expiresAt: new Date(Date.now() + 5000).toISOString(),
    },
    new AbortController().signal,
  )
  expect(cards.pending()).toBe(false)
  show('two')
  const paste = latest()
  expect(paste.reason).toBe('paste')
  answer(paste)
  answer(paste, { term: 'cancel' })
  expect(await deferred).toEqual({ term: 'cancel', index: 9 })
  const closing = cards.ask(
    { ...request, session: 'two', id: 'd', expiresAt: new Date(Date.now() + 5000).toISOString() },
    new AbortController().signal,
  )
  cards.close()
  expect(await closing).toBeNull()
})
