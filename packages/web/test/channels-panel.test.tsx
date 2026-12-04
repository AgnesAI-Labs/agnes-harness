/** @vitest-environment happy-dom */

import { CredentialError, CredentialsApi } from '@agnes/resource-control-web/credentials-api'
import { homeNavigation } from '@agnes/web-client'
import { getByRole } from '@testing-library/dom'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import {
  type ChannelCaller,
  registerDraftChannelBridge,
  resetDraftChannelRuntime,
} from '../src/channels/draft-channel-state.js'
import { SessionChannelCapsule } from '../src/channels/session-channel-capsule.js'
import { callChannel } from '../src/pages/channel-api.js'
import { ChannelAuthSection } from '../src/pages/channel-auth-flow.js'
import { ChannelDialogHost } from '../src/pages/channel-dialog.js'
import { closeChannelDialog, openChannelDialog } from '../src/pages/channel-dialog-state.js'
import { CHANNELS_CHANGED, DECISIONS_CHANGED } from '../src/pages/channel-model.js'
import { ChannelSetup, ConnectionWizard } from '../src/pages/channel-setup.js'
import { ChannelsPanel } from '../src/pages/channels.js'
import type { HomePageData } from '../src/pages/host.js'
import { createRuntimeDialog } from '../src/session-runtime-dialog.js'
import { WorkspaceSessions } from '../src/sidebar-session-list.js'
import { enT } from './helpers/locale.js'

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
    const rows = () => first.querySelectorAll<HTMLElement>('.channel-connection:not([hidden])')
    expect(rows()).toHaveLength(3)
    expect(getByRole(rows().item(0), 'link', { name: 'Enter conversation' }).getAttribute('href')).toBe(
      '?session=session-0-0',
    )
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

it('renders compact channel badges on bound sidebar session rows only when channel packages are available', async () => {
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const language = document.documentElement.lang
  document.documentElement.lang = 'en'
  const channelCall = vi.fn(async (method: string) => {
    if (method === 'channels.availability') {
      return {
        providers: [
          {
            extension: 'plugin/feishu',
            packageId: '@test/feishu',
            rowId: 'feishu',
            bindingAvailable: true,
            configSchema: {},
            manifest: {
              id: 'feishu',
              displayName: 'Feishu',
              credentials: { required: [], optional: [] },
            },
          },
        ],
        installedChannels: [{ packageId: '@test/feishu', state: 'active', displayName: 'Feishu' }],
      }
    }
    if (method === 'channels.overview') {
      return {
        sessions: [],
        channels: [
          {
            provider: {
              extension: 'plugin/feishu',
              manifest: { id: 'feishu', displayName: 'Feishu' },
              bindingAvailable: true,
            },
            instances: [
              {
                id: 'bot-feishu-1',
                label: 'Ops Bot',
                version: 1,
                connection: { channel: 'connected', daemon: 'connected' },
                unavailable: false,
                bindings: [
                  {
                    sessionId: 'session-bound',
                    sessionTitle: 'Bound Session',
                    targetId: 'a'.repeat(32),
                    label: 'Platform Ops',
                    mode: 'sync',
                    verbosity: 'concise',
                    state: 'active',
                  },
                ],
              },
            ],
          },
        ],
      }
    }
    throw new Error(`unexpected ${method}`)
  })
  registerDraftChannelBridge({ channelCall: channelCall as unknown as ChannelCaller })
  try {
    await act(async () =>
      root.render(
        createElement(WorkspaceSessions, {
          t: enT,
          options: {
            workspaces: [
              {
                workspaceId: 'w-1',
                name: 'Project',
                path: '/work/proj',
                available: true,
                lastUsedAt: null,
                sessionCount: 2,
              },
            ],
            sessions: [
              {
                sessionId: 'session-bound',
                title: 'Bound Session',
                cwd: '/work/proj',
                createdAt: '2026-12-03T00:00:00Z',
                lastSeq: 1,
                generation: 1,
                preset: null,
              },
              {
                sessionId: 'session-local',
                title: 'Local Session',
                cwd: '/work/proj',
                createdAt: '2026-12-03T00:00:00Z',
                lastSeq: 1,
                generation: 1,
                preset: null,
              },
            ],
            labels: new Map(),
            open: () => {},
            newSession: () => {},
          },
        }),
      ),
    )
    await vi.waitFor(() => {
      const boundRow = host.querySelector('[data-session="session-bound"]')
      const badge = boundRow?.querySelector('[data-testid="session-channel-badge"]')
      expect(badge).not.toBeNull()
      expect(badge?.getAttribute('aria-label')).toContain('Platform Ops')
    })
    expect(
      host.querySelector('[data-session="session-local"] [data-testid="session-channel-badge"]'),
    ).toBeNull()
  } finally {
    resetDraftChannelRuntime()
    await act(async () => root.unmount())
    host.remove()
    document.documentElement.lang = language
  }
})

it('shows Attached channels section in RuntimeInfo dialog and allows quick detach', async () => {
  const language = document.documentElement.lang
  document.documentElement.lang = 'en'
  let bound = true
  const channelCall = vi.fn(async (method: string) => {
    if (method === 'channels.availability') {
      return {
        providers: [
          {
            extension: 'plugin/feishu',
            packageId: '@test/feishu',
            rowId: 'feishu',
            bindingAvailable: true,
            configSchema: {},
            manifest: {
              id: 'feishu',
              displayName: 'Feishu',
              credentials: { required: [], optional: [] },
            },
          },
        ],
        installedChannels: [{ packageId: '@test/feishu', state: 'active', displayName: 'Feishu' }],
      }
    }
    if (method === 'channels.sessionList') {
      return {
        channels: [
          {
            extension: 'plugin/feishu',
            providerId: 'feishu',
            instances: [
              {
                id: 'bot-feishu-1',
                label: 'Ops Bot',
                version: bound ? 3 : 4,
                connection: { channel: 'connected', daemon: 'connected' },
                targets: [],
                bindings: bound
                  ? [
                      {
                        targetId: 'a'.repeat(32),
                        label: 'Incident Room',
                        mode: 'notify-approve',
                        verbosity: 'concise',
                        state: 'active',
                      },
                    ]
                  : [],
              },
            ],
          },
        ],
      }
    }
    if (method === 'channels.sessionUnbind') {
      bound = false
      return { version: 4, bindings: [] }
    }
    throw new Error(`unexpected ${method}`)
  })
  const client = {
    session: {
      runtime: vi.fn(async () => ({
        sessionKey: 'runtime-ch-1',
        loaded: true,
        generation: { id: 'gen-1', current: true },
        providers: [],
        seams: [],
        restartRequired: [],
      })),
      integrity: vi.fn(async () => ({
        state: 'verified',
        verifiedThroughSeq: 1,
        lastSeq: 1,
        legacyThroughSeq: 0,
        verifiedAtMs: 1000,
      })),
    },
    approval: { sessionGrants: async () => ({ grants: [] }) },
    call: async () => ({ items: [], tools: [], resources: [] }),
  } as unknown as import('@agnes/sdk/browser').Client
  const trigger = document.body.appendChild(document.createElement('button'))
  const dialog = createRuntimeDialog({
    client,
    translate: enT,
    error: vi.fn(),
    channelCall: channelCall as unknown as ChannelCaller,
  })
  try {
    await act(async () => dialog.open('runtime-ch-1', trigger))
    await vi.waitFor(() => {
      const section = document.querySelector('[data-testid="session-runtime-channels"]')
      expect(section).not.toBeNull()
      expect(section?.textContent).toContain('Attached channels')
      expect(section?.textContent).toContain('Incident Room')
      expect(section?.textContent).toContain('Ops Bot')
    })
    const detachBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="session-runtime-channel-detach"]',
    )
    expect(detachBtn).not.toBeNull()
    await act(async () => detachBtn!.click())
    await vi.waitFor(() =>
      expect(channelCall).toHaveBeenCalledWith(
        'channels.sessionUnbind',
        expect.objectContaining({
          sessionId: 'runtime-ch-1',
          extension: 'plugin/feishu',
          instanceId: 'bot-feishu-1',
          targetId: 'a'.repeat(32),
          expectedVersion: 3,
        }),
      ),
    )

    // When 0 channel packages are installed, RuntimeInfo hides the Attached channels section without calling sessionList.
    const emptyChannelCall = vi.fn(async (method: string) => {
      if (method === 'channels.availability') return { providers: [], installedChannels: [] }
      throw new Error(`unexpected ${method}`)
    })
    const emptyDialog = createRuntimeDialog({
      client,
      translate: enT,
      error: vi.fn(),
      channelCall: emptyChannelCall as unknown as ChannelCaller,
    })
    try {
      await act(async () => emptyDialog.open('runtime-ch-empty', trigger))
      await vi.waitFor(() => expect(emptyChannelCall).toHaveBeenCalledWith('channels.availability', {}))
      expect(
        [...document.querySelectorAll('.session-runtime-dialog')]
          .at(-1)
          ?.querySelector('[data-testid="session-runtime-channels"]'),
      ).toBeNull()
      expect(emptyChannelCall.mock.calls.some(([method]) => method === 'channels.sessionList')).toBe(false)
    } finally {
      emptyDialog.dispose()
    }
  } finally {
    dialog.dispose()
    trigger.remove()
    resetDraftChannelRuntime()
    document.documentElement.lang = language
  }
})

it('routes new WeChat binds to Channels and retains existing-session QR approval and cancellation', async () => {
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const language = document.documentElement.lang
  document.documentElement.lang = 'en'
  const sessionId = 'session-qr-link'
  const bind = { sessionId }
  const extension = 'plugin/wechat'
  const attemptId = 'a'.repeat(32)
  const receipt = {
    state: 'approval-required',
    operationId: 'bind-operation',
    decision: { id: 'bind-decision', sessionId: null, profileId: 'local-dev' },
  }
  const pending = { state: 'approval-required', attemptId, receipt }
  const qr = { state: 'qr', attemptId, qrPayload: 'session-qr-fixture', expiresAt: '2100-01-01T00:00:00Z' }
  let next = pending as Record<string, unknown>
  let canCancel = false
  const call = vi.fn(async (method: string, _params?: unknown) => {
    switch (method) {
      case 'channels.availability':
        return {
          providers: [
            {
              extension,
              bindingAvailable: true,
              manifest: { id: 'wechat', auth: { modes: ['qr'], sessionBinding: true } },
            },
          ],
        }
      case 'channels.sessionList':
        return { channels: [] }
      case 'channels.auth.start':
        return pending
      case 'channels.auth.poll':
        return next
      case 'channels.auth.cancel':
        return { cancelled: canCancel }
      default:
        throw new Error(`unexpected ${method}`)
    }
  })
  const requestProfileApproval = vi.fn()
  const data = { call, channelCall: call, requestProfileApproval } as unknown as HomePageData
  const render = (id: string) =>
    root.render(
      createElement(
        'div',
        null,
        createElement(SessionChannelCapsule, { data, sessionId: id }),
        createElement(ChannelDialogHost, { data }),
      ),
    )
  const open = async () => {
    await vi.waitFor(() =>
      expect(host.querySelector('[data-testid="session-channel-capsule"]')).not.toBeNull(),
    )
    await act(async () =>
      getByRole(host, 'button', { name: 'Attach a channel to this conversation' }).click(),
    )
    await act(async () => getByRole(document.body, 'button', { name: 'Bind WeChat in Channels' }).click())
    expect(homeNavigation.getSnapshot()).toEqual({ id: 'plugins', selection: { tab: 'channels' } })
    expect(call.mock.calls.some(([method]) => method === 'channels.auth.start')).toBe(false)
    await act(async () => {
      homeNavigation.close()
      openChannelDialog({ sessionQr: { extension, sessionId } })
    })
  }
  try {
    await act(async () => render(sessionId))
    await open()
    await vi.waitFor(() => {
      expect(call).toHaveBeenCalledWith('channels.auth.start', { extension, mode: 'qr', bind })
      expect(requestProfileApproval).toHaveBeenCalledWith(receipt)
      expect(document.querySelector('[data-testid="channel-auth-qr"]')).toBeNull()
      expect(call).toHaveBeenCalledWith('channels.auth.poll', { attemptId, bind })
      expect(requestProfileApproval).toHaveBeenCalledTimes(1)
    })
    next = qr
    await vi.waitFor(() =>
      expect(document.querySelector('[data-testid="channel-auth-qr"] svg')).not.toBeNull(),
    )
    next = { state: 'failed', attemptId, code: 'binding-conflict', message: 'Other session details' }
    await vi.waitFor(() => {
      const error = document.querySelector('[data-testid="channel-auth-error"]')
      expect(error?.textContent).toContain('Unlink it there, then retry.')
      expect(error?.textContent).not.toContain('Other session details')
    })
    next = qr
    await act(async () => getByRole(document.body, 'button', { name: 'Try again' }).click())
    await vi.waitFor(() =>
      expect(document.querySelector('[data-testid="channel-auth-qr"] svg')).not.toBeNull(),
    )
    await act(async () => getByRole(document.body, 'button', { name: 'Cancel' }).click())
    expect(call).toHaveBeenCalledWith('channels.auth.cancel', { attemptId, bind })
    expect(document.querySelector('[data-testid="channel-auth-cancelled"]')).toBeNull()
    const previousLists = call.mock.calls.filter(([method]) => method === 'channels.sessionList').length
    next = { state: 'bound', attemptId, instanceId: 'wechat-linked' }
    await vi.waitFor(() => {
      expect(document.querySelector('[data-testid="channel-session-qr-bound"]')?.textContent).toContain(
        'Send a first message in WeChat',
      )
      expect(call.mock.calls.filter(([method]) => method === 'channels.sessionList').length).toBeGreaterThan(
        previousLists,
      )
    })
    expect(call.mock.calls.some(([method]) => method === 'channels.sessionBind')).toBe(false)

    await act(async () => closeChannelDialog())
    next = pending
    canCancel = true
    call.mockClear()
    await open()
    await vi.waitFor(() => expect(document.body.textContent).toContain('Approve linking WeChat'))
    await act(async () => render('other-session'))
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith('channels.auth.cancel', { attemptId, bind }))
    expect(document.querySelector('.channel-dialog')).toBeNull()
  } finally {
    await act(async () => {
      homeNavigation.close()
      closeChannelDialog()
      root.unmount()
    })
    host.remove()
    document.documentElement.lang = language
  }
})

it('recovers the same WeChat binding attempt and reveals its conversation without leaving Channels', async () => {
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const language = document.documentElement.lang
  document.documentElement.lang = 'en'
  const extension = 'plugin/wechat-dedicated-fixture'
  const attemptId = 'd'.repeat(32)
  const sessionId = 'dedicated-wechat-session'
  const instanceId = 'wechat-dedicated-connection'
  const provider = {
    extension,
    bindingAvailable: true,
    manifest: { id: 'wechat', displayName: 'WeChat', auth: { modes: ['qr'], sessionBinding: true } },
  }
  const receipt = {
    state: 'approval-required',
    operationId: 'native-approval-operation',
    decision: { id: 'wechat-approval', sessionId: null, profileId: 'local-dev' },
  }
  const pending = { state: 'approval-required', attemptId, receipt }
  const qr = {
    state: 'qr',
    attemptId,
    qrPayload: 'dedicated-wechat-qr-fixture',
    expiresAt: '2100-01-01T00:00:00Z',
  }
  const bound = { state: 'bound', attemptId, instanceId, sessionId, created: true }
  let finishLatePoll: (value: typeof bound) => void = () => {}
  const latePoll = new Promise<typeof bound>((resolve) => {
    finishLatePoll = resolve
  })
  let start = () => pending as object
  let poll = () => Promise.resolve<object>(pending)
  const existing = Array.from({ length: 4 }, (_, index) => ({
    id: `existing-wechat-${index}`,
    label: `Existing WeChat bot ${index}`,
    version: 1,
    connection: { channel: 'connected', daemon: 'connected' },
    unavailable: false,
    bindings: [],
  }))
  let instances: object[] = existing
  const call = vi.fn(async (method: string, _params: unknown) => {
    switch (method) {
      case 'channels.overview':
        return { channels: [{ provider, instances }], sessions: [] }
      case 'channels.auth.start':
        return start()
      case 'channels.auth.poll':
        return poll()
      default:
        throw new Error(`unexpected ${method}`)
    }
  })
  const requestProfileApproval = vi.fn()
  const data = { call, channelCall: call, requestProfileApproval } as unknown as HomePageData
  const authScope = () => 'wechat-session-test'
  const openBinding = async () => {
    await act(async () => homeNavigation.open('plugins', { tab: 'channels' }))
    await act(async () => getByRole(host, 'button', { name: 'Bind WeChat' }).click())
  }
  const authStarts = () => call.mock.calls.filter(([method]) => method === 'channels.auth.start')
  try {
    const render = (dialog: boolean) =>
      root.render(
        createElement(
          'div',
          null,
          createElement(ChannelsPanel, { data }),
          dialog ? createElement(ChannelDialogHost, { data, authScope }) : null,
        ),
      )
    await act(async () => render(false))
    await vi.waitFor(() =>
      expect(host.querySelector('[data-testid="channel-provider-wechat"]')).not.toBeNull(),
    )
    await openBinding()
    await act(async () => homeNavigation.open('agents'))
    await act(async () => render(true))
    expect(authStarts()).toHaveLength(0)
    expect(document.querySelector('.channel-dialog')).toBeNull()

    await openBinding()
    await vi.waitFor(() => expect(requestProfileApproval).toHaveBeenCalledWith(receipt))
    expect(requestProfileApproval).toHaveBeenCalledTimes(1)
    expect(document.querySelector('[data-testid="channel-auth-qr"]')).toBeNull()
    const params = authStarts()[0]?.[1]
    expect(params).toEqual({
      extension,
      mode: 'qr',
      bind: { kind: 'new-session', operationId: expect.stringMatching(/^[a-f0-9-]{36}$/u) },
    })

    poll = () => Promise.resolve(qr)
    await vi.waitFor(() =>
      expect(document.querySelector('[data-testid="channel-auth-qr"] svg')).not.toBeNull(),
    )
    poll = () => Promise.resolve({ attemptId, state: 'failed', code: 'binding-unavailable' })
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain('WeChat binding could not be completed.'),
    )
    expect(document.body.textContent).not.toContain('linked to this conversation')
    start = () => qr
    await act(async () => getByRole(document.body, 'button', { name: 'Try again' }).click())
    await vi.waitFor(() =>
      expect(document.querySelector('[data-testid="channel-auth-qr"] svg')).not.toBeNull(),
    )

    poll = () => Promise.reject(new Error('fixture transport failure'))
    await vi.waitFor(() => expect(document.body.textContent).toContain('Binding could not be confirmed.'))
    expect(call.mock.calls.some(([method]) => method === 'channels.auth.cancel')).toBe(false)
    expect(homeNavigation.getSnapshot()).toEqual({ id: 'plugins', selection: { tab: 'channels' } })

    start = () => qr
    const polling = vi.fn(() => latePoll)
    poll = polling
    await act(async () => getByRole(document.body, 'button', { name: 'Try again' }).click())
    await vi.waitFor(() => expect(polling).toHaveBeenCalled())
    expect(authStarts().map((entry) => entry[1])).toEqual([params, params, params])
    expect(call).toHaveBeenCalledWith('channels.auth.poll', {
      attemptId,
      bind: (params as { bind: unknown }).bind,
    })

    await act(async () => homeNavigation.open('agents'))
    await vi.waitFor(() => expect(document.querySelector('.channel-dialog')).toBeNull())
    await act(async () => finishLatePoll(bound))
    expect(homeNavigation.getSnapshot()).toEqual({ id: 'agents' })
    const group = getByRole(host, 'button', { name: 'WeChat connections' })
    await act(async () => group.click())
    expect(group.getAttribute('aria-expanded')).toBe('false')
    start = () => ({ ...bound, created: false })
    instances = [
      ...existing,
      {
        id: instanceId,
        label: 'Fixture WeChat bot',
        version: 1,
        connection: { channel: 'connected', daemon: 'connected' },
        unavailable: false,
        bindings: [
          { sessionId, sessionTitle: 'WeChat assistant', label: 'WeChat', targetId: 'peer', state: 'active' },
        ],
      },
    ]
    const address = location.href
    await openBinding()
    await vi.waitFor(() => {
      expect(document.querySelector('.channel-dialog')).toBeNull()
      expect(homeNavigation.getSnapshot()).toEqual({ id: 'plugins', selection: { tab: 'channels' } })
      expect(location.href).toBe(address)
      expect(group.getAttribute('aria-expanded')).toBe('true')
      const card = host.querySelector<HTMLElement>(`[data-instance-id="${instanceId}"]:not([hidden])`)
      expect(card).not.toBeNull()
      expect(getByRole(card!, 'link', { name: 'Enter conversation' }).getAttribute('href')).toBe(
        `?session=${sessionId}`,
      )
      expect(getByRole(card!, 'link', { name: 'Fixture WeChat bot' }).getAttribute('href')).toBe(
        `?session=${sessionId}`,
      )
    })
    expect(authStarts().map((entry) => entry[1])).toEqual([params, params, params, params])
    expect(call.mock.calls.some(([method]) => method.startsWith('channels.session'))).toBe(false)
  } finally {
    await act(async () => {
      homeNavigation.close()
      closeChannelDialog()
      root.unmount()
    })
    sessionStorage.removeItem(`agnes:wechat-session:${JSON.stringify([authScope(), extension])}`)
    host.remove()
    document.documentElement.lang = language
  }
})

it('renders Scan QR to connect in ConnectionWizard and ChannelSetup, polls through scanned to completed, and auto-fills returned credentialRefs', async () => {
  const writable: Awaited<ReturnType<CredentialsApi['context']>> = {
    profile: 'local-dev',
    clientId: 'test',
    permissions: ['packages.read', 'packages.activate', 'credentials.read', 'credentials.write'],
    readOnly: false,
  }
  const contextSpy = vi.spyOn(CredentialsApi.prototype, 'context').mockResolvedValue(writable)
  const listSpy = vi.spyOn(CredentialsApi.prototype, 'list').mockResolvedValue([])
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const language = document.documentElement.lang
  document.documentElement.lang = 'en'
  const attemptId = 'a'.repeat(32)
  const returnedRef = 'secret://wechat/ch-wechat-1234abcd-bottoken'
  const provider = {
    extension: 'plugin/wechat',
    packageId: '@acme/wechat',
    rowId: 'wechat',
    bindingAvailable: true,
    configSchema: { type: 'object', properties: {} },
    manifest: {
      id: 'wechat',
      displayName: 'WeChat',
      version: '1.0.0',
      connection: { modes: ['longpoll'] as const, default: 'longpoll' as const },
      capabilities: { edit: false, card: false, thread: false, attachment: true },
      credentials: { required: ['botToken'], optional: [], exposes: [] },
      limits: { textChars: 4000, cardBytes: 8192, editWindowMs: 0 },
      events: { supported: ['message'] as const },
      auth: {
        modes: ['qr', 'credentials'] as const,
        default: 'qr' as const,
        credentialKeys: ['botToken'],
      },
    },
  }
  let pollCount = 0
  const configuredInputs: Record<string, unknown>[] = []
  const call = vi.fn(async (method: string, params?: unknown) => {
    if (method === 'channels.overview')
      return {
        sessions: [],
        channels: [{ provider, configurationRevision: 'rev-qr-1', instances: [] }],
      }
    if (method === 'channels.context')
      return {
        sessionId: 'sess-qr',
        title: 'QR Session',
        workspace: '/work/qr',
        agent: 'default',
        agentTitle: { en: 'General assistant', 'zh-CN': '通用助手' },
        instanceId: 's-1234567890ab-abcdef',
      }
    if (method === 'channels.auth.start') {
      pollCount = 0
      return {
        attemptId,
        state: 'qr',
        qrPayload: 'https://auth.example.com/qr/login-42',
        expiresAt: '2026-12-03T15:00:00.000Z',
        hint: 'Scan with WeChat',
      }
    }
    if (method === 'channels.auth.poll') {
      pollCount++
      if (pollCount === 1) return { attemptId, state: 'scanned', hint: 'Confirm on phone' }
      return {
        attemptId,
        state: 'completed',
        credentialRefs: { botToken: returnedRef },
        accountMeta: { accountId: 'wx-1', displayName: 'Alice WeChat' },
      }
    }
    if (method === 'channels.auth.cancel') return { cancelled: true }
    if (method === 'channels.configureConnection' || method === 'channels.configure') {
      configuredInputs.push(params as Record<string, unknown>)
      return { receipt: { state: 'completed', operationId: 'op-qr' }, instanceId: 'bot-wechat-1' }
    }
    throw new Error(`unexpected ${method}`)
  })
  const data = {
    call,
    channelCall: call,
    sessionId: () => undefined,
    openSettings: vi.fn(),
  } as unknown as HomePageData
  try {
    // 1. Test ConnectionWizard via ChannelsPanel + ChannelDialogHost
    await act(async () =>
      root.render(
        createElement(
          'div',
          null,
          createElement(ChannelsPanel, { data }),
          createElement(ChannelDialogHost, { data }),
        ),
      ),
    )
    await vi.waitFor(() => expect(host.querySelector('.channel-group-shell')).not.toBeNull())
    const addBtn = getByRole(host, 'button', { name: 'Add connection: WeChat' })
    await act(async () => addBtn.click())

    // Mode selector renders Scan QR to connect and starts QR auth, rendering local SVG QR code
    await vi.waitFor(() => {
      expect(host.textContent).toContain('Scan QR to connect')
      expect(host.querySelector('[data-testid="channel-auth-qr"] svg')).not.toBeNull()
    })

    // Polls through scanned -> completed and auto-fills label & credentialRefs
    await vi.waitFor(
      () => {
        expect(host.querySelector('[data-testid="channel-auth-completed"]')).not.toBeNull()
        const labelInput = host.querySelector<HTMLInputElement>('[data-testid="channel-connection-label"]')
        expect(labelInput?.value).toBe('Alice WeChat')
      },
      { timeout: 5000 },
    )

    const createBtn = getByRole(host, 'button', { name: 'Create connection' })
    await act(async () => createBtn.click())
    await vi.waitFor(() => expect(configuredInputs).toHaveLength(1))
    expect(configuredInputs[0]?.credentialRefs).toEqual({ botToken: returnedRef })
    expect(configuredInputs[0]?.label).toBe('Alice WeChat')
    closeChannelDialog()

    // 2. Test ChannelSetup directly
    const group = {
      provider,
      configurationRevision: 'rev-qr-1',
      instances: [],
    }
    await act(async () =>
      root.render(
        createElement(ChannelSetup, {
          data,
          group: group as never,
          sessionId: 'sess-qr',
          credentials: [],
          zh: false,
        }),
      ),
    )
    await vi.waitFor(
      () => {
        expect(host.textContent).toContain('Scan QR to connect')
        expect(host.querySelector('[data-testid="channel-auth-completed"]')).not.toBeNull()
      },
      { timeout: 5000 },
    )
    const connectBtn = getByRole(host, 'button', { name: 'Connect and continue' })
    await act(async () => connectBtn.click())
    await vi.waitFor(() => expect(configuredInputs).toHaveLength(2))
    expect(configuredInputs[1]?.credentialRefs).toEqual({ botToken: returnedRef })
  } finally {
    closeChannelDialog()
    await act(async () => root.unmount())
    host.remove()
    contextSpy.mockRestore()
    listSpy.mockRestore()
    document.documentElement.lang = language
  }
})

it('renders localized degraded and auth-expired status badges with re-authentication guidance', async () => {
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const language = document.documentElement.lang
  const overview = {
    sessions: [],
    channels: [
      {
        provider: {
          extension: 'plugin/wechat',
          packageId: '@agnes/channel-wechat',
          rowId: 'ext:wechat',
          manifest: { id: 'wechat', displayName: 'WeChat', auth: { modes: ['qr'], sessionBinding: true } },
          configSchema: { type: 'object', properties: {} },
          bindingAvailable: true,
        },
        configurationRevision: 'rev-state-1',
        instances: [
          {
            id: 'bot-degraded',
            label: 'Degraded Bot',
            mode: 'shared',
            version: 1,
            credentialRefs: { botToken: 'secret://wechat/a' },
            allowFrom: [],
            requireMention: true,
            connection: { channel: 'degraded', daemon: 'connected', reasonCode: 'poll-lag' },
            unavailable: false,
            bindings: [],
          },
          {
            id: 'bot-expired',
            label: 'Expired Bot',
            mode: 'shared',
            version: 1,
            credentialRefs: { botToken: 'secret://wechat/b' },
            allowFrom: [],
            requireMention: true,
            connection: { channel: 'auth-expired', daemon: 'connected', reasonCode: 'token-revoked' },
            unavailable: false,
            bindings: [
              {
                sessionId: 'original-wechat-session',
                sessionTitle: 'Original conversation',
                targetId: 'existing-peer',
                label: 'Verified private chat',
                state: 'active',
              },
            ],
          },
        ],
      },
    ],
  }
  const call = vi.fn(async (method: string, _params: unknown) => {
    if (method === 'channels.auth.start') {
      return {
        attemptId: 'c'.repeat(32),
        state: 'bound',
        instanceId: 'bot-expired',
        sessionId: 'original-wechat-session',
      }
    }
    return overview
  })
  const data = { call, channelCall: call, sessionId: () => undefined } as unknown as HomePageData
  const render = (pageData: HomePageData) =>
    root.render(
      createElement(
        'div',
        null,
        createElement(ChannelsPanel, { data: pageData }),
        createElement(ChannelDialogHost, { data: pageData }),
      ),
    )
  try {
    document.documentElement.lang = 'en'
    await act(async () => render(data))
    await vi.waitFor(() => expect(host.querySelectorAll('.channel-connection')).toHaveLength(2))
    const degradedRow = host.querySelector<HTMLElement>('[data-instance-id="bot-degraded"]')!
    const expiredRow = host.querySelector<HTMLElement>('[data-instance-id="bot-expired"]')!
    const degradedBadge = degradedRow.querySelector<HTMLElement>('.agnes-ui-badge')!
    const expiredBadge = expiredRow.querySelector<HTMLElement>('.agnes-ui-badge')!
    expect(degradedBadge.textContent).toBe('Degraded')
    expect(degradedBadge.dataset.tone).toBe('warn')
    expect(expiredBadge.textContent).toBe('Auth expired')
    expect(expiredBadge.dataset.tone).toBe('bad')
    await act(async () => getByRole(expiredRow, 'button', { name: 'Re-authorize WeChat' }).click())
    await vi.waitFor(() => {
      expect(call).toHaveBeenCalledWith('channels.auth.start', {
        extension: 'plugin/wechat',
        mode: 'qr',
        bind: { sessionId: 'original-wechat-session', instanceId: 'bot-expired' },
      })
      expect(document.body.textContent).toContain(
        'WeChat authorization has been renewed for the linked conversation.',
      )
    })
    await act(async () => closeChannelDialog())

    document.documentElement.lang = 'zh-CN'
    await act(async () => render({ ...data }))
    await vi.waitFor(() => expect(host.textContent).toContain('认证已过期'))
    expect(host.querySelector('[data-instance-id="bot-degraded"] .agnes-ui-badge')?.textContent).toBe(
      '连接降级',
    )
    expect(host.querySelector('[data-instance-id="bot-expired"] .agnes-ui-badge')?.textContent).toBe(
      '认证已过期',
    )
    const card = host.querySelector<HTMLElement>('[data-instance-id="bot-expired"]')!
    expect(getByRole(card, 'button', { name: '重新授权微信' })).toBeTruthy()
    expect(getByRole(card, 'link', { name: '进入对话' }).getAttribute('href')).toBe(
      '?session=original-wechat-session',
    )
  } finally {
    await act(async () => {
      closeChannelDialog()
      root.unmount()
    })
    host.remove()
    document.documentElement.lang = language
  }
})

it('renders default-off readHistory and postMessage capability toggles in the session channel popover, sends sessionUpdate on toggle, and disables readHistory when adapter lacks read capability', async () => {
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const language = document.documentElement.lang
  document.documentElement.lang = 'en'
  let version = 2
  const feishuCaps = { readHistory: false, postMessage: false }
  const targetA = 'a'.repeat(32)
  const targetB = 'b'.repeat(32)
  const channelCall = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    if (method === 'channels.availability') {
      return {
        providers: [
          {
            extension: 'plugin/feishu',
            packageId: '@test/feishu',
            rowId: 'feishu',
            bindingAvailable: true,
            configSchema: {},
            manifest: { id: 'feishu', displayName: 'Feishu', credentials: { required: [], optional: [] } },
          },
          {
            extension: 'plugin/webhook',
            packageId: '@test/webhook',
            rowId: 'webhook',
            bindingAvailable: true,
            configSchema: {},
            manifest: { id: 'webhook', displayName: 'Webhook', credentials: { required: [], optional: [] } },
          },
        ],
        installedChannels: [
          { packageId: '@test/feishu', state: 'active', displayName: 'Feishu' },
          { packageId: '@test/webhook', state: 'active', displayName: 'Webhook' },
        ],
      }
    }
    if (method === 'channels.sessionList') {
      return {
        channels: [
          {
            extension: 'plugin/feishu',
            providerId: 'feishu',
            instances: [
              {
                id: 'bot-feishu-1',
                label: 'Ops Bot',
                version,
                connection: { channel: 'connected', daemon: 'connected' },
                adapterCapabilities: {
                  read: { messages: false, threads: false, history: true, chats: true, members: false },
                  send: true,
                },
                targets: [],
                bindings: [
                  {
                    targetId: targetA,
                    label: 'Release Room',
                    mode: 'context-only',
                    verbosity: 'concise',
                    capabilities: { ...feishuCaps },
                    state: 'active',
                  },
                ],
              },
            ],
          },
          {
            extension: 'plugin/webhook',
            providerId: 'webhook',
            instances: [
              {
                id: 'bot-webhook-1',
                label: 'Notify Bot',
                version: 1,
                connection: { channel: 'connected', daemon: 'connected' },
                adapterCapabilities: {
                  read: { messages: false, threads: false, history: false, chats: false, members: false },
                  send: true,
                },
                targets: [],
                bindings: [
                  {
                    targetId: targetB,
                    label: 'Alert Hook',
                    mode: 'notify-approve',
                    verbosity: 'concise',
                    state: 'active',
                  },
                ],
              },
            ],
          },
        ],
      }
    }
    if (method === 'channels.sessionUpdate') {
      version++
      const nextCaps = params?.capabilities as { readHistory?: boolean; postMessage?: boolean } | undefined
      if (nextCaps?.readHistory !== undefined) feishuCaps.readHistory = nextCaps.readHistory
      if (nextCaps?.postMessage !== undefined) feishuCaps.postMessage = nextCaps.postMessage
      return { version, bindings: [] }
    }
    throw new Error(`unexpected ${method}`)
  })
  const data = {
    call: channelCall,
    channelCall,
  } as unknown as Pick<HomePageData, 'call' | 'channelCall'>
  try {
    await act(async () =>
      root.render(createElement(SessionChannelCapsule, { sessionId: 'sess-cap-1', data })),
    )
    const capsule = await vi.waitFor(() => {
      const btn = host.querySelector<HTMLButtonElement>('[data-testid="session-channel-capsule"]')
      expect(btn).not.toBeNull()
      expect(btn?.textContent).toContain('Release Room')
      return btn!
    })
    await act(async () => capsule.click())
    await vi.waitFor(() =>
      expect(document.querySelector('[data-testid="session-channel-popover"]')).not.toBeNull(),
    )

    const bindingCards = [...document.querySelectorAll<HTMLElement>('[data-testid="channel-active-binding"]')]
    expect(bindingCards).toHaveLength(2)
    const [feishuCard, webhookCard] = bindingCards as [HTMLElement, HTMLElement]

    // English labels & default-off checkboxes for Feishu (adapter supports readHistory)
    expect(feishuCard.textContent).toContain('Allow agent to read chat context')
    expect(feishuCard.textContent).toContain('Allow agent to request posting')
    const feishuRead = feishuCard.querySelector<HTMLInputElement>(
      '[data-testid="channel-capability-read-history"]',
    )
    const feishuPost = feishuCard.querySelector<HTMLInputElement>(
      '[data-testid="channel-capability-post-message"]',
    )
    expect(feishuRead).not.toBeNull()
    expect(feishuPost).not.toBeNull()
    expect(feishuRead?.checked).toBe(false)
    expect(feishuRead?.disabled).toBe(false)
    expect(feishuPost?.checked).toBe(false)
    expect(feishuPost?.disabled).toBe(false)

    // Webhook adapter does not support read -> readHistory checkbox disabled with hint, postMessage still enabled
    const webhookRead = webhookCard.querySelector<HTMLInputElement>(
      '[data-testid="channel-capability-read-history"]',
    )
    const webhookPost = webhookCard.querySelector<HTMLInputElement>(
      '[data-testid="channel-capability-post-message"]',
    )
    expect(webhookRead?.checked).toBe(false)
    expect(webhookRead?.disabled).toBe(true)
    expect(webhookCard.querySelector('[data-testid="channel-capability-read-unsupported"]')).not.toBeNull()
    expect(webhookPost?.disabled).toBe(false)

    // Toggling readHistory sends channels.sessionUpdate with capabilities: { readHistory: true }
    await act(async () => feishuRead!.click())
    await vi.waitFor(() =>
      expect(channelCall).toHaveBeenCalledWith(
        'channels.sessionUpdate',
        expect.objectContaining({
          sessionId: 'sess-cap-1',
          extension: 'plugin/feishu',
          instanceId: 'bot-feishu-1',
          targetId: targetA,
          capabilities: { readHistory: true },
          expectedVersion: 2,
        }),
      ),
    )

    // Toggling postMessage sends channels.sessionUpdate with capabilities: { postMessage: true }
    await vi.waitFor(() => {
      const updated = document.querySelector<HTMLInputElement>(
        '[data-testid="channel-active-binding"] [data-testid="channel-capability-read-history"]',
      )
      expect(updated?.checked).toBe(true)
      expect(updated?.disabled).toBe(false)
    })
    const postNow = document.querySelector<HTMLInputElement>(
      '[data-testid="channel-active-binding"] [data-testid="channel-capability-post-message"]',
    )
    await act(async () => postNow!.click())
    await vi.waitFor(() =>
      expect(channelCall).toHaveBeenCalledWith(
        'channels.sessionUpdate',
        expect.objectContaining({
          sessionId: 'sess-cap-1',
          extension: 'plugin/feishu',
          instanceId: 'bot-feishu-1',
          targetId: targetA,
          capabilities: { postMessage: true },
          expectedVersion: 3,
        }),
      ),
    )

    // Localized zh-CN labels
    await act(async () => {
      document.documentElement.lang = 'zh-CN'
    })
    await vi.waitFor(() => {
      const popover = document.querySelector('[data-testid="session-channel-popover"]')
      expect(popover?.textContent).toContain('允许智能体读取聊天上下文')
      expect(popover?.textContent).toContain('允许智能体请求发送消息')
    })
  } finally {
    resetDraftChannelRuntime()
    await act(async () => root.unmount())
    host.remove()
    document.documentElement.lang = language
  }
})

it('preserves busy lock across queued approval auto-resume in ConnectionWizard and ChannelSetup without concurrent RPCs', async () => {
  const writable: Awaited<ReturnType<CredentialsApi['context']>> = {
    profile: 'local-dev',
    clientId: 'test',
    permissions: ['packages.read', 'packages.activate', 'credentials.read', 'credentials.write'],
    readOnly: false,
  }
  const contextSpy = vi.spyOn(CredentialsApi.prototype, 'context').mockResolvedValue(writable)
  const listSpy = vi.spyOn(CredentialsApi.prototype, 'list').mockResolvedValue([])
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const language = document.documentElement.lang
  document.documentElement.lang = 'en'
  const provider = {
    extension: 'plugin/feishu',
    bindingAvailable: true,
    configSchema: { type: 'object', properties: {} },
    manifest: { id: 'feishu', displayName: 'Feishu', credentials: { required: [], optional: [] } },
  }
  const deferreds: Array<(value: unknown) => void> = []
  let callCount = 0
  const call = vi.fn((method: string) => {
    if (method === 'channels.context') {
      return Promise.resolve({
        sessionId: 'sess-resume',
        title: 'Resume Session',
        workspace: '/work/resume',
        agent: 'default',
        agentTitle: { en: 'General assistant', 'zh-CN': '通用助手' },
        instanceId: 's-1234567890ab-abcdef',
      })
    }
    if (method === 'channels.configureConnection' || method === 'channels.configure') {
      callCount++
      if (callCount === 1) {
        return Promise.resolve({
          receipt: {
            state: 'approval-required',
            operationId: 'op-1',
            decision: { id: 'dec-1', revision: 1 },
          },
          instanceId: 'bot-resume-1',
        })
      }
      return new Promise((resolve) => {
        deferreds.push(resolve)
      })
    }
    throw new Error(`unexpected ${method}`)
  })
  const data = {
    call,
    channelCall: call,
    requestProfileApproval: vi.fn(),
    openSettings: vi.fn(),
  } as unknown as HomePageData
  const group = { provider, configurationRevision: 'rev-1', instances: [] }
  try {
    // 1. ConnectionWizard
    await act(async () =>
      root.render(
        createElement(ConnectionWizard, {
          data,
          group: group as never,
          credentials: [],
          zh: false,
          onRefresh: vi.fn(),
        }),
      ),
    )
    const createBtn = () =>
      [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        ['Create connection', 'Continue creating'].includes(b.textContent?.trim() ?? ''),
      )!
    await act(async () => createBtn().click())
    await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(1))

    // Start 2nd attempt (deferred), fire DECISIONS_CHANGED mid-flight to set queuedResume = true.
    await act(async () => createBtn().click())
    expect(deferreds).toHaveLength(1)
    await act(async () =>
      window.dispatchEvent(new CustomEvent(DECISIONS_CHANGED, { detail: { decisionId: 'dec-1' } })),
    )

    // Resolve 2nd attempt as approval-required -> triggers iterative auto-resume (3rd call) while keeping busy lock!
    await act(async () =>
      deferreds[0]!({
        receipt: { state: 'approval-required', operationId: 'op-1', decision: { id: 'dec-1', revision: 1 } },
        instanceId: 'bot-resume-1',
      }),
    )
    await vi.waitFor(() => expect(deferreds).toHaveLength(2))
    // Lock must STILL be held while 3rd call is in flight: button stays disabled and clicking cannot start a 4th RPC!
    expect(createBtn().disabled).toBe(true)
    await act(async () => createBtn().click())
    expect(deferreds).toHaveLength(2)

    await act(async () =>
      deferreds[1]!({ receipt: { state: 'completed', operationId: 'op-1' }, instanceId: 'bot-resume-1' }),
    )
    await vi.waitFor(() => expect(host.textContent).toContain('bot-resume-1'))

    // 2. ChannelSetup
    deferreds.length = 0
    callCount = 0
    call.mockClear()
    await act(async () =>
      root.render(
        createElement(ChannelSetup, {
          data,
          group: group as never,
          sessionId: 'sess-resume',
          credentials: [],
          zh: false,
        }),
      ),
    )
    const connectBtn = () =>
      [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        ['Connect and continue', 'Continue connecting'].includes(b.textContent?.trim() ?? ''),
      )!
    await vi.waitFor(() => expect(connectBtn().disabled).toBe(false))
    await act(async () => connectBtn().click())
    await vi.waitFor(() =>
      expect(call.mock.calls.filter(([m]) => m === 'channels.configure')).toHaveLength(1),
    )
    await act(async () => connectBtn().click())
    expect(deferreds).toHaveLength(1)
    await act(async () =>
      window.dispatchEvent(new CustomEvent(DECISIONS_CHANGED, { detail: { decisionId: 'dec-1' } })),
    )
    await act(async () =>
      deferreds[0]!({
        receipt: { state: 'approval-required', operationId: 'op-1', decision: { id: 'dec-1', revision: 1 } },
        instanceId: 's-1234567890ab-abcdef',
      }),
    )
    await vi.waitFor(() => expect(deferreds).toHaveLength(2))
    expect(connectBtn().disabled).toBe(true)
    await act(async () => connectBtn().click())
    expect(deferreds).toHaveLength(2)
  } finally {
    await act(async () => root.unmount())
    host.remove()
    contextSpy.mockRestore()
    listSpy.mockRestore()
    document.documentElement.lang = language
  }
})

it('fences ChannelAuthFlow async cancel/poll races, renders single-mode cancelled retry UI, and blocks double verify-code submit', async () => {
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const language = document.documentElement.lang
  document.documentElement.lang = 'en'
  let startCount = 0
  let rejectPoll!: (error: Error) => void
  let resolveSubmit!: (value: unknown) => void
  const call = vi.fn((method: string) => {
    if (method === 'channels.auth.start') {
      startCount++
      if (startCount === 1) {
        return Promise.resolve({
          attemptId: 'attempt-1',
          state: 'qr',
          qrPayload: 'https://auth.example.com/qr/1',
          expiresAt: '2099-01-01T00:00:00.000Z',
        })
      }
      return Promise.resolve({
        attemptId: 'attempt-2',
        state: 'verify-code',
        prompt: 'Enter code',
        minLength: 4,
        maxLength: 8,
      })
    }
    if (method === 'channels.auth.poll') {
      return new Promise((_, reject) => {
        rejectPoll = reject
      })
    }
    if (method === 'channels.auth.submitCode') {
      return new Promise((resolve) => {
        resolveSubmit = resolve
      })
    }
    if (method === 'channels.auth.cancel') return Promise.resolve({ cancelled: true })
    throw new Error(`unexpected ${method}`)
  })
  const singleModeProvider = {
    extension: 'plugin/qr-only',
    packageId: '@acme/qr-only',
    rowId: 'qr-only',
    bindingAvailable: true,
    configSchema: {},
    manifest: {
      id: 'qr-only',
      displayName: 'QR Only',
      credentials: { required: ['token'], optional: [] },
      auth: { modes: ['qr'] as const, default: 'qr' as const, credentialKeys: ['token'] },
    },
  }
  const onCompleted = vi.fn()
  try {
    await act(async () =>
      root.render(
        createElement(ChannelAuthSection, {
          call: call as never,
          provider: singleModeProvider as never,
          authMode: 'qr',
          zh: false,
          onAuthModeChange: vi.fn(),
          onCompleted,
          onRestart: vi.fn(),
        }),
      ),
    )
    await vi.waitFor(() => expect(host.querySelector('[data-testid="channel-auth-qr"]')).not.toBeNull())
    // Wait until poll is in-flight, then cancel on a single-mode provider.
    await vi.waitFor(() => expect(rejectPoll).toBeTypeOf('function'), { timeout: 2000 })
    const cancelBtn = getByRole(host, 'button', { name: 'Cancel' })
    await act(async () => cancelBtn.click())

    // Single-mode cancel renders clean cancelled state with Retry (not a dead-end QR card).
    expect(host.querySelector('[data-testid="channel-auth-cancelled"]')).not.toBeNull()
    expect(host.querySelector('[data-testid="channel-auth-qr"]')).toBeNull()

    // Stale in-flight poll rejecting AFTER cancel must be ignored (must not overwrite with error banner).
    await act(async () => rejectPoll(new Error('cancelled on server')))
    expect(host.querySelector('[data-testid="channel-auth-error"]')).toBeNull()
    expect(host.querySelector('[data-testid="channel-auth-cancelled"]')).not.toBeNull()

    // Clicking Retry starts attempt-2 (verify-code step).
    const retryBtn = getByRole(host, 'button', { name: 'Try again' })
    await act(async () => retryBtn.click())
    await vi.waitFor(() => expect(host.querySelector('[data-testid="channel-auth-verify"]')).not.toBeNull())

    const codeInput = host.querySelector<HTMLInputElement>('[data-testid="channel-auth-code-input"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(codeInput, '123456')
      codeInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    // Double-clicking Verify synchronously dispatches ONLY ONE channels.auth.submitCode RPC.
    const verifyBtn = getByRole(host, 'button', { name: 'Verify' })
    await act(async () => {
      verifyBtn.click()
      verifyBtn.click()
    })
    expect(call.mock.calls.filter(([m]) => m === 'channels.auth.submitCode')).toHaveLength(1)
    await act(async () =>
      resolveSubmit({
        attemptId: 'attempt-2',
        state: 'completed',
        credentialRefs: { token: 'secret://qr/tok' },
      }),
    )
    await vi.waitFor(() => expect(onCompleted).toHaveBeenCalledTimes(1))
  } finally {
    await act(async () => root.unmount())
    host.remove()
    document.documentElement.lang = language
  }
})

it('coalesces mid-flight CHANNELS_CHANGED events in useChannelOverview and discards stale overview responses', async () => {
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const language = document.documentElement.lang
  document.documentElement.lang = 'en'
  const resolvers: Array<(value: unknown) => void> = []
  const makeOverview = (label: string) => ({
    sessions: [],
    channels: [
      {
        provider: {
          extension: 'plugin/feishu',
          manifest: { id: 'feishu', displayName: 'Feishu' },
          bindingAvailable: true,
        },
        instances: [
          {
            id: 'bot-1',
            label,
            version: 1,
            connection: { channel: 'connected', daemon: 'connected' },
            unavailable: false,
            bindings: [],
          },
        ],
      },
    ],
  })
  const call = vi.fn(
    () =>
      new Promise((resolve) => {
        resolvers.push(resolve)
      }),
  )
  const data = { call, channelCall: call, sessionId: () => undefined } as unknown as HomePageData
  try {
    await act(async () => root.render(createElement(ChannelsPanel, { data })))
    await vi.waitFor(() => expect(resolvers).toHaveLength(1))

    // Event arrives while first overview poll is still in-flight!
    await act(async () => window.dispatchEvent(new Event(CHANNELS_CHANGED)))
    // First response resolves with stale label -> must be discarded AND immediately issue trailing refresh!
    await act(async () => resolvers[0]!(makeOverview('Stale Bot')))
    await vi.waitFor(() => expect(resolvers).toHaveLength(2))
    expect(host.textContent).not.toContain('Stale Bot')

    await act(async () => resolvers[1]!(makeOverview('Fresh Bot')))
    await vi.waitFor(() => expect(host.textContent).toContain('Fresh Bot'))
  } finally {
    await act(async () => root.unmount())
    host.remove()
    document.documentElement.lang = language
  }
})

it('syncs InstanceForm allowFromText when switching bot instances in ChannelSetup', async () => {
  const writable: Awaited<ReturnType<CredentialsApi['context']>> = {
    profile: 'local-dev',
    clientId: 'test',
    permissions: ['packages.read', 'packages.activate', 'credentials.read', 'credentials.write'],
    readOnly: false,
  }
  const contextSpy = vi.spyOn(CredentialsApi.prototype, 'context').mockResolvedValue(writable)
  const listSpy = vi.spyOn(CredentialsApi.prototype, 'list').mockResolvedValue([])
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const language = document.documentElement.lang
  document.documentElement.lang = 'en'
  const provider = {
    extension: 'plugin/feishu',
    bindingAvailable: true,
    configSchema: { type: 'object', properties: {} },
    manifest: { id: 'feishu', displayName: 'Feishu', credentials: { required: [], optional: [] } },
  }
  const group = {
    provider,
    configurationRevision: 'rev-switch',
    instances: [
      {
        id: 'bot-a',
        workspace: '/work/a',
        agent: 'default',
        version: 1,
        credentialRefs: {},
        config: {},
        allowFrom: ['alice'],
        requireMention: true,
        bindings: [],
        unavailable: false,
      },
      {
        id: 'bot-b',
        workspace: '/work/b',
        agent: 'default',
        version: 1,
        credentialRefs: {},
        config: {},
        allowFrom: ['bob', 'carol'],
        requireMention: true,
        bindings: [],
        unavailable: false,
      },
    ],
  }
  const call = vi.fn(async (method: string, params?: { instanceId?: string }) => {
    if (method === 'channels.context') {
      return {
        sessionId: 'sess-switch',
        title: 'Switch Session',
        workspace: '/work/switch',
        agent: 'default',
        agentTitle: { en: 'General assistant', 'zh-CN': '通用助手' },
        instanceId: params?.instanceId ?? 's-new-1',
      }
    }
    throw new Error(`unexpected ${method}`)
  })
  const data = { call, channelCall: call, openSettings: vi.fn() } as unknown as HomePageData
  try {
    await act(async () =>
      root.render(
        createElement(ChannelSetup, {
          data,
          group: group as never,
          sessionId: 'sess-switch',
          credentials: [],
          zh: false,
        }),
      ),
    )
    await vi.waitFor(() => expect(host.querySelector('.channel-session-summary')).not.toBeNull())

    const openAndReadAllowFrom = async () => {
      await vi.waitFor(() => expect(host.querySelector('.channel-session-summary')).not.toBeNull())
      const advBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        b.textContent?.includes('Advanced settings'),
      )
      if (advBtn && advBtn.getAttribute('aria-expanded') === 'false') {
        await act(async () => advBtn.click())
      }
      const allowInput = host.querySelector<HTMLInputElement>('input[id$="-allowFrom"]')
      return allowInput?.value
    }
    expect(await openAndReadAllowFrom()).toBe('')

    const selectInstance = async (labelText: string) => {
      const trigger = host.querySelector<HTMLElement>('.channel-reuse input')!
      await act(async () => {
        trigger.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
      })
      const option = await vi.waitFor(() => {
        const node = [...document.querySelectorAll<HTMLElement>('.ant-select-item-option')].find((item) =>
          item.textContent?.includes(labelText),
        )
        expect(node).toBeTruthy()
        return node!
      })
      await act(async () => option.click())
    }

    await selectInstance('bot-a')
    await vi.waitFor(async () => expect(await openAndReadAllowFrom()).toBe('alice'))

    await selectInstance('bot-b')
    await vi.waitFor(async () => expect(await openAndReadAllowFrom()).toBe('bob,carol'))
  } finally {
    await act(async () => root.unmount())
    host.remove()
    contextSpy.mockRestore()
    listSpy.mockRestore()
    document.documentElement.lang = language
  }
})

it('cancels and unmounts active QR card on channels.auth.poll rejection so Host auth slots do not leak', async () => {
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const language = document.documentElement.lang
  document.documentElement.lang = 'en'
  let rejectPoll!: (error: Error) => void
  const call = vi.fn((method: string) => {
    if (method === 'channels.auth.start') {
      return Promise.resolve({
        attemptId: 'attempt-poll-fail',
        state: 'qr',
        qrPayload: 'https://auth.example.com/qr/poll-fail',
        expiresAt: '2099-01-01T00:00:00.000Z',
      })
    }
    if (method === 'channels.auth.poll') {
      return new Promise((_, reject) => {
        rejectPoll = reject
      })
    }
    if (method === 'channels.auth.cancel') return Promise.resolve({ cancelled: true })
    throw new Error(`unexpected ${method}`)
  })
  const provider = {
    extension: 'plugin/wechat',
    packageId: '@acme/wechat',
    rowId: 'wechat',
    bindingAvailable: true,
    configSchema: {},
    manifest: {
      id: 'wechat',
      displayName: 'WeChat',
      credentials: { required: ['token'], optional: [] },
      auth: { modes: ['qr', 'credentials'] as const, default: 'qr' as const, credentialKeys: ['token'] },
    },
  }
  try {
    await act(async () =>
      root.render(
        createElement(ChannelAuthSection, {
          call: call as never,
          provider: provider as never,
          authMode: 'qr',
          zh: false,
          onAuthModeChange: vi.fn(),
          onCompleted: vi.fn(),
          onRestart: vi.fn(),
        }),
      ),
    )
    await vi.waitFor(() => expect(host.querySelector('[data-testid="channel-auth-qr"]')).not.toBeNull())
    await vi.waitFor(() => expect(rejectPoll).toBeTypeOf('function'), { timeout: 2000 })

    // Poll rejects -> must cancel the Host attempt, unmount QR card, and display error with retry!
    await act(async () => rejectPoll(new Error('network reset')))
    await vi.waitFor(() => expect(host.querySelector('[data-testid="channel-auth-error"]')).not.toBeNull())
    expect(host.querySelector('[data-testid="channel-auth-qr"]')).toBeNull()
    expect(call).toHaveBeenCalledWith('channels.auth.cancel', { attemptId: 'attempt-poll-fail' })

    // Unmounting after poll failure must NOT double-cancel the already-cancelled attempt.
    await act(async () => root.unmount())
    expect(call.mock.calls.filter(([m]) => m === 'channels.auth.cancel')).toHaveLength(1)
  } finally {
    host.remove()
    document.documentElement.lang = language
  }
})

it('clears stale queuedResume on error exits, resets authMode/authCompletedMeta on source switch, and preserves ChannelSetup bind phase across language/onStage changes', async () => {
  const writable: Awaited<ReturnType<CredentialsApi['context']>> = {
    profile: 'local-dev',
    clientId: 'test',
    permissions: ['packages.read', 'packages.activate', 'credentials.read', 'credentials.write'],
    readOnly: false,
  }
  const contextSpy = vi.spyOn(CredentialsApi.prototype, 'context').mockResolvedValue(writable)
  const listSpy = vi.spyOn(CredentialsApi.prototype, 'list').mockResolvedValue([])
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const language = document.documentElement.lang
  document.documentElement.lang = 'en'

  const qrProvider = {
    extension: 'plugin/wechat',
    bindingAvailable: true,
    configSchema: { type: 'object', properties: {} },
    manifest: {
      id: 'wechat',
      displayName: 'WeChat',
      credentials: { required: [], optional: [] },
      auth: { modes: ['qr', 'credentials'] as const, default: 'qr' as const, credentialKeys: [] },
    },
  }
  const simpleProvider = {
    extension: 'plugin/feishu',
    bindingAvailable: true,
    configSchema: { type: 'object', properties: {} },
    manifest: { id: 'feishu', displayName: 'Feishu', credentials: { required: [], optional: [] } },
  }

  // 1. Finding 8a: ConnectionWizard clears stale queuedResume on error exit.
  const wizardDeferreds: Array<{ resolve: (v: unknown) => void; reject: (e: Error) => void }> = []
  const wizardCall = vi.fn((method: string) => {
    if (method === 'channels.configureConnection') {
      return new Promise((resolve, reject) => {
        wizardDeferreds.push({ resolve, reject })
      })
    }
    throw new Error(`unexpected ${method}`)
  })
  const wizardData = {
    call: wizardCall,
    channelCall: wizardCall,
    requestProfileApproval: vi.fn(),
    openSettings: vi.fn(),
  } as unknown as HomePageData

  try {
    await act(async () =>
      root.render(
        createElement(ConnectionWizard, {
          data: wizardData,
          group: { provider: simpleProvider, configurationRevision: 'rev-q', instances: [] } as never,
          credentials: [],
          zh: false,
          onRefresh: vi.fn(),
        }),
      ),
    )
    const wizardBtn = () =>
      [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        ['Create connection', 'Continue creating'].includes(b.textContent?.trim() ?? ''),
      )!
    // First attempt -> approval-required so auto-resume listener becomes active.
    await act(async () => wizardBtn().click())
    await act(async () =>
      wizardDeferreds[0]!.resolve({
        receipt: { state: 'approval-required', operationId: 'op-q', decision: { id: 'dec-q', revision: 1 } },
        instanceId: 'bot-q',
      }),
    )
    // Second attempt in-flight, fire DECISIONS_CHANGED to set queuedResume = true, then REJECT!
    await act(async () => wizardBtn().click())
    expect(wizardDeferreds).toHaveLength(2)
    await act(async () =>
      window.dispatchEvent(new CustomEvent(DECISIONS_CHANGED, { detail: { decisionId: 'dec-q' } })),
    )
    await act(async () => wizardDeferreds[1]!.reject(new Error('network blip')))

    // Third manual retry resolves with approval-required -> must NOT spuriously fire a 4th RPC from stale queuedResume!
    await act(async () => wizardBtn().click())
    expect(wizardDeferreds).toHaveLength(3)
    await act(async () =>
      wizardDeferreds[2]!.resolve({
        receipt: { state: 'approval-required', operationId: 'op-q', decision: { id: 'dec-q', revision: 1 } },
        instanceId: 'bot-q',
      }),
    )
    expect(wizardDeferreds).toHaveLength(3)

    // 2. Finding 8b + Finding 10: ChannelSetup resets authMode/authCompletedMeta on source switch,
    // clears stale queuedResume on error, and keeps phase === 'bind' when zh or onStage changes!
    const setupDeferreds: Array<{ resolve: (v: unknown) => void; reject: (e: Error) => void }> = []
    let contextCalls = 0
    const setupCall = vi.fn((method: string, params?: { instanceId?: string }) => {
      if (method === 'channels.context') {
        contextCalls++
        return Promise.resolve({
          sessionId: 'sess-setup',
          title: 'Setup Session',
          workspace: '/work/setup',
          agent: 'default',
          agentTitle: { en: 'General assistant', 'zh-CN': '通用助手' },
          instanceId: params?.instanceId ?? 's-new-qr',
        })
      }
      if (method === 'channels.auth.start') {
        return Promise.resolve({
          attemptId: 'att-setup-1',
          state: 'completed',
          credentialRefs: { botToken: 'secret://wechat/done' },
          accountMeta: { accountId: 'wx-9', displayName: 'Done Account' },
        })
      }
      if (method === 'channels.auth.cancel') return Promise.resolve({ cancelled: true })
      if (method === 'channels.configure') {
        return new Promise((resolve, reject) => {
          setupDeferreds.push({ resolve, reject })
        })
      }
      if (method === 'channels.sessionList' || method === '_agnes/v1/extension.call') {
        return Promise.resolve({
          output: {
            instances: [
              {
                id: 'bot-existing',
                version: 1,
                connection: { channel: 'connected', daemon: 'connected' },
                targets: [],
                bindings: [],
              },
            ],
          },
        })
      }
      throw new Error(`unexpected ${method}`)
    })
    const setupData = {
      call: setupCall,
      channelCall: setupCall,
      requestProfileApproval: vi.fn(),
      openSettings: vi.fn(),
    } as unknown as HomePageData
    const qrGroup = {
      provider: qrProvider,
      configurationRevision: 'rev-setup',
      instances: [
        {
          id: 'bot-existing',
          workspace: '/work/ex',
          agent: 'default',
          version: 1,
          credentialRefs: {},
          config: {},
          allowFrom: [],
          requireMention: true,
          bindings: [],
          unavailable: false,
        },
      ],
    }
    const onStage1 = vi.fn()
    await act(async () =>
      root.render(
        createElement(ChannelSetup, {
          data: setupData,
          group: qrGroup as never,
          sessionId: 'sess-setup',
          credentials: [],
          zh: false,
          onStage: onStage1,
        }),
      ),
    )
    // Initially 'new' -> QR mode completes and shows authCompletedMeta banner.
    await vi.waitFor(() =>
      expect(host.querySelector('[data-testid="channel-auth-completed"]')).not.toBeNull(),
    )

    // Switch Bot connection dropdown to existing 'bot-existing' -> authMode resets to 'credentials' and clears authCompletedMeta!
    const trigger = host.querySelector<HTMLElement>('.channel-reuse input')!
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    })
    const existingOpt = await vi.waitFor(() => {
      const node = [...document.querySelectorAll<HTMLElement>('.ant-select-item-option')].find((item) =>
        item.textContent?.includes('bot-existing'),
      )
      expect(node).toBeTruthy()
      return node!
    })
    await act(async () => existingOpt.click())
    await vi.waitFor(() => {
      const credRadio = host.querySelector<HTMLInputElement>('[data-testid="channel-auth-mode-credentials"]')
      expect(credRadio?.checked).toBe(true)
      expect(host.querySelector('[data-testid="channel-auth-completed"]')).toBeNull()
    })

    // Exercise stale queuedResume clear in ChannelSetup.save as well:
    const setupBtn = () =>
      [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        ['Connect and continue', 'Continue connecting'].includes(b.textContent?.trim() ?? ''),
      )!
    await vi.waitFor(() => expect(setupBtn().disabled).toBe(false))
    await act(async () => setupBtn().click())
    await act(async () =>
      setupDeferreds[0]!.resolve({
        receipt: { state: 'approval-required', operationId: 'op-s', decision: { id: 'dec-s', revision: 1 } },
        instanceId: 'bot-existing',
      }),
    )
    await act(async () => setupBtn().click())
    expect(setupDeferreds).toHaveLength(2)
    await act(async () =>
      window.dispatchEvent(new CustomEvent(DECISIONS_CHANGED, { detail: { decisionId: 'dec-s' } })),
    )
    await act(async () => setupDeferreds[1]!.reject(new Error('network blip')))
    await act(async () => setupBtn().click())
    expect(setupDeferreds).toHaveLength(3)
    await act(async () =>
      setupDeferreds[2]!.resolve({
        receipt: { state: 'approval-required', operationId: 'op-s', decision: { id: 'dec-s', revision: 1 } },
        instanceId: 'bot-existing',
      }),
    )
    expect(setupDeferreds).toHaveLength(3)

    // Complete save -> advances to phase === 'bind' (stage 2).
    await act(async () => setupBtn().click())
    await act(async () =>
      setupDeferreds[3]!.resolve({
        receipt: { state: 'completed', operationId: 'op-s' },
        instanceId: 'bot-existing',
      }),
    )
    await vi.waitFor(() => expect(host.textContent).toContain('Only new messages are shared'))

    // Finding 10: toggling zh and passing a fresh onStage callback on phase === 'bind' must NOT re-fetch context or reset stage!
    const contextCallsBeforeToggle = contextCalls
    const onStage2 = vi.fn()
    await act(async () =>
      root.render(
        createElement(ChannelSetup, {
          data: setupData,
          group: qrGroup as never,
          sessionId: 'sess-setup',
          credentials: [],
          zh: true,
          onStage: onStage2,
        }),
      ),
    )
    expect(contextCalls).toBe(contextCallsBeforeToggle)
    expect(onStage2).not.toHaveBeenCalledWith(1)
    expect(host.textContent).toContain('仅同步绑定后的新消息')
  } finally {
    await act(async () => root.unmount())
    host.remove()
    contextSpy.mockRestore()
    listSpy.mockRestore()
    document.documentElement.lang = language
  }
})

it('keeps verify-code open on INVALID_REQUEST, cancels and shows retryable error on fatal submitCode failure, and clears mounted QR step when disabled flips true', async () => {
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const language = document.documentElement.lang
  document.documentElement.lang = 'en'
  let startCount = 0
  let submitBehavior: () => Promise<unknown> = async () => {
    throw Object.assign(new Error('bad code format'), { code: 'INVALID_REQUEST' })
  }
  const call = vi.fn((method: string, _params?: unknown) => {
    if (method === 'channels.auth.start') {
      startCount++
      if (startCount === 1) {
        return Promise.resolve({
          attemptId: 'attempt-verify-1',
          state: 'verify-code',
          prompt: 'Enter SMS code',
          minLength: 4,
          maxLength: 8,
          expiresAt: '2099-01-01T00:00:00.000Z',
        })
      }
      return Promise.resolve({
        attemptId: `attempt-qr-${startCount}`,
        state: 'qr',
        qrPayload: 'https://auth.example.com/qr/disable-check',
        expiresAt: '2099-01-01T00:00:00.000Z',
      })
    }
    if (method === 'channels.auth.submitCode') return submitBehavior()
    if (method === 'channels.auth.poll') return new Promise(() => undefined)
    if (method === 'channels.auth.cancel') return Promise.resolve({ cancelled: true })
    throw new Error(`unexpected ${method}`)
  })
  const provider = {
    extension: 'plugin/wechat',
    packageId: '@acme/wechat',
    rowId: 'wechat',
    bindingAvailable: true,
    configSchema: {},
    manifest: {
      id: 'wechat',
      displayName: 'WeChat',
      credentials: { required: ['token'], optional: [] },
      auth: { modes: ['qr', 'credentials'] as const, default: 'qr' as const, credentialKeys: ['token'] },
    },
  }
  const renderSection = (disabled: boolean) =>
    createElement(ChannelAuthSection, {
      call: call as never,
      provider: provider as never,
      authMode: 'qr',
      zh: false,
      disabled,
      onAuthModeChange: vi.fn(),
      onCompleted: vi.fn(),
      onRestart: vi.fn(),
    })

  try {
    await act(async () => root.render(renderSection(false)))
    await vi.waitFor(() => expect(host.querySelector('[data-testid="channel-auth-verify"]')).not.toBeNull())

    const codeInput = host.querySelector<HTMLInputElement>('[data-testid="channel-auth-code-input"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(codeInput, '123456')
      codeInput.dispatchEvent(new Event('input', { bubbles: true }))
    })

    // 1. INVALID_REQUEST keeps verify-code open with inline code error and does NOT cancel the live attempt.
    await act(async () => getByRole(host, 'button', { name: 'Verify' }).click())
    await vi.waitFor(() =>
      expect(host.querySelector('[data-testid="channel-auth-verify"] [role="alert"]')).not.toBeNull(),
    )
    expect(host.querySelector('[data-testid="channel-auth-verify"]')).not.toBeNull()
    expect(host.querySelector('[data-testid="channel-auth-error"]')).toBeNull()
    expect(call.mock.calls.filter(([m]) => m === 'channels.auth.cancel')).toHaveLength(0)

    // 2. Non-INVALID_REQUEST (e.g. INTERNAL_ERROR) cancels attempt, unmounts verify-code, and renders retryable error banner.
    submitBehavior = async () => {
      throw Object.assign(new Error('upstream crash'), { code: 'INTERNAL_ERROR' })
    }
    await act(async () => getByRole(host, 'button', { name: /Verify/ }).click())
    await vi.waitFor(() => expect(host.querySelector('[data-testid="channel-auth-error"]')).not.toBeNull())
    expect(host.querySelector('[data-testid="channel-auth-verify"]')).toBeNull()
    expect(call).toHaveBeenCalledWith('channels.auth.cancel', { attemptId: 'attempt-verify-1' })

    // 3. Clicking Retry starts attempt-qr-2; toggling disabled from false -> true cancels attempt AND unmounts dead QR card!
    await act(async () => getByRole(host, 'button', { name: 'Try again' }).click())
    await vi.waitFor(() => expect(host.querySelector('[data-testid="channel-auth-qr"]')).not.toBeNull())

    await act(async () => root.render(renderSection(true)))
    expect(host.querySelector('[data-testid="channel-auth-qr"]')).toBeNull()
    expect(call).toHaveBeenCalledWith('channels.auth.cancel', { attemptId: 'attempt-qr-2' })
    expect(
      call.mock.calls.filter(
        ([m, p]) =>
          m === 'channels.auth.cancel' && (p as { attemptId?: string })?.attemptId === 'attempt-verify-1',
      ),
    ).toHaveLength(1)
  } finally {
    await act(async () => root.unmount())
    host.remove()
    document.documentElement.lang = language
  }
})
