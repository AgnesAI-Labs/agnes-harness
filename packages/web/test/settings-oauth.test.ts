// @vitest-environment happy-dom

import type { ConfigOAuthInput, ConfigOAuthPrompt, ConfigProvider, ConfigSnapshot } from '@agnes/protocol'
import type { Client } from '@agnes/sdk/browser'
import { createSettingsController, type SettingsController } from '@agnes/web-admin/settings'
import { setLocaleTranslator } from '@agnes/web-foundation/locale-bridge'
import { unmountRegion } from '@agnes/web-ui'
import { renderSettingsMarkup } from '@agnes/web-units/shell'
import { type HTMLButtonElement as HappyButton, Window } from 'happy-dom'
import { afterEach, expect, it, vi } from 'vitest'
import { zhT } from './helpers/locale.js'

// i18n: these suites assert zh-CN catalog output; pin the translator before imports run.
setLocaleTranslator(zhT)

function must<T>(value: T | null | undefined): T {
  if (value == null) throw new Error('missing fixture element')
  return value
}
let window: Window | undefined
let activeController: SettingsController | undefined
let disposeMarkup: (() => void) | undefined
afterEach(async () => {
  activeController?.close()
  for (const host of (window?.document.querySelectorAll(
    '#config-accounts, .agnes-ui-button-host, .agnes-ui-field-host',
  ) ?? []) as unknown as HTMLElement[])
    unmountRegion(host)
  disposeMarkup?.()
  disposeMarkup = undefined
  activeController = undefined
  vi.unstubAllGlobals()
  await window?.happyDOM.abort()
  window = undefined
})

async function setup(
  options: {
    provider?: ConfigProvider
    providers?: ConfigProvider[]
    prompt?: ConfigOAuthPrompt
    snapshot?: ConfigSnapshot
  } = {},
) {
  window = new Window()
  window.document.write('<!doctype html><html><head></head><body><dialog id="config"></dialog></body></html>')
  Object.defineProperty(window, 'open', {
    configurable: true,
    writable: true,
    value: vi.fn(() => null),
  })
  vi.stubGlobal('document', window.document)
  vi.stubGlobal('window', window)
  vi.stubGlobal('getComputedStyle', window.getComputedStyle.bind(window))
  disposeMarkup = renderSettingsMarkup(window.document.getElementById('config') as unknown as HTMLElement)
  const snapshot: ConfigSnapshot = options.snapshot ?? {
    profile: 'local-dev',
    revision: 0,
    configured: false,
    provider: null,
    accounts: [],
    defaultAccountId: null,
    effect: 'new-sessions',
  }
  const provider =
    options.provider ??
    ({
      id: 'openai-codex',
      label: 'OpenAI Codex',
      authType: 'oauth',
      authMethods: ['oauth'],
      loginMethods: ['browser', 'device_code'],
      api: 'openai-codex-responses',
      baseUrl: 'https://chatgpt.com/backend-api',
    } satisfies ConfigProvider)
  const loginHosts: Record<string, string> = {
    'openai-codex': 'auth.openai.com',
    anthropic: 'claude.ai',
    'github-copilot': 'github.com',
    'kimi-coding': 'www.kimi.com',
    xai: 'accounts.x.ai',
  }
  let ready = false
  const oauth = vi.fn(async (input: ConfigOAuthInput) => {
    if (input.action === 'commit')
      return { operationId: 'op', state: 'saved', snapshot: { ...snapshot, revision: 1 } }
    if (input.action === 'cancel') return { operationId: 'op', state: 'cancelled' }
    if (ready) return { operationId: 'op', state: 'ready', models: [{ id: 'gpt-codex', name: 'Codex' }] }
    return {
      operationId: 'op',
      state: 'running',
      notices: [
        { message: `${provider.label} 登录`, url: `https://${loginHosts[provider.id]}/oauth/authorize` },
      ],
      prompt: options.prompt ?? { id: 'prompt', message: 'code', type: 'manual_code' },
    }
  })
  const save = vi.fn(),
    onSaved = vi.fn()
  const client = {
    config: {
      get: async () => snapshot,
      providers: async () => ({
        providers: options.providers ?? [provider],
      }),
      oauth,
      test: vi.fn(async () => ({ models: snapshot.accounts?.[0]?.models ?? [], verified: true })),
      save,
    },
  } as unknown as Client
  const controller = createSettingsController({ client, onSaved, onError: () => {} })
  activeController = controller
  await controller.open()
  const doc = window.document
  if (options.snapshot) must(doc.querySelector<HappyButton>('.config-account-select')).click()
  else {
    const initialProvider = options.providers?.[0] ?? provider
    must(doc.querySelector<HappyButton>('#config-add-account')).click()
    await vi.waitFor(() =>
      expect(
        doc.querySelector<HappyButton>(`#config-provider-choices [data-provider="${initialProvider.id}"]`),
      ).not.toBeNull(),
    )
    must(
      doc.querySelector<HappyButton>(`#config-provider-choices [data-provider="${initialProvider.id}"]`),
    ).click()
  }
  // The form submits only while its account page shows it, so act once the page has taken it.
  const page = options.snapshot ? 'edit' : 'add'
  await vi.waitFor(() =>
    expect(doc.querySelector(`[data-testid="account-page-${page}"] #config-provider`)).not.toBeNull(),
  )
  expect((doc.getElementById('config-provider') as unknown as HTMLSelectElement).value).not.toBe('')
  ;(doc.getElementById('config-account-name') as unknown as HTMLInputElement).value = 'Work account'
  const panel = must(doc.querySelector('section[aria-label="订阅登录"]'))
  expect(panel.closest('.account-page-host, #account-dialog')).not.toBeNull()
  const button = (label: string) =>
    must([...panel.querySelectorAll('button')].find((b) => b.textContent === label))
  return {
    doc,
    panel,
    button,
    controller,
    oauth,
    save,
    onSaved,
    test: client.config.test,
    ready: () => {
      ready = true
    },
  }
}

it.each(['resolve', 'reject'] as const)(
  'ignores an old test %s after cancellation and a new login',
  async (outcome) => {
    const h = await setup()
    h.ready()
    h.button('浏览器登录').click()
    const testButton = must(h.doc.querySelector<HappyButton>('#config-test'))
    await vi.waitFor(() => expect(testButton.disabled).toBe(false))
    let complete!: () => void
    const original = must(h.oauth.getMockImplementation())
    h.oauth.mockImplementation((input) => {
      if (input.action === 'test')
        return new Promise((resolve, reject) => {
          complete = () =>
            outcome === 'resolve'
              ? resolve({ operationId: 'op', state: 'ready' } as never)
              : reject(new Error('old test failed'))
        })
      if (input.action === 'start' || input.action === 'poll')
        return Promise.resolve({ operationId: 'new-op', state: 'running' } as never)
      return original(input)
    })
    testButton.click()
    await vi.waitFor(() => expect(complete).toBeDefined())
    h.button('取消登录').click()
    await vi.waitFor(() => expect(h.button('浏览器登录').disabled).toBe(false))
    h.button('浏览器登录').click()
    await vi.waitFor(() => expect(h.button('浏览器登录').disabled).toBe(true))
    complete()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(h.doc.getElementById('config-error')?.textContent).toBe('')
    expect(h.doc.getElementById('config-state')?.textContent).not.toContain('测试通过')
    expect(h.button('浏览器登录').disabled).toBe(true)
    expect(testButton.disabled).toBe(true)
    h.controller.close()
  },
)

it('allows replacing an unavailable saved OAuth model and revalidates each selection', async () => {
  const models = [
    { id: 'retired', name: 'Retired' },
    { id: 'working', name: 'Working' },
  ]
  const h = await setup({
    snapshot: {
      profile: 'local-dev',
      revision: 1,
      configured: true,
      provider: null,
      defaultAccountId: 'work',
      effect: 'new-sessions',
      accounts: [
        {
          accountId: 'work',
          label: 'Work',
          providerId: 'openai-codex',
          route: 'account-work',
          baseUrl: 'https://chatgpt.com/backend-api',
          model: 'retired',
          models,
          enabled: true,
          credentialConfigured: true,
          authType: 'oauth',
        },
      ],
    },
  })
  const select = must(h.doc.querySelector('#config-model')) as unknown as HTMLSelectElement
  const testButton = must(h.doc.querySelector<HappyButton>('#config-test'))
  const saveButton = must(h.doc.querySelector<HappyButton>('#config-save'))
  ;(h.doc.getElementById('config-account-name') as unknown as HTMLInputElement).value = 'Work'
  expect(select.disabled).toBe(false)
  expect(saveButton.disabled).toBe(true)
  vi.mocked(h.test).mockRejectedValueOnce(new Error('CONFIG_SUBSCRIPTION_MODEL'))
  testButton.click()
  await vi.waitFor(() => expect(h.doc.getElementById('config-error')?.textContent).not.toBe(''))
  expect(select.disabled).toBe(false)
  select.value = 'working'
  select.dispatchEvent(new (must(window).Event)('change') as unknown as Event)
  testButton.click()
  await vi.waitFor(() => expect(saveButton.disabled).toBe(false))
  expect(h.test).toHaveBeenLastCalledWith(expect.objectContaining({ model: 'working', accountId: 'work' }))
  expect(select.value).toBe('working')
  select.value = 'retired'
  select.dispatchEvent(new (must(window).Event)('change') as unknown as Event)
  expect(saveButton.disabled).toBe(true)
  h.controller.close()
})

it('offers subscription controls, keeps polling during manual input and commits the selected model', async () => {
  const h = await setup()
  // Subscription sign-in needs no key: the whole key field, its label and note, is hidden.
  const keyField = must(h.doc.getElementById('config-api-key')).closest('.account-key-field') as {
    hidden: boolean
  } | null
  expect(keyField?.hidden).toBe(true)
  expect((h.doc.getElementById('config-base-url') as unknown as HTMLInputElement).disabled).toBe(true)
  h.button('浏览器登录').click()
  await vi.waitFor(() => expect(h.panel.querySelector('a')?.getAttribute('rel')).toBe('noopener noreferrer'))
  expect(must(h.panel.querySelector('label')).hidden).toBe(false)
  h.ready()
  await vi.waitFor(() => expect(must(h.panel.querySelector('label')).hidden).toBe(true))
  expect(h.panel.textContent).toContain('保存前会发送一条测试请求')
  const model = h.doc.getElementById('config-model') as unknown as HTMLSelectElement
  model.value = 'gpt-codex'
  must(h.doc.getElementById('config-form')).dispatchEvent(
    new (must(window).Event)('submit', { cancelable: true }),
  )
  await vi.waitFor(() => expect(h.onSaved).toHaveBeenCalled())
  expect(h.oauth).toHaveBeenCalledWith({
    action: 'commit',
    operationId: 'op',
    model: 'gpt-codex',
    defaultSettings: {},
    networkTimeouts: {},
  })
  expect(h.save).not.toHaveBeenCalled()
  h.controller.close()
})

it('uses the Provider label when a new account starts login with an empty name', async () => {
  const h = await setup()
  const name = h.doc.getElementById('config-account-name') as unknown as HTMLInputElement
  name.value = ''
  h.button('浏览器登录').click()
  await vi.waitFor(() =>
    expect(h.oauth).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'start',
        providerId: 'openai-codex',
        label: 'OpenAI Codex',
      }),
    ),
  )
  expect(name.value).toBe('OpenAI Codex')
  h.controller.close()
})

it('enables a separate subscription model test after authorization without saving the account', async () => {
  const h = await setup()
  h.button('浏览器登录').click()
  await vi.waitFor(() => expect(h.oauth).toHaveBeenCalled())
  h.ready()
  const test = must(h.doc.querySelector<HappyButton>('#config-test'))
  await vi.waitFor(() => expect(test.disabled).toBe(false))
  test.click()
  await vi.waitFor(() =>
    expect(h.oauth).toHaveBeenCalledWith({ action: 'test', operationId: 'op', model: 'gpt-codex' }),
  )
  await vi.waitFor(() => expect(h.doc.getElementById('config-state')?.textContent).toContain('测试通过'))
  expect(h.onSaved).not.toHaveBeenCalled()
  expect(h.save).not.toHaveBeenCalled()
  expect(h.oauth.mock.calls.some(([input]) => input.action === 'commit')).toBe(false)
  h.oauth.mockRejectedValueOnce({ data: { reason: 'CONFIG_SUBSCRIPTION_QUOTA' } })
  test.click()
  await vi.waitFor(() => expect(h.doc.getElementById('config-error')?.textContent).toContain('额度'))
  expect(test.disabled).toBe(false)
  expect((h.doc.getElementById('config-model') as unknown as HTMLSelectElement).value).toBe('gpt-codex')
  h.controller.close()
})

it('closing the account dialog cancels login and stale replies cannot enable saving', async () => {
  const h = await setup()
  h.button('设备码登录').click()
  await vi.waitFor(() => expect(h.oauth).toHaveBeenCalled())
  must(h.doc.querySelector<HappyButton>('#account-dialog-close')).click()
  expect(h.doc.getElementById('config-account-discard')?.hasAttribute('hidden')).toBe(false)
  must(h.doc.querySelector<HappyButton>('#config-account-discard-confirm')).click()
  await vi.waitFor(() => expect(h.oauth).toHaveBeenCalledWith({ action: 'cancel', operationId: 'op' }))
  h.ready()
  await new Promise((resolve) => setTimeout(resolve, 300))
  expect(h.oauth.mock.calls.filter(([input]) => input.action === 'cancel')).toEqual([
    [{ action: 'cancel', operationId: 'op' }],
  ])
  expect((h.doc.getElementById('config-save') as unknown as HTMLButtonElement).disabled).toBe(true)
  expect(h.onSaved).not.toHaveBeenCalled()
  h.controller.close()
})

it('keeps dual-auth controls in the modal and exposes only the provider-supported login method', async () => {
  const h = await setup({
    provider: {
      id: 'kimi-coding',
      label: 'Kimi Code',
      authMethods: ['api-key', 'oauth'],
      loginMethods: ['device_code'],
      api: 'openai-completions',
      baseUrl: 'https://api.kimi.com/coding/v1',
    },
  })
  expect((h.panel as unknown as HTMLElement).hidden).toBe(true)
  const auth = h.doc.getElementById('config-auth-method') as unknown as HTMLSelectElement
  auth.value = 'oauth'
  auth.dispatchEvent(new (must(window).Event)('change') as unknown as Event)
  expect((h.panel as unknown as HTMLElement).hidden).toBe(false)
  expect(h.button('浏览器登录').hidden).toBe(true)
  expect(h.button('设备码登录').hidden).toBe(false)
  h.button('设备码登录').click()
  await vi.waitFor(() =>
    expect(h.oauth).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'start', providerId: 'kimi-coding', loginMethod: 'device_code' }),
    ),
  )
  h.controller.close()
})

it('submits a blank Copilot enterprise prompt and keeps focus inside the account dialog', async () => {
  const h = await setup({
    provider: {
      id: 'github-copilot',
      label: 'GitHub Copilot',
      authType: 'oauth',
      authMethods: ['oauth'],
      loginMethods: ['device_code'],
      api: 'openai-responses',
      baseUrl: 'https://api.individual.githubcopilot.com',
    },
    prompt: {
      id: 'enterprise',
      message: 'Enterprise domain (blank for github.com)',
      type: 'text',
      placeholder: 'github.example.com',
    },
  })
  h.button('设备码登录').click()
  const input = must(h.panel.querySelector('input'))
  await vi.waitFor(() => expect((must(input.closest('label')) as unknown as HTMLElement).hidden).toBe(false))
  expect(h.doc.activeElement).toBe(input)
  h.ready()
  h.button('继续').click()
  await vi.waitFor(() =>
    expect(h.oauth).toHaveBeenCalledWith({
      action: 'answer',
      operationId: 'op',
      promptId: 'enterprise',
      answer: '',
    }),
  )
  expect(input.closest('.account-page-host, #account-dialog')).not.toBeNull()
  h.controller.close()
})

it('lists five explicit subscription entries and starts the selected dual-auth provider directly', async () => {
  const providers: ConfigProvider[] = [
    'openai-codex',
    'anthropic',
    'github-copilot',
    'kimi-coding',
    'xai',
  ].map((id) => ({
    id,
    label: id === 'github-copilot' ? 'GitHub Copilot subscription' : id,
    api: 'test',
    baseUrl: 'https://example.test',
    authType: ['openai-codex', 'github-copilot'].includes(id) ? 'oauth' : 'api-key',
    authMethods: ['openai-codex', 'github-copilot'].includes(id) ? ['oauth'] : ['api-key', 'oauth'],
    loginMethods: id === 'anthropic' ? ['browser'] : ['device_code'],
  }))
  const h = await setup({ providers })
  const group = must(h.doc.querySelector('optgroup[label="订阅登录"]'))
  expect(group.querySelectorAll('option')).toHaveLength(5)
  const copilot = group.querySelector('option[value="github-copilot"]') as unknown as HTMLOptionElement | null
  expect(copilot?.textContent).toBe('GitHub Copilot · 订阅登录')
  const select = h.doc.getElementById('config-provider') as unknown as HTMLSelectElement
  select.value = 'kimi-coding:oauth'
  select.dispatchEvent(new (must(window).Event)('change') as unknown as Event)
  expect((h.panel as unknown as HTMLElement).hidden).toBe(false)
  h.button('设备码登录').click()
  await vi.waitFor(() =>
    expect(h.oauth).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'start', providerId: 'kimi-coding' }),
    ),
  )
  h.controller.close()
})

it('resets failed login controls and clears the error before retrying', async () => {
  const h = await setup()
  h.oauth.mockRejectedValueOnce(new Error('CONFIG_AUTH_FAILED'))
  h.button('浏览器登录').click()
  await vi.waitFor(() => expect(h.doc.getElementById('config-error')?.textContent).toContain('登录失败'))
  expect(h.button('浏览器登录').disabled).toBe(false)
  expect(h.button('取消登录').hidden).toBe(true)
  expect(h.panel.textContent).not.toContain('等待授权')
  h.button('浏览器登录').click()
  await vi.waitFor(() => expect(h.panel.querySelector('a')).not.toBeNull())
  expect(h.doc.getElementById('config-error')?.textContent).toBe('')
  h.controller.close()
})

it('opens browser login in a detached popup while keeping the fallback link and leaves device-code manual', async () => {
  const h = await setup()
  const replace = vi.fn()
  const close = vi.fn()
  const popup = {
    opener: window as unknown,
    closed: false,
    location: { replace },
    close,
  }
  const open = vi.fn(() => popup as unknown as Window)
  Object.defineProperty(must(window), 'open', { configurable: true, writable: true, value: open })
  h.button('浏览器登录').click()
  expect(open).toHaveBeenCalledExactlyOnceWith('about:blank', '_blank')
  expect(popup.opener).toBeNull()
  await vi.waitFor(() => expect(replace).toHaveBeenCalledWith('https://auth.openai.com/oauth/authorize'))
  expect(replace).toHaveBeenCalledTimes(1)
  expect(close).not.toHaveBeenCalled()
  expect(h.panel.querySelector('a')?.getAttribute('href')).toBe('https://auth.openai.com/oauth/authorize')
  h.button('取消登录').click()
  await vi.waitFor(() =>
    expect(h.oauth.mock.calls.filter(([input]) => input.action === 'cancel')).toEqual([
      [{ action: 'cancel', operationId: 'op' }],
    ]),
  )
  expect(close).not.toHaveBeenCalled()
  h.ready()
  h.button('浏览器登录').click()
  await vi.waitFor(() => expect(h.panel.textContent).toContain('授权完成'))
  h.button('取消登录').click()
  await vi.waitFor(() =>
    expect(h.oauth.mock.calls.filter(([input]) => input.action === 'cancel')).toEqual([
      [{ action: 'cancel', operationId: 'op' }],
      [{ action: 'cancel', operationId: 'op' }],
    ]),
  )
  h.button('设备码登录').click()
  await vi.waitFor(() => expect(h.panel.textContent).toContain('授权完成'))
  expect(open).toHaveBeenCalledTimes(2)
  h.controller.close()
})

it('closes an unused browser popup on early cancel, opener failure or closed tab and keeps polling when blocked', async () => {
  const h = await setup()
  const popups: Array<{
    opener: unknown
    closed: boolean
    location: { replace: ReturnType<typeof vi.fn> }
    close: ReturnType<typeof vi.fn>
  }> = []
  const open = vi.fn(() => {
    const popup = {
      opener: window as unknown,
      closed: false,
      location: { replace: vi.fn() },
      close: vi.fn(function (this: { closed: boolean }) {
        this.closed = true
      }),
    }
    popups.push(popup)
    return popup as unknown as Window
  })
  Object.defineProperty(must(window), 'open', { configurable: true, writable: true, value: open })
  const original = must(h.oauth.getMockImplementation())
  let resolveStart!: (value: Awaited<ReturnType<typeof original>>) => void
  h.oauth.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveStart = resolve
      }),
  )
  h.button('浏览器登录').click()
  expect(popups).toHaveLength(1)
  h.button('取消登录').click()
  expect(popups[0]?.close).toHaveBeenCalledTimes(1)
  resolveStart({
    operationId: 'op-pending-start',
    state: 'running',
    notices: [{ message: 'late', url: 'https://auth.openai.com/oauth/authorize' }],
    prompt: { id: 'prompt', message: 'code', type: 'manual_code' },
  })
  await vi.waitFor(() =>
    expect(h.oauth.mock.calls.filter(([input]) => input.action === 'cancel')).toEqual([
      [{ action: 'cancel', operationId: 'op-pending-start' }],
    ]),
  )
  expect(popups[0]?.location.replace).not.toHaveBeenCalled()

  h.oauth.mockImplementation(async (input) => {
    if (input.action === 'start') {
      return {
        operationId: 'op-multi',
        state: 'running',
        notices: [
          { message: 'untrusted', url: 'https://evil.example/oauth/authorize' },
          { message: 'first', url: 'https://auth.openai.com/oauth/authorize?step=1' },
          { message: 'second', url: 'https://auth.openai.com/oauth/authorize?step=2' },
        ],
        prompt: { id: 'prompt', message: 'code', type: 'manual_code' },
      }
    }
    return original(input)
  })
  h.button('浏览器登录').click()
  await vi.waitFor(() =>
    expect(popups[1]?.location.replace).toHaveBeenCalledExactlyOnceWith(
      'https://auth.openai.com/oauth/authorize?step=1',
    ),
  )
  h.button('取消登录').click()
  await vi.waitFor(() =>
    expect(h.oauth.mock.calls.filter(([input]) => input.action === 'cancel')).toHaveLength(2),
  )

  h.oauth.mockImplementation(async (input) => {
    if (input.action === 'start') {
      return {
        operationId: 'op-failed',
        state: 'failed',
        notices: [],
        prompt: { id: 'prompt', message: 'code', type: 'manual_code' },
      }
    }
    return original(input)
  })
  h.button('浏览器登录').click()
  await vi.waitFor(() => expect(h.doc.getElementById('config-error')?.textContent).toContain('登录失败'))
  expect(popups[2]?.close).toHaveBeenCalledTimes(1)
  expect(h.oauth.mock.calls.filter(([input]) => input.action === 'cancel')).toEqual([
    [{ action: 'cancel', operationId: 'op-pending-start' }],
    [{ action: 'cancel', operationId: 'op-multi' }],
    [{ action: 'cancel', operationId: 'op-failed' }],
  ])

  h.oauth.mockImplementation(original)
  const readonlyOpenerClose = vi.fn()
  open.mockReturnValueOnce({
    get opener() {
      return window
    },
    closed: false,
    location: { replace: vi.fn() },
    close: readonlyOpenerClose,
  } as unknown as Window)
  h.button('浏览器登录').click()
  expect(readonlyOpenerClose).toHaveBeenCalledTimes(1)
  await vi.waitFor(() =>
    expect(h.panel.querySelector('a')?.getAttribute('href')).toBe('https://auth.openai.com/oauth/authorize'),
  )
  h.button('取消登录').click()
  await vi.waitFor(() => expect(h.button('浏览器登录').disabled).toBe(false))

  const preClosed = {
    opener: window as unknown,
    closed: true,
    location: { replace: vi.fn() },
    close: vi.fn(),
  }
  open.mockReturnValueOnce(preClosed as unknown as Window)
  h.button('浏览器登录').click()
  await vi.waitFor(() =>
    expect(h.panel.querySelector('a')?.getAttribute('href')).toBe('https://auth.openai.com/oauth/authorize'),
  )
  expect(preClosed.location.replace).not.toHaveBeenCalled()
  h.button('取消登录').click()
  await vi.waitFor(() => expect(h.button('浏览器登录').disabled).toBe(false))

  open.mockReturnValueOnce(null as unknown as Window)
  h.button('浏览器登录').click()
  await vi.waitFor(() =>
    expect(h.panel.querySelector('a')?.getAttribute('href')).toBe('https://auth.openai.com/oauth/authorize'),
  )
  h.controller.close()
})

it('uses the desktop link bridge instead of window.open for browser login and tolerates bridge errors', async () => {
  const h = await setup()
  const desktopOpen = vi.fn()
  const open = vi.fn()
  Object.defineProperty(must(window), 'open', { configurable: true, writable: true, value: open })
  Object.defineProperty(must(window), 'agnesDesktopOpenLink', {
    configurable: true,
    writable: true,
    value: desktopOpen,
  })
  h.button('浏览器登录').click()
  await vi.waitFor(() =>
    expect(desktopOpen).toHaveBeenCalledExactlyOnceWith('https://auth.openai.com/oauth/authorize'),
  )
  expect(open).not.toHaveBeenCalled()
  expect(h.panel.querySelector('a')?.getAttribute('href')).toBe('https://auth.openai.com/oauth/authorize')
  h.button('取消登录').click()
  await vi.waitFor(() => expect(h.button('设备码登录').disabled).toBe(false))
  h.button('设备码登录').click()
  await vi.waitFor(() => expect(h.panel.querySelector('a')).not.toBeNull())
  expect(desktopOpen).toHaveBeenCalledTimes(1)
  h.button('取消登录').click()
  await vi.waitFor(() => expect(h.button('浏览器登录').disabled).toBe(false))
  desktopOpen.mockImplementationOnce(() => {
    throw new Error('bridge unavailable')
  })
  h.button('浏览器登录').click()
  await vi.waitFor(() =>
    expect(h.panel.querySelector('a')?.getAttribute('href')).toBe('https://auth.openai.com/oauth/authorize'),
  )
  expect(h.doc.getElementById('config-error')?.textContent).toBe('')
  h.controller.close()
})
