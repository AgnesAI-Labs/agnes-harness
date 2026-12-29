/** @vitest-environment happy-dom */
import { act, createElement, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import {
  formatTokens,
  joinList,
  minutePresets,
  parseTokens,
  presetChoice,
  SettingsBlock,
  SettingsChips,
  SettingsChipToggle,
  SettingsDrill,
  SettingsExpand,
  SettingsItem,
  SettingsPage,
  SettingsPresetSelect,
  SUBPAGE_CLOSE_EVENT,
  secondPresets,
  splitList,
  useAutosave,
} from '../src/index.js'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const cleanups: (() => void)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await act(async () => cleanup())
  document.body.replaceChildren()
  history.replaceState(null, '', '/')
  vi.useRealTimers()
})
async function render(element: ReturnType<typeof createElement>) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  await act(async () => root.render(element))
  cleanups.push(() => root.unmount())
  return host
}
const $ = <T extends Element = HTMLElement>(host: ParentNode, selector: string) => {
  const node = host.querySelector<T & Element>(selector)
  if (!node) throw new Error(`missing ${selector}`)
  return node as unknown as T
}

it('drills into a subpage, nested subpages, and returns with 返回 and the browser back button', async () => {
  const host = await render(
    createElement(
      SettingsPage,
      { title: 'Diagnostics', description: 'Checks' },
      createElement(SettingsItem, { label: 'Main row', 'data-testid': 'main-row' }),
      createElement(
        SettingsDrill,
        { id: 'otlp', label: 'OTLP export', value: 'Off', description: 'Send traces', actions: 'Save' },
        createElement('p', { 'data-testid': 'otlp-body' }, 'OTLP body'),
        createElement(
          SettingsDrill,
          { id: 'otlp-limits', label: 'Limits' },
          createElement('p', { 'data-testid': 'limits-body' }, 'Limits body'),
        ),
      ),
    ),
  )
  const drill = $<HTMLButtonElement>(host, '[data-testid="settings-drill-otlp"]')
  expect(drill.id).toBe('settings-subsection-otlp')
  expect(drill.textContent).toContain('Off')
  expect(host.querySelector('[data-testid="otlp-body"]')).toBeNull()
  await act(async () => drill.click())
  // The subpage takes the header and the body; the page body stays mounted, hidden.
  const header = $(host, '[data-testid="settings-subpage-header"]')
  expect(header.querySelector('h2')?.textContent).toBe('OTLP export')
  expect(header.textContent).toContain('Send traces')
  expect(header.textContent).toContain('Save')
  expect($(host, '[data-testid="otlp-body"]').closest('[hidden]')).toBeNull()
  expect($(host, '[data-testid="main-row"]').closest('[hidden]')).not.toBeNull()
  expect(history.state).toMatchObject({ agnesSettingsSubpage: 1 })
  await act(async () => $<HTMLButtonElement>(host, '[data-testid="settings-drill-otlp-limits"]').click())
  expect($(host, '[data-testid="settings-subpage-header"] h2').textContent).toBe('Limits')
  expect($(host, '[data-testid="otlp-body"]').closest('[hidden]')).not.toBeNull()
  expect(history.state).toMatchObject({ agnesSettingsSubpage: 2 })
  // The browser's back button returns one level.
  await act(async () => {
    history.replaceState({ ...history.state, agnesSettingsSubpage: 1 }, '')
    window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }))
  })
  expect($(host, '[data-testid="settings-subpage-header"] h2').textContent).toBe('OTLP export')
  // 返回 goes back through history when the entry is ours.
  const back = vi
    .spyOn(history, 'back')
    .mockImplementation(() =>
      window.dispatchEvent(new PopStateEvent('popstate', { state: { agnesSettingsSubpage: 0 } })),
    )
  await act(async () => $<HTMLButtonElement>(host, '[data-testid="settings-subpage-back"]').click())
  expect(back).toHaveBeenCalledOnce()
  expect(host.querySelector('[data-testid="settings-subpage-header"]')?.closest('[hidden]')).not.toBeNull()
  expect($(host, '[data-testid="main-row"]').closest('[hidden]')).toBeNull()
  expect(host.querySelector('[data-testid="otlp-body"]')).toBeNull()
})

it('opens a subpage from its deep-link anchor and expands rows in place', async () => {
  const host = await render(
    createElement(
      SettingsPage,
      { title: 'Security' },
      createElement(
        SettingsDrill,
        { id: 'review', label: 'Review rules' },
        createElement('p', null, 'Rules'),
      ),
      createElement(
        SettingsExpand,
        { label: 'Denied', value: 'E_POLICY', 'data-testid': 'error-1' },
        createElement('p', { 'data-testid': 'error-1-body' }, 'Details'),
      ),
    ),
  )
  // web-units' revealSettingsAnchor clicks a drill row it is pointed at.
  const anchor = document.getElementById('settings-subsection-review')
  expect(anchor?.dataset.settingsDrill).toBe('review')
  await act(async () => anchor?.click())
  expect($(host, '[data-testid="settings-subpage-header"] h2').textContent).toBe('Review rules')
  expect(host.querySelector('[data-testid="error-1-body"]')).toBeNull()
  await act(async () => $<HTMLButtonElement>(host, '[data-testid="error-1-toggle"]').click())
  expect($(host, '[data-testid="error-1-body"]').textContent).toBe('Details')
  expect($(host, '[data-testid="error-1-toggle"]').getAttribute('aria-expanded')).toBe('true')
})

function AutosaveField({ save, stored }: { save(value: string): Promise<unknown>; stored: string }) {
  const field = useAutosave({ stored, save })
  return createElement(
    SettingsBlock,
    { label: 'Personalization', failed: field.failed, onRetry: field.retry },
    createElement('textarea', {
      'data-testid': 'text',
      value: field.value ?? '',
      onChange: (event: { currentTarget: HTMLTextAreaElement }) =>
        field.set(event.currentTarget.value, 'idle'),
      onBlur: field.flush,
    }),
  )
}
function AutosaveSwitch({ save }: { save(value: boolean): Promise<unknown> }) {
  const [stored, setStored] = useState(false)
  const field = useAutosave({
    stored,
    save: async (value: boolean) => {
      await save(value)
      setStored(value)
    },
  })
  return createElement(
    SettingsBlock,
    { label: 'Rules', failed: field.failed, onRetry: field.retry },
    createElement('input', {
      type: 'checkbox',
      'data-testid': 'switch',
      checked: field.value ?? false,
      onChange: (event: { currentTarget: HTMLInputElement }) => field.set(event.currentTarget.checked),
    }),
  )
}
const type = (node: HTMLTextAreaElement, text: string) => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(node, text)
  node.dispatchEvent(new Event('input', { bubbles: true }))
}

it('saves text after a second of quiet or on blur, and shows only a failure with retry at the label', async () => {
  vi.useFakeTimers()
  const save = vi.fn(async (_value: string) => undefined)
  const host = await render(createElement(AutosaveField, { save, stored: '' }))
  const text = $<HTMLTextAreaElement>(host, '[data-testid="text"]')
  await act(async () => type(text, 'lead with'))
  await act(async () => type(text, 'lead with the conclusion'))
  expect(save).not.toHaveBeenCalled()
  await act(async () => vi.advanceTimersByTime(1000))
  expect(save).toHaveBeenCalledOnce()
  expect(save).toHaveBeenLastCalledWith('lead with the conclusion')
  // Nothing tells a successful save.
  expect(host.textContent).not.toMatch(/saved|已保存/i)
  save.mockRejectedValueOnce(new Error('offline'))
  await act(async () => type(text, 'brief'))
  await act(async () => text.dispatchEvent(new FocusEvent('focusout', { bubbles: true })))
  expect(save).toHaveBeenLastCalledWith('brief')
  expect($(host, '[data-testid="settings-save-failed"]').textContent).toMatch(/Couldn’t save|保存失败/)
  expect(text.value).toBe('brief')
  await act(async () => $<HTMLButtonElement>(host, '[data-testid="settings-save-retry"]').click())
  expect(save).toHaveBeenCalledTimes(3)
  expect(host.querySelector('[data-testid="settings-save-failed"]')).toBeNull()
})

it('saves a switch at once and ⌘Z outside a text field undoes the last saved change', async () => {
  const save = vi.fn(async (_value: boolean) => undefined)
  const host = await render(
    createElement(SettingsPage, { title: 'Security' }, createElement(AutosaveSwitch, { save })),
  )
  const toggle = $<HTMLInputElement>(host, '[data-testid="switch"]')
  await act(async () => toggle.click())
  expect(save).toHaveBeenLastCalledWith(true)
  expect(toggle.checked).toBe(true)
  await act(async () =>
    toggle.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true })),
  )
  expect(save).toHaveBeenLastCalledWith(false)
  expect(toggle.checked).toBe(false)
  // An undo is not itself undone by the next ⌘Z.
  await act(async () =>
    toggle.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true })),
  )
  expect(save).toHaveBeenCalledTimes(2)
})

it('shows a failed read as one line with retry and keeps what is shown', async () => {
  const reload = vi.fn()
  const host = await render(
    createElement(
      SettingsBlock,
      { label: 'Accounts', state: 'error', onReload: reload },
      createElement(SettingsItem, { label: 'Agnes AI', info: 'The account new sessions use' }),
    ),
  )
  expect($(host, '[data-testid="loadable-error"]').textContent).toMatch(/Couldn’t load|读取失败/)
  expect(host.textContent).toContain('Agnes AI')
  expect($(host, '.agnes-settings-info').getAttribute('aria-label')).toBe('The account new sessions use')
  expect($(host, '.agh-tooltip-anchor .agnes-settings-info')).toBeTruthy()
  expect($(host, '.agnes-settings-info').classList.contains('agh-touch-target')).toBe(true)
  await act(async () => $<HTMLButtonElement>(host, '[data-testid="loadable-retry"]').click())
  expect(reload).toHaveBeenCalledOnce()
})

it('converts milliseconds to presets, lists to chips and token budgets to K and M', async () => {
  const seconds = secondPresets([5, 10, 30], (count) => `${count} s`)
  expect(seconds.map((preset) => preset.value)).toEqual([5000, 10_000, 30_000])
  expect(minutePresets([1, 10], (count) => `${count} min`).map((preset) => preset.value)).toEqual([
    60_000, 600_000,
  ])
  expect(presetChoice(undefined, seconds)).toBe('default')
  expect(presetChoice(10_000, seconds)).toBe('10000')
  expect(presetChoice(12_345, seconds)).toBe('custom')
  expect(splitList('shell, write,\nshell ，read')).toEqual(['shell', 'write', 'read'])
  expect(joinList(['shell', 'write'])).toBe('shell, write')
  expect(formatTokens(128_000)).toBe('128K')
  expect(formatTokens(1_000_000)).toBe('1M')
  expect(parseTokens('100K')).toBe(100_000)
  expect(parseTokens('1.5m')).toBe(1_500_000)
  expect(parseTokens('200,000')).toBe(200_000)
  expect(parseTokens('lots')).toBeUndefined()

  const changes: (number | undefined)[] = []
  const host = await render(
    createElement(SettingsPresetSelect, {
      label: 'Timeout',
      value: 12_345,
      presets: seconds,
      unit: 's',
      scale: 1000,
      onChange: (next: number | undefined) => changes.push(next),
      'data-testid': 'timeout',
    }),
  )
  const select = $<HTMLSelectElement>(host, '[data-testid="timeout"]')
  // A value no preset names keeps its raw number under 自定义.
  expect(select.value).toBe('custom')
  expect($<HTMLInputElement>(host, '[data-testid="timeout-custom"]').value).toBe('12.345')
  await act(async () => {
    select.value = '30000'
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await act(async () => {
    select.value = 'default'
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(changes).toEqual([30_000, undefined])
})

it('edits a list as chips and toggles a fixed set', async () => {
  const lists: string[][] = []
  const kinds: string[][] = []
  const host = await render(
    createElement(
      'div',
      null,
      createElement(SettingsChips, {
        label: 'Tools',
        values: ['shell'],
        onChange: (next: string[]) => lists.push(next),
        'data-testid': 'tools',
      }),
      createElement(SettingsChipToggle, {
        label: 'Kinds',
        options: [
          { value: 'read', label: 'Read' },
          { value: 'write', label: 'Write' },
          { value: 'external', label: 'External' },
        ],
        values: ['write'],
        onChange: (next: string[]) => kinds.push(next),
        'data-testid': 'kinds',
      }),
    ),
  )
  const input = $<HTMLInputElement>(host, '[data-testid="tools"] input')
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, 'write')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
  await act(async () =>
    $<HTMLButtonElement>(host, '[data-testid="tools"] .agnes-settings-chip button').click(),
  )
  expect(lists).toEqual([['shell', 'write'], []])
  const [read] = host.querySelectorAll<HTMLButtonElement>('[data-testid="kinds"] button')
  await act(async () => read?.click())
  expect(kinds).toEqual([['read', 'write']])
})

it('lists accounts as rows: logo, default model and count, state tags, fix, and a menu that guards the default', async () => {
  const { SettingsAccounts } = await import('../src/index.js')
  const account = (accountId: string, label: string, extra: Record<string, unknown> = {}) => ({
    accountId,
    label,
    providerId: accountId,
    route: accountId,
    baseUrl: 'https://example.invalid',
    model: 'flash',
    models: [{ id: 'flash', name: 'Flash' }, { id: 'pro' }],
    enabled: true,
    credentialConfigured: true,
    ...extra,
  })
  const actions: string[] = []
  const edits: string[] = []
  const host = await render(
    createElement(SettingsAccounts, {
      accounts: [
        account('agnes', 'Agnes AI'),
        account('openai', 'OpenAI', { enabled: false }),
        account('kimi', 'Kimi', { credentialConfigured: false }),
      ] as never,
      defaultAccountId: 'agnes',
      disabled: false,
      onEdit: (id: string) => edits.push(id),
      onAction: (row: { accountId: string }, action: string) => actions.push(`${action}:${row.accountId}`),
      onCancelRemove: () => {},
    }),
  )
  const rows = [...host.querySelectorAll<HTMLElement>('.config-account')]
  expect(rows.map((row) => row.querySelector('.agnes-settings-logo')?.textContent)).toEqual(['A', 'O', 'K'])
  expect(rows[0]?.querySelector('.config-account-meta')?.textContent).toBe('Flash · 2 models')
  expect(rows[0]?.textContent).toContain('Default')
  expect(rows[1]?.dataset.enabled).toBe('false')
  expect(rows[1]?.textContent).toContain('Disabled')
  expect(rows[2]?.textContent).toContain('API key required')
  await act(async () =>
    [...(rows[2]?.querySelectorAll('button') ?? [])]
      .find((b) => b.textContent === 'Re-enter API key')
      ?.click(),
  )
  expect(edits).toEqual(['kimi'])
  // The default account offers neither disable nor remove while another account could take over.
  await act(async () =>
    rows[0]?.querySelector<HTMLButtonElement>('button[aria-label="Actions for Agnes AI"]')?.click(),
  )
  const labels = () => [...document.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent)
  expect(labels()).toEqual(['Edit'])
})

it.each([
  ['ready', { enabled: true, credentialConfigured: true }, 'acc-1', false, 'ready', null, null],
  [
    'missing',
    { enabled: true, credentialConfigured: false },
    'acc-1',
    false,
    'missing',
    { en: 'API key required before chatting', 'zh-CN': '需要重新填写 API Key 后才能对话' },
    { en: 'Re-enter API key', 'zh-CN': '重新填写 API key' },
  ],
  [
    'unverified',
    { enabled: true, credentialConfigured: true },
    'acc-1',
    true,
    'unverified',
    {
      en: 'Saved (connection verified on first chat) · default for new chats',
      'zh-CN': '已保存（待首次对话验证连接） · 新对话默认使用',
    },
    null,
  ],
  [
    'inactive',
    { enabled: false, credentialConfigured: true },
    'acc-1',
    false,
    'unset',
    {
      en: 'Enable a saved account below or add a new account to choose a default model.',
      'zh-CN': '启用下方已有账号，或添加新账号后选择默认模型。',
    },
    null,
  ],
  [
    'inactive-null-default',
    { enabled: false, credentialConfigured: true },
    null,
    false,
    'unset',
    {
      en: 'Enable a saved account below or add a new account to choose a default model.',
      'zh-CN': '启用下方已有账号，或添加新账号后选择默认模型。',
    },
    null,
  ],
  [
    'inactive-missing',
    { enabled: false, credentialConfigured: false },
    null,
    false,
    'unset',
    {
      en: 'Enable a saved account below or add a new account to choose a default model.',
      'zh-CN': '启用下方已有账号，或添加新账号后选择默认模型。',
    },
    { en: 'Re-enter API key', 'zh-CN': '重新填写 API key' },
  ],
  [
    'inactive-missing-oauth',
    {
      enabled: false,
      credentialConfigured: false,
      providerId: 'openai-codex',
      route: 'openai-codex',
      authType: 'oauth' as const,
    },
    null,
    false,
    'unset',
    {
      en: 'Enable a saved account below or add a new account to choose a default model.',
      'zh-CN': '启用下方已有账号，或添加新账号后选择默认模型。',
    },
    { en: 'Sign in again', 'zh-CN': '重新登录' },
  ],
  [
    'missing-oauth',
    {
      enabled: true,
      credentialConfigured: false,
      providerId: 'openai-codex',
      route: 'openai-codex',
      authType: 'oauth' as const,
    },
    'acc-1',
    false,
    'missing',
    { en: 'Sign in required before chatting', 'zh-CN': '需要重新登录后才能对话' },
    { en: 'Sign in again', 'zh-CN': '重新登录' },
  ],
] as const)(
  'maps primary account summary and repair entry accurately for %s',
  async (_caseName, overrides, defaultAccountId, markUnverified, expectedState, expectedNote, expectedRepair) => {
    const { SettingsAccounts } = await import('../src/index.js')
    const prevLang = document.documentElement.lang
    try {
      for (const locale of ['en', 'zh-CN'] as const) {
        document.documentElement.lang = locale
        const edits: string[] = []
        const actions: string[] = []
        const host = await render(
          createElement(SettingsAccounts, {
            accounts: [
              {
                accountId: 'acc-1',
                label: 'Primary',
                providerId: 'openai',
                route: 'openai',
                baseUrl: 'https://example.invalid',
                model: 'gpt-5',
                models: [
                  { id: 'gpt-5', name: 'GPT-5' },
                  { id: 'gpt-5-mini', name: 'GPT-5 mini' },
                ],
                ...overrides,
              },
            ] as never,
            defaultAccountId,
            unverifiedAccountIds: markUnverified ? new Set(['acc-1']) : undefined,
            disabled: false,
            onEdit: (id: string) => edits.push(id),
            onSelectPrimaryModel: () => {},
            onAction: (row: { accountId: string }, action: string) =>
              actions.push(`${action}:${row.accountId}`),
            onCancelRemove: () => {},
          }),
        )
        const summary = host.querySelector<HTMLElement>('[data-testid="accounts-primary-summary"]')
        expect(summary?.closest('.agnes-settings-group.config-account-list')).not.toBeNull()
        expect(summary?.querySelector('.agnes-settings-logo')).toBeNull()
        expect(summary?.querySelector('.agh-tag')).toBeNull()
        expect(summary?.getAttribute('data-state')).toBe(expectedState)
        const note = summary?.querySelector('[data-testid="accounts-primary-summary-note"]')
        if (expectedNote === null) expect(note).toBeNull()
        else expect(note?.textContent).toBe(expectedNote[locale])
        if (expectedState === 'unset') {
          expect(summary?.textContent).toContain(
            locale === 'zh-CN' ? '尚未设置默认模型' : 'No default model selected',
          )
          expect(summary?.textContent).not.toContain(
            locale === 'zh-CN' ? '当前主对话模型' : 'Primary chat model',
          )
          expect(summary?.textContent).not.toContain('GPT-5')
          expect(summary?.textContent).not.toContain('verified on first chat')
        }
        const summaryAction = summary?.querySelector<HTMLButtonElement>(
          '[data-testid="accounts-primary-summary-action"]',
        )
        const rowRepair = host.querySelector<HTMLButtonElement>('[data-testid="account-repair-acc-1"]')
        const modelPicker = host.querySelector('[data-testid="accounts-primary-model-select"]')
        if (expectedState === 'unset') {
          expect(summaryAction).toBeNull()
          expect(modelPicker).toBeNull()
          if (expectedRepair) {
            expect(rowRepair?.textContent).toBe(expectedRepair[locale])
            if ('authType' in overrides && overrides.authType === 'oauth') {
              expect(rowRepair?.textContent).not.toMatch(/API key/i)
            }
            await act(async () => rowRepair?.click())
            expect(edits).toEqual(['acc-1'])
            expect(actions).toEqual([])
          } else {
            expect(rowRepair).toBeNull()
          }
        } else if (expectedRepair) {
          expect(summaryAction?.textContent).toBe(expectedRepair[locale])
          expect(summaryAction?.classList.contains('agh-btn--primary')).toBe(true)
          expect(summary?.querySelector('.config-accounts-summary-copy')?.textContent).toContain('GPT-5')
          expect(rowRepair?.textContent).toBe(expectedRepair[locale])
          expect(modelPicker).toBeNull()
          if ('authType' in overrides && overrides.authType === 'oauth') {
            expect(summaryAction?.textContent).not.toMatch(/API key/i)
            expect(rowRepair?.textContent).not.toMatch(/API key/i)
          }
          await act(async () => summaryAction?.click())
          await act(async () => rowRepair?.click())
          expect(edits).toEqual(['acc-1', 'acc-1'])
          expect(actions).toEqual([])
        } else {
          expect(summaryAction?.textContent).toBe(locale === 'zh-CN' ? '管理' : 'Configure')
          expect(summaryAction?.classList.contains('agh-btn--ghost')).toBe(true)
          expect(summary?.querySelector('.config-accounts-summary-copy')?.textContent).not.toContain('GPT-5')
          if (expectedState === 'ready') {
            expect(host.querySelector('.config-account-title .config-account-status')).not.toBeNull()
          }
          expect(rowRepair).toBeNull()
          expect(modelPicker).not.toBeNull()
        }
      }
    } finally {
      document.documentElement.lang = prevLang
    }
  },
)

it('renders an honest unset-default summary when enabled accounts exist with defaultAccountId = null', async () => {
  const { SettingsAccounts } = await import('../src/index.js')
  const prevLang = document.documentElement.lang
  try {
    for (const locale of ['en', 'zh-CN'] as const) {
      document.documentElement.lang = locale
      const actions: string[] = []
      const host = await render(
        createElement(SettingsAccounts, {
          accounts: [
            {
              accountId: 'acc-1',
              label: 'DeepSeek',
              providerId: 'deepseek',
              route: 'deepseek',
              baseUrl: 'https://api.deepseek.com/v1',
              model: 'deepseek-chat',
              models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
              enabled: true,
              credentialConfigured: true,
            },
          ] as never,
          defaultAccountId: null,
          disabled: false,
          onEdit: () => {},
          onSelectPrimaryModel: () => {},
          onAction: (row: { accountId: string }, action: string) =>
            actions.push(`${action}:${row.accountId}`),
          onCancelRemove: () => {},
        }),
      )
      const summary = host.querySelector<HTMLElement>('[data-testid="accounts-primary-summary"]')
      expect(summary?.getAttribute('data-state')).toBe('unset')
      expect(summary?.textContent).toContain(
        locale === 'zh-CN' ? '尚未设置默认模型' : 'No default model selected',
      )
      expect(summary?.textContent).not.toContain(locale === 'zh-CN' ? '当前主对话模型' : 'Primary chat model')
      expect(summary?.querySelector('[data-tone="success"]')).toBeNull()
      expect(summary?.querySelector('[data-tone="neutral"]')).not.toBeNull()
      expect(host.querySelector('[data-testid="accounts-primary-model-select"]')).toBeNull()
      const action = summary?.querySelector<HTMLButtonElement>(
        '[data-testid="accounts-primary-summary-action"]',
      )
      expect(action).not.toBeNull()
      await act(async () => action?.click())
      expect(actions).toEqual(['default:acc-1'])

      // A stale defaultAccountId pointing to a disabled account must also stay unset and offer the enabled row.
      const staleActions: string[] = []
      const staleHost = await render(
        createElement(SettingsAccounts, {
          accounts: [
            {
              accountId: 'acc-disabled',
              label: 'Disabled Audit',
              providerId: 'openai',
              route: 'openai',
              baseUrl: 'https://api.openai.com/v1',
              model: 'gpt-5',
              models: [{ id: 'gpt-5', name: 'GPT-5' }],
              enabled: false,
              credentialConfigured: true,
            },
            {
              accountId: 'acc-enabled',
              label: 'DeepSeek',
              providerId: 'deepseek',
              route: 'deepseek',
              baseUrl: 'https://api.deepseek.com/v1',
              model: 'deepseek-chat',
              models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
              enabled: true,
              credentialConfigured: true,
            },
          ] as never,
          defaultAccountId: 'acc-disabled',
          disabled: false,
          onEdit: () => {},
          onSelectPrimaryModel: () => {},
          onAction: (row: { accountId: string }, actionName: string) =>
            staleActions.push(`${actionName}:${row.accountId}`),
          onCancelRemove: () => {},
        }),
      )
      const staleSummary = staleHost.querySelector<HTMLElement>('[data-testid="accounts-primary-summary"]')
      expect(staleSummary?.getAttribute('data-state')).toBe('unset')
      expect(staleSummary?.textContent).toContain(
        locale === 'zh-CN' ? '尚未设置默认模型' : 'No default model selected',
      )
      expect(staleSummary?.textContent).not.toContain('Disabled Audit')
      expect(staleHost.querySelector('.config-account-status')).toBeNull()
      const staleAction = staleSummary?.querySelector<HTMLButtonElement>(
        '[data-testid="accounts-primary-summary-action"]',
      )
      await act(async () => staleAction?.click())
      expect(staleActions).toEqual(['default:acc-enabled'])
    }
  } finally {
    document.documentElement.lang = prevLang
  }
})

/** A whole-object setting whose saves settle only when the test says so. */
function deferredSaves() {
  const calls: { value: string; resolve(): void; reject(): void }[] = []
  const save = (value: string) =>
    new Promise<void>((resolve, reject) => {
      calls.push({ value, resolve, reject: () => reject(new Error('offline')) })
    })
  return { calls, save }
}
function AutosaveChoice({
  save,
  resourceKey,
}: {
  save(value: string): Promise<void>
  resourceKey?: string | undefined
}) {
  const [stored, setStored] = useState('off')
  const field = useAutosave({
    resourceKey,
    stored,
    save: async (value: string) => {
      await save(value)
      // Like the real settings: the server's answer becomes the stored value.
      setStored(value)
    },
  })
  return createElement(
    SettingsBlock,
    { label: 'Review', failed: field.failed, onRetry: field.retry },
    createElement('output', { 'data-testid': 'shown' }, field.value),
    createElement('output', { 'data-testid': 'stored' }, stored),
    ...['on', 'off', 'strict'].map((option) =>
      createElement('button', {
        key: option,
        type: 'button',
        'data-testid': `pick-${option}`,
        onClick: () => field.set(option),
      }),
    ),
  )
}

it.each([undefined, 'settings:coalescing'])(
  'sends one save at a time and then only the newest edit, so an older save never lands last (%s)',
  async (resourceKey) => {
    const { calls, save } = deferredSaves()
    const host = await render(createElement(AutosaveChoice, { save, resourceKey }))
    const pick = (option: string) =>
      act(async () => $<HTMLButtonElement>(host, `[data-testid="pick-${option}"]`).click())
    const shown = () => $(host, '[data-testid="shown"]').textContent
    await pick('on')
    await pick('strict')
    for (let edit = 0; edit < 17; edit++) await pick(edit % 2 === 0 ? 'on' : 'strict')
    await pick('off')
    // The second and third edits wait for the first save; nothing else is in flight.
    expect(calls.map((call) => call.value)).toEqual(['on'])
    expect(shown()).toBe('off')
    await act(async () => calls[0]!.resolve())
    // The first save's answer is stored, but the newest edit stays on screen and is sent next.
    expect($(host, '[data-testid="stored"]').textContent).toBe('on')
    expect(shown()).toBe('off')
    expect(calls.map((call) => call.value)).toEqual(['on', 'off'])
    await act(async () => calls[1]!.resolve())
    expect($(host, '[data-testid="stored"]').textContent).toBe('off')
    expect(shown()).toBe('off')
    expect(calls).toHaveLength(2)
    expect(host.querySelector('[data-testid="settings-save-failed"]')).toBeNull()
  },
)

it.each([undefined, 'settings:coalescing-failure'])(
  'lets a newer edit supersede an older failed save and keeps the newest failed edit for retry (%s)',
  async (resourceKey) => {
    const { calls, save } = deferredSaves()
    const host = await render(createElement(AutosaveChoice, { save, resourceKey }))
    const pick = (option: string) =>
      act(async () => $<HTMLButtonElement>(host, `[data-testid="pick-${option}"]`).click())
    const shown = () => $(host, '[data-testid="shown"]').textContent
    const failed = () => host.querySelector('[data-testid="settings-save-failed"]')
    await pick('on')
    for (let edit = 0; edit < 18; edit++) await pick(edit % 2 === 0 ? 'off' : 'on')
    await pick('strict')
    // The older save fails while a newer edit waits: the newer one is sent, no failure is shown.
    await act(async () => calls[0]!.reject())
    expect(failed()).toBeNull()
    expect(calls.map((call) => call.value)).toEqual(['on', 'strict'])
    // The newest save fails with nothing behind it: its edit stays shown and retry sends it again.
    await act(async () => calls[1]!.reject())
    expect(failed()).not.toBeNull()
    expect(shown()).toBe('strict')
    expect($(host, '[data-testid="stored"]').textContent).toBe('off')
    await act(async () => $<HTMLButtonElement>(host, '[data-testid="settings-save-retry"]').click())
    expect(calls.map((call) => call.value)).toEqual(['on', 'strict', 'strict'])
    await act(async () => calls[2]!.resolve())
    expect(failed()).toBeNull()
    expect($(host, '[data-testid="stored"]').textContent).toBe('strict')
  },
)

it('saves an edit back to the old value made between a save settling and its stored value rendering', async () => {
  const { calls, save } = deferredSaves()
  const host = await render(createElement(AutosaveChoice, { save, resourceKey: 'settings:settled-window' }))
  await act(async () => $<HTMLButtonElement>(host, '[data-testid="pick-on"]').click())
  expect(calls.map((call) => call.value)).toEqual(['on'])
  // The save settles; its microtasks finish before React renders the new stored value.
  calls[0]!.resolve()
  for (let tick = 0; tick < 20; tick++) await Promise.resolve()
  expect($(host, '[data-testid="stored"]').textContent).toBe('off')
  // The person reverts the edit in that window. The server now holds 'on', so this must be sent.
  $<HTMLButtonElement>(host, '[data-testid="pick-off"]').click()
  await act(async () => {})
  expect(calls.map((call) => call.value)).toEqual(['on', 'off'])
  await act(async () => calls[1]!.resolve())
  expect($(host, '[data-testid="stored"]').textContent).toBe('off')
  expect($(host, '[data-testid="shown"]').textContent).toBe('off')
})

it('does not let an older success clear the failure of the newest edit', async () => {
  const { calls, save } = deferredSaves()
  const host = await render(createElement(AutosaveChoice, { save }))
  const pick = (option: string) =>
    act(async () => $<HTMLButtonElement>(host, `[data-testid="pick-${option}"]`).click())
  await pick('on')
  await act(async () => calls[0]!.reject())
  expect(host.querySelector('[data-testid="settings-save-failed"]')).not.toBeNull()
  await pick('strict')
  await pick('off')
  await act(async () => calls[1]!.resolve())
  // `strict` saved; `off` is now on its way and decides the outcome.
  expect(calls.map((call) => call.value)).toEqual(['on', 'strict', 'off'])
  await act(async () => calls[2]!.reject())
  expect(host.querySelector('[data-testid="settings-save-failed"]')).not.toBeNull()
  expect($(host, '[data-testid="shown"]').textContent).toBe('off')
})

it('closes a finished subpage at once, so a page opened right after stays open', async () => {
  const { SUBPAGE_CLOSE_EVENT } = await import('../src/index.js')
  const host = await render(
    createElement(
      SettingsPage,
      { title: 'Models' },
      createElement(
        SettingsDrill,
        { id: 'account', label: 'Account' },
        createElement('p', { 'data-testid': 'account-body' }, 'Form'),
      ),
      createElement(
        SettingsDrill,
        { id: 'add-account', label: 'Add account' },
        createElement('p', { 'data-testid': 'add-body' }, 'Form'),
      ),
    ),
  )
  await act(async () => $<HTMLButtonElement>(host, '[data-testid="settings-drill-account"]').click())
  expect(history.state).toMatchObject({ agnesSettingsSubpage: 1 })
  // A saved form closes its page itself and another page opens in the same tick.
  await act(async () => {
    $(host, '[data-testid="account-body"]').dispatchEvent(
      new CustomEvent(SUBPAGE_CLOSE_EVENT, { bubbles: true }),
    )
    $<HTMLButtonElement>(host, '[data-testid="settings-drill-add-account"]').click()
  })
  expect(host.querySelector('[data-testid="account-body"]')).toBeNull()
  expect(host.querySelector('[data-testid="add-body"]')).not.toBeNull()
  // A late popstate for the closed level does not take the new page away.
  await act(async () => window.dispatchEvent(new PopStateEvent('popstate', { state: history.state })))
  expect(host.querySelector('[data-testid="add-body"]')).not.toBeNull()
})

it('reads a settings group the shared way: nothing for 200 ms, then a placeholder, never a loading line', async () => {
  vi.useFakeTimers()
  const host = await render(createElement(SettingsBlock, { label: 'Memory', state: 'loading' }))
  expect(host.querySelector('[data-testid="loadable-placeholder"]')).toBeNull()
  await act(async () => vi.advanceTimersByTime(200))
  expect(host.querySelector('[data-testid="loadable-placeholder"]')).not.toBeNull()
  // The words stay for assistive tech until the read is slow.
  expect(host.querySelector('.agh-loadable-status')?.getAttribute('data-slow')).toBeNull()
  await act(async () => vi.advanceTimersByTime(2800))
  expect(host.querySelector('.agh-loadable-status')?.getAttribute('data-slow')).toBe('true')
})

it('serializes saves across two mounted surfaces and a remount of the same resource', async () => {
  const { calls, save } = deferredSaves()
  const first = await render(createElement(AutosaveChoice, { save, resourceKey: 'settings:shared' }))
  const second = await render(createElement(AutosaveChoice, { save, resourceKey: 'settings:shared' }))
  await act(async () => $<HTMLButtonElement>(first, '[data-testid="pick-on"]').click())
  await act(async () => $<HTMLButtonElement>(first, '[data-testid="pick-off"]').click())
  await act(async () => $<HTMLButtonElement>(second, '[data-testid="pick-strict"]').click())
  expect(calls.map((call) => call.value)).toEqual(['on'])
  await act(async () => cleanups.shift()?.())
  const again = await render(createElement(AutosaveChoice, { save, resourceKey: 'settings:shared' }))
  await act(async () => $<HTMLButtonElement>(again, '[data-testid="pick-off"]').click())
  await act(async () => calls[0]!.resolve())
  expect(calls.map((call) => call.value)).toEqual(['on', 'off'])
  await act(async () => calls[1]!.resolve())
  expect(calls.map((call) => call.value)).toEqual(['on', 'off', 'strict'])
  await act(async () => calls[2]!.resolve())
  expect(calls.map((call) => call.value)).toEqual(['on', 'off', 'strict', 'off'])
  await act(async () => calls[3]!.resolve())
  // Updating a waiting editor after another editor has queued must keep the latest intent last.
  await act(async () => $<HTMLButtonElement>(second, '[data-testid="pick-on"]').click())
  await act(async () => $<HTMLButtonElement>(again, '[data-testid="pick-on"]').click())
  await act(async () => $<HTMLButtonElement>(second, '[data-testid="pick-off"]').click())
  await act(async () => $<HTMLButtonElement>(again, '[data-testid="pick-strict"]').click())
  await act(async () => calls[4]!.resolve())
  expect(calls.map((call) => call.value)).toEqual(['on', 'off', 'strict', 'off', 'on', 'off'])
  await act(async () => calls[5]!.resolve())
  expect(calls.map((call) => call.value)).toEqual(['on', 'off', 'strict', 'off', 'on', 'off', 'strict'])
  await act(async () => calls[6]!.resolve())
})

it('restores nested settings pages from a deep link, reload, back and forward', async () => {
  const page = () =>
    createElement(
      SettingsPage,
      { title: 'Diagnostics', routeId: 'diagnostics' },
      createElement(
        SettingsDrill,
        { id: 'otlp', label: 'OTLP' },
        createElement(
          SettingsDrill,
          { id: 'limits', label: 'Limits' },
          createElement('p', null, 'Limit controls'),
        ),
      ),
    )
  history.replaceState(null, '', '/?session=s1&settings=diagnostics/otlp/limits')
  const first = await render(page())
  expect($(first, '[data-testid="settings-subpage-header"] h2').textContent).toBe('Limits')
  await act(async () => cleanups.shift()?.())
  const reloaded = await render(page())
  expect($(reloaded, '[data-testid="settings-subpage-header"] h2').textContent).toBe('Limits')
  for (const [address, title] of [
    ['diagnostics/otlp', 'OTLP'],
    ['diagnostics/otlp/limits', 'Limits'],
  ]) {
    await act(async () => {
      history.replaceState(null, '', `/?session=s1&settings=${address}`)
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect($(reloaded, '[data-testid="settings-subpage-header"] h2').textContent).toBe(title)
  }
  await act(async () => $(reloaded, '[data-testid="settings-subpage-back"]').click())
  expect(new URL(location.href).searchParams.get('settings')).toBe('diagnostics/otlp')
  expect(new URL(location.href).searchParams.get('session')).toBe('s1')
  // A linked page has no history depth owned by this frame. Completing it must still commit
  // its parent address, including for nested pages, so reload and history restore that parent.
  await act(async () => {
    history.replaceState(null, '', '/?session=s1&settings=diagnostics/otlp/limits')
    window.dispatchEvent(new PopStateEvent('popstate'))
  })
  await act(async () =>
    $(reloaded, '[data-testid="settings-subpage-limits"]').dispatchEvent(
      new CustomEvent(SUBPAGE_CLOSE_EVENT, { bubbles: true }),
    ),
  )
  expect(new URL(location.href).searchParams.get('settings')).toBe('diagnostics/otlp')
  await act(async () => cleanups.shift()?.())
  const parent = await render(page())
  expect($(parent, '[data-testid="settings-subpage-header"] h2').textContent).toBe('OTLP')
  expect(parent.querySelector('[data-testid="settings-subpage-limits"]')).toBeNull()
  await act(async () => {
    history.replaceState(null, '', location.href)
    $(parent, '[data-testid="settings-subpage-otlp"]').dispatchEvent(
      new CustomEvent(SUBPAGE_CLOSE_EVENT, { bubbles: true }),
    )
  })
  expect(new URL(location.href).searchParams.get('settings')).toBe('diagnostics')
  expect(new URL(location.href).searchParams.get('session')).toBe('s1')
  await act(async () => cleanups.shift()?.())
  const completed = await render(page())
  expect(completed.querySelector('[data-testid="settings-subpage-otlp"]')).toBeNull()
  const completedAddress = location.href
  const completedState = history.state
  await act(async () => {
    history.pushState(null, '', '/?session=s1&settings=diagnostics/otlp')
    window.dispatchEvent(new PopStateEvent('popstate'))
  })
  expect($(completed, '[data-testid="settings-subpage-header"] h2').textContent).toBe('OTLP')
  await act(async () => {
    history.replaceState(completedState, '', completedAddress)
    window.dispatchEvent(new PopStateEvent('popstate', { state: completedState }))
  })
  expect(new URL(location.href).searchParams.get('settings')).toBe('diagnostics')
  expect(completed.querySelector('[data-testid="settings-subpage-otlp"]')).toBeNull()
})

it('ignores retained 0px Ant modal portals on Escape and clears non-empty search inputs before popping a subpage', async () => {
  const { SearchBar } = await import('../src/ui/search-bar.js')
  let submits = 0
  function SearchSubpage() {
    const [query, setQuery] = useState('')
    return createElement(SearchBar, {
      label: 'Search providers',
      value: query,
      onChange: setQuery,
      onSubmit: () => {
        submits += 1
      },
      'data-testid': 'subpage-search',
    })
  }
  const dialog = document.createElement('dialog')
  dialog.open = true
  dialog.getBoundingClientRect = () => new DOMRect(0, 0, 800, 600)
  document.body.append(dialog)
  const ghostModal = document.createElement('div')
  ghostModal.className = 'ant-modal-wrap'
  ghostModal.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0)
  document.body.append(ghostModal)
  const root = createRoot(dialog)
  cleanups.push(() => {
    root.unmount()
    dialog.remove()
    ghostModal.remove()
  })
  await act(async () =>
    root.render(
      createElement(
        SettingsPage,
        { title: 'Accounts' },
        createElement(SettingsDrill, { id: 'picker', label: 'Add account' }, createElement(SearchSubpage)),
      ),
    ),
  )
  await act(async () => $(dialog, '[data-testid="settings-drill-picker"]').click())
  const search = dialog.querySelector<HTMLInputElement>('[data-testid="subpage-search"] input')
  expect(search).not.toBeNull()
  if (!search) return
  const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set
  await act(async () => {
    setValue?.call(search, 'deep')
    search.dispatchEvent(new Event('input', { bubbles: true }))
  })
  expect(search.value).toBe('deep')
  // Composing Escape/Enter keys (including Safari keyCode 229) belong to the IME and must neither clear nor submit.
  await act(async () => {
    search.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, isComposing: true }),
    )
    search.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, isComposing: true }),
    )
    search.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', keyCode: 229, bubbles: true, cancelable: true }),
    )
    search.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true, cancelable: true }),
    )
  })
  expect(search.value).toBe('deep')
  expect(submits).toBe(0)
  await act(async () => {
    search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  })
  expect(submits).toBe(1)
  // First Escape clears the non-empty search query and keeps the subpage open.
  await act(async () => {
    search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    const cancel = new Event('cancel', { cancelable: true })
    dialog.dispatchEvent(cancel)
    expect(cancel.defaultPrevented).toBe(true)
  })
  expect(search.value).toBe('')
  expect(dialog.querySelector('[data-testid="settings-subpage-picker"]')).not.toBeNull()
  // Second Escape pops the subpage even with a retained 0px .ant-modal-wrap in the DOM.
  await act(async () => {
    search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  })
  expect(dialog.querySelector('[data-testid="settings-subpage-picker"]')).toBeNull()
  expect(dialog.open).toBe(true)
})
