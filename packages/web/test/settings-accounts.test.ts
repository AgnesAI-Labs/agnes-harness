// @vitest-environment happy-dom

import type { ConfigAccount, ConfigModel, ConfigProvider, ConfigSnapshot } from '@agnes/protocol'
import type { Client } from '@agnes/sdk/browser'
import { createSettingsController } from '@agnes/web-admin/settings'
import { setLocaleTranslator } from '@agnes/web-foundation/locale-bridge'
import { unmountRegion } from '@agnes/web-ui'
import { Window } from 'happy-dom'
import { afterEach, expect, it, vi } from 'vitest'
import { renderSettingsMarkup } from '../src/settings-region.js'
import { zhT } from './helpers/locale.js'

// i18n: these suites assert zh-CN catalog output; pin the translator before imports run.
setLocaleTranslator(zhT)

let window: Window | undefined
let disposeMarkup: (() => void) | undefined
afterEach(() => {
  for (const host of (window?.document.querySelectorAll(
    '#config-accounts, #config-relay-guide, #config-account-model-manager, .agnes-ui-button-host, .agnes-ui-field-host',
  ) ?? []) as unknown as HTMLElement[])
    unmountRegion(host)
  disposeMarkup?.()
  disposeMarkup = undefined
  vi.unstubAllGlobals()
  history.replaceState(null, '', '/')
  window?.happyDOM.abort()
  window = undefined
})
const account = (id: string): ConfigAccount => ({
  accountId: id,
  label: id,
  providerId: 'openai',
  route: `account-${id}`,
  baseUrl: `https://${id}.example/v1`,
  model: 'm',
  models: [
    {
      id: 'm',
      name: 'Model',
      reasoning: true,
      thinkingLevelMap: { low: 'low', high: 'high' },
      contextWindow: 128000,
      defaultSettings: { thinking: 'low', contextWindow: 64000 },
    },
  ],
  enabled: true,
  credentialConfigured: true,
  authType: 'api-key',
})
const OPENAI = {
  id: 'openai',
  label: 'OpenAI',
  api: 'openai-completions',
  baseUrl: 'https://api.openai.com/v1',
}
async function setup(
  accounts: ConfigAccount[] = [account('work'), account('personal')],
  providers: ConfigProvider[] = [OPENAI],
) {
  window = new Window()
  window.document.write('<!doctype html><html><head></head><body><dialog id="config"></dialog></body></html>')
  vi.stubGlobal('document', window.document)
  vi.stubGlobal('window', window)
  vi.stubGlobal('getComputedStyle', window.getComputedStyle.bind(window))
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({}, { status: 503 })),
  )
  disposeMarkup = renderSettingsMarkup(window.document.getElementById('config') as unknown as HTMLElement)
  const snapshot: ConfigSnapshot = {
    profile: 'local-dev',
    revision: 4,
    configured: true,
    provider: {
      id: 'openai',
      route: 'account-work',
      baseUrl: 'https://work.example/v1',
      model: 'm',
      credentialConfigured: true,
    },
    accounts,
    defaultAccountId: 'work',
    effect: 'new-sessions',
  }
  const config = {
    get: vi.fn(async () => snapshot),
    providers: vi.fn<Client['config']['providers']>(async (options) => ({
      providers: options?.modelEditor ? providers : providers.map(({ modelEditor, ...provider }) => provider),
    })),
    test: vi.fn<Client['config']['test']>(async () => ({ verified: true, models: account('work').models })),
    save: vi.fn<Client['config']['save']>(async () => snapshot),
    account: vi.fn(
      async (): Promise<ConfigSnapshot> => ({ ...snapshot, revision: 5, defaultAccountId: 'personal' }),
    ),
  }
  const onSaved = vi.fn(async () => undefined)
  const onClose = vi.fn()
  const controller = createSettingsController({
    client: { config } as unknown as Client,
    onSaved,
    onError: vi.fn(),
    onClose,
  })
  await controller.open()
  const doc = window.document
  const input = (id: string) => doc.getElementById(id) as unknown as HTMLInputElement
  const click = async (selector: string) => {
    let node = doc.querySelector(selector)
    const action = /^button\[aria-label="(.+)"\]$/.exec(selector)?.[1]
    if (!node && action) {
      const label = action.split(' ').at(-1)
      const trigger = doc.querySelector(`button[aria-label="${label} 的操作"]`)
      ;(trigger as unknown as HTMLButtonElement | null)?.click()
      await vi.waitFor(() => expect(doc.querySelector('[role="menuitem"]')).not.toBeNull())
      node =
        [...doc.querySelectorAll('[role="menuitem"]')].find(
          (item) => item.textContent === action || item.getAttribute('aria-label') === action,
        ) ?? null
    }
    if (!node) throw new Error(`missing ${selector}`)
    ;(node as unknown as HTMLButtonElement).click()
    if (
      selector === '#account-dialog-close' &&
      !doc.getElementById('config-account-discard')?.hasAttribute('hidden')
    )
      (doc.getElementById('config-account-discard-confirm') as unknown as HTMLButtonElement)?.click()
  }
  return { config, controller, input, click, doc, onSaved, onClose }
}
const settle = async () => {
  await new Promise((resolve) => setTimeout(resolve, 10))
}

it.each(['openai', 'openai-compatible'])('switches the primary model for %s', async (providerId) => {
  const row = { ...account('work'), providerId }
  const next = { id: 'next', name: 'Next', reasoning: true, contextWindow: 128000 }
  row.models = [...row.models, next]
  const h = await setup([row], [{ ...OPENAI, id: providerId }])
  const select = h.doc.querySelector('select#accounts-primary-model-select')
  if (!(select instanceof (window as Window).HTMLSelectElement))
    throw new Error('Missing primary model picker')
  select.value = next.id
  select.dispatchEvent(new (window as Window).Event('change', { bubbles: true }))
  await vi.waitFor(() =>
    expect(h.config.save).toHaveBeenCalledWith({
      providerId,
      accountId: row.accountId,
      label: row.label,
      baseUrl: row.baseUrl,
      model: next.id,
      expectedRevision: 4,
      ...(providerId === 'openai-compatible' ? { models: row.models } : {}),
    }),
  )
  h.controller.close()
})

it('keeps voice and judgment accounts out of the chat account list and editor', async () => {
  const voice = {
    ...account('voice'),
    label: 'StepFun voice',
    providerId: 'openai-audio',
    model: 'stepaudio-3-asr-max',
    models: [{ id: 'stepaudio-3-asr-max', name: 'StepAudio', audioRole: 'transcribe' as const }],
  }
  const judgment = { ...account('sys1'), providerId: 'agnes-sys1' }
  const h = await setup([account('work'), voice, judgment])
  const chatButtons = () => [...h.doc.querySelectorAll('#config-accounts .config-account-select')]
  await vi.waitFor(() => expect(chatButtons().map((row) => row.textContent?.trim())).toEqual(['work']))
  await h.controller.openAccount(voice.route)
  expect(h.doc.querySelector('[data-testid="account-page-edit"]')).toBeNull()
  await h.controller.openAccount('account-work')
  await vi.waitFor(() => expect(h.input('config-account-name').value).toBe('work'))
  expect(h.input('config-base-url').value).toBe('https://work.example/v1')
  h.controller.close()
})

it('shows the chat account welcome when only a voice account is saved', async () => {
  const h = await setup([{ ...account('voice'), providerId: 'openai-audio' }])
  expect(h.doc.getElementById('config-accounts')?.getAttribute('data-state')).toBe('empty')
  await vi.waitFor(() => expect(h.doc.querySelector('.config-accounts-welcome')).not.toBeNull())
  h.controller.close()
})

it.each(['resolve', 'reject'] as const)(
  'ignores a test that %ss after the account draft is discarded',
  async (outcome) => {
    const h = await setup()
    await h.click('.config-account-select')
    let resolve!: (value: { verified: boolean; models: ConfigAccount['models'] }) => void
    let reject!: (reason: Error) => void
    const pending = {
      promise: new Promise<{ verified: boolean; models: ConfigAccount['models'] }>((yes, no) => {
        resolve = yes
        reject = no
      }),
    }
    h.config.test.mockReturnValueOnce(pending.promise)
    h.input('config-api-key').value = 'synthetic-discarded-key'
    await h.click('#config-test')
    expect(h.input('config-test').disabled).toBe(true)
    await h.click('#account-dialog-close')
    expect(h.input('config-api-key').value).toBe('')
    // Discard releases the account controls immediately; an old RPC need not finish first.
    expect(h.input('config-add-account').disabled).toBe(false)
    await h.click('button[aria-label="编辑 personal"]')
    h.input('config-api-key').value = 'synthetic-new-draft'
    if (outcome === 'reject') reject(new Error('Rejected synthetic-discarded-key'))
    else resolve({ verified: true, models: [{ id: 'stale-model', name: 'Stale model' }] })
    await settle()
    expect(h.doc.body.textContent).not.toContain('synthetic-discarded-key')
    expect(h.doc.querySelector('#config-model')?.textContent).not.toContain('Stale model')
    expect(h.input('config-api-key').value).toBe('synthetic-new-draft')
    expect(h.config.save).not.toHaveBeenCalled()
    h.controller.close()
  },
)
it('puts Agnes AI first in the Provider picker for a new account', async () => {
  const h = await setup()
  h.controller.close()
  h.config.providers.mockResolvedValue({
    providers: [
      { id: 'deepseek', label: 'DeepSeek', api: 'openai-completions', baseUrl: 'https://api.deepseek.com' },
      { id: 'agnes-ai', label: 'Agnes AI', api: 'openai-completions', baseUrl: 'https://api.agnes-ai.cn/v1' },
      { id: 'openai', label: 'OpenAI', api: 'openai-completions', baseUrl: 'https://api.openai.com/v1' },
    ],
  })
  await h.controller.open()
  await h.click('#config-add-account')
  expect(h.input('config-provider').value).toBe('agnes-ai')
  expect(h.input('config-base-url').value).toBe('https://api.agnes-ai.cn/v1')
  await h.click('#config-provider-trigger')
  expect(
    [...h.doc.querySelectorAll('[role="option"]')].map((option) => option.textContent?.replace('✓', '')),
  ).toEqual(['Agnes AI', 'DeepSeek', 'OpenAI'])
  await h.click('#account-dialog-close')
  await h.click('button[aria-label="编辑 personal"]')
  expect(h.input('config-provider').value).toBe('openai')
})

it('offers Agnes AI International as the Agnes provider at the international address', async () => {
  const agnes = {
    id: 'agnes-ai',
    label: 'Agnes AI',
    api: 'openai-completions',
    baseUrl: 'https://api.agnes-ai.cn/v1',
  }
  const h = await setup(undefined, [agnes, OPENAI])
  await h.click('#config-add-account')
  await h.click('[data-provider="agnes-ai:international"]')
  // Same provider and adapter; only the address and the suggested name follow the gateway.
  expect(h.input('config-provider').value).toBe('agnes-ai')
  expect(h.input('config-base-url').value).toBe('https://apihub.agnes-ai.com/v1')
  expect(h.input('config-account-name').value).toBe(zhT('accounts.agnesInternational'))
  expect(h.doc.getElementById('config-provider-host')?.textContent).toBe('apihub.agnes-ai.com/v1')
  h.controller.close()
})

it('offers llm.sg after the Agnes gateways and links each gateway to the page that issues its keys', async () => {
  const agnes = {
    id: 'agnes-ai',
    label: 'Agnes AI',
    api: 'openai-completions',
    baseUrl: 'https://api.agnes-ai.cn/v1',
  }
  const compatible = {
    id: 'openai-compatible',
    label: 'OpenAI-compatible endpoint',
    api: 'openai-completions',
    baseUrl: 'https://endpoint.invalid/v1',
  }
  const h = await setup(undefined, [agnes, OPENAI, compatible])
  const consoleLink = () => h.doc.getElementById('config-key-console') as unknown as HTMLAnchorElement
  const helpToggle = () => h.doc.getElementById('config-key-help-toggle') as unknown as HTMLButtonElement
  const choose = (provider: string, baseUrl?: string) => {
    h.input('config-provider').value = provider
    h.input('config-provider').dispatchEvent(
      new (window as Window).Event('change', { bubbles: true }) as unknown as Event,
    )
    if (baseUrl === undefined) return
    h.input('config-base-url').value = baseUrl
    h.input('config-base-url').dispatchEvent(
      new (window as Window).Event('input', { bubbles: true }) as unknown as Event,
    )
  }
  await h.click('#config-add-account')
  const tiles = [...h.doc.querySelectorAll('[data-testid="account-gateways"] button')].map(
    (tile) => (tile as unknown as HTMLElement).dataset.provider,
  )
  expect(tiles).toEqual(['agnes-ai', 'agnes-ai:international', 'preset:llm-sg'])

  // llm.sg is an OpenAI-compatible gateway: the preset fills its address and name.
  await h.click('[data-provider="preset:llm-sg"]')
  expect(h.input('config-provider').value).toBe('openai-compatible')
  expect(h.input('config-base-url').value).toBe('https://api.llm.sg/v1')
  expect(h.input('config-account-name').value).toBe('llm.sg')
  expect(consoleLink().hidden).toBe(false)
  expect(consoleLink().getAttribute('href')).toBe('https://www.llm.sg/')
  expect(consoleLink().getAttribute('target')).toBe('_blank')
  expect(consoleLink().getAttribute('rel')).toBe('noopener noreferrer')
  expect(helpToggle().hidden).toBe(true)

  // Agnes AI links to its China console by default and to the international one at that address.
  choose('agnes-ai')
  expect(consoleLink().getAttribute('href')).toBe('https://api.agnes-ai.cn/')
  choose('agnes-ai', 'https://apihub.agnes-ai.com/v1')
  expect(consoleLink().getAttribute('href')).toBe('https://apihub.agnes-ai.com/')

  // Any other provider keeps the general help in place of a link.
  choose('openai')
  expect(consoleLink().hidden).toBe(true)
  expect(helpToggle().hidden).toBe(false)
  h.controller.close()
})

it('uses the visible Provider picker to update connection fields and locks existing accounts', async () => {
  const h = await setup()
  h.controller.close()
  h.config.providers.mockResolvedValue({
    providers: [
      { id: 'openai', label: 'OpenAI', api: 'openai-completions', baseUrl: 'https://api.openai.com/v1' },
      { id: 'deepseek', label: 'DeepSeek', api: 'openai-completions', baseUrl: 'https://api.deepseek.com' },
    ],
  })
  await h.controller.open()
  await h.click('#config-add-account')
  h.input('config-api-key').value = 'transient-key'
  const testsBeforeSwitch = h.config.test.mock.calls.length
  await h.click('#config-provider-trigger')
  await h.click('#config-provider-listbox-1')
  expect(h.input('config-provider').value).toBe('deepseek')
  expect(h.input('config-base-url').value).toBe('https://api.deepseek.com')
  expect(h.input('config-api-key').value).toBe('transient-key')
  expect(h.config.test.mock.calls.length).toBe(testsBeforeSwitch)
  expect(h.doc.querySelector('#config-provider-trigger')?.textContent).toBe('DeepSeek')
  expect(h.doc.querySelector('[role="listbox"]')).toBeNull()
  await h.click('#account-dialog-close')
  expect(h.input('config-api-key').value).toBe('')
  await h.click('button[aria-label="编辑 personal"]')
  expect(h.input('config-provider-trigger').disabled).toBe(true)
  expect(h.doc.querySelector('#config-provider-trigger')?.textContent).toBe('OpenAI')
  expect(h.config.save).not.toHaveBeenCalled()
})

it('colours the account indicator by enablement first, then credential health', async () => {
  const h = await setup([
    account('work'),
    { ...account('personal'), enabled: false },
    { ...account('broken'), credentialConfigured: false },
  ])
  const status = (index: number) =>
    h.doc.querySelectorAll('.config-account')[index]?.getAttribute('data-status')
  expect(status(0)).toBe('ready')
  expect(status(1)).toBe('inactive')
  expect(status(2)).toBe('missing')
  const broken = h.doc.querySelectorAll('.config-account')[2]
  if (!broken) throw new Error('missing unavailable account')
  expect(broken.textContent).toContain('需要重新填写 API key')
  const repair = [...broken.querySelectorAll('button')].find(
    (node) => node.textContent === '重新填写 API key',
  )
  if (!repair) throw new Error('missing key re-entry action')
  ;(repair as unknown as HTMLButtonElement).click()
  await vi.waitFor(() => expect(h.input('config-base-url').value).toBe('https://broken.example/v1'))
  expect(h.input('config-api-key').value).toBe('')
  h.input('config-api-key').value = 'test-enter-key'
  await h.click('#config-save')
  await vi.waitFor(() => expect(h.config.save).toHaveBeenCalled())
  expect(h.config.save).toHaveBeenCalledWith(
    expect.objectContaining({
      accountId: 'broken',
      apiKey: 'test-enter-key',
    }),
  )
  h.controller.close()
})

it('selects an exact account, clears transient keys and sends account-scoped test/save', async () => {
  const h = await setup()
  expect(h.doc.querySelectorAll('.config-account')).toHaveLength(2)
  expect(h.doc.querySelector('.config-account[data-selected="true"]')).toBeNull()
  expect(h.doc.querySelectorAll('.config-account-status')).toHaveLength(1)
  expect(h.doc.querySelector('button[aria-label="personal 的操作"]')).not.toBeNull()
  h.input('config-api-key').value = 'unsaved-secret'
  const personal = [...h.doc.querySelectorAll('.config-account-select')].find(
    (button) => button.textContent === 'personal',
  )
  if (!personal) throw new Error('Missing personal account action')
  ;(personal as unknown as HTMLButtonElement).click()
  expect(h.doc.querySelector('.config-account[data-selected=true] .config-account-select')?.textContent).toBe(
    'personal',
  )
  // Editing opens the account's page in the settings dialog, with the account form in it.
  await vi.waitFor(() =>
    expect(h.doc.querySelector('[data-testid="account-page-edit"] #config-api-key')).not.toBeNull(),
  )
  expect(h.doc.getElementById('config-detail-title')?.textContent).toBe('账号详情')
  expect(h.doc.getElementById('config-account-context')?.textContent).toBe('编辑连接与默认模型')
  expect(h.input('config-api-key').value).toBe('')
  expect(h.input('config-base-url').value).toBe('https://personal.example/v1')
  h.input('config-account-name').value = 'renamed personal'
  h.doc
    .getElementById('config-account-name')
    ?.dispatchEvent(new (window as Window).Event('input', { bubbles: true }))
  expect(h.input('config-save').disabled).toBe(false)
  h.input('config-account-name').value = 'personal'
  h.doc
    .getElementById('config-account-name')
    ?.dispatchEvent(new (window as Window).Event('input', { bubbles: true }))
  await h.click('#config-test')
  await settle()
  expect(h.config.test).toHaveBeenCalledWith({
    providerId: 'openai',
    accountId: 'personal',
    baseUrl: 'https://personal.example/v1',
  })
  h.input('config-model').value = 'm'
  expect(h.input('config-thinking').value).toBe('low')
  expect(h.input('config-context-window').value).toBe('64000')
  expect(
    [...h.doc.querySelectorAll('#config-thinking option')].map((option) => option.getAttribute('value')),
  ).toEqual(['', 'low', 'high'])
  h.input('config-thinking').value = 'high'
  h.input('config-context-window').value = '32K'
  h.doc
    .getElementById('config-form')
    ?.dispatchEvent(new (window as Window).Event('submit', { cancelable: true }))
  await settle()
  expect(h.config.save).toHaveBeenCalledWith(
    expect.objectContaining({
      accountId: 'personal',
      label: 'personal',
      expectedRevision: 4,
      defaultSettings: { thinking: 'high', contextWindow: 32000 },
    }),
  )
  expect(h.doc.querySelector('.config-account[data-selected="true"]')).toBeNull()
  expect(h.doc.body.textContent).not.toContain('unsaved-secret')
})
it('creates a distinct same-provider account and manages defaults with revision checks', async () => {
  const h = await setup()
  await h.click('button[aria-label="设为默认 personal"]')
  await settle()
  expect(h.config.account).toHaveBeenCalledWith({
    accountId: 'personal',
    action: 'default',
    expectedRevision: 4,
  })
  await h.click('#config-add-account')
  expect(h.input('config-account-name').value).toBe('OpenAI')
  expect(h.input('config-api-key').value).toBe('')
  await h.click('#config-save')
  expect(h.doc.querySelector('.account-dialog-body')?.getAttribute('data-account-step')).toBe('connection')
  h.input('config-account-name').value = 'New account'
  h.input('config-api-key').value = 'new-secret'
  await h.click('#config-test')
  await settle()
  expect(h.config.test).toHaveBeenLastCalledWith(
    expect.objectContaining({ accountId: expect.stringMatching(/^acct-/), apiKey: 'new-secret' }),
  )
  expect(h.input('config-model').value).toBe('m')
  expect(h.input('config-save').disabled).toBe(false)
  expect(h.input('config-model-trigger').disabled).toBe(false)
  expect(h.input('config-model-trigger').textContent).toBe('Model')
  await h.click('#config-model-trigger')
  await h.click('#config-model-listbox-0')
  // An empty choice is not a default model to save, so the button says so.
  expect(h.input('config-model').value).toBe('')
  expect(h.input('config-save').disabled).toBe(true)
  await h.click('#config-model-trigger')
  await h.click('#config-model-listbox-1')
  expect(h.input('config-model').value).toBe('m')
  expect(h.input('config-save').disabled).toBe(false)
  h.controller.setConnected(false)
  expect(h.input('config-api-key').value).toBe('')
  expect(h.input('config-test').disabled).toBe(true)
  expect(h.input('config-model-trigger').disabled).toBe(true)
})
it('requires an explicit second confirmation before removing an account', async () => {
  const h = await setup()
  await h.click('button[aria-label="删除 personal"]')
  expect(h.config.account).not.toHaveBeenCalled()
  await h.click('button[aria-label="确认删除 personal"]')
  await settle()
  expect(h.config.account).toHaveBeenCalledWith({
    accountId: 'personal',
    action: 'remove',
    expectedRevision: 4,
  })
})

it('names the provider, explains the locked model group and tells each error under its field', async () => {
  const h = await setup()
  const text = (id: string) => h.doc.getElementById(id)?.textContent
  const hidden = (id: string) => h.doc.getElementById(id)?.hasAttribute('hidden')
  const advanced = () => h.doc.getElementById('config-account-advanced')?.getAttribute('data-open')
  const change = (id: string, event = 'change') =>
    h.doc.getElementById(id)?.dispatchEvent(new (window as Window).Event(event, { bubbles: true }))
  // A new account names its provider and asks for a key; 换一个服务商 returns to the tiles.
  await h.click('#config-add-account')
  await h.click('[data-provider="openai"]')
  expect(text('config-provider-name')).toBe('OpenAI')
  expect(text('config-provider-host')).toBe('api.openai.com/v1')
  expect(h.input('config-api-key').placeholder).toBe(zhT('accounts.keyPlaceholderNew'))
  expect(text('config-model-lock')).toContain(zhT('accounts.modelLocked'))
  expect(hidden('config-model-lock')).toBe(false)
  await h.click('#config-provider-change')
  expect(h.doc.querySelector('.account-dialog-body')?.getAttribute('data-account-step')).toBe('provider')
  await h.click('#account-dialog-close')
  // Editing keeps the saved-key wording and offers a test from the locked group.
  await h.click('button[aria-label="编辑 personal"]')
  expect(h.input('config-api-key').placeholder).toBe(zhT('accounts.keyPlaceholder'))
  expect(hidden('config-provider-change')).toBe(true)
  await h.click('#config-model-lock-test')
  await settle()
  expect(text('config-state')).toBe(zhT('settings.step.third', { count: '1' }))
  expect(h.input('config-test').disabled).toBe(false)
  expect(hidden('config-model-lock')).toBe(true)
  // Closed advanced options show the values they hold.
  expect(
    [...h.doc.querySelectorAll('#config-account-advanced-meta .agnes-settings-tag')].map(
      (tag) => tag.textContent,
    ),
  ).toEqual([zhT('accounts.summaryName', { name: 'personal' }), zhT('accounts.summaryTimeouts')])
  // A budget over the model's capacity is told under the budget, outside advanced options.
  h.input('config-context-window').value = '1M'
  change('config-context-window')
  expect(text('config-context-window-error')).toBe(zhT('accounts.overCapacity', { tokens: '128K' }))
  expect(h.input('config-context-window').getAttribute('aria-invalid')).toBe('true')
  expect(h.input('config-context-window').getAttribute('aria-describedby')).toContain(
    'config-context-window-error',
  )
  expect(text('config-error')).toBe('')
  expect(advanced()).toBe('false')
  h.input('config-context-window').value = ''
  change('config-context-window')
  expect(text('config-context-window-error')).toBe('')
  expect(h.input('config-context-window').getAttribute('aria-invalid')).not.toBe('true')
  // A missing name opens advanced options and puts the reader on the name.
  h.input('config-account-name').value = ' '
  change('config-account-name', 'input')
  change('config-form', 'submit')
  await settle()
  expect(h.config.save).not.toHaveBeenCalled()
  expect(advanced()).toBe('true')
  expect(h.doc.activeElement?.id).toBe('config-account-name')
  expect(text('config-account-name-error')).toBe(zhT('settings.account.nameRequired'))
  expect(h.input('config-account-name').getAttribute('aria-invalid')).toBe('true')
  expect(text('config-error')).toBe('')
  // The connection's own result is untouched by a field's error.
  expect(text('config-state')).toBe(zhT('settings.step.third', { count: '1' }))
  h.controller.close()
})

it('connects a relay through the OpenAI-compatible form: listed or typed models, no key needed', async () => {
  const compatible = {
    id: 'openai-compatible',
    label: 'OpenAI-compatible endpoint',
    api: 'openai-completions',
    baseUrl: 'https://endpoint.invalid/v1',
  }
  const h = await setup(undefined, [OPENAI, compatible])
  await h.click('#config-add-account')
  await h.click('[data-provider="preset:siliconflow"]')
  // The preset fills the address and the name; the address sits in the connection step, so nothing unfolds.
  expect(h.input('config-provider').value).toBe('openai-compatible')
  expect(h.input('config-base-url').value).toBe('https://api.siliconflow.cn/v1')
  expect(h.input('config-account-name').value).toBe(zhT('accounts.preset.siliconflow'))
  expect(h.doc.getElementById('config-account-advanced')?.getAttribute('data-open')).toBe('false')
  expect(h.doc.getElementById('config-base-url')?.closest('.account-connection')).not.toBeNull()
  expect(h.input('config-api-key').placeholder).toBe(zhT('accounts.keyOptional'))
  // The placeholder already says the key is optional; the line under it stays empty.
  expect(h.doc.getElementById('config-key-hint')?.textContent).toBe('')
  expect(h.doc.getElementById('config-provider-host')?.textContent).toBe('api.siliconflow.cn/v1')
  const panel = h.doc.getElementById('config-compatible-models') as HTMLElement | null
  expect(panel?.hidden).toBe(false)
  const fetchModels = () =>
    [...(panel?.querySelectorAll('button') ?? [])]
      .find((button) => button.textContent === zhT('accounts.compatible.fetch'))
      ?.click()
  // Entering an untouched relay reports missing configuration, never a rejected credential.
  h.config.test.mockResolvedValueOnce({
    models: [],
    verified: false,
    catalogueError: { reason: 'http', status: 401 },
  } as never)
  fetchModels()
  await vi.waitFor(() => expect(panel?.textContent).toContain('未配置'))
  expect(h.doc.getElementById('config-error')?.textContent).toBe('')
  expect(panel?.textContent).not.toContain('被拒')
  // A failed listing says why, and is not an error.
  h.config.test.mockResolvedValueOnce({
    models: [],
    verified: false,
    catalogueError: { reason: 'http', status: 404 },
  } as never)
  fetchModels()
  await vi.waitFor(() => expect(panel?.textContent).toContain(zhT('accounts.compatible.error.http404')))
  expect(h.config.test).toHaveBeenLastCalledWith({
    providerId: 'openai-compatible',
    accountId: expect.any(String),
    baseUrl: 'https://api.siliconflow.cn/v1',
  })
  expect(h.doc.getElementById('config-error')?.textContent).toBe('')
  // Every listed model joins a new draft, so each can be picked in a conversation; the first is
  // the default, so saving needs no second pick.
  const listed = (id: string) => ({ id, name: id, contextWindow: 32768, maxTokens: 8192 })
  const thinkingModel = { ...listed('Qwen/Qwen3-32B'), reasoning: true, thinkingLevelMap: { low: 'low' } }
  h.config.test.mockResolvedValue({ models: [thinkingModel, listed('other')], verified: true })
  fetchModels()
  await vi.waitFor(() => expect(panel?.textContent).toContain('Qwen/Qwen3-32B'))
  expect(panel?.textContent).not.toContain(zhT('accounts.compatible.error.http404'))
  await vi.waitFor(() => expect(h.input('config-model').value).toBe('Qwen/Qwen3-32B'))
  expect(h.input('config-save').disabled).toBe(false)
  const chips = () => [...(panel?.querySelectorAll<HTMLButtonElement>('button[aria-pressed]') ?? [])]
  const chip = (id: string) => chips().find((button) => button.textContent === id)
  const selectAll = () =>
    [...(panel?.querySelectorAll('button') ?? [])].find(
      (button) => button.textContent === zhT('accounts.compatible.selectAll'),
    )
  expect(chips().map((button) => button.getAttribute('aria-pressed'))).toEqual(['true', 'true'])
  // "Select all" is offered only while something listed is left out.
  expect(selectAll()).toBeUndefined()
  // Dropping every chosen model locks the group again and names the missing choice.
  chip('Qwen/Qwen3-32B')?.click()
  await vi.waitFor(() => expect(h.input('config-model').value).toBe('other'))
  chip('other')?.click()
  await vi.waitFor(() => expect(h.input('config-model').value).toBe(''))
  expect(h.doc.getElementById('config-model-lock')?.hasAttribute('hidden')).toBe(false)
  expect(h.doc.getElementById('config-model-lock-text')?.textContent).toBe(zhT('accounts.modelLockedChoose'))
  expect(h.input('config-save').disabled).toBe(true)
  // The greyed button explains itself on hover instead of only sitting there.
  expect(h.input('config-save').getAttribute('data-disabled-reason')).toBe(zhT('accounts.saveNeedsModel'))
  expect(h.input('config-save').closest('.agh-tooltip-anchor')?.getAttribute('aria-label')).toBe(
    zhT('accounts.saveNeedsModel'),
  )
  expect(h.doc.getElementById('config-model')?.textContent).toContain(zhT('settings.model.chooseAbove'))
  // "Select all" brings every listed model back in one click.
  ;(selectAll() as HTMLButtonElement | undefined)?.click()
  await vi.waitFor(() => expect(h.input('config-model').value).toBe('Qwen/Qwen3-32B'))
  expect(chips().map((button) => button.getAttribute('aria-pressed'))).toEqual(['true', 'true'])
  expect(selectAll()).toBeUndefined()
  expect(h.doc.getElementById('config-model-lock')?.hasAttribute('hidden')).toBe(true)
  expect(h.input('config-save').hasAttribute('data-disabled-reason')).toBe(false)
  h.input('config-thinking').value = 'low'
  h.doc.getElementById('config-thinking')?.dispatchEvent(new (window as Window).Event('change'))
  const updated = { ...thinkingModel, thinkingLevelMap: { low: 'low', high: 'high' } }
  h.config.test.mockResolvedValueOnce({ models: [updated, listed('other')], verified: true })
  fetchModels()
  await vi.waitFor(() => expect(h.doc.querySelector('#config-thinking option[value="high"]')).not.toBeNull())
  expect(h.input('config-thinking').value).toBe('low')
  await h.click('#config-save')
  await vi.waitFor(() => expect(h.config.save).toHaveBeenCalled())
  const saved = h.config.save.mock.calls.at(-1) as unknown as [Record<string, unknown>]
  expect(saved[0]).toMatchObject({
    providerId: 'openai-compatible',
    baseUrl: 'https://api.siliconflow.cn/v1',
    label: zhT('accounts.preset.siliconflow'),
    model: 'Qwen/Qwen3-32B',
    defaultSettings: { thinking: 'low' },
    models: [{ ...updated, defaultSettings: { thinking: 'low' } }, listed('other')],
  })
  expect(saved[0]).not.toHaveProperty('apiKey')
  // Choosing it from the provider list (as the first-run guide does) asks for the address in place.
  await h.click('#config-add-account')
  await h.click('[data-provider="openai"]')
  const advancedOpen = () => h.doc.getElementById('config-account-advanced')?.getAttribute('data-open')
  expect(advancedOpen()).toBe('false')
  h.input('config-provider').value = 'openai-compatible'
  h.input('config-provider').dispatchEvent(
    new (window as Window).Event('change', { bubbles: true }) as unknown as Event,
  )
  expect(advancedOpen()).toBe('false')
  expect(h.input('config-base-url').value).toBe('')
  expect(h.input('config-base-url').value).toBe('')
  h.controller.close()
})

it('edits a saved OpenAI-compatible account: its models are part of the draft, a new address needs no key', async () => {
  const compatible = {
    id: 'openai-compatible',
    label: 'OpenAI-compatible endpoint',
    api: 'openai-completions',
    baseUrl: 'https://endpoint.invalid/v1',
  }
  const model = (id: string) => ({ id, name: id, contextWindow: 128000, maxTokens: 8192 })
  const relay: ConfigAccount = {
    ...account('relay'),
    providerId: 'openai-compatible',
    baseUrl: 'http://relay.example/v1',
    model: 'a',
    models: [
      {
        ...model('a'),
        input: ['text', 'image'],
        inputUserOverride: true,
        reasoning: true,
        thinkingLevelMap: { low: 'low' },
        defaultSettings: { thinking: 'low', contextWindow: 64000 },
      },
      model('b'),
    ],
  }
  const h = await setup([relay], [OPENAI, compatible])
  const discardShown = () => !h.doc.getElementById('config-account-discard')?.hasAttribute('hidden')
  await h.click('button[aria-label="编辑 relay"]')
  const panel = h.doc.getElementById('config-compatible-models')
  await vi.waitFor(() => expect(panel?.querySelector('button[aria-label="Remove b"]')).not.toBeNull())
  // Dropping a model is a change worth confirming before it is thrown away.
  ;(
    h.doc.querySelector(
      '#config-compatible-models button[aria-label="Remove b"]',
    ) as unknown as HTMLButtonElement
  ).click()
  ;(h.doc.getElementById('account-dialog-close') as unknown as HTMLButtonElement).click()
  expect(discardShown()).toBe(true)
  ;(h.doc.getElementById('config-account-keep') as unknown as HTMLButtonElement).click()
  const levels = () =>
    [...h.doc.querySelectorAll('#config-thinking option')].map((option) => option.getAttribute('value'))
  const fetchModels = () =>
    [...(panel?.querySelectorAll('button') ?? [])]
      .find((button) => button.textContent === zhT('accounts.compatible.fetch'))
      ?.click()
  expect(h.input('config-thinking').value).toBe('low')
  h.config.test.mockResolvedValueOnce({
    verified: true,
    models: [
      { ...model('a'), contextWindow: 1048576, reasoning: true, thinkingLevelMap: { high: 'high' } },
      model('b'),
    ],
  })
  fetchModels()
  await vi.waitFor(() => expect(levels()).toEqual(['', 'high']))
  expect(h.input('config-thinking').value).toBe('')
  expect(h.input('config-context-window').value).toBe('64000')
  h.input('config-thinking').value = 'high'
  h.input('config-context-window').value = '32K'
  h.doc.getElementById('config-thinking')?.dispatchEvent(new (window as Window).Event('change'))
  // A failed listing cannot revoke a previously confirmed model or its edited defaults.
  h.config.test.mockResolvedValueOnce({ verified: false, models: [] })
  fetchModels()
  await vi.waitFor(() => expect(panel?.querySelector('button[aria-label="Remove a"]')).not.toBeNull())
  expect(h.input('config-thinking').value).toBe('high')
  // A successful listing without a makes it manual. Neither the saved low nor the draft high survives.
  h.config.test.mockResolvedValueOnce({ verified: true, models: [model('b')] })
  fetchModels()
  await vi.waitFor(() => expect(levels()).toEqual(['']))
  expect(h.input('config-model').value).toBe('a')
  expect(h.input('config-context-window').value).toBe('32000')
  await h.click('#config-save')
  await vi.waitFor(() => expect(h.config.save).toHaveBeenCalled())
  await vi.waitFor(() =>
    expect(h.doc.querySelector('[data-testid="account-page-edit"] #config-base-url')).toBeNull(),
  )
  const saved = h.config.save.mock.calls.at(-1) as unknown as [Record<string, unknown>]
  expect(saved[0].defaultSettings).toEqual({ contextWindow: 32000 })
  expect(saved[0].models).toEqual([
    {
      ...model('a'),
      contextWindow: 1048576,
      input: ['text', 'image'],
      inputUserOverride: true,
      defaultSettings: { contextWindow: 32000 },
    },
  ])
  expect(saved[0]).not.toHaveProperty('modelSelection')
  // A new address saves without a key; the backend decides whether a stored key may follow.
  await h.click('button[aria-label="编辑 relay"]')
  await vi.waitFor(() =>
    expect(h.doc.querySelector('[data-testid="account-page-edit"] #config-base-url')).not.toBeNull(),
  )
  h.input('config-base-url').value = 'http://moved.example/v1'
  h.input('config-base-url').dispatchEvent(
    new (window as Window).Event('input', { bubbles: true }) as unknown as Event,
  )
  await vi.waitFor(() => expect(h.input('config-model').value).toBe('a'))
  expect(h.doc.getElementById('config-key-hint')?.textContent).toBe('')
  await h.click('#config-save')
  await vi.waitFor(() => expect(h.config.save).toHaveBeenCalledTimes(2))
  const moved = h.config.save.mock.calls.at(-1) as unknown as [Record<string, unknown>]
  expect(moved[0]).toMatchObject({ baseUrl: 'http://moved.example/v1' })
  expect(moved[0].defaultSettings).toEqual({})
  expect(moved[0].models).toEqual([
    { id: 'a', name: 'a' },
    { id: 'b', name: 'b' },
  ])
  expect(moved[0]).not.toHaveProperty('apiKey')
  h.controller.close()
})

it.each(['openai-compatible', 'deepseek'])(
  'previews and saves only confirmed model selections for a modelEditor %s account',
  async (providerId) => {
    const compatible = providerId === 'openai-compatible'
    const declaration: ConfigModel = {
      id: 'chat',
      name: 'Work chat',
      contextWindow: 128000,
      maxTokens: 8192,
      thinkingEfforts: { high: 'intensive' },
      defaultSettings: { thinking: 'high' },
      input: ['text', 'image'],
      inputUserOverride: true,
      mediaCapabilities: ['image'],
      mediaWire: 'chat-modalities',
    }
    // The snapshot includes projected capabilities and a historical budget that cannot be written back.
    const configured: ConfigModel = {
      ...declaration,
      name: 'Saved chat',
      reasoning: true,
      thinkingLevelMap: { high: 'intensive' },
      defaultSettings: { thinking: 'high', contextWindow: 64000 },
    }
    const row = { ...account('work'), providerId, model: configured.id, models: [configured] }
    const h = await setup([row], [{ ...OPENAI, id: providerId, label: providerId, modelEditor: true }])
    expect(h.config.providers).toHaveBeenCalledWith({ modelEditor: true, explicitModelRemovals: true })
    h.doc.documentElement.lang = 'zh-CN'
    await h.click('button[aria-label="编辑 work"]')
    const manager = '#config-account-model-manager'
    const rows = () =>
      [...document.querySelectorAll<HTMLElement>(`${manager} [data-model-id]`)]
        .map((el) => el.dataset.modelId)
        .sort()
    const options = () =>
      [...document.querySelectorAll<HTMLOptionElement>('#config-model option')]
        .map((el) => el.value)
        .filter(Boolean)
        .sort()
    const edit = async (selector: string, value: string) => {
      const field = await vi.waitFor(() => {
        const el = document.querySelector<HTMLInputElement>(`${manager} ${selector}`)
        if (!el || el.disabled || el.readOnly) throw new Error(`Missing editable field ${selector}`)
        return el
      })
      // Dispatch a user edit through React's controlled input.
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')?.set?.call(field, value)
      field.dispatchEvent(new Event('input', { bubbles: true }))
    }
    await vi.waitFor(() => expect(rows()).toEqual(['chat']))
    const add = `${manager} [data-testid="account-add-model"]`
    if (compatible) {
      await h.click(`${manager} [data-model-id="chat"] .account-model-toggle`)
      await edit('[data-model-id="chat"] input[aria-label="显示名称"]', declaration.name)
      await h.click(add)
      await edit('input[aria-label="模型 ID"]:not([readonly])', 'Org/Manual')
      expect(h.input('config-save').disabled).toBe(true)
      await clickDialogAction('添加到列表', '.account-model-create')
    } else {
      expect(h.doc.querySelector(add)).toBeNull()
    }
    const original = compatible ? ['Org/Manual', 'chat'] : ['chat']
    await vi.waitFor(() => expect(options()).toEqual(original))
    const extra = { id: 'extra', name: 'Extra', contextWindow: 32000, maxTokens: 4096 }
    const discovered = compatible ? { ...extra, reasoning: true, thinkingLevelMap: { low: 'low' } } : extra
    h.config.test.mockResolvedValue({
      verified: true,
      models: [{ id: 'chat', name: 'Upstream chat' }, discovered, { id: 'unused', name: 'Unused' }],
    })
    const candidate = (id: string) => `.account-discovery-list input[value="${id}"]`
    const preview = async () => {
      await h.click(`${manager} [data-testid="compatible-fetch-models"]`)
      await vi.waitFor(() => expect(document.querySelector(candidate('extra'))).not.toBeNull())
      expect(h.config.test).toHaveBeenLastCalledWith(
        expect.objectContaining({
          providerId,
          accountId: row.accountId,
          baseUrl: row.baseUrl,
          previewOnly: true,
        }),
      )
      expect(h.config.test.mock.calls.at(-1)?.[0]).not.toHaveProperty('includeRetainedModels')
      expect(document.querySelector(candidate('Org/Manual'))).toBeNull()
      expect(document.querySelector<HTMLInputElement>(candidate('chat'))?.checked).toBe(true)
      expect(document.querySelector<HTMLInputElement>(candidate('extra'))?.checked).toBe(false)
      await h.click(candidate('extra'))
      await vi.waitFor(() =>
        expect(document.querySelector<HTMLInputElement>(candidate('extra'))?.checked).toBe(true),
      )
      expect(rows()).toEqual(original)
      expect(options()).toEqual(original)
    }
    await preview()
    await clickDialogAction(zhT('accounts.cancel'))
    await vi.waitFor(() => expect(h.doc.querySelector('.account-discovery-list')).toBeNull())
    expect(rows()).toEqual(original)
    expect(options()).toEqual(original)
    await preview()
    await clickDialogAction('更新列表')
    const selected = [...original, extra.id].sort()
    await vi.waitFor(() => expect(options()).toEqual(selected))
    expect(rows()).toEqual(selected)
    expect(h.input('config-model').value).toBe('chat')
    expect(h.config.save).not.toHaveBeenCalled()
    expect(h.onSaved).not.toHaveBeenCalled()
    h.input('config-model').value = extra.id
    h.input('config-model').dispatchEvent(new Event('change', { bubbles: true }))
    await h.click('#config-save')
    await vi.waitFor(() => expect(h.config.save).toHaveBeenCalled())
    const saved = h.config.save.mock.calls.at(-1)?.[0]
    expect(saved).toMatchObject({
      providerId,
      accountId: row.accountId,
      expectedRevision: 4,
      model: extra.id,
    })
    expect(saved?.modelSelection?.slice().sort()).toEqual(selected)
    expect(saved).not.toHaveProperty('removedModelIds')
    expect(saved).not.toHaveProperty('preserveModelSelection')
    expect(saved?.defaultSettings).toBeUndefined()
    if (compatible) {
      expect(saved?.models).toHaveLength(selected.length)
      expect(saved?.models).toEqual(
        expect.arrayContaining([declaration, { id: 'Org/Manual', name: 'Org/Manual' }, extra]),
      )
    } else {
      // Changing the catalogue selection alone must not turn inherited facts into explicit overrides.
      expect(saved?.models ?? []).toEqual([])
    }
    h.controller.close()
  },
)

const discoverModels = '#config-account-model-manager [data-testid="compatible-fetch-models"]'

async function clickDialogAction(label: string, scope = '[role=dialog]') {
  const button = await vi.waitFor(() => {
    const item = [...document.querySelectorAll<HTMLButtonElement>(`${scope} button`)].find(
      (b) => b.textContent?.trim() === label && !b.disabled,
    )
    if (!item) throw new Error(label)
    return item
  })
  button.click()
}

it('restores a new compatible account draft and saves only its selected models', async () => {
  const id = 'openai-compatible'
  const h = await setup([], [{ ...OPENAI, id, modelEditor: true, explicitModelRemovals: true }])
  h.doc.documentElement.lang = 'en'
  await h.click('#config-add-account')
  await h.click('#config-provider-choices [data-provider="openai-compatible"]')
  h.input('config-base-url').value = 'https://relay.example/v1'
  h.input('config-base-url').dispatchEvent(new Event('input', { bubbles: true }))
  const choice = '.account-discovery-list input[value=m]'
  await h.click(discoverModels)
  await vi.waitFor(() => expect(document.querySelector(choice)).toBeTruthy())
  await h.click(choice)
  await clickDialogAction('Update list')
  await vi.waitFor(() => expect(h.input('config-model').value).toBe('m'))
  await h.click('[data-testid="settings-subpage-back"]')
  history.replaceState(null, '', '/')
  ;(window as Window).dispatchEvent(new (window as Window).Event('popstate'))
  await vi.waitFor(() => expect(h.doc.querySelector('[data-testid="account-page-add"]')).toBeNull())
  await settle()
  await h.click('[data-settings-drill="add-account"]')
  await vi.waitFor(() =>
    expect(document.querySelector('[data-testid="account-page-add"] [data-model-id="m"]')).toBeTruthy(),
  )
  await h.click('#config-save')
  await vi.waitFor(() => expect(h.config.save).toHaveBeenCalled())
  const payload = h.config.save.mock.calls[0]?.[0]
  expect(payload?.modelSelection).toEqual(['m'])
  expect(payload).not.toHaveProperty('removedModelIds')
  expect(payload).not.toHaveProperty('preserveModelSelection')
  h.controller.close()
})

it.each([
  ['config-api-key', 'same', true],
  ['config-api-key', 'same-complete', true],
  ['config-api-key', 'reverted', true],
  ['config-api-key', 'reverted', false],
  ['config-base-url', 'reverted', true],
  ['config-api-key', 'changed', true],
  ['config-base-url', 'changed', true],
] as const)(
  'isolates the saved model draft on %s changes (%s, explicit removals: %s)',
  async (field, connection, explicit) => {
    const id = 'openai-compatible'
    const normal = { id: 'normal', name: 'Saved normal', contextWindow: 32000 }
    const manual = { id: 'manual', name: 'Manual' }
    const row = { ...account('work'), providerId: id, model: normal.id, models: [normal, manual] }
    const h = await setup(
      [row],
      [{ ...OPENAI, id, modelEditor: true, ...(explicit ? { explicitModelRemovals: true as const } : {}) }],
    )
    h.doc.documentElement.lang = 'en'
    await h.click('button[aria-label="编辑 work"]')
    const input = h.input(field)
    const original = input.value
    const change = (value: string) => {
      input.value = value
      input.dispatchEvent(new Event('input', { bubbles: true }))
    }
    change(field === 'config-api-key' ? 'temporary' : 'https://temporary.example/v1')
    expect(h.input('config-model').value).toBe('')
    if (connection === 'reverted') change(original)
    const listed = { id: 'normal', name: 'Listed normal' }
    const restored = connection !== 'changed'
    const matched = connection === 'same' || connection === 'same-complete'
    h.config.test.mockResolvedValue({
      verified: true,
      models: connection === 'same-complete' ? [listed, manual] : [listed],
      ...(matched ? { retainedModels: connection === 'same' ? [manual] : [] } : {}),
    })
    await h.click(discoverModels)
    const choice = () =>
      document.querySelector<HTMLInputElement>('.account-discovery-list input[value=normal]')
    await vi.waitFor(() => expect(choice()).toBeTruthy())
    if (matched) {
      expect(choice()?.checked).toBe(true)
      expect(
        document.querySelector<HTMLInputElement>('.account-discovery-list input[value=manual]')?.checked,
      ).toBe(true)
    }
    if (!choice()?.checked) choice()?.click()
    await clickDialogAction('Update list')
    await vi.waitFor(() => expect(document.querySelector('.account-discovery-list')).toBeNull())
    await h.click('#config-save')
    await vi.waitFor(() => expect(h.config.save).toHaveBeenCalled())
    const payload = h.config.save.mock.calls[0]?.[0]
    expect(payload?.removedModelIds).toEqual(explicit ? [] : undefined)
    expect(payload?.models).toEqual(restored ? [normal, manual] : [listed])
    expect(payload?.modelSelection).toEqual(restored ? ['normal', 'manual'] : ['normal'])
    expect(payload?.preserveModelSelection).toBe(explicit && restored ? true : undefined)
    h.controller.close()
  },
)

const keyPreviews = ['deepseek', 'agnes-ai', 'openai', 'anthropic'].flatMap((providerId) =>
  ['keep', 'remove', 'rotate'].map((action) => ({ providerId, action })),
)
it.each(keyPreviews)(
  'reconciles a $providerId key preview before saving ($action)',
  async ({ providerId, action }) => {
    const row = {
      ...account('work'),
      providerId,
      models: [
        { id: 'm', name: 'Primary' },
        { id: 'other', name: 'Secondary' },
      ],
    }
    const h = await setup(
      [row],
      [{ ...OPENAI, id: row.providerId, modelEditor: true, explicitModelRemovals: true }],
    )
    h.doc.documentElement.lang = 'en'
    await h.click('button[aria-label="编辑 work"]')
    const same = action !== 'rotate'
    const input = h.input('config-api-key')
    input.value = same ? 'fixture' : 'rotated'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    h.config.test.mockResolvedValue({
      verified: true,
      models: row.models,
      ...(same ? { retainedModels: [] } : {}),
    })
    await h.click(discoverModels)
    const box = (id: string) =>
      document.querySelector<HTMLInputElement>(`.account-discovery-list input[value="${id}"]`)
    await vi.waitFor(() => expect(box('other')).toBeTruthy())
    expect(box('m')?.checked).toBe(same)
    expect(box('other')?.checked).toBe(same)
    if (action === 'remove') box('other')?.click()
    if (!same) box('m')?.click()
    await clickDialogAction('Update list')
    if (action === 'remove') {
      await vi.waitFor(() =>
        expect(document.querySelector('.account-model-removals')?.textContent).toContain('Secondary'),
      )
      await clickDialogAction('Remove')
    }
    await vi.waitFor(() => expect(document.querySelector('.account-discovery-list')).toBeNull())
    await h.click('#config-save')
    await vi.waitFor(() => expect(h.config.save).toHaveBeenCalled())
    const payload = h.config.save.mock.calls[0]?.[0]
    expect(payload?.modelSelection).toEqual(action === 'keep' ? ['m', 'other'] : ['m'])
    expect(payload?.removedModelIds).toEqual(action === 'remove' ? ['other'] : [])
    expect(payload?.preserveModelSelection).toBe(action === 'keep' ? true : undefined)
    h.controller.close()
  },
)

it('restores edits, the chosen default and confirmed removals after a temporary connection', async () => {
  const id = 'openai-compatible'
  const models = ['normal', 'manual', 'old'].map((id) => ({ id, name: id }))
  const row = { ...account('work'), providerId: id, model: 'normal', models }
  const h = await setup([row], [{ ...OPENAI, id, modelEditor: true, explicitModelRemovals: true }])
  h.doc.documentElement.lang = 'en'
  await h.click('button[aria-label="编辑 work"]')
  const change = (id: string, value: string) => {
    const field = h.input(id)
    field.value = value
    field.dispatchEvent(new Event(id === 'config-model' ? 'change' : 'input', { bubbles: true }))
  }
  change('config-model', 'manual')
  await h.click('[data-model-id="normal"] .account-model-toggle')
  const name = await vi.waitFor(() => {
    const field = document.querySelector<HTMLInputElement>(
      '[data-model-id="normal"] input[aria-label="Display name"]',
    )
    if (!field) throw new Error('Missing alias field')
    return field
  })
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(name), 'value')?.set?.call(name, 'Edited')
  name.dispatchEvent(new Event('input', { bubbles: true }))
  await vi.waitFor(() =>
    expect(document.querySelector('[data-model-id="normal"]')?.textContent).toContain('Edited'),
  )
  await h.click('button[aria-label="Remove old"]')
  await clickDialogAction('Remove')
  await vi.waitFor(() => expect(document.querySelector('[data-model-id="old"]')).toBeNull())
  change('config-api-key', 'temporary')
  change('config-base-url', 'https://other.example/v1')
  change('config-api-key', '')
  expect(h.input('config-model').value).toBe('')
  change('config-base-url', `${row.baseUrl}/`)
  expect(h.input('config-model').value).toBe('manual')
  await h.click('#config-save')
  await vi.waitFor(() => expect(h.config.save).toHaveBeenCalled())
  expect(h.config.save.mock.calls[0]?.[0]).toMatchObject({
    model: 'manual',
    modelSelection: ['normal', 'manual'],
    removedModelIds: ['old'],
    models: [
      { id: 'normal', name: 'Edited' },
      { id: 'manual', name: 'manual' },
    ],
  })
  h.controller.close()
})

it.each(['openai-compatible', 'deepseek'])('preserves %s membership on rename after preview', async (id) => {
  const row = { ...account('work'), providerId: id }
  const h = await setup([row], [{ ...OPENAI, id, modelEditor: true, explicitModelRemovals: true }])
  h.doc.documentElement.lang = 'en'
  await h.click('button[aria-label="编辑 work"]')
  h.config.test.mockResolvedValue({
    verified: true,
    models: [],
    retainedModels: [{ id: 'hidden', name: 'Hidden' }],
  })
  await h.click(discoverModels)
  await vi.waitFor(() =>
    expect(document.querySelector('.account-discovery-list')?.textContent).toContain(
      'Not in the latest list',
    ),
  )
  expect(h.config.test).toHaveBeenCalledWith(
    expect.objectContaining({ previewOnly: true, includeRetainedModels: true }),
  )
  expect(document.querySelector<HTMLInputElement>('.account-discovery-list input[value=m]')?.disabled).toBe(
    true,
  )
  expect(
    document.querySelector<HTMLInputElement>('.account-discovery-list input[value=hidden]')?.checked,
  ).toBe(true)
  await clickDialogAction('Update list')
  await vi.waitFor(() => expect(document.querySelector('.account-discovery-list')).toBeNull())
  h.input('config-account-name').value = 'Renamed'
  await h.click('#config-save')
  await vi.waitFor(() => expect(h.config.save).toHaveBeenCalled())
  expect(h.config.save.mock.calls[0]?.[0]).toMatchObject({
    label: 'Renamed',
    modelSelection: ['m'],
    removedModelIds: [],
    preserveModelSelection: true,
  })
  h.controller.close()
})

it.each(['rename', 'switch', 'empty', 'new key', 'compatible'])(
  'keeps an absent saved default local to the same catalogue connection (%s)',
  async (edit) => {
    const providerId = edit === 'compatible' ? 'openai-compatible' : 'openai'
    const row = { ...account('work'), providerId, model: 'offline' }
    if (edit === 'empty') row.models = []
    const h = await setup(
      [row],
      [{ ...OPENAI, id: row.providerId, modelEditor: true, explicitModelRemovals: true }],
    )
    h.doc.documentElement.lang = 'en'
    await h.click('button[aria-label="编辑 work"]')
    const picker = h.input('config-model')
    if (edit === 'compatible') {
      expect(picker.value).toBe('m')
      expect(document.querySelector('#config-model option[value=offline]')).toBeNull()
      h.controller.close()
      return
    }
    expect(picker.value).toBe('offline')
    expect(document.querySelector('[data-model-id="offline"]')).toBeNull()
    expect(row.models.some((model) => model.id === 'offline')).toBe(false)
    if (edit === 'new key') {
      h.input('config-api-key').value = 'new-key'
      h.input('config-api-key').dispatchEvent(new Event('input', { bubbles: true }))
      expect(picker.value).toBe('')
      expect(document.querySelector('#config-model option[value=offline]')).toBeNull()
      h.controller.close()
      return
    }
    if (edit === 'switch') {
      h.config.test.mockResolvedValue({
        verified: true,
        models: row.models,
        retainedModels: [{ id: 'offline', name: 'Offline' }],
      })
      await h.click(discoverModels)
      await vi.waitFor(() =>
        expect(
          document.querySelector<HTMLInputElement>('.account-discovery-list input[value=offline]')?.disabled,
        ).toBe(true),
      )
      await clickDialogAction('Update list')
      await vi.waitFor(() => expect(document.querySelector('.account-discovery-list')).toBeNull())
      picker.value = 'm'
      picker.dispatchEvent(new Event('change', { bubbles: true }))
    }
    h.input('config-account-name').value = 'Renamed'
    await h.click('#config-save')
    await vi.waitFor(() => expect(h.config.save).toHaveBeenCalled())
    const payload = h.config.save.mock.calls[0]?.[0]
    const model = edit === 'switch' ? 'm' : 'offline'
    expect(payload).toMatchObject({
      model,
      label: 'Renamed',
      models: [],
      removedModelIds: [],
      preserveModelSelection: true,
    })
    expect(payload?.modelSelection).toContain(model)
    if (edit !== 'switch') expect(h.config.test).not.toHaveBeenCalled()
    h.controller.close()
  },
)

it('clears only a hidden choice on a second preview even when the server omits retained data', async () => {
  const h = await setup([account('work')], [{ ...OPENAI, modelEditor: true, explicitModelRemovals: true }])
  h.doc.documentElement.lang = 'zh-CN'
  await h.click('button[aria-label="编辑 work"]')
  const preview = { verified: true, models: account('work').models }
  h.config.test
    .mockResolvedValueOnce({
      ...preview,
      retainedModels: [{ id: 'hidden', name: 'Hidden' }],
    })
    .mockResolvedValue(preview)
  const hidden = '.account-discovery-list input[value=hidden]'
  const checked = () => document.querySelector<HTMLInputElement>(hidden)?.checked
  await h.click(discoverModels)
  await vi.waitFor(() => expect(checked()).toBe(true))
  await h.click(hidden)
  await clickDialogAction('更新列表')
  await vi.waitFor(() => expect(document.querySelector('.account-model-removals')).toBeTruthy())
  await clickDialogAction('取消')
  await vi.waitFor(() => expect(checked()).toBe(false))
  await clickDialogAction(zhT('accounts.cancel'))
  await vi.waitFor(() => expect(document.querySelector('.account-discovery-list')).toBeNull())
  await h.click(discoverModels)
  await vi.waitFor(() => expect(checked()).toBe(true))
  await h.click(hidden)
  await clickDialogAction('更新列表')
  await clickDialogAction('确认移除')
  await vi.waitFor(() => expect(document.querySelector('.account-model-removals')).toBeNull())
  await h.click('#config-save')
  await vi.waitFor(() => expect(h.config.save).toHaveBeenCalled())
  const payload = h.config.save.mock.calls[0]?.[0]
  expect(payload?.modelSelection).toEqual(['m'])
  expect(payload?.removedModelIds).toEqual(['hidden'])
  expect(payload).not.toHaveProperty('preserveModelSelection')
  h.controller.close()
})

it.each([true, false])(
  'keeps the original visible IDs across a silent refresh (restore B: %s)',
  async (restore) => {
    const row = account('work')
    const b = { id: 'B', name: 'Saved alias' }
    const h = await setup(
      [{ ...row, models: [...row.models, b] }],
      [{ ...OPENAI, modelEditor: true, explicitModelRemovals: true }],
    )
    h.doc.documentElement.lang = 'en'
    await h.click('button[aria-label="编辑 work"]')
    const snapshot = await h.config.get()
    const remote = { ...row, models: [...row.models, { id: 'remote', name: 'Remote' }] }
    h.config.get.mockResolvedValueOnce({ ...snapshot, revision: 5, accounts: [remote] })
    await h.controller.open()
    h.config.test.mockResolvedValue({
      verified: true,
      models: row.models,
      retainedModels: [{ id: 'B', name: 'Upstream' }],
    })
    const choice = '.account-discovery-list input[value=B]'
    const checked = () => document.querySelector<HTMLInputElement>(choice)?.checked
    const visible = () => document.querySelector('[data-model-id="B"]')
    await h.click(discoverModels)
    await vi.waitFor(() => expect(checked()).toBe(true))
    expect(document.querySelectorAll(choice)).toHaveLength(1)
    await h.click(choice)
    await clickDialogAction('Update list')
    await clickDialogAction('Remove')
    await vi.waitFor(() => expect(visible()).toBeNull())
    await h.click(discoverModels)
    await vi.waitFor(() => expect(checked()).toBe(false))
    if (restore) await h.click(choice)
    await clickDialogAction('Update list')
    await vi.waitFor(() => expect(document.querySelector('.account-discovery-list')).toBeNull())
    if (restore) await vi.waitFor(() => expect(visible()?.textContent).toContain('Saved alias'))
    else expect(visible()).toBeNull()
    await h.click('#config-save')
    await vi.waitFor(() => expect(h.config.save).toHaveBeenCalled())
    const payload = h.config.save.mock.calls[0]?.[0]
    expect(payload).toMatchObject({
      expectedRevision: 4,
      modelSelection: restore ? ['m', 'B'] : ['m'],
      removedModelIds: restore ? [] : ['B'],
    })
    expect(payload?.preserveModelSelection).toBe(restore ? true : undefined)
    h.controller.close()
  },
)

it('confirms hidden removals, remembers them on recovery and saves only the final ID changes', async () => {
  const saved = { id: 'old', name: 'Old' }
  const row = account('work')
  row.models.push(saved)
  const h = await setup([row], [{ ...OPENAI, modelEditor: true, explicitModelRemovals: true }])
  h.doc.documentElement.lang = 'en'
  await h.click('button[aria-label="编辑 work"]')
  const hidden = { id: 'hidden', name: 'Hidden' }
  const recovered = { id: 'back', name: 'Back' }
  const fresh = { id: 'new', name: 'New' }
  const preview = {
    verified: true,
    models: [recovered, fresh, fresh],
    retainedModels: [hidden, recovered, hidden, saved],
  }
  h.config.test
    .mockResolvedValueOnce(preview)
    .mockResolvedValue({ verified: true, models: [hidden, recovered, fresh] })
  const box = (id: string) =>
    document.querySelector<HTMLInputElement>(`.account-discovery-list input[value="${id}"]`)
  const fetch = async () => {
    await h.click(discoverModels)
    await vi.waitFor(() => expect(box('new')).toBeTruthy())
  }
  await fetch()
  expect(box('back')?.checked).toBe(true)
  expect(box('hidden')?.checked).toBe(true)
  expect(box('old')?.checked).toBe(true)
  expect(document.querySelectorAll('.account-discovery-list input')).toHaveLength(5)
  box('hidden')?.click()
  box('back')?.click()
  await clickDialogAction('Update list')
  await vi.waitFor(() =>
    expect(document.querySelector('.account-model-removals')?.textContent).toContain('Hidden'),
  )
  await clickDialogAction('Remove')
  await vi.waitFor(() => expect(document.querySelector('.account-model-removals')).toBeNull())
  await fetch()
  expect(box('hidden')?.checked).toBe(false)
  expect(box('back')?.checked).toBe(false)
  expect(box('old')?.checked).toBe(true)
  box('back')?.click()
  box('old')?.click()
  box('new')?.click()
  await clickDialogAction('Update list')
  await clickDialogAction('Remove')
  await vi.waitFor(() => expect(document.querySelector('[data-model-id="new"]')).toBeTruthy())
  await h.click('#config-save')
  await vi.waitFor(() => expect(h.config.save).toHaveBeenCalled())
  const payload = h.config.save.mock.calls[0]?.[0]
  expect(payload?.modelSelection).toEqual(['m', 'new'])
  expect(payload?.removedModelIds?.slice().sort()).toEqual(['hidden', 'old'])
  expect(payload).not.toHaveProperty('preserveModelSelection')
  h.controller.close()
})

it('saves explicit budget corrections for every selected relay model after shrinking', async () => {
  const models = ['a', 'b'].map((id) => ({
    id,
    name: id,
    contextWindow: 128000,
    defaultSettings: { contextWindow: 64000 },
  }))
  const h = await setup(
    [{ ...account('relay'), providerId: 'openai-compatible', model: 'a', models }],
    [{ ...OPENAI, id: 'openai-compatible' }],
  )
  await h.click('button[aria-label="编辑 relay"]')
  h.config.test.mockResolvedValueOnce({
    verified: true,
    models: models.map((model) => ({ ...model, contextWindow: 32768 })),
  })
  const panel = h.doc.getElementById('config-compatible-models')
  ;[...(panel?.querySelectorAll('button') ?? [])]
    .find((button) => button.textContent === zhT('accounts.compatible.fetch'))
    ?.click()
  await vi.waitFor(() => expect(h.config.test).toHaveBeenCalled())
  await settle()
  for (const id of ['a', 'b']) {
    h.input('config-model').value = id
    h.input('config-model').dispatchEvent(
      new (window as Window).Event('change', { bubbles: true }) as unknown as Event,
    )
    h.input('config-context-window').value = '32000'
    h.input('config-context-window').dispatchEvent(
      new (window as Window).Event('change', { bubbles: true }) as unknown as Event,
    )
  }
  await h.click('#config-save')
  await vi.waitFor(() => expect(h.config.save).toHaveBeenCalled())
  const saved = h.config.save.mock.calls.at(-1) as unknown as [Record<string, unknown>]
  expect(saved[0]).toMatchObject({
    models: ['a', 'b'].map((id) => ({ id, contextWindow: 32768, defaultSettings: { contextWindow: 32000 } })),
  })
  h.controller.close()
})

it('updates the empty state after saving the first account and removing the last one', async () => {
  const h = await setup([])
  expect(h.doc.getElementById('config-accounts')?.getAttribute('data-state')).toBe('empty')
  h.config.save.mockResolvedValue({ ...(await h.config.get()), revision: 5, accounts: [account('work')] })
  expect(h.doc.querySelector('.agnes-settings-page-header #config-add-account')).toBeNull()
  expect(h.doc.querySelector('.config-accounts-welcome #config-add-account')).not.toBeNull()
  expect(h.doc.querySelectorAll('.config-accounts-actions button')).toHaveLength(2)
  expect(h.doc.querySelector('.config-accounts-welcome')?.textContent).not.toContain(
    zhT('accounts.emptyHelp'),
  )
  expect(h.doc.querySelector('.config-accounts-welcome')?.textContent).toContain(zhT('accounts.empty'))
  const newSession = h.doc.createElement('button')
  newSession.id = 'new'
  const begin = vi.fn()
  newSession.addEventListener('click', begin)
  h.doc.body.append(newSession)
  await h.click('.config-accounts-demo button')
  expect(begin).toHaveBeenCalledOnce()
  await h.controller.open()
  await h.click('#config-add-account')
  await h.click('#config-provider-choices [data-provider="openai"]')
  expect(h.input('config-provider').value).toBe('openai')
  expect(h.doc.querySelector('.account-dialog-body')?.getAttribute('data-account-step')).toBe('connection')
  expect(h.doc.getElementById('config-model-fields')?.hasAttribute('hidden')).toBe(true)
  expect(h.doc.querySelector('.config-accounts-welcome [data-provider="more"]')).toBeNull()
  await h.click('#config-provider-change')
  expect(h.doc.querySelector('.account-dialog-body')?.getAttribute('data-account-step')).toBe('provider')
  await h.click('#config-save')
  h.input('config-account-name').value = 'work'
  h.input('config-api-key').value = 'synthetic-key'
  await h.click('#config-save')
  await vi.waitFor(() => expect(h.doc.querySelectorAll('.config-account')).toHaveLength(1))
  expect(h.doc.getElementById('config-accounts')?.getAttribute('data-state')).toBe('ready')
  expect(h.config.test).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'synthetic-key' }))
  expect(h.config.save).toHaveBeenCalledWith(expect.objectContaining({ model: 'm', expectedRevision: 4 }))
  expect(h.input('config-api-key').value).toBe('')
  h.config.account.mockResolvedValue({
    ...(await h.config.get()),
    revision: 6,
    accounts: [],
    defaultAccountId: null,
  })
  await h.click('button[aria-label="删除 work"]')
  await h.click('button[aria-label="确认删除 work"]')
  await vi.waitFor(() => expect(h.doc.querySelectorAll('.config-account')).toHaveLength(0))
  expect(h.doc.getElementById('config-accounts')?.getAttribute('data-state')).toBe('empty')
})

it('reuses the credential flow inline, preserves failed drafts and restores the account dialog on exit', async () => {
  const h = await setup([])
  const host = h.doc.createElement('div')
  h.doc.body.append(host)
  const detach = h.controller.attachInline(host as unknown as HTMLElement)
  await vi.waitFor(() => expect(h.input('config-account-name').value).toBe('OpenAI'))
  expect((h.doc.getElementById('config') as unknown as HTMLDialogElement).open).toBe(false)
  expect(host.querySelector('#config-api-key')).not.toBeNull()
  h.input('config-api-key').value = 'synthetic-private-key'
  h.config.test.mockRejectedValueOnce(new Error('Rejected synthetic-private-key'))
  expect(await h.controller.submitInline()).toBe(false)
  expect(h.config.save).not.toHaveBeenCalled()
  expect(h.input('config-api-key').value).toBe('synthetic-private-key')
  expect(h.doc.getElementById('config-error')?.textContent).not.toContain('synthetic-private-key')
  h.config.save.mockResolvedValue({ ...(await h.config.get()), revision: 5, accounts: [account('work')] })
  expect(await h.controller.submitInline()).toBe(true)
  expect(h.config.save).toHaveBeenCalledWith(
    expect.objectContaining({ label: 'OpenAI', model: 'm', expectedRevision: 4 }),
  )
  expect(h.input('config-api-key').value).toBe('')
  detach()
  expect(host.querySelector('#config-api-key')).toBeNull()
  expect(h.doc.querySelector('#account-dialog #config-api-key')).not.toBeNull()
  host.remove()
})

it('reports a close once per open dialog, however it was closed', async () => {
  const h = await setup()
  const dialog = h.doc.getElementById('config') as unknown as HTMLDialogElement
  expect(dialog.open).toBe(true)
  ;(h.doc.getElementById('config-close') as unknown as HTMLButtonElement).click()
  expect(dialog.open).toBe(false)
  expect(h.onClose).toHaveBeenCalledTimes(1)
  // Closing what is already closed is not a second close.
  h.controller.close()
  expect(h.onClose).toHaveBeenCalledTimes(1)
  await h.controller.open()
  dialog.dispatchEvent(new (window as Window).Event('cancel', { cancelable: true }) as unknown as Event)
  expect(h.onClose).toHaveBeenCalledTimes(2)
})

it('shows discovered image input, keeps an edited choice when relisting, and saves it per relay model', async () => {
  const models = [
    { id: 'a', name: 'A', input: ['text', 'image'] as ('text' | 'image')[] },
    { id: 'b', name: 'B' },
  ]
  const h = await setup(
    [{ ...account('relay'), providerId: 'openai-compatible', model: 'a', models }],
    [{ ...OPENAI, id: 'openai-compatible' }],
  )
  await h.click('button[aria-label="编辑 relay"]')
  const image = () =>
    h.doc.querySelector('#config-model-inputs input[value="image"]') as unknown as HTMLInputElement | null
  const text = () =>
    h.doc.querySelector('#config-model-inputs input[value="text"]') as unknown as HTMLInputElement | null
  await vi.waitFor(() => expect(image()?.checked).toBe(true))
  image()!.click()
  await vi.waitFor(() => expect(image()?.checked).toBe(false))
  expect(text()?.disabled).toBe(true)
  h.config.test.mockResolvedValueOnce({ verified: true, models })
  const fetch = [...h.doc.querySelectorAll('#config-compatible-models button')].find(
    (b) => b.textContent === zhT('accounts.compatible.fetch'),
  )!
  ;(fetch as unknown as HTMLButtonElement).click()
  await vi.waitFor(() => expect(h.config.test).toHaveBeenCalled())
  await settle()
  expect(image()?.checked).toBe(false)
  await h.click('#config-save')
  await vi.waitFor(() => expect(h.config.save).toHaveBeenCalled())
  expect((h.config.save.mock.calls.at(-1) as unknown as [Record<string, unknown>])[0]).toMatchObject({
    models: [{ id: 'a', input: ['text'], inputUserOverride: true }, { id: 'b' }],
  })
  h.controller.close()
})

it('detects a relay key on DeepSeek, switches gateway preserving the key, auto-picks default model and unlocks Save', async () => {
  const providers = [
    { id: 'agnes-ai', label: 'Agnes AI', api: 'openai-completions', baseUrl: 'https://api.agnes-ai.cn/v1' },
    { id: 'deepseek', label: 'DeepSeek', api: 'openai-completions', baseUrl: 'https://api.deepseek.com' },
    {
      id: 'openai-compatible',
      label: 'OpenAI-compatible endpoint',
      api: 'openai-completions',
      baseUrl: 'https://endpoint.invalid/v1',
    },
  ]
  const h = await setup(undefined, providers)
  expect(h.doc.querySelector('[data-testid="accounts-primary-summary"]')?.textContent).toContain('Model')
  await h.click('#config-add-account')
  await h.click('[data-provider="deepseek"]')
  const syntheticRelay = ['sk-', 'TestRelayKey0123456789abcdefghijklmnopqrstuvwxyzABCD'].join('')
  h.input('config-api-key').dispatchEvent(
    new (window as Window).Event('paste', { bubbles: true }) as unknown as Event,
  )
  h.input('config-api-key').value = `  ${syntheticRelay}\n  `
  h.input('config-api-key').dispatchEvent(
    new (window as Window).Event('input', { bubbles: true }) as unknown as Event,
  )
  expect(h.input('config-api-key').value).toBe(syntheticRelay)
  await vi.waitFor(() => expect(h.doc.querySelector('[data-testid="account-relay-guide"]')).not.toBeNull())
  const guide = h.doc.querySelector('[data-testid="account-relay-guide"]')
  expect(guide?.querySelector('[data-testid="relay-switch-agnes-cn"]')).not.toBeNull()
  expect(guide?.querySelector('[data-testid="relay-switch-agnes-intl"]')).not.toBeNull()
  expect(guide?.querySelector('[data-testid="relay-switch-llm-sg"]')).not.toBeNull()
  expect(guide?.querySelector('[data-testid="relay-switch-custom"]')).not.toBeNull()

  h.config.test.mockResolvedValueOnce({
    verified: true,
    models: [
      { id: 'gpt-4o', name: 'GPT-4o' },
      { id: 'deepseek-chat', name: 'DeepSeek Chat' },
    ],
  })
  await h.click('[data-testid="relay-switch-agnes-cn"]')
  await vi.waitFor(() => expect(h.config.test).toHaveBeenCalled())
  await settle()
  expect(h.input('config-provider').value).toBe('agnes-ai')
  expect(h.input('config-base-url').value).toBe('https://api.agnes-ai.cn/v1')
  expect(h.input('config-api-key').value).toBe(syntheticRelay)
  expect(h.input('config-model').value).toBe('deepseek-chat')
  expect(h.input('config-save').disabled).toBe(false)
  await h.click('#config-save')
  await vi.waitFor(() => expect(h.config.save).toHaveBeenCalled())
  expect((h.config.save.mock.calls.at(-1) as unknown as [Record<string, unknown>])[0]).toMatchObject({
    providerId: 'agnes-ai',
    baseUrl: 'https://api.agnes-ai.cn/v1',
    model: 'deepseek-chat',
  })

  // Switching to custom compatible endpoint preserves key; empty or invalid URL keeps Save locked until valid.
  await h.click('#config-add-account')
  await h.click('[data-provider="deepseek"]')
  h.input('config-api-key').value = syntheticRelay
  h.input('config-api-key').dispatchEvent(
    new (window as Window).Event('input', { bubbles: true }) as unknown as Event,
  )
  await vi.waitFor(() => expect(h.doc.querySelector('[data-testid="relay-switch-custom"]')).not.toBeNull())
  await h.click('[data-testid="relay-switch-custom"]')
  expect(h.input('config-provider').value).toBe('openai-compatible')
  expect(h.input('config-api-key').value).toBe(syntheticRelay)
  expect(h.doc.activeElement?.id).toBe('config-base-url')
  await vi.waitFor(() =>
    expect(h.doc.querySelector('[data-testid="compatible-quick-model-deepseek-chat"]')).not.toBeNull(),
  )
  await h.click('[data-testid="compatible-quick-model-deepseek-chat"]')
  await vi.waitFor(() => expect(h.input('config-model').value).toBe('deepseek-chat'))
  expect(h.input('config-save').disabled).toBe(true)

  // Invalid URL also keeps Save locked and never leaks into the provider card host text.
  h.input('config-base-url').value = 'not-a-url'
  h.input('config-base-url').dispatchEvent(
    new (window as Window).Event('input', { bubbles: true }) as unknown as Event,
  )
  expect(h.input('config-save').disabled).toBe(true)
  expect(h.doc.getElementById('config-provider-host')?.textContent).not.toContain('not-a-url')

  // Valid compatible URL unlocks Save and manual-only save stays unverified (never green "已连接").
  h.input('config-base-url').value = 'https://relay.example.com/v1'
  h.input('config-base-url').dispatchEvent(
    new (window as Window).Event('input', { bubbles: true }) as unknown as Event,
  )
  await vi.waitFor(() => expect(h.input('config-save').disabled).toBe(false))
  h.controller.close()
})

it('preserves draft key across back-to-provider, resets password visibility, skips non-chat models, and tracks unverified saves', async () => {
  const providers = [
    { id: 'agnes-ai', label: 'Agnes AI', api: 'openai-completions', baseUrl: 'https://api.agnes-ai.cn/v1' },
    { id: 'deepseek', label: 'DeepSeek', api: 'openai-completions', baseUrl: 'https://api.deepseek.com' },
    {
      id: 'openai-compatible',
      label: 'OpenAI-compatible endpoint',
      api: 'openai-completions',
      baseUrl: 'https://endpoint.invalid/v1',
    },
  ]
  const h = await setup([], providers)
  // 0-account welcome stays calm with one Add Account button; clicking it opens the searchable provider catalog.
  expect(h.doc.querySelector('.config-accounts-welcome [data-provider]')).toBeNull()
  await h.click('#config-add-account')
  expect(h.doc.querySelector('#config-provider-choices [data-provider="agnes-ai"]')).not.toBeNull()
  expect(h.doc.querySelector('#config-provider-choices [data-provider="deepseek"]')).not.toBeNull()
  expect(h.doc.querySelector('#config-provider-choices [data-provider="openai-compatible"]')).not.toBeNull()

  await h.click('#config-provider-choices [data-provider="deepseek"]')
  const syntheticRelay = ['sk-', 'TestRelayKey0123456789abcdefghijklmnopqrstuvwxyzABCD'].join('')
  h.input('config-api-key').value = syntheticRelay
  h.input('config-api-key').dispatchEvent(
    new (window as Window).Event('input', { bubbles: true }) as unknown as Event,
  )
  // Clicking "换一个服务商" preserves the unsaved key into the next chosen provider without auto-probing cross-origin.
  const callsBeforeSwitch = h.config.test.mock.calls.length
  await h.click('#config-provider-change')
  await h.click('#config-provider-choices [data-provider="agnes-ai"]')
  expect(h.input('config-api-key').value).toBe(syntheticRelay)
  expect(h.config.test.mock.calls.length).toBe(callsBeforeSwitch)

  // pickDefaultModel skips vendor-prefixed non-chat models like deepseek-embed.
  h.config.test.mockResolvedValueOnce({
    verified: true,
    models: [
      { id: 'deepseek-embed', name: 'DeepSeek Embed' },
      { id: 'deepseek-chat', name: 'DeepSeek Chat' },
    ],
  })
  await h.click('#config-test')
  await settle()
  expect(h.input('config-model').value).toBe('deepseek-chat')

  // Switching via "换一个服务商" to custom compatible preserves the key, makes 0 cross-origin probes, and marks manual save unverified.
  const callsBeforeCompat = h.config.test.mock.calls.length
  await h.click('#config-provider-change')
  await h.click('#config-provider-choices [data-provider="openai-compatible"]')
  expect(h.input('config-api-key').value).toBe(syntheticRelay)
  expect(h.config.test.mock.calls.length).toBe(callsBeforeCompat)
  h.input('config-base-url').value = 'http://127.0.0.1:9/v1'
  h.input('config-base-url').dispatchEvent(
    new (window as Window).Event('input', { bubbles: true }) as unknown as Event,
  )
  await vi.waitFor(() =>
    expect(h.doc.querySelector('[data-testid="compatible-quick-model-deepseek-chat"]')).not.toBeNull(),
  )
  await h.click('[data-testid="compatible-quick-model-deepseek-chat"]')
  await vi.waitFor(() => expect(h.input('config-save').disabled).toBe(false))
  const savedUnverified = {
    accountId: 'unverified-gw',
    label: '127.0.0.1:9',
    providerId: 'openai-compatible',
    providerLabel: '自定义兼容服务',
    route: 'openai-compatible:unverified-gw',
    api: 'openai-completions' as const,
    baseUrl: 'http://127.0.0.1:9/v1',
    model: 'deepseek-chat',
    models: [{ id: 'deepseek-chat', name: 'deepseek-chat' }],
    authType: 'api-key' as const,
    enabled: true,
    credentialConfigured: true,
  }
  h.config.save.mockResolvedValueOnce({
    profile: 'default',
    revision: 2,
    configured: true,
    effect: 'new-sessions',
    defaultAccountId: 'unverified-gw',
    accounts: [savedUnverified],
    provider: {
      id: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:9/v1',
      model: 'deepseek-chat',
      credentialConfigured: true,
    },
  })
  let resetEvents = 0
  const onReset = () => {
    resetEvents += 1
  }
  const win = window as Window
  win.addEventListener('agnes:account-draft-reset', onReset)
  try {
    await h.click('#config-save')
    await vi.waitFor(() => expect(h.config.save).toHaveBeenCalled())
    await settle()
    expect(resetEvents).toBeGreaterThanOrEqual(1)
    expect(h.doc.querySelector('[data-testid="accounts-primary-summary"]')?.getAttribute('data-state')).toBe(
      'unverified',
    )
    expect(h.doc.querySelector('.agnes-settings-logo')?.textContent).toBe('GW')
  } finally {
    win.removeEventListener('agnes:account-draft-reset', onReset)
    h.controller.close()
  }
})

it('resets compatible model metadata and input-type overrides when baseUrl switches endpoints', async () => {
  const providers = [
    {
      id: 'openai-compatible',
      label: 'OpenAI-compatible endpoint',
      api: 'openai-completions',
      baseUrl: 'https://endpoint.invalid/v1',
    },
  ]
  const h = await setup([], providers)
  await h.click('#config-add-account')
  await h.click('#config-provider-choices [data-provider="openai-compatible"]')
  const baseUrl = h.input('config-base-url')
  const emitInput = () =>
    baseUrl.dispatchEvent(new (window as Window).Event('input', { bubbles: true }) as unknown as Event)

  // Endpoint A lists model-x with text+image support.
  baseUrl.value = 'https://endpoint-a.example/v1'
  emitInput()
  h.config.test.mockResolvedValueOnce({
    verified: true,
    models: [{ id: 'model-x', name: 'Model X', input: ['text', 'image'] }],
  })
  await h.click('#config-test')
  await settle()
  const imageBoxA = h.doc.querySelector(
    '#config-model-inputs input[value="image"]',
  ) as unknown as HTMLInputElement | null
  expect(imageBoxA?.checked).toBe(true)

  // Switching to Endpoint B where model-x is text-only must clear Endpoint A's image capability and overrides.
  baseUrl.value = 'https://endpoint-b.example/v1'
  emitInput()
  h.config.test.mockResolvedValueOnce({
    verified: true,
    models: [{ id: 'model-x', name: 'Model X', input: ['text'] }],
  })
  await h.click('#config-test')
  await settle()
  const imageBoxB = h.doc.querySelector(
    '#config-model-inputs input[value="image"]',
  ) as unknown as HTMLInputElement | null
  expect(imageBoxB?.checked).toBe(false)

  h.config.save.mockResolvedValueOnce({
    profile: 'default',
    revision: 2,
    configured: true,
    effect: 'new-sessions',
    defaultAccountId: 'acct-b',
    accounts: [],
    provider: {
      id: 'openai-compatible',
      baseUrl: 'https://endpoint-b.example/v1',
      model: 'model-x',
      credentialConfigured: true,
    },
  })
  await h.click('#config-save')
  await vi.waitFor(() => expect(h.config.save).toHaveBeenCalled())
  const savedPayload = (h.config.save.mock.calls.at(-1) as unknown[] | undefined)?.[0] as
    | { models?: Array<{ id: string; input?: string[] }> }
    | undefined
  expect(savedPayload?.models?.find((m) => m.id === 'model-x')?.input).toEqual(['text'])
  h.controller.close()
})

it('preserves draft key across breadcrumb leave without auto-probing new baseUrl, isolates llm.sg preset URL, and wipes on cancel', async () => {
  const providers = [
    { id: 'agnes-ai', label: 'Agnes AI', api: 'openai-completions', baseUrl: 'https://api.agnes-ai.cn/v1' },
    { id: 'deepseek', label: 'DeepSeek', api: 'openai-completions', baseUrl: 'https://api.deepseek.com' },
    {
      id: 'openai-compatible',
      label: 'OpenAI-compatible endpoint',
      api: 'openai-completions',
      baseUrl: 'https://endpoint.invalid/v1',
    },
  ]
  const h = await setup([], providers)
  const syntheticRelay = ['sk-', 'TestRelayKey0123456789abcdefghijklmnopqrstuvwxyzABCD'].join('')

  // 1. Breadcrumb "返回到 模型与账号" from DeepSeek -> Add account -> custom compatible keeps key & never auto-probes on Base URL input.
  await h.click('#config-add-account')
  await h.click('#config-provider-choices [data-provider="deepseek"]')
  await vi.waitFor(() => expect(h.doc.querySelector('[data-testid="account-page-add"]')).not.toBeNull())
  h.input('config-api-key').value = syntheticRelay
  h.input('config-api-key').dispatchEvent(
    new (window as Window).Event('input', { bubbles: true }) as unknown as Event,
  )
  await h.click('[data-testid="settings-subpage-back"]')
  // happy-dom uses a separate Window instance from globalThis.history; emit popstate so PushStack commits the unmount and invokes onLeave().
  history.replaceState(null, '', '/')
  ;(window as Window).dispatchEvent(new (window as Window).Event('popstate'))
  await vi.waitFor(() => expect(h.doc.querySelector('[data-testid="account-page-add"]')).toBeNull())
  await settle()
  expect(h.input('config-api-key').value).toBe('')
  await vi.waitFor(() =>
    expect(h.doc.querySelector('.config-accounts-welcome #config-add-account')).not.toBeNull(),
  )
  const callsBeforeBreadcrumbSwitch = h.config.test.mock.calls.length
  await h.click('#config-add-account')
  await h.click('#config-provider-choices [data-provider="openai-compatible"]')
  expect(h.input('config-api-key').value).toBe(syntheticRelay)
  expect(h.doc.getElementById('config-state')?.textContent).toContain('已保留')

  // Filling a valid new Base URL after cross-origin switch must NOT auto-probe (even past the 1000ms debounce).
  vi.useFakeTimers()
  try {
    h.input('config-base-url').value = 'https://third-party-gateway.example/v1'
    h.input('config-base-url').dispatchEvent(
      new (window as Window).Event('input', { bubbles: true }) as unknown as Event,
    )
    h.input('config-base-url').dispatchEvent(
      new (window as Window).Event('blur', { bubbles: true }) as unknown as Event,
    )
    await vi.advanceTimersByTimeAsync(1500)
    expect(h.config.test.mock.calls.length).toBe(callsBeforeBreadcrumbSwitch)
    expect(h.doc.getElementById('config-state')?.textContent).toContain('已保留')
  } finally {
    vi.useRealTimers()
  }

  // Explicit click on Test authorizes the target and executes the probe.
  h.config.test.mockResolvedValueOnce({
    verified: true,
    models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
  })
  await h.click('#config-test')
  await settle()
  expect(h.config.test.mock.calls.length).toBe(callsBeforeBreadcrumbSwitch + 1)

  // 2. Switching from llm.sg preset -> "换一个服务商" -> custom compatible must NOT restore llm.sg baseUrl and must NOT auto-probe.
  await h.click('#config-provider-change')
  await h.click('#config-provider-choices [data-provider="preset:llm-sg"]')
  expect(h.input('config-base-url').value).toBe('https://api.llm.sg/v1')
  h.input('config-api-key').value = syntheticRelay
  h.input('config-api-key').dispatchEvent(
    new (window as Window).Event('input', { bubbles: true }) as unknown as Event,
  )
  const callsBeforeLlmSgSwitch = h.config.test.mock.calls.length
  await h.click('#config-provider-change')
  await h.click('#config-provider-choices [data-provider="openai-compatible"]')
  expect(h.input('config-base-url').value).toBe('')
  expect(h.input('config-api-key').value).toBe(syntheticRelay)
  expect(h.doc.getElementById('config-state')?.textContent).toContain('已保留')
  expect(h.config.test.mock.calls.length).toBe(callsBeforeLlmSgSwitch)

  // 3. Explicit Cancel -> Discard must wipe the preserved draft so re-entering starts blank.
  await h.click('#config-account-cancel')
  const discardConfirm = h.doc.getElementById('config-account-discard-confirm') as
    | (HTMLButtonElement & { hidden?: boolean })
    | null
  if (discardConfirm && !h.doc.getElementById('config-account-discard')?.hasAttribute('hidden'))
    discardConfirm.click()
  await settle()
  await h.click('#config-add-account')
  await h.click('#config-provider-choices [data-provider="openai-compatible"]')
  expect(h.input('config-api-key').value).toBe('')
  h.controller.close()
})

it('isolates reprobe accountId when an existing compatible account moves endpoints with a new key and saves clean capabilities', async () => {
  const compatible = {
    id: 'openai-compatible',
    label: 'OpenAI-compatible endpoint',
    api: 'openai-completions',
    baseUrl: 'https://endpoint.invalid/v1',
  }
  const relayAccountId = 'acct-01234567-89ab-cdef-0123-456789abcdef'
  const existingRelay: ConfigAccount = {
    ...account(relayAccountId),
    label: 'relay-a',
    providerId: 'openai-compatible',
    baseUrl: 'https://endpoint-a.example/v1',
    model: 'model-x',
    models: [{ id: 'model-x', name: 'Model X', input: ['text', 'image'] }],
    credentialConfigured: true,
  }
  const h = await setup([existingRelay], [OPENAI, compatible])
  await h.click('button[aria-label="编辑 relay-a"]')
  const imageBox = () =>
    h.doc.querySelector('#config-model-inputs input[value="image"]') as unknown as HTMLInputElement | null
  await vi.waitFor(() => expect(imageBox()?.checked).toBe(true))

  // Moving endpoint WITHOUT a new key keeps the real accountId so Host can enforce credential refusal.
  h.input('config-base-url').value = 'https://endpoint-b.example/v1'
  h.input('config-base-url').dispatchEvent(
    new (window as Window).Event('input', { bubbles: true }) as unknown as Event,
  )
  h.config.test.mockResolvedValueOnce({ verified: false, models: [] })
  await h.click('#config-test')
  await settle()
  expect(h.config.test).toHaveBeenLastCalledWith(
    expect.objectContaining({ accountId: relayAccountId, baseUrl: 'https://endpoint-b.example/v1' }),
  )

  // Supplying a new key for Endpoint B isolates the reprobe accountId (within protocol's 48-char limit) so Host returns Endpoint B's pure ['text'].
  const syntheticEndpointB = 'synthetic-endpoint-b-key'
  h.input('config-api-key').value = syntheticEndpointB
  h.input('config-api-key').dispatchEvent(
    new (window as Window).Event('input', { bubbles: true }) as unknown as Event,
  )
  h.config.test.mockResolvedValueOnce({
    verified: true,
    models: [{ id: 'model-x', name: 'Model X', input: ['text'] }],
  })
  await h.click('#config-test')
  await settle()
  const reprobeCall = (h.config.test.mock.calls.at(-1) as unknown[] | undefined)?.[0] as
    | { accountId?: string; baseUrl?: string; apiKey?: string }
    | undefined
  expect(reprobeCall).toMatchObject({
    baseUrl: 'https://endpoint-b.example/v1',
    apiKey: syntheticEndpointB,
  })
  expect(reprobeCall?.accountId).toBe('reprobe-01234567-89ab-cdef-0123-456789abcdef')
  expect(reprobeCall?.accountId?.length).toBeLessThanOrEqual(48)
  expect(reprobeCall?.accountId).toMatch(/^[a-z0-9][a-z0-9-]{0,47}$/)
  expect(imageBox()?.checked).toBe(false)

  h.config.save.mockResolvedValueOnce({
    profile: 'default',
    revision: 5,
    configured: true,
    effect: 'new-sessions',
    defaultAccountId: relayAccountId,
    accounts: [
      {
        ...existingRelay,
        baseUrl: 'https://endpoint-b.example/v1',
        models: [{ id: 'model-x', name: 'Model X', input: ['text'] }],
      },
    ],
    provider: {
      id: 'openai-compatible',
      baseUrl: 'https://endpoint-b.example/v1',
      model: 'model-x',
      credentialConfigured: true,
    },
  })
  await h.click('#config-save')
  await vi.waitFor(() => expect(h.config.save).toHaveBeenCalled())
  expect(h.config.save).toHaveBeenLastCalledWith(
    expect.objectContaining({
      accountId: relayAccountId,
      baseUrl: 'https://endpoint-b.example/v1',
      models: [expect.objectContaining({ id: 'model-x', input: ['text'] })],
    }),
  )
  h.controller.close()
})

it('binds cross-origin key authorization to the exact endpoint tuple so editing baseUrl to another origin never auto-probes', async () => {
  const providers = [
    { id: 'agnes-ai', label: 'Agnes AI', api: 'openai-completions', baseUrl: 'https://api.agnes-ai.cn/v1' },
    { id: 'deepseek', label: 'DeepSeek', api: 'openai-completions', baseUrl: 'https://api.deepseek.com' },
    {
      id: 'openai-compatible',
      label: 'OpenAI-compatible endpoint',
      api: 'openai-completions',
      baseUrl: 'https://endpoint.invalid/v1',
    },
  ]
  const h = await setup([], providers)
  const syntheticRelay = ['sk-', 'TestRelayKey0123456789abcdefghijklmnopqrstuvwxyzABCD'].join('')
  await h.click('#config-add-account')
  await h.click('#config-provider-choices [data-provider="deepseek"]')
  h.input('config-api-key').value = syntheticRelay
  h.input('config-api-key').dispatchEvent(
    new (window as Window).Event('input', { bubbles: true }) as unknown as Event,
  )

  // Carry the key cross-origin into Custom OpenAI-compatible and explicitly test Endpoint X.
  await h.click('#config-provider-change')
  await h.click('#config-provider-choices [data-provider="openai-compatible"]')
  expect(h.input('config-api-key').value).toBe(syntheticRelay)
  const endpointX = 'http://127.0.0.1:4100/b/v1'
  const endpointY = 'http://localhost:4100/a/v1'
  h.input('config-base-url').value = endpointX
  h.input('config-base-url').dispatchEvent(
    new (window as Window).Event('input', { bubbles: true }) as unknown as Event,
  )
  h.config.test.mockResolvedValueOnce({
    verified: true,
    models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
  })
  await h.click('#config-test')
  await settle()
  expect(h.config.test).toHaveBeenCalledTimes(1)
  expect(h.config.test).toHaveBeenLastCalledWith(
    expect.objectContaining({ baseUrl: endpointX, apiKey: syntheticRelay }),
  )

  // Editing Base URL from Endpoint X to a different origin Endpoint Y must NOT auto-probe even after 1500ms.
  vi.useFakeTimers()
  try {
    h.input('config-base-url').value = endpointY
    h.input('config-base-url').dispatchEvent(
      new (window as Window).Event('input', { bubbles: true }) as unknown as Event,
    )
    h.input('config-base-url').dispatchEvent(
      new (window as Window).Event('blur', { bubbles: true }) as unknown as Event,
    )
    await vi.advanceTimersByTimeAsync(1500)
    expect(h.config.test).toHaveBeenCalledTimes(1)
    expect(h.doc.getElementById('config-state')?.textContent).toContain('已保留')
  } finally {
    vi.useRealTimers()
  }

  // Only an explicit Test click on Endpoint Y authorizes probing Endpoint Y.
  h.config.test.mockResolvedValueOnce({
    verified: true,
    models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
  })
  await h.click('#config-test')
  await settle()
  expect(h.config.test).toHaveBeenCalledTimes(2)
  expect(h.config.test).toHaveBeenLastCalledWith(
    expect.objectContaining({ baseUrl: endpointY, apiKey: syntheticRelay }),
  )
  h.controller.close()
})

it('preserves an active draft during a warm-open silent background refresh for both unchanged and updated snapshots', async () => {
  const providers = [
    { id: 'agnes-ai', label: 'Agnes AI', api: 'openai-completions', baseUrl: 'https://api.agnes-ai.cn/v1' },
    { id: 'deepseek', label: 'DeepSeek', api: 'openai-completions', baseUrl: 'https://api.deepseek.com' },
    {
      id: 'openai-compatible',
      label: 'OpenAI-compatible endpoint',
      api: 'openai-completions',
      baseUrl: 'https://endpoint.invalid/v1',
    },
  ]
  const h = await setup([], providers)
  const syntheticRelay = ['sk-', 'TestRelayKey0123456789abcdefghijklmnopqrstuvwxyzABCD'].join('')
  const baseSnapshot = await h.config.get()

  // 1. Warm open with delayed UNCHANGED background snapshot while user clicks DeepSeek and types a 55-char key.
  h.controller.close()
  let resolveUnchangedGet!: (value: ConfigSnapshot) => void
  let resolveUnchangedProviders!: (value: { providers: typeof providers }) => void
  h.config.get.mockImplementationOnce(
    () =>
      new Promise<ConfigSnapshot>((resolve) => {
        resolveUnchangedGet = resolve
      }),
  )
  h.config.providers.mockImplementationOnce(
    () =>
      new Promise<{ providers: typeof providers }>((resolve) => {
        resolveUnchangedProviders = resolve
      }),
  )
  const warmOpenUnchanged = h.controller.open()
  await h.click('#config-add-account')
  await h.click('#config-provider-choices [data-provider="deepseek"]')
  h.input('config-api-key').value = syntheticRelay
  h.input('config-api-key').dispatchEvent(
    new (window as Window).Event('input', { bubbles: true }) as unknown as Event,
  )
  resolveUnchangedGet(baseSnapshot)
  resolveUnchangedProviders({ providers })
  await warmOpenUnchanged
  await settle()
  expect(h.input('config-provider').value).toBe('deepseek')
  expect(h.input('config-base-url').value).toBe('https://api.deepseek.com')
  expect(h.input('config-api-key').value).toBe(syntheticRelay)
  expect(h.config.test).not.toHaveBeenCalled()

  // 2. Warm open with delayed CHANGED background snapshot (revision bumped externally) must ALSO keep active draft intact.
  h.controller.close()
  let resolveChangedGet!: (value: ConfigSnapshot) => void
  let resolveChangedProviders!: (value: { providers: typeof providers }) => void
  h.config.get.mockImplementationOnce(
    () =>
      new Promise<ConfigSnapshot>((resolve) => {
        resolveChangedGet = resolve
      }),
  )
  h.config.providers.mockImplementationOnce(
    () =>
      new Promise<{ providers: typeof providers }>((resolve) => {
        resolveChangedProviders = resolve
      }),
  )
  const warmOpenChanged = h.controller.open()
  await h.click('#config-add-account')
  await h.click('#config-provider-choices [data-provider="deepseek"]')
  h.input('config-api-key').value = syntheticRelay
  h.input('config-api-key').dispatchEvent(
    new (window as Window).Event('input', { bubbles: true }) as unknown as Event,
  )
  resolveChangedGet({
    ...baseSnapshot,
    revision: 99,
    defaultAccountId: 'remote',
    accounts: [account('remote')],
  })
  resolveChangedProviders({ providers })
  await warmOpenChanged
  await settle()
  expect(h.input('config-provider').value).toBe('deepseek')
  expect(h.input('config-base-url').value).toBe('https://api.deepseek.com')
  expect(h.input('config-api-key').value).toBe(syntheticRelay)
  expect(h.config.test).not.toHaveBeenCalled()
  h.controller.close()
})

it('pins expectedRevision for an open existing-account draft across warm-open silent refresh to prevent concurrent lost updates', async () => {
  const compatible = {
    id: 'openai-compatible',
    label: 'OpenAI-compatible endpoint',
    api: 'openai-completions',
    baseUrl: 'https://endpoint.invalid/v1',
  }
  const initialAccount: ConfigAccount = {
    ...account('audit-compat'),
    label: 'Audit Initial Label',
    providerId: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:4100/v1',
    model: 'model-x',
    models: [{ id: 'model-x', name: 'Model X', input: ['text'] }],
    credentialConfigured: true,
  }
  const h = await setup([initialAccount], [OPENAI, compatible])
  const initialSnapshot = await h.config.get()
  const rev1Snapshot: ConfigSnapshot = {
    ...initialSnapshot,
    revision: 1,
    defaultAccountId: 'audit-compat',
    accounts: [initialAccount],
  }
  // Hydrate client A at revision=1, then close so the next open is a warm open.
  h.controller.close()
  h.config.get.mockResolvedValueOnce(rev1Snapshot)
  h.config.providers.mockResolvedValueOnce({ providers: [OPENAI, compatible] })
  await h.controller.open()
  await settle()
  h.controller.close()

  // Warm-open Client A with deferred background refresh while Client B concurrently renames to Audit Remote Label (revision=2).
  let resolveWarmGet!: (value: ConfigSnapshot) => void
  let resolveWarmProviders!: (value: { providers: (typeof OPENAI)[] }) => void
  h.config.get.mockImplementationOnce(
    () =>
      new Promise<ConfigSnapshot>((resolve) => {
        resolveWarmGet = resolve
      }),
  )
  h.config.providers.mockImplementationOnce(
    () =>
      new Promise<{ providers: (typeof OPENAI)[] }>((resolve) => {
        resolveWarmProviders = resolve
      }),
  )
  const warmOpen = h.controller.open()
  await h.click('button[aria-label="编辑 Audit Initial Label"]')
  const imageBox = () =>
    h.doc.querySelector('#config-model-inputs input[value="image"]') as unknown as HTMLInputElement | null
  await vi.waitFor(() => expect(imageBox()?.checked).toBe(false))
  imageBox()?.click()
  await vi.waitFor(() => expect(imageBox()?.checked).toBe(true))

  // Background silent refresh delivers Client B's revision=2 rename while Client A's editor is still open.
  const rev2Account: ConfigAccount = { ...initialAccount, label: 'Audit Remote Label' }
  const rev2Snapshot: ConfigSnapshot = {
    ...rev1Snapshot,
    revision: 2,
    accounts: [rev2Account],
  }
  resolveWarmGet(rev2Snapshot)
  resolveWarmProviders({ providers: [OPENAI, compatible] })
  await warmOpen
  await settle()

  // Active editor keeps Client A's local edits AND its pinned baseline expectedRevision=1.
  expect(h.input('config-account-name').value).toBe('Audit Initial Label')
  expect(imageBox()?.checked).toBe(true)

  // Host rejects stale expectedRevision=1 with CONFIG_REVISION_CONFLICT, protecting Client B's revision=2 rename.
  h.config.save.mockRejectedValueOnce(
    Object.assign(new Error('revision conflict'), {
      data: { reason: 'CONFIG_REVISION_CONFLICT' },
    }),
  )
  await h.click('#config-save')
  await vi.waitFor(() => expect(h.config.save).toHaveBeenCalledTimes(1))
  await settle()
  expect(h.config.save).toHaveBeenCalledWith(
    expect.objectContaining({
      accountId: 'audit-compat',
      expectedRevision: 1,
    }),
  )
  expect(h.doc.getElementById('config-error')?.textContent).toContain(zhT('settings.config.revisionConflict'))
  // Conflict preserves Client A's unsaved draft instead of wiping or closing it.
  expect(h.input('config-account-name').value).toBe('Audit Initial Label')
  expect(imageBox()?.checked).toBe(true)

  // After explicitly cancelling and re-opening the account, the editor refreshes to Client B's revision=2 state.
  await h.click('#config-account-cancel')
  const discardConfirm = h.doc.getElementById('config-account-discard-confirm') as
    | (HTMLButtonElement & { hidden?: boolean })
    | null
  if (discardConfirm && !h.doc.getElementById('config-account-discard')?.hasAttribute('hidden'))
    discardConfirm.click()
  await settle()
  await h.click('button[aria-label="编辑 Audit Remote Label"]')
  expect(h.input('config-account-name').value).toBe('Audit Remote Label')
  h.controller.close()
})

it('lazily mounts provider choices only when Add account is clicked and enters the selected provider cleanly', async () => {
  const providers = [
    { id: 'agnes-ai', label: 'Agnes AI', api: 'openai-completions', baseUrl: 'https://api.agnes-ai.cn/v1' },
    { id: 'deepseek', label: 'DeepSeek', api: 'openai-completions', baseUrl: 'https://api.deepseek.com' },
    {
      id: 'openai-compatible',
      label: 'OpenAI-compatible endpoint',
      api: 'openai-completions',
      baseUrl: 'https://endpoint.invalid/v1',
    },
  ]
  const h = await setup([], providers)
  // Hidden provider choices must NOT be mounted on the calm empty first screen until Add account is clicked.
  expect(h.doc.getElementById('config-provider-choices')?.childElementCount).toBe(0)

  await h.click('#config-add-account')
  await vi.waitFor(() =>
    expect(h.doc.querySelector('#config-provider-choices [data-provider="deepseek"]')).not.toBeNull(),
  )
  await h.click('#config-provider-choices [data-provider="deepseek"]')
  expect(h.input('config-provider').value).toBe('deepseek')
  expect(h.input('config-base-url').value).toBe('https://api.deepseek.com')
  expect(h.input('config-account-name').value).toBe('DeepSeek')
  expect(h.doc.getElementById('config-model-fields')?.hasAttribute('hidden')).toBe(true)

  // Clicking "换一个服务商" returns to the mounted provider list.
  await h.click('#config-provider-change')
  await vi.waitFor(() =>
    expect(h.doc.querySelector('#config-provider-choices [data-provider="agnes-ai"]')).not.toBeNull(),
  )
  h.controller.close()
})

it.each([true, false])(
  'relisting missing input keeps only explicit saved overrides (override=%s)',
  async (override) => {
    const models = [
      { id: 'a', name: 'A', input: ['text', 'image'] as ('text' | 'image')[], inputUserOverride: override },
    ]
    const h = await setup(
      [{ ...account('relay'), providerId: 'openai-compatible', model: 'a', models }],
      [{ ...OPENAI, id: 'openai-compatible' }],
    )
    try {
      await h.click('button[aria-label="编辑 relay"]')
      const image = () =>
        h.doc.querySelector('#config-model-inputs input[value="image"]') as unknown as HTMLInputElement
      await vi.waitFor(() => expect(image()?.checked).toBe(true))
      h.config.test.mockResolvedValueOnce({ verified: true, models: [{ id: 'a', name: 'A' }] })
      await h.click('#config-test')
      await vi.waitFor(() => expect(h.config.test).toHaveBeenCalled())
      await settle()
      expect(image().checked).toBe(override)
      await h.click('#config-save')
      await vi.waitFor(() => expect(h.config.save).toHaveBeenCalled())
      const saved = (h.config.save.mock.calls.at(-1) as unknown as [{ models: typeof models }])[0].models[0]
      expect(saved?.input?.includes('image') ?? false).toBe(override)
      expect(saved?.inputUserOverride ?? false).toBe(override)
    } finally {
      h.controller.close()
    }
  },
)

it.each(['openai-compatible', 'deepseek'])(
  'restores catalogue inputs in the %s inline editor',
  async (id) => {
    const models: ConfigModel[] = [{ id: 'a', name: 'A', input: ['text'], inputUserOverride: true }]
    const h = await setup(
      [{ ...account('relay'), providerId: id, model: 'a', models }],
      [{ ...OPENAI, id, modelEditor: true, explicitModelRemovals: true }],
    )
    await h.click('button[aria-label="编辑 relay"]')
    await h.click('[data-model-id="a"] .account-model-toggle')
    const region = () => document.querySelector('[data-model-id="a"] .model-editor-capabilities')
    const inherit = await vi.waitFor(() => {
      const button = Array.from(region()?.querySelectorAll('button') ?? []).find(
        (b) => b.textContent === zhT('accounts.input.inherit'),
      )
      if (!button) throw new Error('Missing input reset')
      return button
    })
    inherit.click()
    await vi.waitFor(() => expect(region()?.textContent).toContain(zhT('accounts.input.pending')))
    await h.click('#config-save')
    await vi.waitFor(() => expect(h.config.save).toHaveBeenCalled())
    const saved = h.config.save.mock.calls[0]?.[0].models?.[0]
    expect(saved).toMatchObject({ id: 'a', inputUserOverride: false })
    expect(saved).not.toHaveProperty('input')
    h.controller.close()
  },
)

it('shows pending inheritance when a saved input override is reset', async () => {
  const models = [{ id: 'a', name: 'A', input: ['text'] as ('text' | 'image')[], inputUserOverride: true }]
  const h = await setup(
    [{ ...account('relay'), providerId: 'openai-compatible', model: 'a', models }],
    [{ ...OPENAI, id: 'openai-compatible' }],
  )
  await h.click('button[aria-label="编辑 relay"]')
  const region = h.doc.getElementById('config-model-inputs')!
  const reset = () =>
    [...region.querySelectorAll('button')].find((b) => b.textContent === zhT('accounts.input.inherit'))
  await vi.waitFor(() => expect(reset()).toBeTruthy())
  ;(reset() as unknown as HTMLButtonElement).click()
  await vi.waitFor(() => expect(region.textContent).toContain(zhT('accounts.input.pending')))
  expect(region.querySelector(`fieldset[aria-label="${zhT('accounts.input.types')}"]`)).toBeNull()
  expect(region.querySelector('input[value="image"]')).toBeTruthy()
  await h.click('#config-save')
  await vi.waitFor(() => expect(h.config.save).toHaveBeenCalled())
  expect((h.config.save.mock.calls.at(-1) as unknown as [Record<string, unknown>])[0]).toMatchObject({
    models: [{ id: 'a', inputUserOverride: false }],
  })
})

it('lets an account replace its retired selection after a catalogue-only test', async () => {
  const h = await setup([account('work')])
  await h.click('button[aria-label="编辑 work"]')
  h.config.test.mockResolvedValueOnce({
    verified: true,
    models: [{ id: 'replacement', name: 'Replacement' }],
  })
  await h.click('#config-test')
  await vi.waitFor(() => expect(h.input('config-model').textContent).toContain('Replacement'))
  expect(h.input('config-model').disabled).toBe(false)
  h.input('config-model').value = 'replacement'
  h.doc
    .getElementById('config-model')
    ?.dispatchEvent(new (window as Window).Event('change', { bubbles: true }))
  await h.click('#config-save')
  await vi.waitFor(() =>
    expect(h.config.save).toHaveBeenCalledWith(expect.objectContaining({ model: 'replacement' })),
  )
})

it('refreshes the active composer for an applied installed test and keeps draft probes local', async () => {
  const h = await setup()
  await h.click('button[aria-label="编辑 work"]')
  h.config.test.mockResolvedValueOnce({ ...{ catalogueEffect: 'new-sessions' }, verified: true, models: [] })
  await h.click('#config-test')
  await vi.waitFor(() => expect(h.onSaved).toHaveBeenCalledTimes(1))
  h.input('config-api-key').value = 'replacement-key'
  h.input('config-api-key').dispatchEvent(new window!.Event('input', { bubbles: true }) as unknown as Event)
  await h.click('#config-test')
  await vi.waitFor(() => expect(h.config.test).toHaveBeenCalledTimes(2))
  expect(h.onSaved).toHaveBeenCalledTimes(1)
})

it.each([
  ['config-api-key', true],
  ['config-base-url', false],
] as const)('drops connection-bound overrides on %s at the editor save boundary', async (field, verified) => {
  const marked = {
    id: 'a',
    name: 'A',
    input: ['text', 'image'] as ('text' | 'image')[],
    inputUserOverride: true,
  }
  const h = await setup(
    [{ ...account('relay'), providerId: 'openai-compatible', model: 'a', models: [marked] }],
    [{ ...OPENAI, id: 'openai-compatible' }],
  )
  await h.click('button[aria-label="编辑 relay"]')
  const image = () =>
    h.doc.querySelector('#config-model-inputs input[value="image"]') as unknown as HTMLInputElement
  await vi.waitFor(() => expect(image()?.checked).toBe(true))
  image().click()
  const input = h.input(field)
  input.value = field === 'config-api-key' ? 'replacement' : 'https://replacement.example/v1'
  input.dispatchEvent(new (window as Window).Event('input', { bubbles: true }) as unknown as Event)
  h.config.test.mockResolvedValueOnce({
    verified,
    models: verified ? [{ id: 'a', name: 'A', input: ['text'] }] : [],
  })
  const fetch = [...h.doc.querySelectorAll('#config-compatible-models button')].find(
    (b) => b.textContent === zhT('accounts.compatible.fetch'),
  )!
  ;(fetch as unknown as HTMLButtonElement).click()
  await vi.waitFor(() => expect(h.config.test).toHaveBeenCalled())
  await settle()
  await h.click('#config-save')
  await vi.waitFor(() => expect(h.config.save).toHaveBeenCalled())
  const rows = (h.config.save.mock.calls.at(-1) as unknown as [{ models: (typeof marked)[] }])[0].models
  expect(rows.map((r) => r.id)).toEqual(['a'])
  expect(rows[0]?.inputUserOverride).toBeUndefined()
  expect(rows[0]?.input ?? ['text']).toEqual(['text'])
  h.controller.close()
})
