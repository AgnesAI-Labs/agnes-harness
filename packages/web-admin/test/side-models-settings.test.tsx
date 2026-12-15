/** @vitest-environment happy-dom */
import type { ConfigAccount, ConfigSnapshot } from '@agnes/protocol'
import { mountRegion, SettingsModelPane } from '@agnes/web-ui'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import {
  type SideModelsClient,
  type SideModelsCredentials,
  SideModelsPanel,
  sideModelsPanel,
} from '../src/settings/side-models.js'
;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const roots: Root[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount())
  document.body.replaceChildren()
  document.documentElement.lang = 'en'
  delete (navigator as { clipboard?: unknown }).clipboard
  history.replaceState(null, '', '/')
})

const JEV_MODEL = {
  id: 'typesafe/jev-1.13-20260917',
  name: 'Jev 1.13',
  contextWindow: 65536,
  maxTokens: 32768,
  cost: { input: 0.042, output: 0, cacheRead: 0, cacheWrite: 0 },
}

const sideAccount: ConfigAccount = {
  accountId: 'jev',
  label: 'Jev',
  providerId: 'typesafe-systemone',
  route: 'account-jev',
  baseUrl: 'https://openrouter.ai/api/v1',
  model: JEV_MODEL.id,
  models: [JEV_MODEL],
  enabled: true,
  credentialConfigured: true,
  authType: 'api-key',
}

const chatAccount: ConfigAccount = {
  accountId: 'work',
  label: 'Work',
  providerId: 'openai',
  route: 'account-work',
  baseUrl: 'https://api.openai.com/v1',
  model: 'gpt',
  models: [{ id: 'gpt', name: 'GPT' }],
  enabled: true,
  credentialConfigured: true,
  authType: 'api-key',
}

function snapshot(accounts: ConfigAccount[], revision = 1): ConfigSnapshot {
  return {
    profile: 'local-dev',
    revision,
    configured: true,
    provider: null,
    accounts,
    defaultAccountId: accounts.some((row) => row.providerId === 'openai') ? 'work' : null,
    effect: 'new-sessions',
  }
}

type FakeClient = SideModelsClient & {
  get: ReturnType<typeof vi.fn>
  save: ReturnType<typeof vi.fn>
  test: ReturnType<typeof vi.fn>
  account: ReturnType<typeof vi.fn>
}

function client(accounts: ConfigAccount[] = [chatAccount, sideAccount]): FakeClient {
  let revision = 1
  return {
    get: vi.fn(async () => snapshot(accounts, revision)),
    save: vi.fn(async () => snapshot(accounts, ++revision)),
    test: vi.fn(async () => ({ models: [], verified: true })),
    account: vi.fn(async () => snapshot(accounts, ++revision)),
  }
}

const credentials = (
  items = [{ id: 'secret://generic/11111111-1111-4111-8111-111111111111', label: 'OR key' }],
) =>
  ({
    list: vi.fn(async () => items),
    create: vi.fn(async (label: string) => ({
      id: 'secret://generic/22222222-2222-4222-8222-222222222222',
      label,
    })),
  }) satisfies SideModelsCredentials

async function mount(
  api: FakeClient,
  options: {
    accounts?: ConfigAccount[]
    canSave?: boolean
    onSaved?: ReturnType<typeof vi.fn<(snapshot: ConfigSnapshot) => Promise<void>>>
    credentials?: SideModelsCredentials
    kind?: 'decision' | 'voice'
  } = {},
) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  roots.push(root)
  const onSaved = options.onSaved ?? vi.fn<(snapshot: ConfigSnapshot) => Promise<void>>(async () => undefined)
  await act(async () =>
    root.render(
      createElement(SideModelsPanel, {
        ...(options.kind ? { kind: options.kind } : {}),
        client: api,
        configuration: snapshot(options.accounts ?? [chatAccount, sideAccount]),
        canSave: options.canSave ?? true,
        onSaved,
        credentials: options.credentials ?? credentials(),
      }),
    ),
  )
  return { host, onSaved }
}

const input = (host: HTMLElement, testid: string) =>
  host.querySelector<HTMLInputElement>(`[data-testid="${testid}"]`)
async function type(host: HTMLElement, testid: string, value: string) {
  await act(async () => {
    const field = input(host, testid)
    if (!field) throw new Error(`missing ${testid}`)
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    set?.call(field, value)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
async function choose(host: HTMLElement, testid: string, value: string) {
  await act(async () => {
    const field = host.querySelector<HTMLSelectElement>(`[data-testid="${testid}"]`)
    if (!field) throw new Error(`missing ${testid}`)
    field.value = value
    field.dispatchEvent(new Event('change', { bubbles: true }))
  })
}
async function click(host: HTMLElement, testid: string) {
  await act(async () => host.querySelector<HTMLButtonElement>(`[data-testid="${testid}"]`)?.click())
}
/** The row menu renders into the document body, outside the panel. */
async function openMenu(host: HTMLElement, accountId: string) {
  await click(host, `side-model-menu-${accountId}`)
}
async function menuItem(host: HTMLElement, accountId: string, testid: string) {
  await openMenu(host, accountId)
  const item = document.querySelector<HTMLElement>(`[data-testid="${testid}"]`)
  if (!item) throw new Error(`missing ${testid}`)
  await act(async () => item.click())
}

it('lists only payload-only accounts as account-style cards with a counted heading', async () => {
  const { host } = await mount(client())
  expect(host.querySelector('[data-testid="side-models-title"]')?.textContent).toBe('Decision models')
  expect(host.querySelector('[data-testid="side-models-count"]')?.textContent).toBe('· 1')
  expect(host.querySelector('[data-testid="side-models-note"]')?.textContent).toContain(
    'Dedicated model invoked independently by workflow decision nodes.',
  )
  const row = host.querySelector('[data-testid="side-model-jev"]')
  expect(row?.textContent).toContain('Jev')
  expect(row?.textContent).toContain('TypeSafe Decision')
  expect(row?.querySelector('[data-testid="side-model-route-jev"]')?.textContent).toBe('account-jev')
  // One model shows its version; the endpoint shows as its host.
  expect(row?.textContent).toContain('Jev 1.13')
  expect(row?.textContent).toContain('openrouter.ai')
  expect(row?.textContent).not.toContain('https://')
  // A configured, enabled entry carries no status tag.
  expect(row?.querySelector('.agnes-settings-tag')).toBeNull()
  // The chat account stays with the account list above; this group never renders it.
  expect(host.querySelector('[data-testid="side-model-work"]')).toBeNull()
  // The adapter is the payload-only registration, never a chat provider.
  await click(host, 'side-model-add')
  const adapter = host.querySelector<HTMLSelectElement>('[data-testid="side-adapter"]')
  expect(adapter?.value).toBe('agnes-sys1')
  expect(adapter?.textContent).toContain('TypeSafe Decision')
  // Voice models live on the voice page, not among the decision models.
  expect(adapter?.textContent).not.toContain('Voice')
})

it('opens the Agnes AI Sys1 preset and allows choosing Agnes AI International', async () => {
  document.documentElement.lang = 'zh-CN'
  const { host } = await mount(client())
  await click(host, 'side-model-add')
  expect(host.textContent).not.toContain('Defaults come from Jev 1.13')
  expect(input(host, 'side-adapter')?.value).toBe('agnes-sys1')
  const preset = host.querySelector<HTMLSelectElement>('[data-testid="side-preset"]')
  expect(preset?.value).toBe('sys1-cn')
  expect(Array.from(preset?.options ?? []).map((option) => option.textContent)).toEqual([
    'Agnes AI',
    'Agnes AI 国际版',
  ])
  expect(input(host, 'side-base-url')?.value).toBe('https://api.agnes-ai.cn/v1')
  expect(input(host, 'side-model-id-0')?.value).toBe('agnes-sys1-1.0')
  await choose(host, 'side-credential', 'secret://generic/11111111-1111-4111-8111-111111111111')
  await choose(host, 'side-preset', 'sys1-intl')
  expect(input(host, 'side-credential')?.value).toBe('')
  expect(input(host, 'side-base-url')?.value).toBe('https://apihub.agnes-ai.com/v1')
  expect(input(host, 'side-model-id-0')?.value).toBe('agnes-sys1-1.0')
})

it('tags a missing credential and a disabled entry, and summarizes several models by count', async () => {
  const evaluation: ConfigAccount = {
    ...sideAccount,
    accountId: 'jev-eval',
    label: 'Jev eval',
    route: 'account-jev-eval',
    baseUrl: 'http://localhost:8080/v1',
    models: [JEV_MODEL, { ...JEV_MODEL, id: 'typesafe/jev-1.14', name: 'Jev 1.14' }],
    enabled: false,
    credentialConfigured: false,
  }
  const accounts = [chatAccount, sideAccount, evaluation]
  const { host } = await mount(client(accounts), { accounts })
  expect(host.querySelector('[data-testid="side-models-count"]')?.textContent).toBe('· 2')
  const row = host.querySelector('[data-testid="side-model-jev-eval"]')
  expect(row?.getAttribute('data-enabled')).toBe('false')
  expect([...(row?.querySelectorAll('.agnes-settings-tag') ?? [])].map((tag) => tag.textContent)).toEqual([
    'Credential missing',
    'Disabled',
  ])
  expect(row?.textContent).toContain('2 models')
  expect(row?.textContent).toContain('localhost:8080')
  expect(host.querySelector('[data-testid="side-model-toggle-jev-eval"]')?.getAttribute('aria-label')).toBe(
    'Enable Jev eval',
  )
  expect(host.querySelector('[data-testid="side-model-toggle-jev"]')?.getAttribute('aria-label')).toBe(
    'Disable Jev',
  )
})

it('shows a calm single-row empty state with a compact header add action and no route hint', async () => {
  const { host } = await mount(client([chatAccount]), { accounts: [chatAccount] })
  const empty = host.querySelector('[data-testid="side-models-empty"]')
  expect(empty?.textContent).toContain('Not configured')
  expect(empty?.textContent).toContain('Everyday chats use your primary model above')
  expect(empty?.textContent).not.toContain('payload')
  expect(empty?.textContent).not.toContain('Jev loop')
  // The add action sits cleanly in the block header actions without a dashed full-width box.
  const add = host.querySelector<HTMLButtonElement>('[data-testid="side-model-add"]')
  expect(add?.classList.contains('side-models-add-btn')).toBe(true)
  expect(add?.classList.contains('config-account-add')).toBe(false)
  expect(add?.classList.contains('agh-btn--primary')).toBe(false)
  // Opening the inline editor scrolls it into view and moves focus inside; Cancel restores focus to the trigger.
  const scrollIntoView = vi.fn()
  const origScroll = HTMLElement.prototype.scrollIntoView
  HTMLElement.prototype.scrollIntoView = scrollIntoView
  try {
    add?.focus()
    await click(host, 'side-model-add')
    await vi.waitFor(() => {
      expect(scrollIntoView).toHaveBeenCalledWith(expect.objectContaining({ block: 'nearest' }))
      expect(host.querySelector('[data-testid="side-editor"]')?.contains(document.activeElement)).toBe(true)
    })
    await click(host, 'side-cancel')
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(host.querySelector('[data-testid="side-model-add"]')),
    )
  } finally {
    HTMLElement.prototype.scrollIntoView = origScroll
  }
  expect(add?.querySelector('svg')).not.toBeNull()
  // The empty state replaces the group note instead of repeating it.
  expect(host.querySelector('[data-testid="side-models-note"]')).toBeNull()
  expect(host.querySelector('[data-testid="side-models-count"]')).toBeNull()
  expect(host.querySelector('[data-testid="side-model-route-hint"]')).toBeNull()
  await click(host, 'side-model-add')
  expect(host.querySelector('[data-testid="side-editor"]')).not.toBeNull()
  expect(host.querySelector('[data-testid="side-models-empty"]')).toBeNull()
})

it('prefills the Jev template for a new entry and keeps every prefilled field a draft', async () => {
  const api = client([chatAccount])
  const { host } = await mount(api, { accounts: [chatAccount] })
  await click(host, 'side-model-add')
  await choose(host, 'side-adapter', 'typesafe-systemone')
  expect(input(host, 'side-base-url')?.value).toBe('https://openrouter.ai/api/v1')
  expect(input(host, 'side-model-id-0')?.value).toBe('typesafe/jev-1.13-20260917')
  expect(input(host, 'side-model-name-0')?.value).toBe('Jev 1.13 (2026-09-17)')
  expect(input(host, 'side-model-context-0')?.value).toBe('65536')
  expect(input(host, 'side-model-tokens-0')?.value).toBe('32768')
  // The label is prefilled too; the credential remains the user's to pick.
  expect(input(host, 'side-label')?.value).toBe('TypeSafe Decision')
  // Prefill is a draft: an edited id is what gets saved.
  await type(host, 'side-model-id-0', 'typesafe/jev-1.14-20261020')
  await choose(host, 'side-credential', 'secret://generic/11111111-1111-4111-8111-111111111111')
  await click(host, 'side-save')
  const sent = api.save.mock.calls[0]?.[0] as Record<string, unknown>
  expect(sent).toMatchObject({
    model: 'typesafe/jev-1.14-20261020',
    models: [
      {
        id: 'typesafe/jev-1.14-20261020',
        name: 'Jev 1.13 (2026-09-17)',
        contextWindow: 65536,
        maxTokens: 32768,
      },
    ],
  })
})

it('shows the saved route name with a copy button and the route hint', async () => {
  const written: string[] = []
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: async (text: string) => {
        written.push(text)
      },
    },
  })
  const { host } = await mount(client())
  const row = host.querySelector('[data-testid="side-model-jev"]')
  expect(row?.textContent).toContain('account-jev')
  expect(host.querySelector('[data-testid="side-model-route-hint"]')?.textContent).toBe(
    'Workflows and plugins find a decision model by its reference ID.',
  )
  await click(host, 'side-model-copy-jev')
  expect(written).toEqual(['account-jev'])
  expect(host.querySelector('[data-testid="side-model-copied-jev"]')?.textContent).toContain('Copied')
  // The row menu copies the same name.
  await menuItem(host, 'jev', 'side-model-menu-copy-jev')
  expect(written).toEqual(['account-jev', 'account-jev'])
})

it('offers edit, copy, test and remove in the row menu and tests the saved entry from there', async () => {
  const api = client()
  const { host } = await mount(api)
  await openMenu(host, 'jev')
  expect(
    [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].map((item) => item.textContent),
  ).toEqual(['Edit', 'Copy reference ID', 'Test connection', 'Remove…'])
  await menuItem(host, 'jev', 'side-model-menu-test-jev')
  expect(api.test).toHaveBeenCalledWith({
    providerId: 'typesafe-systemone',
    accountId: 'jev',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: JEV_MODEL.id,
  })
  expect(host.querySelector('[data-testid="side-model-test-status-jev"]')?.textContent).toBe(
    'Endpoint reachable',
  )
  await menuItem(host, 'jev', 'side-model-menu-edit-jev')
  expect(input(host, 'side-label')?.value).toBe('Jev')
  await click(host, 'side-model-row-add')
  await click(host, 'side-model-row-remove-0')
  expect(host.querySelector('[role="dialog"]')?.textContent).toContain(JEV_MODEL.id)
  expect(input(host, 'side-model-id-0')?.value).toBe(JEV_MODEL.id)
  const confirm = [...host.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(
    (button) => button.textContent === 'Remove',
  )
  expect(confirm).toBeDefined()
  await act(async () => confirm?.click())
  expect(input(host, 'side-model-id-0')?.value).toBe('')
  expect(api.save).not.toHaveBeenCalled()
})

it('shows the group copy in zh-CN when the document is zh-CN', async () => {
  document.documentElement.lang = 'zh-CN'
  const { host } = await mount(client())
  expect(host.querySelector('[data-testid="side-models-title"]')?.textContent).toBe('决策模型')
  expect(host.querySelector('[data-testid="side-models-note"]')?.textContent).toBe(
    '供工作流判断节点独立调用的专用模型。',
  )
  expect(host.querySelector('[data-testid="side-model-route-hint"]')?.textContent).toBe(
    '工作流和插件通过调用标识定位决策模型。',
  )
  await menuItem(host, 'jev', 'side-model-remove-jev')
  expect(host.querySelector('[data-testid="side-model-remove-strip-jev"]')?.textContent).toContain(
    '删除「Jev」？引用 account-jev 的扩展插件将无法继续调用它。凭据不会被删除。',
  )
  await click(host, 'side-model-remove-cancel-jev')
  await click(host, 'side-model-edit-jev')
  await type(host, 'side-base-url', 'https://replacement.example.invalid/v1')
  expect(host.textContent).toContain('端点已更改。请重新选择凭据，授权将其发送到此端点。')
  await type(host, 'side-base-url', 'http://vendor.example.invalid/v1')
  await click(host, 'side-save')
  expect(host.textContent).toContain('请输入绝对 HTTPS URL')
})

const SENSE = 'FunAudioLLM/SenseVoiceSmall'
const COSY = 'FunAudioLLM/CosyVoice2-0.5B'
const GENERIC = 'secret://generic/11111111-1111-4111-8111-111111111111'
const query = (host: HTMLElement, testid: string) => host.querySelector(`[data-testid="${testid}"]`)
const fixed = { contextWindow: 65536, maxTokens: 4096 }

const voiceAccount: ConfigAccount = {
  accountId: 'siliconflow',
  label: 'SiliconFlow',
  providerId: 'openai-audio',
  route: 'account-siliconflow',
  baseUrl: 'https://api.siliconflow.cn/v1',
  model: SENSE,
  models: [
    { id: SENSE, name: SENSE, ...fixed, audioRole: 'transcribe' },
    {
      id: COSY,
      name: COSY,
      ...fixed,
      audioRole: 'speech',
      cost: { input: 7.1, output: 0, cacheRead: 0, cacheWrite: 0 },
    },
  ],
  enabled: true,
  credentialConfigured: true,
  authType: 'api-key',
}

/** The voice page's panel: voice models only, the editor opening below the list. */
async function openVoiceEditor(api: FakeClient) {
  const mounted = await mount(api, { accounts: [chatAccount], kind: 'voice' })
  await click(mounted.host, 'voice-model-add')
  return mounted
}

it('names the voice presets in zh-CN', async () => {
  await act(async () => {
    document.documentElement.lang = 'zh-CN'
  })
  const { host } = await openVoiceEditor(client([chatAccount]))
  expect(input(host, 'side-label')?.value).toBe('硅基流动')
  await choose(host, 'side-preset', 'stepfun')
  expect(input(host, 'side-label')?.value).toBe('阶跃星辰')
  expect(host.textContent).toContain('识别模型')
  expect(host.textContent).toContain('朗读模型')
})

it('adds a Jev account through the editor with a picked or created credential', async () => {
  const api = client([chatAccount])
  const onSaved = vi.fn<(snapshot: ConfigSnapshot) => Promise<void>>(async () => undefined)
  const store = credentials()
  const { host } = await mount(api, { accounts: [chatAccount], onSaved, credentials: store })
  expect(host.querySelector('[data-testid="side-model-jev"]')).toBeNull()
  expect(store.list).not.toHaveBeenCalled()
  await click(host, 'side-model-add')
  expect(store.list).toHaveBeenCalledTimes(1)
  await choose(host, 'side-adapter', 'typesafe-systemone')
  expect(input(host, 'side-adapter')?.value).toBe('typesafe-systemone')
  expect(input(host, 'side-base-url')?.value).toBe('https://openrouter.ai/api/v1')
  await type(host, 'side-label', 'Jev')
  await type(host, 'side-model-id-0', JEV_MODEL.id)
  await type(host, 'side-model-name-0', 'Jev 1.13')
  await type(host, 'side-model-context-0', '65536')
  await type(host, 'side-model-tokens-0', '32768')
  // Pricing is a fold: open it before entering the four prices.
  await click(host, 'side-model-cost-toggle-0')
  await type(host, 'side-model-cost-input-0', '0.042')
  await type(host, 'side-model-cost-output-0', '0')
  await type(host, 'side-model-cost-cache-read-0', '0')
  await type(host, 'side-model-cost-cache-write-0', '0')
  await choose(host, 'side-credential', 'secret://generic/11111111-1111-4111-8111-111111111111')
  await click(host, 'side-save')
  expect(api.save).toHaveBeenCalledTimes(1)
  const sent = api.save.mock.calls[0]?.[0] as Record<string, unknown>
  expect(sent).toMatchObject({
    providerId: 'typesafe-systemone',
    label: 'Jev',
    baseUrl: 'https://openrouter.ai/api/v1',
    credentialRef: 'secret://generic/11111111-1111-4111-8111-111111111111',
    model: JEV_MODEL.id,
    models: [JEV_MODEL],
    expectedRevision: 1,
  })
  expect(String(sent.accountId)).toMatch(/^[a-z0-9][a-z0-9-]{0,47}$/)
  expect(sent.apiKey).toBeUndefined()
  expect(sent.makeDefault).toBeUndefined()
  expect(onSaved).toHaveBeenCalled()

  // A credential can be created in place; the new reference becomes the selection.
  await click(host, 'side-model-add')
  expect(host.querySelector('[data-testid="side-credential-new-label"]')).toBeNull()
  await click(host, 'side-credential-new')
  await type(host, 'side-credential-new-label', 'Direct key')
  await type(host, 'side-credential-new-value', 'jev-secret')
  await click(host, 'side-credential-create')
  expect(store.create).toHaveBeenCalledWith('Direct key', 'jev-secret')
  const select = host.querySelector<HTMLSelectElement>('[data-testid="side-credential"]')
  expect(select?.value).toBe('secret://generic/22222222-2222-4222-8222-222222222222')
})

it('refuses to save without a credential, with a malformed endpoint, or with a broken model row', async () => {
  const api = client([chatAccount])
  const { host } = await mount(api, { accounts: [chatAccount] })
  await click(host, 'side-model-add')
  await click(host, 'side-save')
  expect(api.save).not.toHaveBeenCalled()
  expect(host.querySelector('[data-testid="side-models-status"]')?.getAttribute('role')).toBe('alert')
  await type(host, 'side-label', 'Jev')
  await type(host, 'side-model-id-0', JEV_MODEL.id)
  await type(host, 'side-model-name-0', 'Jev 1.13')
  await type(host, 'side-model-context-0', '65536')
  await type(host, 'side-model-tokens-0', '32768')
  await choose(host, 'side-credential', 'secret://generic/11111111-1111-4111-8111-111111111111')
  await type(host, 'side-base-url', 'http://192.0.2.1/v1')
  await click(host, 'side-save')
  expect(api.save).not.toHaveBeenCalled()
  await type(host, 'side-base-url', 'https://openrouter.ai/api/v1')
  await type(host, 'side-model-tokens-0', 'not-a-number')
  await click(host, 'side-save')
  expect(api.save).not.toHaveBeenCalled()
})

it('requires a credential selection for an edited endpoint and locates server refusals', async () => {
  const api = client()
  const { host } = await mount(api)
  await click(host, 'side-model-edit-jev')
  expect(input(host, 'side-base-url')?.value).toBe('https://openrouter.ai/api/v1')
  expect(input(host, 'side-model-id-0')?.value).toBe(JEV_MODEL.id)
  await type(host, 'side-base-url', 'https://api.typesafe.ai/v1')
  expect(host.textContent).toContain(
    'Endpoint changed. Choose a credential again to authorize sending it to this endpoint.',
  )
  await click(host, 'side-save')
  expect(api.save).not.toHaveBeenCalled()
  expect(host.querySelector('[data-testid="side-credential"]')?.getAttribute('aria-invalid')).toBe('true')
  await choose(host, 'side-credential', 'secret://generic/11111111-1111-4111-8111-111111111111')
  api.save.mockRejectedValueOnce({ data: { reason: 'CONFIG_CREDENTIAL_REQUIRED', field: 'credentialRef' } })
  await click(host, 'side-save')
  expect(host.querySelector('[data-testid="side-credential"]')?.getAttribute('aria-invalid')).toBe('true')
  expect(host.textContent).toContain('Choose a credential again')
  await choose(host, 'side-credential', 'secret://generic/11111111-1111-4111-8111-111111111111')
  api.save.mockRejectedValueOnce({
    data: { reason: 'CONFIG_INVALID_INPUT', field: 'baseUrl', messageKey: 'appServer.errors.invalidParams' },
  })
  await click(host, 'side-save')
  expect(input(host, 'side-base-url')?.getAttribute('aria-invalid')).toBe('true')
  expect(host.textContent).toContain('Use an absolute HTTPS URL')
  await click(host, 'side-save')
  const sent = api.save.mock.calls[0]?.[0] as Record<string, unknown>
  expect(sent).toMatchObject({
    accountId: 'jev',
    baseUrl: 'https://api.typesafe.ai/v1',
    model: JEV_MODEL.id,
    expectedRevision: 1,
  })
  expect(sent.credentialRef).toBe('secret://generic/11111111-1111-4111-8111-111111111111')
})

it('probes on demand and still saves without probing, saying the test is optional', async () => {
  const api = client()
  const { host } = await mount(api)
  await click(host, 'side-model-edit-jev')
  expect(host.querySelector('[data-testid="side-test-note"]')?.textContent).toContain('optional')
  await click(host, 'side-test')
  expect(api.test).toHaveBeenCalledWith(
    expect.objectContaining({ providerId: 'typesafe-systemone', accountId: 'jev' }),
  )
  expect(host.querySelector('[data-testid="side-test-status"]')?.textContent).toContain('reachable')
  api.test.mockResolvedValueOnce({ models: [], verified: false })
  await click(host, 'side-test')
  expect(host.querySelector('[data-testid="side-test-status"]')?.textContent).toContain('not reachable')
  // A failed probe never blocks saving.
  await click(host, 'side-save')
  expect(api.save).toHaveBeenCalledTimes(1)
})

it('disables, enables and removes an account through the account action, confirming removal inline', async () => {
  const api = client()
  const { host } = await mount(api)
  await click(host, 'side-model-toggle-jev')
  expect(api.account).toHaveBeenCalledWith({ accountId: 'jev', action: 'disable', expectedRevision: 1 })
  // 删除… only arms the confirmation strip, which names the route and keeps the credential.
  await menuItem(host, 'jev', 'side-model-remove-jev')
  expect(api.account).toHaveBeenCalledTimes(1)
  const strip = host.querySelector('[data-testid="side-model-remove-strip-jev"]')
  expect(strip?.getAttribute('role')).toBe('alert')
  expect(strip?.textContent).toContain(
    'Remove “Jev”? Plugins that reference account-jev will no longer be able to call it. The credential is not deleted.',
  )
  await click(host, 'side-model-remove-cancel-jev')
  expect(host.querySelector('[data-testid="side-model-remove-strip-jev"]')).toBeNull()
  expect(api.account).toHaveBeenCalledTimes(1)
  await menuItem(host, 'jev', 'side-model-remove-jev')
  await click(host, 'side-model-remove-confirm-jev')
  expect(api.account).toHaveBeenCalledWith({ accountId: 'jev', action: 'remove', expectedRevision: 1 })
})

it('rereads the configuration after a revision conflict and says so', async () => {
  const api = client()
  api.save.mockRejectedValueOnce(Object.assign(new Error('conflict'), { code: 'CONFIG_REVISION_CONFLICT' }))
  const onSaved = vi.fn<(snapshot: ConfigSnapshot) => Promise<void>>(async () => undefined)
  const { host } = await mount(api, { onSaved })
  await click(host, 'side-model-edit-jev')
  await type(host, 'side-label', 'Jev renamed')
  await click(host, 'side-save')
  expect(api.get).toHaveBeenCalled()
  expect(onSaved).toHaveBeenCalled()
  expect(host.querySelector('[data-testid="side-models-status"]')?.textContent).toContain('changed')
})

it('keeps everything read-only when saving is not allowed', async () => {
  const { host } = await mount(client(), { canSave: false })
  expect(host.querySelector<HTMLButtonElement>('[data-testid="side-model-add"]')?.disabled).toBe(true)
  expect(host.querySelector<HTMLButtonElement>('[data-testid="side-model-edit-jev"]')?.disabled).toBe(true)
  expect(host.querySelector<HTMLButtonElement>('[data-testid="side-model-toggle-jev"]')?.disabled).toBe(true)
  // The route name stays copyable; editing and removing do not.
  await openMenu(host, 'jev')
  const disabled = (testid: string) =>
    document.querySelector(`[data-testid="${testid}"]`)?.getAttribute('aria-disabled')
  expect(disabled('side-model-menu-edit-jev')).toBe('true')
  expect(disabled('side-model-remove-jev')).toBe('true')
  expect(disabled('side-model-menu-copy-jev')).not.toBe('true')
})

it('derives the route from the label on save, disambiguates collisions, and shows the fixed route only when editing', async () => {
  const api = client()
  const { host } = await mount(api)
  const cred = 'secret://generic/11111111-1111-4111-8111-111111111111'

  // Editing an existing saved entry shows its fixed route reference.
  await click(host, 'side-model-edit-jev')
  expect(host.querySelector('[data-testid="side-route-preview"]')?.textContent).toContain('account-jev')
  await click(host, 'side-cancel')

  // Unsaved new drafts hide the internal route preview while deriving ids on save.
  const saveNew = async (label?: string, switchTypeSafe = false) => {
    await click(host, 'side-model-add')
    expect(host.querySelector('[data-testid="side-route-preview"]')).toBeNull()
    if (switchTypeSafe) await choose(host, 'side-adapter', 'typesafe-systemone')
    if (label !== undefined) await type(host, 'side-label', label)
    expect(host.querySelector('[data-testid="side-route-preview"]')).toBeNull()
    await choose(host, 'side-credential', cred)
    await click(host, 'side-save')
  }

  await saveNew(undefined, true)
  expect(api.save.mock.calls[0]?.[0]).toMatchObject({ accountId: 'typesafe-decision' })

  await saveNew('Jev', true)
  expect(api.save.mock.calls[1]?.[0]).toMatchObject({ accountId: 'jev-2' })

  await saveNew('纯中文', true)
  expect(api.save.mock.calls[2]?.[0]).toMatchObject({
    accountId: expect.stringMatching(/^side-[0-9a-f]{8}$/),
  })

  await saveNew('My Side Model', true)
  expect(api.save.mock.calls[3]?.[0]).toMatchObject({ accountId: 'my-side-model' })
})

it('keeps pricing collapsed by default and only saves it when expanded with values', async () => {
  const api = client([chatAccount])
  const { host } = await mount(api, { accounts: [chatAccount] })
  await click(host, 'side-model-add')
  expect(host.querySelector('[data-testid="side-model-cost-input-0"]')).toBeNull()
  await choose(host, 'side-credential', 'secret://generic/11111111-1111-4111-8111-111111111111')
  await click(host, 'side-save')
  const first = api.save.mock.calls[0]?.[0] as Record<string, unknown>
  expect((first.models as { cost?: unknown }[])[0]?.cost).toBeUndefined()

  await click(host, 'side-model-add')
  await click(host, 'side-model-cost-toggle-0')
  await type(host, 'side-model-cost-input-0', '0.042')
  await type(host, 'side-model-cost-output-0', '0')
  await type(host, 'side-model-cost-cache-read-0', '0')
  await type(host, 'side-model-cost-cache-write-0', '0')
  await choose(host, 'side-credential', 'secret://generic/11111111-1111-4111-8111-111111111111')
  await click(host, 'side-save')
  const second = api.save.mock.calls[1]?.[0] as Record<string, unknown>
  expect((second.models as { cost?: unknown }[])[0]?.cost).toEqual({
    input: 0.042,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
  })
})

it('expands the editor inline inside the model pane and closes it on cancel or save', async () => {
  // The real pane: adding or editing expands smoothly inline instead of pushing the whole settings page away.
  const paneHost = document.createElement('div')
  document.body.append(paneHost)
  let release = () => {}
  await act(async () => {
    release = mountRegion(
      paneHost,
      createElement(SettingsModelPane, { beforeAccounts: null, afterAccounts: null }),
    )
  })
  const sideHost = paneHost.querySelector<HTMLElement>('#config-side-models')
  if (!sideHost) throw new Error('missing side-model host')
  const api = client()
  const root = createRoot(sideHost)
  roots.push(root)
  const store = credentials()
  // As the settings controller does: a save renders the panel again, keyed by the new revision.
  const render = (configuration: ConfigSnapshot): void =>
    root.render(
      sideModelsPanel({
        client: api,
        configuration,
        canSave: true,
        onSaved: async (saved) => render(saved),
        credentials: store,
      }),
    )
  await act(async () => render(snapshot([chatAccount, sideAccount])))
  const page = (id: string) => document.querySelector<HTMLElement>(`[data-testid="settings-subpage-${id}"]`)
  const body = document.body

  await click(body, 'side-model-add')
  expect(page('add-side-model')).toBeNull()
  expect(sideHost.querySelector('[data-testid="side-editor"]')).not.toBeNull()
  expect(input(sideHost, 'side-label')?.value).toBe('Agnes Decision (Domestic)')
  await click(body, 'side-cancel')
  expect(sideHost.querySelector('[data-testid="side-editor"]')).toBeNull()

  await click(body, 'side-model-edit-jev')
  expect(page('side-model')).toBeNull()
  expect(input(sideHost, 'side-label')?.value).toBe('Jev')
  await type(body, 'side-label', 'Jev renamed')
  // Canceling drops the draft.
  await click(body, 'side-cancel')
  expect(sideHost.querySelector('[data-testid="side-editor"]')).toBeNull()
  await click(body, 'side-model-edit-jev')
  expect(input(sideHost, 'side-label')?.value).toBe('Jev')

  // Saving collapses the inline editor cleanly after committing.
  await click(body, 'side-save')
  expect(api.save).toHaveBeenCalledWith(expect.objectContaining({ accountId: 'jev', label: 'Jev' }))
  expect(sideHost.querySelector('[data-testid="side-editor"]')).toBeNull()
  await click(body, 'side-model-add')
  await choose(body, 'side-credential', 'secret://generic/11111111-1111-4111-8111-111111111111')
  await click(body, 'side-save')
  expect(api.save).toHaveBeenCalledTimes(2)
  expect(sideHost.querySelector('[data-testid="side-editor"]')).toBeNull()
  await act(async () => release())
})

it('opens the pricing fold for a saved model that has one', async () => {
  const { host } = await mount(client())
  await click(host, 'side-model-edit-jev')
  expect(input(host, 'side-model-cost-input-0')?.value).toBe('0.042')
})

it.each(['saved', 'failed'] as const)(
  'ignores a late side-model %s after closing and reopening the editor',
  async (outcome) => {
    const paneHost = document.body.appendChild(document.createElement('div'))
    let release = () => {}
    await act(async () => {
      release = mountRegion(
        paneHost,
        createElement(SettingsModelPane, { beforeAccounts: null, afterAccounts: null }),
      )
    })
    const sideHost = paneHost.querySelector<HTMLElement>('#config-side-models')!
    const api = client()
    let resolve!: (value: ConfigSnapshot) => void
    let reject!: (reason: unknown) => void
    api.save.mockImplementationOnce(
      () =>
        new Promise((ok, fail) => {
          resolve = ok
          reject = fail
        }),
    )
    const onSaved = vi.fn()
    const root = createRoot(sideHost)
    roots.push(root)
    try {
      await act(async () =>
        root.render(
          createElement(SideModelsPanel, {
            client: api,
            configuration: snapshot([sideAccount]),
            canSave: true,
            onSaved,
            credentials: credentials(),
          }),
        ),
      )
      await click(document.body, 'side-model-edit-jev')
      await click(document.body, 'side-save')
      expect(resolve).toBeTypeOf('function')
      await click(document.body, 'side-cancel')
      await click(document.body, 'side-model-edit-jev')
      await type(document.body, 'side-label', 'New draft')
      await act(async () =>
        outcome === 'saved' ? resolve(snapshot([sideAccount], 2)) : reject(new Error('old failure')),
      )
      expect(input(document.body, 'side-label')?.value).toBe('New draft')
      expect(document.body.querySelector('[data-testid="side-status"]')).toBeNull()
      expect(onSaved).not.toHaveBeenCalled()
    } finally {
      await act(async () => root.unmount())
      roots.splice(roots.indexOf(root), 1)
      await act(async () => release())
    }
  },
)

it('offers only voice on the voice page and fills two model fields for SiliconFlow', async () => {
  const { host } = await openVoiceEditor(client([chatAccount]))
  // One adapter needs no choice.
  expect(query(host, 'side-adapter')).toBeNull()
  expect(input(host, 'side-label')?.value).toBe('SiliconFlow')
  expect(input(host, 'side-base-url')?.value).toBe('https://api.siliconflow.cn/v1')
  expect(input(host, 'side-voice-model-transcribe')?.value).toBe(SENSE)
  expect(input(host, 'side-voice-model-speech')?.value).toBe(COSY)
  expect(query(host, 'side-model-id-0')).toBeNull()
  expect(query(host, 'side-model-context-0')).toBeNull()
  expect(query(host, 'side-model-tokens-0')).toBeNull()
  expect(query(host, 'side-model-row-add')).toBeNull()
  // Three presets for the voice adapter; none for Jev.
  expect(
    [...(host.querySelector<HTMLSelectElement>('[data-testid="side-preset"]')?.options ?? [])].map(
      (o) => o.value,
    ),
  ).toEqual(['siliconflow', 'openai', 'stepfun'])
})

it('offers Sys1 and Jev among the decision models, and switching fills the Jev template', async () => {
  const { host } = await mount(client([chatAccount]), { accounts: [chatAccount] })
  await click(host, 'side-model-add')
  const adapter = host.querySelector<HTMLSelectElement>('[data-testid="side-adapter"]')
  expect([...(adapter?.options ?? [])].map((option) => option.value)).toEqual([
    'agnes-sys1',
    'typesafe-systemone',
  ])
  expect(adapter?.disabled).toBe(false)
  await choose(host, 'side-adapter', 'typesafe-systemone')
  expect(query(host, 'side-preset')).toBeNull()
  expect(input(host, 'side-label')?.value).toBe('TypeSafe Decision')
  expect(input(host, 'side-model-id-0')?.value).toBe('typesafe/jev-1.13-20260917')
  expect(query(host, 'side-voice-model-transcribe')).toBeNull()
})

it('keeps decision and voice models on their own pages', async () => {
  const accounts = [chatAccount, sideAccount, voiceAccount]
  const decision = await mount(client(accounts), { accounts })
  expect(query(decision.host, 'side-model-jev')).not.toBeNull()
  expect(query(decision.host, 'side-model-siliconflow')).toBeNull()
  const voice = await mount(client(accounts), { accounts, kind: 'voice' })
  expect(query(voice.host, 'voice-models-title')?.textContent).toBe('Voice models')
  expect(query(voice.host, 'voice-models-count')?.textContent).toBe('· 1')
  expect(query(voice.host, 'side-model-siliconflow')).not.toBeNull()
  expect(query(voice.host, 'side-model-jev')).toBeNull()
  // The voice page picks its account by name, so it shows no route hint; both anchors stay distinct.
  expect(query(voice.host, 'side-model-route-hint')).toBeNull()
  expect(document.getElementById('voice-models')).toBe(query(voice.host, 'voice-models'))
  expect(document.getElementById('side-models')).toBe(query(decision.host, 'side-models'))
})

it('opens the voice editor below its list even where the model page lends its pages', async () => {
  // The model page's add-page row is in the document; the voice panel must not drive it.
  const drill = document.createElement('button')
  drill.dataset.settingsDrill = 'add-side-model'
  const clicked = vi.fn()
  drill.addEventListener('click', clicked)
  document.body.append(drill)
  const { host } = await openVoiceEditor(client([chatAccount]))
  expect(clicked).not.toHaveBeenCalled()
  expect(query(host, 'side-editor')).not.toBeNull()
})

it('says what a name is for on each page', async () => {
  const voice = await openVoiceEditor(client([chatAccount]))
  expect(voice.host.textContent).toContain('The name is what the Voice account choice below shows.')
  expect(voice.host.textContent).not.toContain('call this model by its reference ID')
  const decision = await mount(client([chatAccount]), { accounts: [chatAccount] })
  await click(decision.host, 'side-model-add')
  expect(decision.host.textContent).toContain(
    'Once saved, workflows and plugins call this model by its reference ID.',
  )
})

it('names the voice list in zh-CN', async () => {
  await act(async () => {
    document.documentElement.lang = 'zh-CN'
  })
  const { host } = await mount(client([chatAccount]), { accounts: [chatAccount], kind: 'voice' })
  expect(query(host, 'voice-models-empty')?.textContent).toContain('还没有语音模型')
  expect(query(host, 'voice-model-add')?.textContent).toBe('添加语音模型')
})

it('keeps the credential and clears messages when the preset changes', async () => {
  const { host } = await openVoiceEditor(client([chatAccount]))
  await choose(host, 'side-credential', GENERIC)
  await click(host, 'side-test')
  expect(query(host, 'side-test-status')?.textContent).toBe('Endpoint reachable')
  await choose(host, 'side-preset', 'openai')
  expect(query(host, 'side-test-status')).toBeNull()
  expect(host.querySelector<HTMLSelectElement>('[data-testid="side-credential"]')?.value).toBe(GENERIC)
})

it('refills endpoint, label and both models for the OpenAI preset', async () => {
  const { host } = await openVoiceEditor(client([chatAccount]))
  await choose(host, 'side-preset', 'openai')
  expect(input(host, 'side-label')?.value).toBe('OpenAI')
  expect(input(host, 'side-base-url')?.value).toBe('https://api.openai.com/v1')
  expect(input(host, 'side-voice-model-transcribe')?.value).toBe('gpt-4o-mini-transcribe')
  expect(input(host, 'side-voice-model-speech')?.value).toBe('gpt-4o-mini-tts')
})

it('refills endpoint, label and both models for the StepFun preset', async () => {
  const { host } = await openVoiceEditor(client([chatAccount]))
  await choose(host, 'side-preset', 'stepfun')
  expect(input(host, 'side-label')?.value).toBe('StepFun')
  expect(input(host, 'side-base-url')?.value).toBe('https://api.stepfun.com/v1')
  expect(input(host, 'side-voice-model-transcribe')?.value).toBe('stepaudio-3-asr-max')
  expect(input(host, 'side-voice-model-speech')?.value).toBe('stepaudio-3-tts')
})

it('saves a voice entry as two models with audioRole and avoids colliding with non-voice account IDs', async () => {
  const existingSiliconflow = { ...chatAccount, accountId: 'siliconflow' }
  const api = client([existingSiliconflow])
  const { host } = await mount(api, { accounts: [existingSiliconflow], kind: 'voice' })
  await click(host, 'voice-model-add')
  await choose(host, 'side-credential', GENERIC)
  await click(host, 'side-save')
  expect(api.save).toHaveBeenCalledTimes(1)
  const sent = api.save.mock.calls[0]?.[0] as Record<string, unknown>
  expect(sent).toMatchObject({ providerId: 'openai-audio', accountId: 'siliconflow-2', model: SENSE })
  expect(sent.models).toEqual([
    { id: SENSE, name: SENSE, ...fixed, audioRole: 'transcribe' },
    { id: COSY, name: COSY, ...fixed, audioRole: 'speech' },
  ])
})

it('saves a voice price as input-only cost', async () => {
  const api = client([chatAccount])
  const { host } = await openVoiceEditor(api)
  await choose(host, 'side-credential', GENERIC)
  await type(host, 'side-voice-price-speech', '7.1')
  await click(host, 'side-save')
  const sent = api.save.mock.calls[0]?.[0] as { models: unknown[] }
  const { models } = sent
  expect(models).toEqual([
    { id: SENSE, name: SENSE, ...fixed, audioRole: 'transcribe' },
    {
      id: COSY,
      name: COSY,
      ...fixed,
      audioRole: 'speech',
      cost: { input: 7.1, output: 0, cacheRead: 0, cacheWrite: 0 },
    },
  ])
})

it('saves a voice entry with only a speech model', async () => {
  const api = client([chatAccount])
  const { host } = await openVoiceEditor(api)
  await choose(host, 'side-credential', GENERIC)
  await type(host, 'side-voice-model-transcribe', '')
  await click(host, 'side-save')
  const sent = api.save.mock.calls[0]?.[0] as Record<string, unknown>
  expect(sent).toMatchObject({ model: COSY })
  expect(sent.models).toEqual([{ id: COSY, name: COSY, ...fixed, audioRole: 'speech' }])
})

it('refuses a voice entry with no model or the same model twice', async () => {
  const api = client([chatAccount])
  const { host } = await openVoiceEditor(api)
  await choose(host, 'side-credential', GENERIC)
  await type(host, 'side-voice-model-transcribe', '')
  await type(host, 'side-voice-model-speech', '')
  await click(host, 'side-save')
  expect(api.save).not.toHaveBeenCalled()
  expect(query(host, 'side-voice-error')?.textContent).toContain('Enter a transcription model')
  await type(host, 'side-voice-model-transcribe', 'same-model')
  await type(host, 'side-voice-model-speech', 'same-model')
  await click(host, 'side-save')
  expect(api.save).not.toHaveBeenCalled()
  expect(query(host, 'side-voice-error')?.textContent).toContain('different')
  // The message goes away as soon as a model field is edited.
  await type(host, 'side-voice-model-speech', 'other-model')
  expect(query(host, 'side-voice-error')).toBeNull()
})

it('opens a saved voice entry with each model in its field', async () => {
  const { host } = await mount(client([chatAccount, voiceAccount]), {
    accounts: [chatAccount, voiceAccount],
    kind: 'voice',
  })
  expect(query(host, 'side-model-siliconflow')?.textContent).toContain('Voice')
  await click(host, 'side-model-edit-siliconflow')
  expect(input(host, 'side-voice-model-transcribe')?.value).toBe(SENSE)
  expect(input(host, 'side-voice-model-speech')?.value).toBe(COSY)
  expect(input(host, 'side-voice-price-speech')?.value).toBe('7.1')
  expect(input(host, 'side-voice-price-transcribe')?.value).toBe('')
  expect(query(host, 'side-preset')).toBeNull()
})

it('keeps a saved entry on its adapter with the select disabled', async () => {
  const api = client([chatAccount, sideAccount])
  const { host } = await mount(api, { accounts: [chatAccount, sideAccount] })
  await click(host, 'side-model-edit-jev')
  const adapter = host.querySelector<HTMLSelectElement>('[data-testid="side-adapter"]')
  expect(adapter?.value).toBe('typesafe-systemone')
  expect(adapter?.disabled).toBe(true)
  // A saved voice entry stays a voice entry: its page offers no other adapter.
  const voice = client([chatAccount, voiceAccount])
  const voiceHost = (await mount(voice, { accounts: [chatAccount, voiceAccount], kind: 'voice' })).host
  await click(voiceHost, 'side-model-edit-siliconflow')
  expect(query(voiceHost, 'side-adapter')).toBeNull()
  await click(voiceHost, 'side-save')
  expect(voice.save.mock.calls[0]?.[0]).toMatchObject({
    providerId: 'openai-audio',
    accountId: 'siliconflow',
    model: SENSE,
  })
  await click(host, 'side-save')
  expect(api.save.mock.calls[0]?.[0]).toMatchObject({ providerId: 'typesafe-systemone', accountId: 'jev' })
})

it('tests a voice entry through its own adapter', async () => {
  const api = client([chatAccount, voiceAccount])
  const { host } = await mount(api, { accounts: [chatAccount, voiceAccount], kind: 'voice' })
  await menuItem(host, 'siliconflow', 'side-model-menu-test-siliconflow')
  expect(api.test).toHaveBeenCalledWith({
    providerId: 'openai-audio',
    accountId: 'siliconflow',
    baseUrl: 'https://api.siliconflow.cn/v1',
    model: SENSE,
  })
  await click(host, 'side-model-edit-siliconflow')
  await click(host, 'side-test')
  expect(api.test).toHaveBeenLastCalledWith({
    providerId: 'openai-audio',
    accountId: 'siliconflow',
    baseUrl: 'https://api.siliconflow.cn/v1',
    model: SENSE,
  })
})

it('tests a voice entry from its own rows even when the models would not save', async () => {
  const api = client([chatAccount])
  const { host } = await openVoiceEditor(api)
  await type(host, 'side-voice-model-transcribe', 'same-model')
  await type(host, 'side-voice-model-speech', 'same-model')
  await click(host, 'side-test')
  expect(api.test).toHaveBeenCalledWith(
    expect.objectContaining({ providerId: 'openai-audio', model: 'same-model' }),
  )
  await type(host, 'side-voice-model-transcribe', '')
  await type(host, 'side-voice-price-speech', 'abc')
  await click(host, 'side-test')
  expect(api.test).toHaveBeenLastCalledWith(expect.objectContaining({ model: 'same-model' }))
})

it('anchors the side-model block for deep links', async () => {
  const { host } = await mount(client(), { accounts: [chatAccount, sideAccount] })
  const block = document.getElementById('side-models')
  expect(block).toBe(query(host, 'side-models'))
  expect(block?.tabIndex).toBe(-1)
})
