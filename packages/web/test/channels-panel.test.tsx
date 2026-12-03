/** @vitest-environment happy-dom */

import { CredentialError, CredentialsApi } from '@agnes/resource-control-web/credentials-api'
import { getByRole } from '@testing-library/dom'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { callChannel } from '../src/pages/channel-api.js'
import { ChannelDialogHost } from '../src/pages/channel-dialog.js'
import { closeChannelDialog } from '../src/pages/channel-dialog-state.js'
import { ChannelsPanel } from '../src/pages/channels.js'
import type { HomePageData } from '../src/pages/host.js'

it('previews instances, folds groups without losing open details, and expands all connections on demand', async () => {
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const language = document.documentElement.lang
  document.documentElement.lang = 'en'
  const channels = ['DingTalk', 'Feishu', 'WeChat'].map((name, group) => ({
    provider: {
      extension: `plugin/${name}`,
      manifest: { id: name.toLowerCase(), displayName: name },
      bindingAvailable: true,
    },
    instances: Array.from({ length: 5 }, (_, i) => ({
      id: `connection-${group}-${i}`,
      workspace: 'D:/work',
      agent: 'default',
      version: 1,
      connection: { channel: 'connected', daemon: 'connected' },
      unavailable: false,
      bindings: [
        {
          sessionId: `session-${group}-${i}`,
          sessionTitle: `Session ${group}-${i}`,
          targetId: `peer-${i}`,
          label: `Team ${i}`,
          state: 'active',
        },
      ],
    })),
  }))
  const data = {
    call: vi.fn(async () => ({ channels, sessions: [] })),
    sessionId: () => undefined,
  } as unknown as HomePageData
  try {
    await act(async () => root.render(createElement(ChannelsPanel, { data })))
    await vi.waitFor(() => expect(host.querySelectorAll('.channel-group-shell')).toHaveLength(3))
    const first = host.querySelector<HTMLElement>('.channel-group-shell')!
    const rows = () => first.querySelectorAll('.channel-connection:not([hidden])')
    expect(rows()).toHaveLength(3)
    await act(async () => getByRole(first, 'button', { name: 'Show 2 more connections' }).click())
    expect(rows()).toHaveLength(5)
    const details = getByRole(first, 'button', { name: 'Connection details: Session 0-4' })
    await act(async () => details.click())
    expect(details.getAttribute('aria-expanded')).toBe('true')
    await act(async () => getByRole(first, 'button', { name: 'Show fewer connections' }).click())
    expect(rows()).toHaveLength(3)
    await act(async () => getByRole(first, 'button', { name: 'Show 2 more connections' }).click())
    expect(details.getAttribute('aria-expanded')).toBe('true')
    await act(async () => getByRole(host, 'button', { name: 'Collapse all' }).click())
    expect(
      [...host.querySelectorAll('.channel-group > button')].every(
        (button) => button.getAttribute('aria-expanded') === 'false',
      ),
    ).toBe(true)
    await act(async () => getByRole(first, 'button', { name: 'DingTalk connections' }).click())
    expect(details.getAttribute('aria-expanded')).toBe('true')
    await act(async () => getByRole(host, 'button', { name: 'Expand all' }).click())
    expect(host.querySelectorAll('.channel-connection:not([hidden])')).toHaveLength(15)
  } finally {
    await act(async () => root.unmount())
    host.remove()
    document.documentElement.lang = language
  }
})

it('renders a single primary Add bot connection CTA, creates standalone bot-* connections via configureConnection, saves inline secrets to secret://, and auto-resumes pending approval', async () => {
  const canary = 'SYNTHETIC_INLINE_BOT_SECRET_99142'
  const writable: Awaited<ReturnType<CredentialsApi['context']>> = {
    profile: 'local-dev',
    clientId: 'test',
    permissions: ['packages.read', 'packages.activate', 'credentials.read', 'credentials.write'],
    readOnly: false,
  }
  const contextSpy = vi.spyOn(CredentialsApi.prototype, 'context').mockResolvedValue(writable)
  const listSpy = vi.spyOn(CredentialsApi.prototype, 'list').mockResolvedValue([])
  const createSpy = vi.spyOn(CredentialsApi.prototype, 'create').mockResolvedValue({
    id: 'secret://generic/feishu-bot-secret',
    label: 'Feishu App Secret',
    kind: 'api-key',
    createdAt: '2026-12-03T00:00:00Z',
    references: [],
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const language = document.documentElement.lang
  document.documentElement.lang = 'en'
  const provider = {
    extension: 'plugin/feishu',
    bindingAvailable: false,
    configSchema: { type: 'object', properties: {} },
    manifest: {
      id: 'feishu',
      displayName: 'Feishu',
      credentials: {
        required: ['appSecret'],
        optional: ['verifyToken'],
        fields: {
          appSecret: {
            label: { en: 'App Secret', 'zh-CN': '应用密钥' },
            placeholder: 'Paste your Feishu App Secret',
            docsUrl: 'https://open.feishu.cn/document/app-secret',
          },
          verifyToken: {
            label: { en: 'Verification Token' },
            docsUrl: 'javascript:alert(1)',
          },
        },
      },
    },
  }
  let outcome: 'approval-required' | 'completed' | 'conflict' | 'refused' | 'exists' | 'lost' =
    'approval-required'
  const call = vi.fn(async (method: string, _params?: unknown) => {
    if (method === 'channels.overview')
      return {
        sessions: [],
        channels: [{ provider, configurationRevision: 'revision-v2', instances: [] }],
      }
    if (method === 'channels.dedicatedContext')
      return {
        instanceId: 'd-0123456789ab',
        agent: 'default',
        agentTitle: { en: 'General assistant', 'zh-CN': '通用助手' },
        workspaces: [{ workspaceId: 'w-team', name: 'Team', path: '/work/team' }],
      }
    if (method === 'channels.configureConnection' && outcome === 'refused')
      throw Object.assign(new Error('Channel operation was not confirmed'), { code: 'CHANNEL_REFUSED' })
    if (method === 'channels.configureConnection' && outcome === 'exists')
      throw Object.assign(new Error('Channel operation was not confirmed'), {
        code: 'CHANNEL_REFUSED',
        reason: 'exists',
      })
    if (method === 'channels.configureConnection' && outcome === 'lost') throw new Error('lost response')
    if (method === 'channels.configureConnection')
      return {
        receipt:
          outcome === 'conflict'
            ? { state: 'refused', operationId: 'op', code: 'REVISION_CONFLICT' }
            : outcome === 'approval-required'
              ? {
                  state: 'approval-required',
                  operationId: 'op',
                  decision: { id: 'dec-channel-1', revision: 1 },
                }
              : { state: outcome, operationId: 'op' },
        instanceId: 'bot-feishu-1a2b3c',
      }
    throw new Error(`unexpected ${method}`)
  })
  const requestProfileApproval = vi.fn()
  const data = {
    call,
    requestProfileApproval,
    sessionId: () => undefined,
    openSettings: vi.fn(),
  } as unknown as HomePageData
  const button = (name: string) =>
    [...document.querySelectorAll<HTMLButtonElement>('button')].find(
      (item) => item.textContent?.trim() === name,
    )
  const choose = (name: string) =>
    [...document.querySelectorAll<HTMLButtonElement>('.channel-dialog .channel-choice')].find((item) =>
      item.textContent?.includes(name),
    )
  const setInput = async (input: HTMLInputElement, next: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, next)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
  const noCanary = () =>
    !document.body.innerHTML.includes(canary) &&
    ![...document.querySelectorAll<HTMLInputElement>('input')].some((input) =>
      input.value.includes(canary),
    ) &&
    !JSON.stringify(call.mock.calls).includes(canary)
  try {
    await act(async () =>
      root.render(
        createElement('div', null, [
          createElement(ChannelsPanel, { key: 'panel', data }),
          createElement(ChannelDialogHost, { key: 'dialog', data }),
        ]),
      ),
    )
    await vi.waitFor(() => expect(host.querySelector('[data-testid="channel-add-connection"]')).toBeTruthy())
    // Header has ONE primary CTA and no duplicate dedicated sibling button.
    const headerActions = host.querySelectorAll<HTMLButtonElement>('.channel-page-actions button')
    expect(headerActions).toHaveLength(1)
    expect(headerActions[0]?.textContent?.trim()).toBe('Add bot connection')
    expect(button('Add dedicated connection')).toBeUndefined()

    await act(async () => headerActions[0]!.click())
    await vi.waitFor(() => expect(document.querySelector('.channel-dialog')).toBeTruthy())
    const steps = () => [...document.querySelectorAll('.channel-steps li')].map((item) => item.textContent)
    expect(steps().join(' ')).not.toContain('Session')

    // Standalone bot creation works even when provider.bindingAvailable === false and sessions === [].
    await act(async () => choose('Feishu')!.click())
    const inlineSecret = await vi.waitFor(() => {
      const node = document.querySelector<HTMLInputElement>(
        '[data-testid="channel-credential-inline-appSecret"]',
      )
      expect(node).not.toBeNull()
      return node!
    })
    expect(inlineSecret.type).toBe('password')
    expect(inlineSecret.placeholder).toBe('Paste your Feishu App Secret')
    expect(document.body.textContent).toContain('App Secret')
    expect(
      document
        .querySelector<HTMLAnchorElement>('[data-testid="channel-credential-docs-appSecret"]')
        ?.getAttribute('href'),
    ).toBe('https://open.feishu.cn/document/app-secret')
    expect(document.querySelector('[data-testid="channel-credential-docs-verifyToken"]')).toBeNull()

    // Enter connection label and inline secret (never sent as plaintext to configureConnection).
    const labelInput = document.querySelector<HTMLInputElement>('[data-testid="channel-connection-label"]')!
    await setInput(labelInput, 'Engineering Bot')
    await setInput(inlineSecret, canary)

    await act(async () => button('Create connection')!.click())
    await vi.waitFor(() => expect(createSpy).toHaveBeenCalledWith('Feishu App Secret', canary))
    expect(noCanary()).toBe(true)
    expect(requestProfileApproval).toHaveBeenCalledTimes(1)

    // An unrelated decision event does NOT replay the pending operation.
    await act(async () =>
      window.dispatchEvent(
        new CustomEvent('agnes:decisions-changed', { detail: { decisionId: 'dec-other' } }),
      ),
    )
    expect(call.mock.calls.filter(([method]) => method === 'channels.configureConnection')).toHaveLength(1)

    // Resolving the decision auto-resumes the EXACT pending operationId without clicking Continue.
    outcome = 'completed'
    await act(async () => window.dispatchEvent(new CustomEvent('agnes:decisions-changed')))
    await vi.waitFor(() => expect(document.body.textContent).toContain('bot-feishu-1a2b3c'))

    const sent = call.mock.calls.filter(([method]) => method === 'channels.configureConnection')
    expect(sent).toHaveLength(2)
    expect(sent[0]![1]).toEqual(sent[1]![1])
    expect(sent[0]![1]).toEqual({
      extension: 'plugin/feishu',
      label: 'Engineering Bot',
      mode: 'shared',
      unboundPolicy: 'silent',
      credentialRefs: { appSecret: 'secret://generic/feishu-bot-secret' },
      config: {},
      allowFrom: [],
      requireMention: true,
      configurationRevision: 'revision-v2',
      operationId: expect.any(String),
    })
    expect(
      call.mock.calls.some(([method]) => ['channels.context', 'channels.configure'].includes(method)),
    ).toBe(false)
    expect(noCanary()).toBe(true)
    await act(async () => button('Done')!.click())
    await vi.waitFor(() => expect(document.querySelector('.channel-dialog')).toBeNull())

    // Switching to Dedicated mode inside the unified wizard loads workspace & agent and handles conflict/refusal/retry.
    outcome = 'conflict'
    await act(async () => headerActions[0]!.click())
    await act(async () => choose('Feishu')!.click())
    await vi.waitFor(() =>
      expect(document.querySelector('[data-testid="channel-mode-dedicated"]')).toBeTruthy(),
    )
    await act(async () =>
      document.querySelector<HTMLInputElement>('[data-testid="channel-mode-dedicated"]')?.click(),
    )
    await vi.waitFor(() => expect(document.body.textContent).toContain('/work/team'))
    expect(call).toHaveBeenCalledWith('channels.dedicatedContext', { extension: 'plugin/feishu' })
    const secretAgain = document.querySelector<HTMLInputElement>(
      '[data-testid="channel-credential-inline-appSecret"]',
    )!
    await setInput(secretAgain, 'SYNTHETIC_SECOND_SECRET')
    await act(async () => button('Create connection')!.click())
    await vi.waitFor(() => expect(document.body.textContent).toContain('Nothing was saved'))

    outcome = 'refused'
    const reads = () => call.mock.calls.filter(([method]) => method === 'channels.overview').length
    const before = reads()
    await act(async () => button('Create connection')!.click())
    await vi.waitFor(() => expect(document.body.textContent).toContain('cannot be saved with these settings'))
    expect(reads()).toBeGreaterThan(before)

    outcome = 'lost'
    await act(async () => button('Create connection')!.click())
    await vi.waitFor(() => expect(button('Start over')).toBeTruthy())
    await act(async () => button('Start over')!.click())
    outcome = 'completed'
    await act(async () => button('Create connection')!.click())
    await vi.waitFor(() => expect(document.body.textContent).toContain('bot-feishu-1a2b3c'))
    const dedicatedPayload = call.mock.calls
      .filter(([method]) => method === 'channels.configureConnection')
      .at(-1)?.[1]
    expect(dedicatedPayload).toMatchObject({
      mode: 'dedicated',
      workspace: '/work/team',
      agent: 'default',
    })
    await act(async () => button('Done')!.click())
    await vi.waitFor(() => expect(document.querySelector('.channel-dialog')).toBeNull())

    // If inline secret persistence fails, clear the secret immediately and never invoke configureConnection.
    const callsBeforeError = call.mock.calls.filter(
      ([method]) => method === 'channels.configureConnection',
    ).length
    createSpy.mockRejectedValueOnce(new CredentialError('denied'))
    await act(async () => headerActions[0]!.click())
    await act(async () => choose('Feishu')!.click())
    const secretFail = await vi.waitFor(() => {
      const node = document.querySelector<HTMLInputElement>(
        '[data-testid="channel-credential-inline-appSecret"]',
      )
      expect(node).not.toBeNull()
      return node!
    })
    await setInput(secretFail, `${canary}-denied`)
    await act(async () => button('Create connection')!.click())
    await vi.waitFor(() =>
      expect(document.querySelector('[data-testid="channel-credential-inline-error"]')).not.toBeNull(),
    )
    expect(secretFail.value).toBe('')
    expect(noCanary()).toBe(true)
    expect(call.mock.calls.filter(([method]) => method === 'channels.configureConnection').length).toBe(
      callsBeforeError,
    )
  } finally {
    await act(async () => {
      closeChannelDialog()
      root.unmount()
    })
    host.remove()
    document.documentElement.lang = language
    contextSpy.mockRestore()
    listSpy.mockRestore()
    createSpy.mockRestore()
    vi.restoreAllMocks()
  }
})

it('passes the launcher refusal code and reason to the page', async () => {
  const fetcher = vi.fn(async () =>
    Response.json(
      {
        error: {
          code: -32010,
          message: 'SEMANTIC_REJECTED',
          data: { code: 'CHANNEL_REFUSED', reason: 'exists' },
        },
      },
      { status: 409 },
    ),
  )
  vi.stubGlobal('fetch', fetcher)
  try {
    await expect(callChannel('channels.configureDedicated', {})).rejects.toMatchObject({
      code: 'CHANNEL_REFUSED',
      reason: 'exists',
    })
  } finally {
    vi.unstubAllGlobals()
  }
})
