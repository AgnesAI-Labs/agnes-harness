/** @vitest-environment happy-dom */

import type {
  PackageCatalogDescriptor,
  PackageCatalogPage,
  PackageDocsGetParams,
  PackageInstalledDescriptor,
  SkillImportResult,
} from '@agnes/protocol'
import { CredentialError, CredentialsApi } from '@agnes/resource-control-web/credentials-api'
import { mountPluginAdmin, type PluginAdminViewContext } from '@agnes/web-admin/admin/plugins/admin'
import type { AdminContext } from '@agnes/web-admin/admin/plugins/types'
import {
  ComputerUseCapability,
  type SettingsComputerUseView,
  SkillDetailContent,
  setAdvancedSettingsShown,
} from '@agnes/web-ui'
import { act, createElement } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChannelDialogHost } from '../src/pages/channel-dialog.js'
import { closeChannelDialog } from '../src/pages/channel-dialog-state.js'
import { CHANNELS_CHANGED } from '../src/pages/channel-model.js'
import { ChannelPairings } from '../src/pages/channel-pairing.js'
import { RemoveConnection } from '../src/pages/channel-remove.js'
import { SessionBindings } from '../src/pages/channel-session.js'
import type { ChannelGroup, ManagedInstance } from '../src/pages/channel-types.js'
import { ChannelsPanel } from '../src/pages/channels.js'
import type { HomePageData } from '../src/pages/host.js'
import type { PluginView } from '../src/pages/plugins/admin-view.js'
import { ExternalOperationResult } from '../src/pages/plugins/external-operation-result.js'
import { MarketTab } from '../src/pages/plugins/market-tab.js'
import { pluginsPageCatalog } from '../src/pages/plugins/page-locale.js'
import { isBusinessAgent, orderInstalled, PluginsTab } from '../src/pages/plugins/plugins-tab.js'
import {
  CAPABILITIES,
  PLUGIN_TABS,
  type PluginPage,
  plainPluginsAddress,
  pluginPage,
  pluginPageId,
  pluginPageTab,
  pluginsRoute,
} from '../src/pages/plugins/route.js'
import { SkillFolders } from '../src/pages/plugins/skill-folders.js'
import { SkillInstallDialog } from '../src/pages/plugins/skill-import.js'

afterEach(() => document.body.replaceChildren())

it('confirms instance deletion, requests native approval and retries the same uncertain operation', async () => {
  const host = document.body.appendChild(document.createElement('div')),
    root = createRoot(host)
  const requestProfileApproval = vi.fn(),
    onPending = vi.fn()
  const call = vi
    .fn()
    .mockResolvedValueOnce({ receipt: { state: 'approval-required' } })
    .mockRejectedValueOnce(new Error('lost response'))
    .mockResolvedValueOnce({ receipt: { state: 'completed' } })
  const data = { call, requestProfileApproval } as unknown as HomePageData
  const group = {
    provider: { extension: 'plugin/example' },
    configurationRevision: 'revision',
  } as ChannelGroup
  const row = { id: 'bot', version: 7 } as ManagedInstance
  const button = (text: string) =>
    [...document.querySelectorAll<HTMLButtonElement>('button')]
      .filter((entry) => entry.textContent === text)
      .at(-1)!
  try {
    await act(async () =>
      root.render(
        createElement(RemoveConnection, { data, group, row, zh: false, disabled: false, onPending }),
      ),
    )
    await act(async () => host.querySelector<HTMLButtonElement>('button')!.click())
    expect(call).not.toHaveBeenCalled()
    expect(document.body.textContent).toContain('Existing sessions and saved credentials are kept')
    await act(async () => button('Cancel').click())
    expect(call).not.toHaveBeenCalled()
    await act(async () => host.querySelector<HTMLButtonElement>('button')!.click())
    await act(async () => button('Delete instance').click())
    expect(requestProfileApproval).toHaveBeenCalledWith({ state: 'approval-required' })
    await act(async () => button('Continue deletion').click())
    expect(document.body.textContent).toContain('Deletion is unconfirmed')
    await act(async () => button('Continue deletion').click())
    expect(call).toHaveBeenCalledTimes(3)
    expect(call.mock.calls[0]).toEqual(call.mock.calls[1])
    expect(call.mock.calls[0]).toEqual(call.mock.calls[2])
    expect(call.mock.calls[0]).toMatchObject([
      'channels.remove',
      { instanceId: 'bot', expectedVersion: 7, configurationRevision: 'revision' },
    ])
    expect(onPending).toHaveBeenLastCalledWith(false)
  } finally {
    await act(async () => root.unmount())
  }
})

it('mints a pairing code after native approval, shows it once and unpairs', async () => {
  const host = document.body.appendChild(document.createElement('div')),
    root = createRoot(host)
  const requestProfileApproval = vi.fn()
  const target = { owner: '@acme/desk#ext:acme/desk/main', service: 'desk', packageId: '@acme/desk' }
  const call = vi.fn(async (_method: string, params: { action: string }) =>
    params.action === 'targets'
      ? { targets: [{ ...target, label: 'Desk', paired: false }] }
      : params.action === 'revoke'
        ? {}
        : call.mock.calls.filter(([, p]) => p.action === 'mint').length === 1
          ? { receipt: { state: 'approval-required', operationId: 'x' } }
          : { receipt: { state: 'completed', operationId: 'x' }, code: 'ABCD-EFGH', expiresAt: 1 },
  )
  const data = { call, requestProfileApproval } as unknown as HomePageData
  const group = { provider: { extension: 'plugin/example' } } as ChannelGroup
  const row = {
    id: 'bot',
    pairings: [{ id: 'p'.repeat(32), label: 'Owner', target, pairedAt: '', running: true }],
  } as unknown as ManagedInstance
  const button = (text: string) =>
    [...document.querySelectorAll<HTMLButtonElement>('button')]
      .filter((entry) => entry.textContent === text)
      .at(-1)!
  try {
    await act(async () =>
      root.render(createElement(ChannelPairings, { data, group, row, zh: false, disabled: false })),
    )
    await act(async () => button('Pair with a plugin service').click())
    await act(async () => button('Create code').click())
    expect(requestProfileApproval).toHaveBeenCalledWith({ state: 'approval-required', operationId: 'x' })
    expect(document.body.textContent).not.toContain('ABCD-EFGH')
    await act(async () => button('Continue').click())
    expect(document.body.textContent).toContain('ABCD-EFGH')
    const mints = call.mock.calls.filter(([, params]) => params.action === 'mint')
    expect(mints[0]).toEqual(mints[1])
    expect(mints[0]?.[1]).toEqual({
      action: 'mint',
      extension: 'plugin/example',
      instanceId: 'bot',
      target: { owner: target.owner, service: 'desk' },
      operationId: expect.any(String),
    })
    await act(async () => button('Done').click())
    await act(async () => button('Pair with a plugin service').click())
    expect(document.body.textContent, 'the code is shown once').not.toContain('ABCD-EFGH')
    await act(async () => button('Cancel').click())
    await act(async () => button('Unpair').click())
    expect(call).toHaveBeenLastCalledWith('channels.pairing', { action: 'revoke', pairingId: 'p'.repeat(32) })
  } finally {
    await act(async () => root.unmount())
  }
})

it.each([false, true])('shows connection names and reconciles unbind (recovery=%s)', async (recovery) => {
  const host = document.body.appendChild(document.createElement('div')),
    root = createRoot(host)
  const provider = {
    extension: 'plugin/example',
    manifest: { id: 'example', displayName: 'Example Chat' },
    bindingAvailable: true,
  }
  let bound = true,
    fail = true
  const call = vi.fn(async (method: string) => {
    if (method === 'channels.overview')
      return {
        sessions: [],
        channels: [
          {
            provider,
            configurationRevision: 'revision',
            instances: [
              {
                id: 'bot',
                workspace: 'D:/work',
                agent: 'default',
                version: 7,
                connection: recovery ? null : { channel: 'connected', daemon: 'connected' },
                recovery,
                bindings: bound
                  ? [
                      {
                        sessionId: 'current-session',
                        sessionTitle: 'Design review',
                        targetId: 'peer',
                        label: 'Engineering team',
                        state: 'active',
                      },
                    ]
                  : [],
                unavailable: false,
              },
            ],
          },
        ],
      }
    if (fail) {
      fail = false
      throw new Error('lost response')
    }
    bound = false
    return { output: {} }
  })
  const data = {
    call,
    sessionId: () => 'current-session',
    openSettings: vi.fn(),
    startDraft: vi.fn(),
  } as unknown as HomePageData
  await act(async () => root.render(createElement(ChannelsPanel, { data })))
  await vi.waitFor(() => expect(host.textContent).toContain('Design review'))
  expect(host.textContent).toContain('Engineering team')
  expect(host.querySelector('.channel-glyph svg')).not.toBeNull()
  expect(host.querySelector('.channel-glyph img')).toBeNull()
  expect(host.querySelector('a')?.getAttribute('href')).toBe('?session=current-session')
  expect(host.querySelector('input[aria-label="Instance ID"]')).toBeNull()
  const details = host.querySelector<HTMLButtonElement>('.channel-connection-details > button')!
  expect(details.getAttribute('aria-expanded')).toBe('false')
  await act(async () => details.click())
  expect(details.getAttribute('aria-expanded')).toBe('true')
  const remove = [...host.querySelectorAll<HTMLButtonElement>('button')].find(
    (button) => button.textContent === 'Delete instance',
  )!
  expect(remove.disabled).toBe(false)
  if (recovery) expect(host.textContent).toContain('Startup failed; instance can be deleted')
  const unbind = [...host.querySelectorAll('button')].find((button) => button.textContent === 'Unbind')!
  await act(async () => unbind.click())
  expect(host.textContent).toContain('Unbind unconfirmed')
  await act(async () => unbind.click())
  await vi.waitFor(() => expect(host.textContent).not.toContain('Engineering team'))
  const attempts = call.mock.calls.filter(([method]) => method === 'channels.sessionUnbind') as unknown as [
    string,
    {
      commandId: string
      sessionId: string
      extension: string
      instanceId: string
      targetId: string
      expectedVersion: number
    },
  ][]
  expect(attempts).toHaveLength(2)
  expect(attempts[0]![1]).toEqual(attempts[1]![1])
  expect(attempts[0]![1]).toMatchObject({
    sessionId: 'current-session',
    extension: 'plugin/example',
    instanceId: 'bot',
    targetId: 'peer',
    expectedVersion: 7,
  })
  await act(async () => root.unmount())
})

it('unbinds multi-target bindings on the same session individually via channels.sessionUnbind with targetId', async () => {
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const provider = {
    extension: 'plugin/v2bot',
    manifest: { id: 'v2bot', displayName: 'V2 Bot' },
    bindingAvailable: true,
  }
  let bindings = [
    {
      sessionId: 'shared-session',
      sessionTitle: 'Multi-target session',
      targetId: 'target-alpha',
      label: 'Alpha Chat',
      state: 'active',
    },
    {
      sessionId: 'shared-session',
      sessionTitle: 'Multi-target session',
      targetId: 'target-beta',
      label: 'Beta Chat',
      state: 'active',
    },
  ]
  const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    if (method === 'channels.overview') {
      return {
        sessions: [],
        channels: [
          {
            provider,
            configurationRevision: 'rev-multi',
            instances: [
              {
                id: 'bot-v2',
                workspace: '/work',
                agent: 'default',
                version: 4,
                connection: { channel: 'connected', daemon: 'connected' },
                recovery: false,
                bindings,
                unavailable: false,
              },
            ],
          },
        ],
      }
    }
    if (method === 'channels.sessionUnbind') {
      bindings = bindings.filter((item) => item.targetId !== params?.targetId)
      return { version: 5, bindings }
    }
    throw new Error(`unexpected ${method}`)
  })
  const data = {
    call,
    channelCall: call,
    sessionId: () => 'shared-session',
    openSettings: vi.fn(),
    startDraft: vi.fn(),
  } as unknown as HomePageData
  try {
    await act(async () => root.render(createElement(ChannelsPanel, { data })))
    await vi.waitFor(() => expect(host.textContent).toContain('Alpha Chat'))
    const details = host.querySelector<HTMLButtonElement>('.channel-connection-details > button')!
    await act(async () => details.click())
    const unbindButtons = [...host.querySelectorAll<HTMLButtonElement>('.channel-binding-detail button')]
    expect(unbindButtons).toHaveLength(2)
    await act(async () => unbindButtons[0]!.click())
    await vi.waitFor(() =>
      expect(call).toHaveBeenCalledWith(
        'channels.sessionUnbind',
        expect.objectContaining({
          sessionId: 'shared-session',
          extension: 'plugin/v2bot',
          instanceId: 'bot-v2',
          targetId: 'target-alpha',
          expectedVersion: 4,
          commandId: expect.any(String),
        }),
      ),
    )
    await vi.waitFor(() => expect(host.querySelectorAll('.channel-binding-detail')).toHaveLength(1))
    expect(host.textContent).toContain('Beta Chat')
    expect(call.mock.calls.some(([method]) => method === '_agnes/v1/extension.call')).toBe(false)
  } finally {
    await act(async () => root.unmount())
  }
})

it('guards ConnectionCard unbind against double-clicks, clears deterministic refusals without deadlocking, and offers Cancel alongside Retry for unconfirmed outcomes', async () => {
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const language = document.documentElement.lang
  document.documentElement.lang = 'en'
  const provider = {
    extension: 'plugin/feishu',
    manifest: { id: 'feishu', displayName: 'Feishu' },
    bindingAvailable: true,
  }
  let version = 4
  let deferUnbind = false
  let resolveUnbind!: () => void
  let unbindError: Error | undefined
  let includeFirstBinding = true
  const call = vi.fn(async (method: string, _params?: unknown) => {
    if (method === 'channels.overview') {
      return {
        sessions: [],
        channels: [
          {
            provider,
            configurationRevision: 'rev-unbind',
            instances: [
              {
                id: 'bot-unbind',
                workspace: '/work',
                agent: 'default',
                version,
                connection: { channel: 'connected', daemon: 'connected' },
                recovery: false,
                bindings: [
                  ...(includeFirstBinding
                    ? [
                        {
                          sessionId: 'sess-1',
                          sessionTitle: 'First Session',
                          targetId: 'target-1',
                          label: 'Room 1',
                          state: 'active',
                        },
                      ]
                    : []),
                  {
                    sessionId: 'sess-2',
                    sessionTitle: 'Second Session',
                    targetId: 'target-2',
                    label: 'Room 2',
                    state: 'active',
                  },
                ],
                unavailable: false,
              },
            ],
          },
        ],
      }
    }
    if (method === 'channels.sessionUnbind') {
      if (deferUnbind) {
        await new Promise<void>((resolve) => {
          resolveUnbind = resolve
        })
      }
      if (unbindError) throw unbindError
      return { version: ++version, bindings: [] }
    }
    throw new Error(`unexpected ${method}`)
  })
  const data = {
    call,
    channelCall: call,
    sessionId: () => 'sess-1',
    openSettings: vi.fn(),
    startDraft: vi.fn(),
  } as unknown as HomePageData
  const findButton = (label: string) =>
    [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === label)
  const unbindAttempts = () =>
    call.mock.calls
      .filter(([method]) => method === 'channels.sessionUnbind')
      .map(([, params]) => params as { commandId: string; expectedVersion: number; targetId: string })
  try {
    await act(async () => root.render(createElement(ChannelsPanel, { data })))
    await vi.waitFor(() => expect(host.textContent).toContain('Room 1'))
    const details = host.querySelector<HTMLButtonElement>('.channel-connection-details > button')!
    await act(async () => details.click())

    // 1. Synchronous double-click fires ONLY ONE channels.sessionUnbind RPC.
    deferUnbind = true
    unbindError = Object.assign(new Error('Version mismatch'), { code: 'SEMANTIC_REJECTED' })
    const firstUnbind = host.querySelectorAll<HTMLButtonElement>('.channel-binding-detail button')[0]!
    const overviewBefore = call.mock.calls.filter(([m]) => m === 'channels.overview').length
    await act(async () => {
      firstUnbind.click()
      firstUnbind.click()
    })
    expect(unbindAttempts()).toHaveLength(1)

    // 2. Deterministic SEMANTIC_REJECTED clears pending, refreshes overview (version 4 -> 5), and unlocks card buttons!
    version = 5
    await act(async () => resolveUnbind())
    await vi.waitFor(() =>
      expect(call.mock.calls.filter(([m]) => m === 'channels.overview').length).toBeGreaterThan(
        overviewBefore,
      ),
    )
    expect(findButton('Manage connection')?.disabled).toBe(false)
    expect(findButton('Move to session')?.disabled).toBe(false)
    expect(findButton('Delete instance')?.disabled).toBe(false)
    expect(host.querySelector('[data-testid="channel-unbind-cancel"]')).toBeNull()

    // Retrying after deterministic refusal mints a NEW commandId with the refreshed expectedVersion = 5.
    deferUnbind = false
    unbindError = new Error('503 service unavailable')
    await act(async () =>
      host.querySelectorAll<HTMLButtonElement>('.channel-binding-detail button')[0]!.click(),
    )
    await vi.waitFor(() => expect(unbindAttempts()).toHaveLength(2))
    expect(unbindAttempts()[1]!.commandId).not.toBe(unbindAttempts()[0]!.commandId)
    expect(unbindAttempts()[1]!.expectedVersion).toBe(5)

    // 3. Unconfirmed 503 retains pending for Retry AND renders Cancel so user is never deadlocked!
    expect(findButton('Manage connection')?.disabled).toBe(true)
    const retryBtn = host.querySelector<HTMLButtonElement>('[data-testid="channel-unbind-retry"]')
    const cancelBtn = host.querySelector<HTMLButtonElement>('[data-testid="channel-unbind-cancel"]')
    expect(retryBtn).not.toBeNull()
    expect(cancelBtn).not.toBeNull()

    // Clicking Retry reuses the SAME commandId and expectedVersion.
    await act(async () => retryBtn!.click())
    await vi.waitFor(() => expect(unbindAttempts()).toHaveLength(3))
    expect(unbindAttempts()[2]).toEqual(unbindAttempts()[1])

    // Clicking Cancel clears pending and unlocks all card actions immediately!
    await act(async () =>
      host.querySelector<HTMLButtonElement>('[data-testid="channel-unbind-cancel"]')!.click(),
    )
    await vi.waitFor(() => expect(findButton('Manage connection')?.disabled).toBe(false))
    expect(findButton('Move to session')?.disabled).toBe(false)
    expect(findButton('Delete instance')?.disabled).toBe(false)
    expect(host.querySelectorAll<HTMLButtonElement>('.channel-binding-detail button')[1]?.disabled).toBe(
      false,
    )

    // 4. Round 3 Finding 5: if an overview poll removes the binding (clearing pending.current) while sessionUnbind
    // is still in flight and then sessionUnbind rejects with a network error, do NOT show a stale unconfirmed alert!
    deferUnbind = true
    unbindError = new Error('network timeout after already unbound')
    await act(async () =>
      host.querySelectorAll<HTMLButtonElement>('.channel-binding-detail button')[0]!.click(),
    )
    expect(unbindAttempts()).toHaveLength(4)
    includeFirstBinding = false
    await act(async () => window.dispatchEvent(new Event(CHANNELS_CHANGED)))
    await vi.waitFor(() => expect(host.querySelectorAll('.channel-binding-detail')).toHaveLength(1))
    await act(async () => resolveUnbind())
    expect(host.querySelector('.channel-connection-error')).toBeNull()
  } finally {
    await act(async () => root.unmount())
    host.remove()
    document.documentElement.lang = language
  }
})

it('discovers installed channels and configures inside a dialog using immutable session context and native approval', async () => {
  const credentials = vi.spyOn(CredentialsApi.prototype, 'list').mockResolvedValue([])
  const writeAccess = vi.spyOn(CredentialsApi.prototype, 'context').mockRejectedValue(new Error('offline'))
  const host = document.body.appendChild(document.createElement('div')),
    root = createRoot(host)
  const provider = {
    extension: 'plugin/future',
    revision: 'v1',
    bindingAvailable: true,
    configSchema: { type: 'object', properties: {} },
    manifest: { id: 'future', displayName: 'Future Chat', credentials: { required: [], optional: [] } },
  }
  const requestProfileApproval = vi.fn()
  let approved = false
  let failOverview = false
  const call = vi.fn(async (method: string) => {
    if (method === 'channels.overview' && failOverview) throw new Error('temporary catalog failure')
    if (method === 'channels.overview')
      return {
        sessions: [{ sessionId: 'current', title: 'Release planning', cwd: 'D:/session' }],
        channels: [{ provider, configurationRevision: 'revision', instances: [] }],
      }
    if (method === 'channels.context')
      return {
        sessionId: 'current',
        title: 'Release planning',
        workspace: 'D:/session',
        agent: 'default',
        agentTitle: { en: 'General assistant', 'zh-CN': '通用助手' },
        instanceId: 's-123456abcdef-123456',
      }
    if (method === 'channels.configure')
      return {
        receipt: { state: approved ? 'completed' : 'approval-required' },
        instanceId: 's-123456abcdef-123456',
      }
    return {
      output: {
        instances: [
          {
            id: 's-123456abcdef-123456',
            version: 1,
            connection: { channel: 'connected', daemon: 'connected' },
            targets: [],
            bindings: [{ targetId: 'peer', label: 'Verified chat', state: 'active' }],
          },
        ],
      },
    }
  })
  const data = {
    call,
    requestProfileApproval,
    sessionId: () => 'current',
    openSettings: vi.fn(),
    startDraft: vi.fn(),
  } as unknown as HomePageData
  await act(async () => {
    root.render(createElement(ChannelDialogHost, { data }))
  })
  // The composer lives in another lazy bundle: exercise the shell event, not a module-local store.
  await act(async () =>
    window.dispatchEvent(new CustomEvent('agnes-channel-dialog', { detail: { sessionId: 'current' } })),
  )
  await vi.waitFor(() => expect(host.textContent).toContain('Future Chat'))
  await act(async () =>
    [...host.querySelectorAll('button')]
      .find((button) => button.textContent?.includes('Future Chat'))!
      .click(),
  )
  await vi.waitFor(() => expect(host.textContent).toContain('Release planning'))
  expect(host.textContent).toContain('D:/session')
  expect(host.querySelector('input[aria-label="Instance ID"]')).toBeNull()
  expect(host.querySelector('input[aria-label="Absolute workspace path"]')).toBeNull()
  await act(async () =>
    [...host.querySelectorAll('button')]
      .find((button) => button.textContent === 'Connect and continue')!
      .click(),
  )
  expect(requestProfileApproval).toHaveBeenCalledWith({ state: 'approval-required' })
  approved = true
  await act(async () =>
    [...host.querySelectorAll('button')]
      .find((button) => button.textContent === 'Continue connecting')!
      .click(),
  )
  await vi.waitFor(() => expect(host.textContent).toContain('Verified chat'))
  failOverview = true
  await act(async () => window.dispatchEvent(new Event('agnes-channels-changed')))
  await vi.waitFor(() => expect(host.textContent).toContain('Unable to load channels'))
  expect(host.textContent).toContain('Verified chat')
  failOverview = false
  await act(async () => window.dispatchEvent(new Event('agnes-channels-changed')))
  const inputs = call.mock.calls.filter(([method]) => method === 'channels.configure') as unknown as [
    string,
    Record<string, unknown>,
  ][]
  expect(inputs[0]![1]).toEqual(inputs[1]![1])
  expect(inputs[0]![1]).toMatchObject({
    sessionId: 'current',
    instanceId: 's-123456abcdef-123456',
    configurationRevision: 'revision',
  })
  expect(inputs[0]![1]).not.toHaveProperty('workspace')
  expect(inputs[0]![1]).not.toHaveProperty('agent')
  await act(async () => {
    closeChannelDialog()
    root.unmount()
  })
  credentials.mockRestore()
  writeAccess.mockRestore()
})

it('creates a write-only credential next to the field it fills and keeps failures editable', async () => {
  const canary = 'SYNTHETIC_CHANNEL_SECRET_51873'
  const writable: Awaited<ReturnType<CredentialsApi['context']>> = {
    profile: 'local-dev',
    clientId: 'test',
    permissions: ['packages.read', 'packages.activate', 'credentials.read', 'credentials.write'],
    readOnly: false,
  }
  const context = vi.spyOn(CredentialsApi.prototype, 'context').mockResolvedValue(writable)
  const list = vi.spyOn(CredentialsApi.prototype, 'list').mockResolvedValue([])
  const create = vi
    .spyOn(CredentialsApi.prototype, 'create')
    .mockResolvedValueOnce({
      id: 'secret://generic/feishu-app-id',
      label: 'Feishu app id',
      kind: 'api-key',
      createdAt: '2026-11-16T00:00:00Z',
      references: [],
    })
    .mockRejectedValueOnce(new CredentialError('denied'))
  const host = document.body.appendChild(document.createElement('div')),
    root = createRoot(host)
  const provider = {
    extension: 'plugin/feishu',
    bindingAvailable: true,
    configSchema: { type: 'object', properties: {} },
    manifest: {
      id: 'feishu',
      displayName: 'Feishu',
      credentials: { required: ['appId', 'appSecret'], optional: [] },
    },
  }
  const call = vi.fn(async (method: string) => {
    if (method === 'channels.overview')
      return {
        sessions: [{ sessionId: 'current', title: 'Release planning', cwd: 'D:/session' }],
        channels: [{ provider, configurationRevision: 'revision', instances: [] }],
      }
    if (method === 'channels.context')
      return {
        sessionId: 'current',
        title: 'Release planning',
        workspace: 'D:/session',
        agent: 'default',
        agentTitle: { en: 'General assistant', 'zh-CN': '通用助手' },
        instanceId: 's-123456abcdef-123456',
      }
    return { receipt: { state: 'approval-required' }, instanceId: 's-123456abcdef-123456' }
  })
  const data = {
    call,
    requestProfileApproval: vi.fn(),
    sessionId: () => 'current',
    openSettings: vi.fn(),
  } as unknown as HomePageData
  const byTestId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)
  const fill = async (id: string, value: string) =>
    act(async () => {
      const input = byTestId(id) as HTMLInputElement
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
  const field = (key: string) =>
    document.querySelector(`[aria-label="${key}"]`)?.closest<HTMLElement>('.channel-credential-field')
  const createFor = (key: string) =>
    field(key)?.querySelector<HTMLButtonElement>('[data-testid="channel-credential-create"]')
  const clean = () =>
    !document.body.innerHTML.includes(canary) &&
    ![...document.querySelectorAll<HTMLInputElement>('input')].some((input) =>
      input.value.includes(canary),
    ) &&
    !JSON.stringify(call.mock.calls).includes(canary)
  try {
    await act(async () => root.render(createElement(ChannelDialogHost, { data })))
    await act(async () =>
      window.dispatchEvent(new CustomEvent('agnes-channel-dialog', { detail: { sessionId: 'current' } })),
    )
    await vi.waitFor(() => expect(host.textContent).toContain('Feishu'))
    await act(async () =>
      [...host.querySelectorAll('button')].find((button) => button.textContent?.includes('Feishu'))!.click(),
    )
    // The entry sits beside the field it fills, not only behind Manage credentials.
    await vi.waitFor(() => expect(createFor('appId')?.disabled).toBe(false))
    expect(createFor('appSecret')?.disabled).toBe(false)
    // One permission lookup serves every credential field of the form.
    expect(context).toHaveBeenCalledTimes(1)
    await act(async () => createFor('appId')!.click())
    await fill('credential-label', 'Feishu app id')
    await fill('credential-value', canary)
    await act(async () => byTestId('credential-save')!.click())
    await vi.waitFor(() => expect(byTestId('credential-editor')).toBeNull())
    expect(create).toHaveBeenCalledWith('Feishu app id', canary)
    expect(field('appId')?.textContent).toContain('Feishu app id')
    expect(clean()).toBe(true)

    // A refused save keeps the editor and the connection form usable, with a safe reason only.
    await act(async () => createFor('appSecret')!.click())
    await fill('credential-label', 'Feishu app secret')
    await fill('credential-value', `${canary}-2`)
    await act(async () => byTestId('credential-save')!.click())
    await vi.waitFor(() => expect(byTestId('credential-error')?.textContent).toContain('permission'))
    // The refused value is gone at once; only the name stays, and nothing resubmits a kept secret.
    expect(clean()).toBe(true)
    expect((byTestId('credential-value') as HTMLInputElement).value).toBe('')
    expect((byTestId('credential-value') as HTMLInputElement).type).toBe('password')
    expect(byTestId('credential-error')?.textContent).toContain('enter it again')
    expect(byTestId('credential-error')?.querySelector('button')).toBeNull()
    expect(byTestId('credential-editor')).toBeTruthy()
    expect((byTestId('credential-label') as HTMLInputElement).disabled).toBe(false)
    expect((byTestId('credential-label') as HTMLInputElement).value).toBe('Feishu app secret')
    expect(create).toHaveBeenCalledTimes(2)
    expect(field('appSecret')?.textContent).not.toContain('Feishu app secret')
    await act(async () => byTestId('credential-cancel')!.click())
    await vi.waitFor(() => expect(byTestId('credential-editor')).toBeNull())
    expect(clean()).toBe(true)

    await act(async () =>
      [...host.querySelectorAll('button')]
        .find((button) => button.textContent === 'Connect and continue')!
        .click(),
    )
    // The required secret is still missing, so nothing is configured with a partial reference set.
    expect(call.mock.calls.some(([method]) => method === 'channels.configure')).toBe(false)
    expect(list).toHaveBeenCalled()

    // Without write permission the entry is offered but disabled with the reason.
    await act(async () => closeChannelDialog())
    context.mockResolvedValue({ ...writable, permissions: ['credentials.read'] })
    await act(async () =>
      window.dispatchEvent(
        new CustomEvent('agnes-channel-dialog', {
          detail: { sessionId: 'current', extension: 'plugin/feishu' },
        }),
      ),
    )
    await vi.waitFor(() => expect(createFor('appId')?.disabled).toBe(true))
  } finally {
    await act(async () => {
      closeChannelDialog()
      root.unmount()
    })
    vi.restoreAllMocks()
  }
})

it.each(['failed', 'skipped'] as const)('shows persisted partial capability results (%s)', (status) => {
  const host = document.body.appendChild(document.createElement('div')),
    root = createRoot(host)
  const activation: NonNullable<SkillImportResult['activation']> = {
    digest: 'a'.repeat(64),
    enable: true,
    expiresAt: '2099-01-01T00:00:00Z',
    environment: [],
    issues: [],
    warnings: [],
    resources: [
      {
        kind: 'mcp',
        resourceId: 'mcp/rea',
        name: 'rea',
        revision: 'b'.repeat(64),
        desired: 'disabled',
        trust: 'untrusted',
      },
      {
        kind: 'skill',
        resourceId: 'skill/companion',
        name: 'CLI companion',
        revision: 'c'.repeat(64),
        desired: 'disabled',
        trust: 'untrusted',
      },
    ],
    outcomes: [
      { resourceId: 'mcp/rea', status, code: 'MCP_LOCAL_ENTRY_MISSING' },
      { resourceId: 'skill/companion', status: 'succeeded' },
    ],
  }
  const t = (key: string, vars: Readonly<Record<string, string | number>> = {}) =>
    Object.entries(vars).reduce(
      (value, [name, item]) => value.replaceAll(`{${name}}`, String(item)),
      pluginsPageCatalog.en[key] ?? key,
    )
  try {
    flushSync(() => root.render(createElement(ExternalOperationResult, { activation, t })))
    expect(host.textContent).toContain('Partially completed')
    expect(host.textContent).toContain('1/2')
    expect(host.textContent).toContain('CLI companion')
    expect(host.textContent).toContain(status === 'failed' ? 'Failed' : 'Skipped')
    expect(host.textContent).toContain('The declared local MCP entry file is missing')
    expect(host.textContent).not.toContain('All 2')
    activation.outcomes![0] = { resourceId: 'mcp/rea', status: 'succeeded' }
    flushSync(() => root.render(createElement(ExternalOperationResult, { activation, t })))
    expect(host.textContent).toContain('All 2')
    expect(host.textContent).not.toContain('MCP_LOCAL_ENTRY_MISSING')
  } finally {
    flushSync(() => root.unmount())
    host.remove()
  }
})

it('keeps skill folders read-only until the page permits configuration writes', async () => {
  const config = {
    rulesEnabled: true,
    timeEnabled: true,
    timeZone: 'UTC',
    customSkillRoots: ['/synthetic/skills'],
    refreshIntervalMs: 1000,
    maxBytes: 4096,
    maxSourceBytes: 1024,
    instructionFiles: [],
    localInstructionFiles: [],
  }
  const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ config, workspaces: [] }))
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const props = { t: (key: string) => key, onSaved: vi.fn(), canSave: false }
  try {
    flushSync(() => root.render(createElement(SkillFolders, props)))
    const field = () => host.querySelector<HTMLTextAreaElement>('#skill-folders-paths')
    await vi.waitFor(() => expect(field()?.value).toBe('/synthetic/skills'))
    expect(field()?.disabled).toBe(true)
    expect(host.querySelector<HTMLButtonElement>('[data-testid="skill-folders-save"]')?.disabled).toBe(true)
    flushSync(() => root.render(createElement(SkillFolders, { ...props, canSave: true })))
    expect(field()?.disabled).toBe(false)
  } finally {
    flushSync(() => root.unmount())
    fetcher.mockRestore()
  }
})

describe('plugins page route', () => {
  it('reads the tab, and a built-in capability page under the plugins tab', () => {
    expect(pluginsRoute(undefined)).toEqual({ tab: 'plugins' })
    for (const tab of PLUGIN_TABS) expect(pluginsRoute({ tab })).toEqual({ tab })
    for (const capability of CAPABILITIES)
      expect(pluginsRoute({ tab: `plugins.${capability}` })).toEqual({ tab: 'plugins', capability })
  })

  it('lists only the built-ins that are not configured in settings', () => {
    expect(CAPABILITIES).toEqual(['search', 'computer-use', 'subagents'])
  })

  it('sends an old link to a capability that moved into settings to the settings page that holds it', () => {
    expect(pluginsRoute({ tab: 'plugins.execution' })).toEqual({ tab: 'plugins', settings: 'models' })
    expect(pluginsRoute({ tab: 'plugins.memory' })).toEqual({ tab: 'plugins', settings: 'general' })
    expect(pluginsRoute({ tab: 'plugins.context' })).toEqual({ tab: 'plugins', settings: 'general' })
    // Only the old capability ids move; a lookalike from the object prototype does not.
    expect(pluginsRoute({ tab: 'plugins.toString' })).toEqual({ tab: 'plugins' })
  })

  it('falls back to the plugins tab for anything it does not know', () => {
    for (const tab of ['discover', 'plugins.unknown', '', 7, null])
      expect(pluginsRoute({ tab })).toEqual({ tab: 'plugins' })
  })
})

describe('plugins page pushed pages', () => {
  const pages: readonly PluginPage[] = [
    { kind: 'capability', id: 'search' },
    { kind: 'plugin', id: '@agnes/plugin-attachments' },
    { kind: 'market', id: 'fde-crm' },
    { kind: 'skill', id: 'skill:workspace:review' },
    { kind: 'mcp', id: 'github' },
    { kind: 'review', id: 'cand-1' },
    { kind: 'run', id: 'knowledge-qa' },
    { kind: 'add-plugin' },
    { kind: 'install', id: '@agnes-examples/dag-loop' },
    { kind: 'add-mcp' },
    { kind: 'operations' },
    { kind: 'search-engine' },
  ]

  it('names each page by one route segment and reads it back', () => {
    for (const page of pages) expect(pluginPage(pluginPageId(page))).toEqual(page)
    expect(pluginPageId({ kind: 'plugin', id: 'a' })).toBe('plugin:a')
    expect(pluginPageId({ kind: 'add-mcp' })).toBe('add-mcp')
    // A package id keeps its `/`: the address encodes each level on its own.
    expect(pluginPageId({ kind: 'plugin', id: '@agnes/plugin-helper' })).toBe('plugin:@agnes/plugin-helper')
    // An id keeps everything after the first colon, so resource ids with colons survive.
    expect(pluginPage('skill:skill:workspace:review')).toEqual({
      kind: 'skill',
      id: 'skill:workspace:review',
    })
  })

  it('does not name a page for a segment it does not know', () => {
    for (const segment of ['', 'plugin:', ':x', 'unknown:x', 'memory', 'execution', 'toString', 'plugin'])
      expect(pluginPage(segment), segment).toBeUndefined()
  })

  it('keeps each page under the tab it is opened from', () => {
    expect(pages.map((page) => pluginPageTab(page))).toEqual([
      'plugins',
      'plugins',
      'market',
      'skills',
      'mcp',
      'review',
      'skills',
      undefined,
      // A review stays under the tab its check was started from.
      undefined,
      'mcp',
      undefined,
      undefined,
    ])
    expect(pluginsRoute({ tab: 'market' })).toEqual({ tab: 'market' })
    expect(pluginsRoute({ tab: 'market', kind: 'channel' })).toEqual({ tab: 'market', kind: 'channel' })
    expect(pluginsRoute({ tab: 'market', kind: 'unknown' })).toEqual({ tab: 'market' })
    expect(pluginsRoute({ tab: 'skills', segment: 'installed' })).toEqual({
      tab: 'skills',
      segment: 'installed',
    })
    expect(pluginPage('skill-market:paper-notes')).toEqual({ kind: 'skill-market', id: 'paper-notes' })
    expect(pluginPageTab({ kind: 'skill-market', id: 'paper-notes' })).toBe('skills')
  })

  it('puts the plain plugins address in place of an old link to a built-in, keeping everything else', () => {
    expect(plainPluginsAddress('http://x/?page=plugins&tab=plugins.search&session=s1#h')).toBe(
      '/?page=plugins&tab=plugins&session=s1#h',
    )
    expect(plainPluginsAddress('http://x/?page=plugins&tab=plugins.search&view=plugin%3Aa')).toBe(
      '/?page=plugins&tab=plugins',
    )
  })
})

describe('plugins page copy', () => {
  it('has the same keys in both languages, and names every tab and capability', () => {
    const en = Object.keys(pluginsPageCatalog.en ?? {}).sort()
    expect(Object.keys(pluginsPageCatalog['zh-CN'] ?? {}).sort()).toEqual(en)
    for (const tab of PLUGIN_TABS) expect(en).toContain(`tab.${tab}`)
    for (const capability of CAPABILITIES)
      for (const part of ['name', 'desc', 'page']) expect(en).toContain(`cap.${capability}.${part}`)
    // What moved into settings leaves no copy behind here.
    for (const prefix of [
      'cap.execution.',
      'cap.memory.',
      'cap.context.',
      'ctx.',
      'exec.',
      'summary.context.',
    ])
      expect(en.filter((key) => key.startsWith(prefix))).toEqual([])
  })
})

describe('plugin grouping', () => {
  const item = (id: string, metadata?: Record<string, unknown>) =>
    ({ id, ...(metadata ? { metadata } : {}) }) as unknown as Parameters<typeof isBusinessAgent>[0]

  it('knows a business agent by its metadata, or by its package scope until the field exists', () => {
    expect(
      isBusinessAgent({
        ...item('@acme/report'),
        agents: [
          {
            ref: 'acme/kit#work',
            launch: { title: { en: 'Work' }, description: { en: 'Work' }, preset: 'safe' },
          },
        ],
      }),
    ).toBe(true)
    expect(isBusinessAgent(item('@agnes-fde/knowledge-qa'))).toBe(false)
    expect(isBusinessAgent(item('@agnes/attachments', { category: 'tools' }))).toBe(false)
  })

  it('lists installed plugins as one run: business agents, then enabled ones, then by name', () => {
    const row = (id: string, desired: string, category: string) =>
      ({
        id,
        desired,
        ...(category === 'business-agent' ? { agents: [{ ref: 'acme/kit#work', launch: {} }] } : {}),
      }) as unknown as Parameters<typeof orderInstalled>[0][number]
    const rows = [
      row('zeta', 'enabled', 'tools'),
      row('beta', 'disabled', 'developer'),
      row('alpha', 'enabled', 'integrations'),
      row('report', 'disabled', 'business-agent'),
      row('audit', 'enabled', 'business-agent'),
    ]
    expect(orderInstalled(rows, (item) => item.id).map((item) => item.id)).toEqual([
      'audit',
      'report',
      'alpha',
      'zeta',
      'beta',
    ])
  })
})

it('groups marketplace releases and opens or installs the selected release', async () => {
  const item: PackageCatalogDescriptor = {
    id: '@example/panel',
    version: '1.0.0',
    source: { type: 'file', ref: 'file:./bundled-examples/showcase/arbitrary-industry' },
    integrity: 'sha256-' + 'a'.repeat(64),
    license: 'MIT',
    contributions: [],
    compatibility: 'supported',
    sourceId: 'local',
    retrievedAt: '2026-10-14T00:00:00Z',
  }
  let chosen: string | undefined
  const view = {
    state: {
      catalog: [
        {
          ...item,
          id: 'developer/teaching',
          source: { type: 'file', ref: 'file:./bundled-examples/fde/knowledge-qa' },
        },
        item,
        { ...item, version: '2.0.0' },
        { ...item, version: '2.0.0' },
        {
          ...item,
          id: 'acme/parent-example',
          metadata: {
            displayName: 'Hidden example',
            summary: 'Example',
            description: 'Example',
            exampleOf: 'acme/parent',
          },
        },
      ],
      installed: [],
      loading: false,
    },
    tab: 'discover',
    query: '',
    kind: '',
    category: '',
    t: (key: string) => key,
    queryRaw: '',
    purposeText: (key: string) => key,
    can: () => true,
    render: () => {},
    settingsText: (key: string) => key,
    canEffect: () => true,
    inspecting: () => false,
    inspectFailure: () => undefined,
    loadCatalog: async () => {},
    setQuery: () => {},
    setKind: () => {},
    setCategory: () => {},
    primaryAction: (row: PackageCatalogDescriptor) => ({
      disabled: false,
      run: () => {
        chosen = row.version
      },
    }),
    selectItem: (row: PackageCatalogDescriptor) => {
      chosen = row.version
    },
  } as unknown as PluginView
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    flushSync(() => root.render(createElement(MarketTab, { view, t: (key) => key })))
    expect(host.querySelectorAll('[data-testid="market-card"]')).toHaveLength(1)
    expect(host.textContent).not.toContain('Hidden example')
    const picker = host.querySelector('[data-testid="plugin-version-picker"]')!
    await act(async () =>
      picker.querySelector('input')?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })),
    )
    const choices = [...host.querySelectorAll<HTMLElement>('.ant-select-item-option')]
    expect(choices.map((entry) => entry.textContent)).toEqual(['1.0.0', '2.0.0'])
    await act(async () => choices[1]?.click())
    expect(chosen).toBeUndefined()
    expect(host.querySelector('[data-testid="market-card"]')?.getAttribute('data-plugin-version')).toBe(
      '2.0.0',
    )
    host.querySelector<HTMLButtonElement>('.plugins-page-card-title')?.click()
    expect(chosen).toBe('2.0.0')
    chosen = undefined
    host.querySelector<HTMLButtonElement>('[data-testid="market-install"]')?.click()
    expect(chosen).toBe('2.0.0')
  } finally {
    flushSync(() => root.unmount())
  }
})

it.each(['commit', 'unmount', 'cancel-button'] as const)(
  'reviews complete Skill content and cleans up abandoned review (%s)',
  async (outcome) => {
    vi.useFakeTimers()
    const prepared = {
      state: 'prepared',
      proposalId: 'skill-install-fixture',
      name: 'fixture',
      digest: 'a'.repeat(64),
      files: ['SKILL.md', 'bin/main.mjs'],
      fileCount: 2,
      environment: [{ name: 'node', evidence: 'probed', state: 'satisfied' }],
    }
    let finishCancellation!: (value: SkillImportResult) => void
    const cancellation = new Promise<SkillImportResult>((resolve) => {
      finishCancellation = resolve
    })
    const skillImport = vi
      .fn()
      .mockResolvedValueOnce({ state: 'running', proposalId: 'skill-check-fixture', phase: 'acquiring' })
      .mockResolvedValueOnce(prepared)
      .mockImplementationOnce(() =>
        outcome === 'cancel-button' ? cancellation : Promise.resolve({ ...prepared, state: 'installed' }),
      )
    const view = { api: { skillImport } } as unknown as PluginView
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    const button = (text: string) =>
      [...host.querySelectorAll<HTMLButtonElement>('button')].find((entry) => entry.textContent === text)
    try {
      flushSync(() =>
        root.render(
          createElement(SkillInstallDialog, {
            view,
            initialSource: 'git:https://github.com/owner/repository.git',
            t: (key) => key,
            onClose: vi.fn(),
          }),
        ),
      )
      await act(async () => undefined)
      expect(skillImport).toHaveBeenLastCalledWith({
        action: 'check',
        source: { type: 'git', ref: 'git:https://github.com/owner/repository.git' },
        scope: 'user',
        enable: false,
      })
      expect(host.textContent).toContain('skill.import.phase.acquiring')
      await act(async () => vi.advanceTimersByTimeAsync(300))
      expect(host.textContent).toContain('skill.import.env.satisfied')
      expect(host.textContent).toContain('skill.import.unverified')
      if (outcome === 'cancel-button') await act(async () => button('skill.import.cancel')?.click())
      if (outcome !== 'commit') return
      await act(async () => button('skill.import.confirm')?.click())
      expect(skillImport).toHaveBeenLastCalledWith({
        action: 'commit',
        proposalId: prepared.proposalId,
        expectedDigest: prepared.digest,
      })
      expect(host.textContent).toContain('skill.import.state.installed')
      expect(button('skill.import.confirm')).toBeUndefined()
    } finally {
      flushSync(() => root.unmount())
      finishCancellation({ state: 'cancelled' })
      host.remove()
      vi.useRealTimers()
      if (outcome !== 'commit') {
        expect(skillImport).toHaveBeenLastCalledWith({ action: 'cancel', proposalId: prepared.proposalId })
        expect(skillImport.mock.calls.filter(([arg]) => arg.action === 'cancel')).toHaveLength(1)
      }
    }
  },
)

it.each(['skill', 'mcp'] as const)(
  'retries a failed %s import cancellation without refreshing',
  async (kind) => {
    const prepared = { kind, state: 'prepared', proposalId: 'cancel-retry-fixture', digest: 'a'.repeat(64) }
    const skillImport = vi
      .fn()
      .mockResolvedValueOnce(prepared)
      .mockRejectedValueOnce(new Error('network unavailable'))
      .mockResolvedValueOnce({ ...prepared, state: 'cancelled' })
    const refresh = vi.fn(() => new Promise<void>(() => {}))
    const invalidated = vi.fn()
    const onClose = vi.fn()
    const view = { api: { skillImport }, canEffect: () => false, refresh } as unknown as PluginView
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    const button = (text: string) =>
      [...host.querySelectorAll<HTMLButtonElement>('button')].find((entry) => entry.textContent === text)!
    window.addEventListener('agnes:plugins-invalidated', invalidated)
    try {
      await act(async () =>
        root.render(
          createElement(SkillInstallDialog, {
            view,
            initialSource: 'git:https://github.com/owner/repository.git',
            t: (key) => key,
            onClose,
          }),
        ),
      )
      await act(async () => button('skill.import.cancel').click())
      expect(host.textContent).toContain('skill.import.failed')
      expect(onClose).not.toHaveBeenCalled()
      expect(button('skill.import.cancel').disabled).toBe(false)
      if (kind === 'skill') expect(button('skill.import.confirm').disabled).toBe(false)
      await act(async () => button('skill.import.cancel').click())
      expect(skillImport.mock.calls.slice(1)).toEqual([
        [{ action: 'cancel', proposalId: prepared.proposalId }],
        [{ action: 'cancel', proposalId: prepared.proposalId }],
      ])
      expect(onClose).toHaveBeenCalledOnce()
      expect(refresh).not.toHaveBeenCalled()
      expect(invalidated).not.toHaveBeenCalled()
    } finally {
      window.removeEventListener('agnes:plugins-invalidated', invalidated)
      await act(async () => root.unmount())
    }
  },
)

it.each(['path', 'file', 'url'] as const)(
  'preserves the manual %s source when selecting a Skill',
  async (type) => {
    const source = { type, ref: `${type}:fixture/skills` }
    const skillImport = vi
      .fn()
      .mockResolvedValueOnce({ state: 'selection_required', candidates: ['first', 'second'] })
      .mockResolvedValue({
        state: 'prepared',
        proposalId: 'skill-install-manual',
        name: 'first',
        digest: 'a'.repeat(64),
      })
    const host = document.body.appendChild(document.createElement('div')),
      root = createRoot(host)
    try {
      flushSync(() =>
        root.render(
          createElement(SkillInstallDialog, {
            view: { api: { skillImport } } as unknown as PluginView,
            initialSource: source,
            t: (key) => key,
            onClose: vi.fn(),
          }),
        ),
      )
      await act(async () => undefined)
      expect(skillImport).toHaveBeenLastCalledWith({ action: 'check', source, scope: 'user', enable: false })
      await act(async () => host.querySelector<HTMLButtonElement>('.skill-candidate')?.click())
      expect(skillImport).toHaveBeenLastCalledWith(
        expect.objectContaining({ action: 'check', source, subdirectory: 'first', enable: false }),
      )
    } finally {
      flushSync(() => root.unmount())
      host.remove()
    }
  },
)

it('cancels a late check response when its installation window has already closed', async () => {
  let finish: (value: { state: 'running'; proposalId: string; phase: string }) => void = () => undefined
  const check = new Promise<{ state: 'running'; proposalId: string; phase: string }>((resolve) => {
    finish = resolve
  })
  const skillImport = vi.fn().mockReturnValueOnce(check).mockResolvedValue({ state: 'cancelled' })
  const view = { api: { skillImport } } as unknown as PluginView
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  flushSync(() =>
    root.render(
      createElement(SkillInstallDialog, {
        view,
        initialSource: 'git:https://github.com/owner/repository.git',
        t: (key) => key,
        onClose: vi.fn(),
      }),
    ),
  )
  flushSync(() => root.unmount())
  await act(async () => {
    finish({ state: 'running', proposalId: 'skill-check-late', phase: 'acquiring' })
  })
  expect(skillImport).toHaveBeenLastCalledWith({ action: 'cancel', proposalId: 'skill-check-late' })
  host.remove()
})

it.each([false, true])(
  'reviews MCP connections and gates rollback on remove permission (remove=%s)',
  async (canRemove) => {
    const refresh = vi.fn(async () => {})
    const onClose = vi.fn()
    const prepared = {
      state: 'prepared',
      kind: 'mcp',
      proposalId: 'mcp-import-fixture',
      digest: 'a'.repeat(64),
      mcp: {
        servers: [
          {
            serverId: 'sample',
            transport: 'stdio',
            sandboxProfile: 'strict',
            command: 'node',
            args: ['server.mjs'],
            state: 'planned',
            selected: false,
          },
        ],
        skills: [{ path: '.agents/skills/companion', name: 'companion', state: 'prepared', fileCount: 2 }],
        requiredCredentials: [],
        configurationFiles: ['.mcp.json'],
        issues: [],
      },
    }
    const skillImport = vi
      .fn()
      .mockResolvedValueOnce(prepared)
      .mockResolvedValueOnce({ ...prepared, state: 'cancelled' })
      .mockResolvedValueOnce({
        ...prepared,
        mcp: {
          ...prepared.mcp,
          servers: prepared.mcp.servers.map((server) => ({ ...server, selected: true })),
        },
      })
      .mockResolvedValueOnce({ ...prepared, state: 'installed' })
      .mockResolvedValueOnce({ ...prepared, state: 'cancelled', phase: 'rolled-back' })
    const view = {
      api: { skillImport },
      canEffect: (permission: string) => permission !== 'packages.remove' || canRemove,
      refresh,
    } as unknown as PluginView
    const host = document.body.appendChild(document.createElement('div')),
      root = createRoot(host)
    try {
      flushSync(() =>
        root.render(
          createElement(SkillInstallDialog, {
            view,
            initialSource: 'git:https://github.com/example/mcp.git',
            t: (key) => key,
            onClose,
          }),
        ),
      )
      await act(async () => undefined)
      expect(host.textContent).toContain('mcp.import.connections')
      const choices = host.querySelectorAll<HTMLInputElement>('input[type=checkbox]')
      expect(choices).toHaveLength(2)
      expect(choices[0]?.checked).toBe(false)
      expect(choices[1]?.checked).toBe(true)
      await act(async () => {
        choices[0]?.click()
      })
      const apply = [...host.querySelectorAll<HTMLButtonElement>('button')].find(
        (button) => button.textContent === 'mcp.import.configure',
      )
      await act(async () => apply?.click())
      expect(skillImport).toHaveBeenLastCalledWith(
        expect.objectContaining({ action: 'check', mcpServers: ['sample'] }),
      )
      const reviewedChoices = host.querySelectorAll<HTMLInputElement>('input[type=checkbox]')
      expect(reviewedChoices).toHaveLength(3)
      expect(reviewedChoices[0]?.checked).toBe(true)
      expect(reviewedChoices[1]?.checked).toBe(true)
      await act(async () => reviewedChoices[2]?.click())
      const confirm = [...host.querySelectorAll<HTMLButtonElement>('button')].find(
        (button) => button.textContent === 'skill.import.confirm',
      )
      await act(async () => confirm?.click())
      expect(skillImport).toHaveBeenLastCalledWith({
        action: 'commit',
        proposalId: prepared.proposalId,
        expectedDigest: prepared.digest,
        skillDirectories: ['.agents/skills/companion'],
        mcpServers: ['sample'],
        testConnection: true,
      })
      expect(host.textContent).toContain('mcp.import.state.installed')
      const rollback = [...host.querySelectorAll<HTMLButtonElement>('button')].find(
        (button) => button.textContent === 'mcp.import.rollback',
      )
      if (!rollback) throw new Error('Missing rollback action')
      expect(rollback.disabled).toBe(!canRemove)
      if (canRemove) {
        await act(async () => rollback.click())
        const confirmRollback = [...host.querySelectorAll<HTMLButtonElement>('button')].find(
          (button) => button.textContent === 'mcp.import.confirmRollback',
        )
        await act(async () => confirmRollback?.click())
        expect(skillImport).toHaveBeenLastCalledWith({
          action: 'rollback',
          proposalId: prepared.proposalId,
          expectedDigest: prepared.digest,
        })
      }
      const close = [...host.querySelectorAll<HTMLButtonElement>('button')].find(
        (button) => button.textContent === 'skill.import.close',
      )
      await act(async () => close?.click())
      expect(refresh).toHaveBeenCalledOnce()
      expect(onClose).toHaveBeenCalledOnce()
    } finally {
      flushSync(() => root.unmount())
      host.remove()
    }
  },
)

it('merges indexed plugins into one gallery and reviews pinned versions without remote requests', async () => {
  const community: NonNullable<PackageCatalogPage['communityIndex']> = {
    state: 'ready',
    error: null,
    totalReported: 25,
    lastSuccessAt: new Date().toISOString(),
    nextAttemptAt: null,
    items: Array.from({ length: 25 }, (_, id) => ({
      id: `author/repo-${id}`,
      name: `author/repo-${id}`,
      fullName: `author/repo-${id}`,
      description: '<script>not markup</script>',
      author: 'Example Author',
      versions: [
        {
          version: '1.0.0',
          source: { type: 'git', ref: `git:https://github.com/author/repo-${id}.git#${'a'.repeat(40)}` },
          ...(id === 0
            ? {
                provides: ['tool', 'mcp'],
                publishTimestamp: 1_700_000_000,
                compatibility: { kind: 'declared-compatible', range: '>=1.2.0' },
              }
            : { compatibility: { kind: 'undeclared' } }),
        },
        {
          version: '2.0.0',
          source: { type: 'git', ref: `git:https://github.com/author/repo-${id}.git#${'b'.repeat(40)}` },
          provides: ['loop'],
          publishTimestamp: 1_710_000_000,
          compatibility: { kind: 'incompatible', range: '^9.0.0' },
        },
      ],
    })),
  }
  const fetcher = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('No external fetch expected'))
  const catalog = vi.fn(async () => ({ items: [], nextCursor: null, community }))
  const inspect = vi.fn()
  let installAllowed = true
  const loadCatalog = vi.fn(async (): Promise<void> => {
    view.state.loading = true
  })
  const view = {
    state: {
      community,
      communityVersion: 3,
      catalog: [
        {
          id: '@example/official',
          version: '1.0.0',
          source: { type: 'file', ref: 'file:./official' },
          sourceId: 'builtin-plugins',
          integrity: `sha256-${'a'.repeat(64)}`,
          license: 'MIT',
          contributions: [],
          compatibility: 'supported',
          retrievedAt: new Date().toISOString(),
        },
      ],
      installed: [],
      loading: false,
    },
    api: { catalog },
    refreshCommunity: catalog,
    tab: 'discover',
    query: '',
    queryRaw: '',
    kind: '',
    t: (key: string) => key,
    purposeText: (key: string) => key,
    render: () => renderMarket(),
    can: () => true,
    canEffect: () => installAllowed,
    inspecting: () => false,
    inspectFailure: () => undefined,
    primaryAction: () => ({ disabled: false, run: () => undefined }),
    loadCatalog,
    inspect,
  } as unknown as PluginView
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const renderMarket = () => root.render(createElement(MarketTab, { view, t: (key) => key }))
  const communityCards = () => host.querySelectorAll('[data-testid="community-card"]')
  let notifyTail: ((isIntersecting: boolean) => void) | undefined
  try {
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(private readonly callback: IntersectionObserverCallback) {}
        observe(target: Element) {
          if (!target.matches('.plugins-page-gallery-tail')) return
          notifyTail = (isIntersecting) =>
            this.callback(
              [{ target, isIntersecting } as IntersectionObserverEntry],
              this as unknown as IntersectionObserver,
            )
        }
        disconnect() {
          notifyTail = undefined
        }
      },
    )
    flushSync(renderMarket)
    expect(host.querySelectorAll('[data-testid="market-list"]')).toHaveLength(1)
    expect(host.querySelectorAll('[data-testid="market-card"]')).toHaveLength(1)
    expect(communityCards()).toHaveLength(11)
    expect(host.querySelector('.plugin-more')).toBeNull()
    await act(async () => notifyTail!(false))
    expect(communityCards()).toHaveLength(11)
    expect(loadCatalog).not.toHaveBeenCalled()
    await act(async () => notifyTail!(true))
    expect(communityCards()).toHaveLength(23)
    expect(host.querySelectorAll('.community-market-topics a')).toHaveLength(0)
    expect(host.textContent).not.toContain('community.coverage')
    expect(host.textContent).not.toContain('community.updated')
    const source = host.querySelector<HTMLSelectElement>('.plugin-source-filter select')!
    await act(async () => {
      source.value = 'community'
      source.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(communityCards()).toHaveLength(12)
    expect(host.querySelectorAll('[data-testid="market-card"]')).toHaveLength(0)
    expect(host.querySelector('.community-market-card p')?.textContent).toBe('<script>not markup</script>')
    expect(host.querySelector('script')).toBeNull()
    const views = host.querySelectorAll<HTMLButtonElement>('[data-testid="community-view"]')
    await act(async () => views[0]?.click())
    const details = () => document.querySelector('[data-testid="community-details"]')
    await vi.waitFor(() => expect(details()).not.toBeNull())
    expect(details()?.querySelectorAll('.community-market-topics a')).toHaveLength(0)
    expect(host.textContent).toContain('Example Author')
    expect(host.textContent).toContain('1.0.0')
    expect(host.textContent).not.toContain('Stars')
    expect(details()?.textContent).toContain('<script>not markup</script>')
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('community.reviewRequired')
    expect(details()?.textContent).toContain('community.compatibility.declared-compatible')
    expect(details()?.textContent).toContain('kind.tool · kind.mcp')
    expect(details()?.querySelector('time')?.dateTime).toBe('2023-11-14T22:13:20.000Z')
    const firstPin = 'a'.repeat(40)
    expect(
      details()?.querySelector(`a[href="https://github.com/author/repo-0/commit/${firstPin}"]`)?.textContent,
    ).toBe(firstPin)
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[aria-label="community.close"]')?.click(),
    )
    await vi.waitFor(() => expect(details()).toBeNull())
    await vi.waitFor(() => expect(document.activeElement).toBe(views[0]))
    await act(async () => views[1]?.click())
    expect(details()?.textContent).toContain('community.compatibility.undeclared')
    expect(details()?.textContent).toContain('community.notRecorded')
    expect(details()?.querySelector('time')).toBeNull()
    const picker = details()!.querySelector('[data-testid="community-version-picker"]')!
    await act(async () => {
      picker.querySelector('input')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    })
    const option = [...details()!.querySelectorAll<HTMLElement>('.ant-select-item-option')].find(
      (entry) => entry.textContent === '2.0.0',
    )!
    await act(async () => option.click())
    expect(details()?.textContent).toContain('community.compatibility.incompatible')
    expect(details()?.textContent).toContain('^9.0.0')
    expect(details()?.textContent).toContain('kind.loop')
    expect(details()?.textContent).not.toContain('community.typeUnknown')
    expect(details()?.querySelector('time')?.dateTime).toBe('2024-03-09T16:00:00.000Z')
    const secondPin = 'b'.repeat(40)
    expect(details()?.querySelector(`a[href$="/commit/${secondPin}"]`)?.textContent).toBe(secondPin)
    expect(
      document.querySelector('[role="dialog"] a[href="https://github.com/author/repo-1/releases"]'),
    ).not.toBeNull()

    installAllowed = false
    flushSync(renderMarket)
    const checkAction = () =>
      [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(
        (button) => button.textContent === 'community.check',
      )
    expect(checkAction()?.disabled).toBe(true)
    await act(async () => checkAction()?.click())
    expect(inspect).not.toHaveBeenCalled()
    installAllowed = true
    view.state.community = {
      ...community,
      items: community.items.map((row) => ({
        ...row,
        ...(row.versions
          ? { versions: row.versions.map(({ version, source }) => ({ version, source })) }
          : {}),
      })),
    }
    view.state.communityVersion = 2
    flushSync(renderMarket)
    expect(details()?.textContent).toContain('community.unverified')
    expect(details()?.textContent).not.toContain('^9.0.0')
    expect(details()?.querySelector('time')).toBeNull()
    expect(details()?.querySelector(`a[href$="/commit/${secondPin}"]`)?.textContent).toBe(secondPin)
    const check = checkAction()
    await act(async () => check?.click())
    expect(inspect).toHaveBeenCalledWith(
      { type: 'git', ref: `git:https://github.com/author/repo-1.git#${'b'.repeat(40)}` },
      'install',
      check,
    )
    view.state.community = community
    view.state.communityVersion = 3
    flushSync(renderMarket)
    await act(async () => notifyTail!(true))
    expect(communityCards()).toHaveLength(24)
    await act(async () => notifyTail!(false))
    expect(communityCards()).toHaveLength(24)
    await act(async () => notifyTail!(true))
    expect(communityCards()).toHaveLength(25)
    expect(notifyTail).toBeUndefined()
    expect(loadCatalog).not.toHaveBeenCalled()

    view.state.nextCursor = 'page-2'
    flushSync(renderMarket)
    await act(async () => notifyTail!(false))
    expect(loadCatalog).not.toHaveBeenCalled()
    const notifyPage = notifyTail!
    await act(async () => {
      notifyPage(true)
      notifyPage(true)
    })
    expect(loadCatalog).toHaveBeenCalledTimes(1)
    expect(loadCatalog).toHaveBeenLastCalledWith('page-2')
    expect(notifyTail).toBeUndefined()
    view.state.loading = false
    view.state.nextCursor = 'page-3'
    flushSync(renderMarket)
    await act(async () => notifyTail!(true))
    expect(loadCatalog).toHaveBeenCalledTimes(2)
    expect(loadCatalog).toHaveBeenLastCalledWith('page-3')
    view.state.loading = false
    view.state.error = { code: 'CATALOG_ERROR', message: 'Catalog unavailable' }
    flushSync(renderMarket)
    expect(notifyTail).toBeUndefined()

    view.kind = 'tool'
    flushSync(renderMarket)
    expect(communityCards()).toHaveLength(1)
    expect(communityCards()[0]?.textContent).toContain('author/repo-0')
    view.kind = 'mcp'
    flushSync(renderMarket)
    expect(communityCards()).toHaveLength(1)
    expect(communityCards()[0]?.textContent).toContain('author/repo-0')
    view.kind = 'loop'
    flushSync(renderMarket)
    expect(communityCards()).toHaveLength(0)
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="plugin-filter"]')?.click())
    const capability = () => document.querySelector<HTMLInputElement>('input[aria-label="kind.filter"]')
    await vi.waitFor(() => expect(capability()).not.toBeNull())
    const selectCapability = async (label: string) => {
      await act(async () => capability()?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })))
      const option = [...document.querySelectorAll<HTMLElement>('.ant-select-item-option')].find(
        (entry) => entry.textContent === label,
      )
      expect(option).toBeDefined()
      await act(async () => option?.click())
    }
    await selectCapability('community.typeUnknown')
    expect(communityCards()).toHaveLength(12)
    expect(communityCards()[0]?.textContent).toContain('author/repo-1')
    view.query = 'repo-0'
    flushSync(renderMarket)
    expect(communityCards()).toHaveLength(0)
    view.query = ''
    await selectCapability('kind.all')
    flushSync(renderMarket)
    expect(communityCards()).toHaveLength(12)
    await act(async () => notifyTail!(true))
    view.query = 'author/repo-'
    flushSync(renderMarket)
    expect(communityCards()).toHaveLength(12)
    view.query = 'repo-5'
    flushSync(renderMarket)
    expect(communityCards()).toHaveLength(1)
    expect(host.textContent).toContain('author/repo-5')
    view.query = 'no-match'
    view.state.community = { ...community, state: 'syncing' }
    flushSync(renderMarket)
    expect(host.textContent).toContain('market.none')
    expect(host.textContent).not.toContain('market.loading')
    view.state.community = { ...community, items: [], state: 'syncing' }
    flushSync(renderMarket)
    expect(host.textContent).toContain('market.none')
    view.state.community = { ...community, items: [], state: 'pending', lastSuccessAt: null }
    flushSync(renderMarket)
    expect(host.textContent).toContain('market.loading')
    expect(fetcher).not.toHaveBeenCalled()
    expect(catalog).not.toHaveBeenCalled()
    await act(async () => window.dispatchEvent(new Event('focus')))
    expect(catalog).toHaveBeenCalled()
    expect(fetcher).not.toHaveBeenCalled()
  } finally {
    flushSync(() => root.unmount())
    fetcher.mockRestore()
    vi.unstubAllGlobals()
  }
})

describe('computer use capability', () => {
  const view = (attention: SettingsComputerUseView['attention']): SettingsComputerUseView => ({
    status: { label: 'Available', summary: 'macOS driver ready.', runtime: '', blockers: [] },
    permissions: { label: 'Granted', summary: 'All granted.', grantHidden: !attention?.permissions },
    doctor: { label: 'Passed', summary: 'Healthy.' },
    operation: { label: 'No record', summary: 'Nothing running.' },
    ...(attention ? { attention } : {}),
    controls: {
      refreshDisabled: false,
      grantDisabled: false,
      doctorDisabled: false,
      installDisabled: true,
      updateDisabled: false,
      restartDisabled: false,
      operationRefreshDisabled: false,
      cancelDisabled: true,
      cancelHidden: true,
    },
  })
  const actions = {
    refresh: vi.fn(async () => {}),
    grantPermissions: vi.fn(async () => {}),
    doctor: vi.fn(async () => {}),
    install: vi.fn(async () => {}),
    update: vi.fn(async () => {}),
    restart: vi.fn(async () => {}),
    refreshOperation: vi.fn(async () => {}),
    cancelOperation: vi.fn(async () => {}),
  }
  function render(value: SettingsComputerUseView) {
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    flushSync(() => root.render(createElement(ComputerUseCapability, { view: value, actions })))
    return host
  }
  const expanded = (host: HTMLElement) =>
    host.querySelector('[data-testid="computer-use-more-toggle"]')?.getAttribute('aria-expanded')

  it('is one calm line while everything works', () => {
    const host = render(view({ status: false, permissions: false, doctor: false, operation: false }))
    expect(
      host.querySelector('[data-testid="computer-use-capability"]')?.getAttribute('data-attention'),
    ).toBe('false')
    expect(expanded(host)).toBe('false')
    expect(host.querySelector('[data-testid="computer-use-permission-grant"]')).toBeNull()
  })

  it('opens the details and offers the step when a permission is missing', () => {
    const host = render(view({ status: false, permissions: true, doctor: false, operation: false }))
    expect(expanded(host)).toBe('true')
    host.querySelector<HTMLElement>('[data-testid="computer-use-permission-grant"]')?.click()
    expect(actions.grantPermissions).toHaveBeenCalledTimes(1)
  })
})

describe('skill detail', () => {
  const skill = {
    kind: 'skill',
    resourceId: 'skill:weekly',
    name: 'weekly-report',
    description: 'Writes the weekly report.',
    priority: 100,
    revision: 'skill-row:v1:abc',
    stale: false,
    sourceIdentity: { scope: 'workspace', rootKey: 'workspace-agnes', sourceId: 's1' },
    resolution: { winner: true, shadowed: [] },
  } as unknown as Parameters<typeof SkillDetailContent>[0]['skill']
  function render() {
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    flushSync(() =>
      root.render(
        createElement(SkillDetailContent, {
          skill,
          disabled: false,
          actions: [],
          onAction: () => {},
          onPrioritySave: () => {},
          onClose: () => {},
        }),
      ),
    )
    return host
  }
  // Advanced settings are on unless the reader turned them off.
  beforeEach(() => setAdvancedSettingsShown(false))
  afterEach(() => setAdvancedSettingsShown(false))

  it('shows what the skill is and where it comes from, without priority or identifiers', () => {
    const host = render()
    expect(host.textContent).toContain('Workspace skills folder')
    expect(host.querySelector('[data-testid="skill-advanced"]')).toBeNull()
    expect(host.textContent).not.toContain('skill-row:v1:abc')
  })

  it('adds name priority and technical details once advanced settings are shown', () => {
    setAdvancedSettingsShown(true)
    const host = render()
    expect(host.querySelector('[data-testid="skill-advanced"]')).not.toBeNull()
    expect(host.textContent).toContain('Priority 100')
    expect(host.textContent).toContain('skill-row:v1:abc')
  })
})

it('keeps all plugins in a single list with the bundled helper enable toggle', () => {
  const row = (id: string, category: string, exampleOf?: string) => ({
    id,
    version: '1.0.0',
    ...(category === 'business-agent' ? { agents: [{ ref: 'acme/kit#work', launch: {} }] } : {}),
    source: {
      type: 'file',
      ref: `file:./${id === '@agnes/plugin-helper' ? 'bundled-plugins/plugin-helper' : 'examples/plugin'}`,
    },
    presentation: { origin: id === '@agnes/plugin-helper' ? 'official' : 'example', rows: [] },
    trusted: true,
    desired: 'enabled',
    actual: 'running',
    blockers: [],
    contributions: [],
    metadata: {
      displayName: id,
      summary: id,
      description: id,
      ...(exampleOf ? { exampleOf } : {}),
    },
  })
  const rows = [
    row('@agnes/plugin-helper', 'developer'),
    row('acme/example', 'example', '@agnes/plugin-helper'),
    row('@agnes-fde/support-triage', 'business-agent'),
  ]
  const toggle = vi.fn(async () => {})
  const view = {
    state: {
      installed: rows,
      loading: false,
      inventoryAuthoritative: true,
      operations: new Map(),
      externalPackages: [
        {
          id: 'mcp-import-00000000-0000-4000-8000-000000000000',
          name: 'sample/mcp-kit',
          source: { type: 'git', ref: 'git:https://github.com/sample/mcp-kit.git#fixed' },
          result: { kind: 'mcp', state: 'installed' },
          resources: [
            { kind: 'mcp', resourceId: 'mcp/sample', name: 'sample', state: 'present' },
            { kind: 'skill', resourceId: 'skill/user/companion', name: 'companion', state: 'present' },
          ],
        },
      ],
    },
    filteredInstalled: () => rows,
    locale: { getSnapshot: () => 'en' },
    query: '',
    queryRaw: '',
    kind: '',
    category: '',
    t: (key: string) => key,
    purposeText: (key: string) => key,
    settingsText: (key: string) => key,
    can: () => true,
    canEffect: () => true,
    detailActions: () => [],
    surfaceLinks: () => [],
    packageBusy: () => false,
    runtimeState: () => undefined,
    presentationOf: () => undefined,
    primaryAction: () => ({ label: 'Review', disabled: false, run: async () => {} }),
    confirmDisable: toggle,
    render: () => {},
  } as unknown as PluginView
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    flushSync(() => root.render(createElement(PluginsTab, { view, t: (key) => key, summaries: {} })))
    const builtin = host.querySelector('[data-testid="plugin-browser"]')!
    expect(host.querySelector('[data-testid="plugin-builtin"]')).toBeNull()
    expect(builtin.textContent).toContain('@agnes/plugin-helper')
    expect(host.querySelector('[data-testid="plugin-browser"]')?.textContent).toContain(
      '@agnes-fde/support-triage',
    )
    expect(host.querySelector('[data-plugin-id="acme/example"]')).not.toBeNull()
    expect(builtin.querySelector('[data-testid="external-plugin-row"]')?.textContent).toContain(
      'sample/mcp-kit',
    )
    expect(
      builtin
        .querySelector('[data-testid="external-plugin-row"] button[role="switch"]')
        ?.getAttribute('aria-checked'),
    ).toBe('false')
    expect(builtin.querySelector('[data-testid="external-plugin-row"] .plugin-row-actions')).not.toBeNull()
    const sourceFilter = host.querySelector<HTMLSelectElement>('select[aria-label="source.label"]')
    if (!sourceFilter) throw new Error('source filter missing')
    flushSync(() => {
      sourceFilter.value = 'official'
      sourceFilter.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(
      [...host.querySelectorAll('[data-plugin-id]')].map((row) => row.getAttribute('data-plugin-id')),
    ).toEqual(['@agnes/plugin-helper'])
    flushSync(() => {
      sourceFilter.value = 'local'
      sourceFilter.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(host.querySelectorAll('[data-plugin-id]')).toHaveLength(2)
    flushSync(() => {
      sourceFilter.value = ''
      sourceFilter.dispatchEvent(new Event('change', { bubbles: true }))
    })

    const enable = builtin.querySelector<HTMLButtonElement>(
      '[data-plugin-id="@agnes/plugin-helper"] button[role="switch"]',
    )!
    expect(enable).not.toBeNull()
    expect(enable.disabled).toBe(false)
    enable.click()
    expect(toggle).toHaveBeenCalledWith(expect.objectContaining({ id: '@agnes/plugin-helper' }))
    view.query = 'companion'
    flushSync(() => root.render(createElement(PluginsTab, { view, t: (key) => key, summaries: {} })))
    expect(host.querySelector('[data-testid="external-plugin-row"]')).not.toBeNull()
    view.query = 'no-such-plugin'
    flushSync(() => root.render(createElement(PluginsTab, { view, t: (key) => key, summaries: {} })))
    expect(host.querySelector('[data-testid="external-plugin-row"]')).toBeNull()
  } finally {
    flushSync(() => root.unmount())
  }
})

it('filters a single inventory by provenance source and declared capabilities independently of registered evidence', async () => {
  const { matchesPluginFilters, pluginSource } = await import('../src/pages/plugins/plugins-tab.js')
  const base = {
    id: '@agnes-fde/misleading-name',
    source: { type: 'npm', ref: 'npm:community-kit' },
    provides: ['tool'],
    contributions: [],
    provenance: {
      source: { type: 'npm', ref: 'npm:community-kit' },
      integrity: 'sha256-test',
      signatureVerified: false,
      verification: 'unverified',
    },
  } as unknown as import('@agnes/protocol').PackageInstalledDescriptor
  const provenance = base.provenance
  if (!provenance) throw new Error('provenance fixture missing')
  expect(pluginSource(base)).toBe('community')
  expect(pluginSource({ ...base, presentation: { origin: 'official', rows: [] } })).toBe('community')
  expect(
    pluginSource({
      ...base,
      provenance: { ...provenance, source: { type: 'file', ref: 'file:./local' } },
    }),
  ).toBe('local')
  expect(
    pluginSource({
      ...base,
      provenance: { ...provenance, verification: 'official-ed25519', signatureVerified: true },
    }),
  ).toBe('official')
  expect(matchesPluginFilters(base, 'community', 'tool')).toBe(true)
  expect(matchesPluginFilters(base, 'official', 'tool')).toBe(false)
  expect(matchesPluginFilters(base, 'community', 'loop')).toBe(false)
})

it('owns installed Markdown by the active tab, package, locale and current backend connection', async () => {
  const packageA = {
    id: '@acme/package-a',
    source: { type: 'file', ref: 'file:/fixture/package-a' },
    version: '1.0.0',
    integrity: `sha256-${'a'.repeat(64)}`,
    actualIntegrity: `sha256-${'9'.repeat(64)}`,
    trusted: false,
    desired: 'installed-disabled',
    actual: 'not-running',
    blockers: [],
    contributions: [],
    metadata: {
      displayName: 'Package A',
      summary: 'Coordinates sample work.',
      description: 'An **author description**.',
      docsUrl: 'https://docs.example.test/package-a',
      locales: { 'zh-CN': { description: '作者的**纯文本**说明。' } },
    },
  } satisfies PackageInstalledDescriptor
  const { metadata: _metadata, ...base } = packageA
  const packageB = { ...base, id: '@acme/package-b', integrity: `sha256-${'b'.repeat(64)}` }
  const catalogEntry: PackageCatalogDescriptor = {
    id: packageA.id,
    version: packageA.version,
    integrity: packageA.integrity,
    source: packageA.source,
    metadata: packageA.metadata,
    license: 'MIT',
    contributions: [],
    compatibility: 'supported',
    sourceId: 'fixture',
    retrievedAt: '2026-11-26T00:00:00.000Z',
  }
  let packages: PackageInstalledDescriptor[] = [packageA, packageB]
  let context: AdminContext = {
    profile: 'local-dev',
    clientId: 'web-docs-test',
    authScope: 'auth.docs-test',
    permissions: ['packages.read'],
    features: ['packages.docs.v1'],
    docsConnectionEpoch: 'docs.first-connection',
    readOnly: false,
  }
  const pending: {
    params: PackageDocsGetParams & { docsConnectionEpoch: string }
    signal: AbortSignal | null | undefined
    respond(response: Response): void
  }[] = []
  let surfaceReply: Promise<Response> | undefined
  let replyToSurfaces: ((response: Response) => void) | undefined
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const path = String(input)
    if (path.endsWith('/overview')) return Response.json({ context, inventory: { packages } })
    if (path.endsWith('/surfaces')) return surfaceReply ?? Response.json({ surfaces: [] })
    if (path.endsWith('/catalog/list')) return Response.json({ items: [catalogEntry], nextCursor: null })
    if (path.endsWith('/docs/get'))
      return new Promise<Response>((respond) => {
        pending.push({ params: JSON.parse(String(init?.body)), signal: init?.signal, respond })
      })
    return new Response(null, { status: 404 })
  })
  const previousLanguage = document.documentElement.lang
  document.documentElement.lang = 'en'
  for (const id of ['plugin-detail', 'source-dialog', 'plugin-confirm']) {
    const dialog = document.createElement('dialog')
    dialog.id = id
    if (id === 'plugin-detail') dialog.dataset.presentation = 'page'
    document.body.append(dialog)
  }
  const host = document.body.appendChild(document.createElement('div'))
  let view: PluginAdminViewContext | undefined
  const mounted = mountPluginAdmin({
    surface: {
      host,
      render(current) {
        view = current
        return null
      },
    },
  })
  const docs = () => document.querySelector('[data-testid="plugin-docs-detail"]')
  const body = () => docs()?.querySelector('[data-testid="plugin-docs-markdown"]') ?? undefined
  const tab = (name: 'docs' | 'details') =>
    document.querySelector<HTMLElement>(`#plugin-detail [data-testid="plugin-${name}-tab"]`)
  const clickTab = async (name: 'docs' | 'details') => {
    await vi.waitFor(() => expect(tab(name)).not.toBeNull())
    await act(async () => tab(name)?.click())
  }
  const select = (item: PackageInstalledDescriptor | PackageCatalogDescriptor) =>
    act(async () => view?.selectItem(item))
  const read = async (index: number) => {
    await vi.waitFor(() => expect(pending).toHaveLength(index + 1))
    const request = pending[index]
    if (!request) throw new Error('Missing pending documentation read')
    return request
  }
  const article = (epoch: string, markdown: string) =>
    Response.json({ docsConnectionEpoch: epoch, found: true, locale: 'en', markdown })
  try {
    await act(async () => mounted.ready)
    await select(packageA)
    expect(pending).toHaveLength(0)
    await clickTab('docs')
    const original = await read(0)
    expect(original.params).toEqual({
      profile: 'local-dev',
      id: packageA.id,
      expectedIntegrity: packageA.integrity,
      locale: 'en',
      docsConnectionEpoch: 'docs.first-connection',
    })
    expect(docs()?.querySelector('p')?.textContent).toBe('An **author description**.')
    expect(docs()?.querySelector('strong')).toBeNull()
    expect(docs()?.querySelector('[role="status"]')?.textContent).toBe('Loading package documentation…')
    await act(async () => mounted.reload())
    expect(pending).toHaveLength(1)
    await act(async () => original.respond(article(original.params.docsConnectionEpoch, '# Old backend')))
    expect(body()?.querySelector('h1')?.textContent).toBe('Old backend')

    context = { ...context, docsConnectionEpoch: 'docs.second-connection' }
    await act(async () => mounted.reload())
    expect(body()).toBeUndefined()
    const oldInFlight = await read(1)
    context = { ...context, docsConnectionEpoch: 'docs.next-connection' }
    await act(async () => mounted.reload())
    const newConnection = await read(2)
    expect(newConnection.params).toEqual({
      ...oldInFlight.params,
      docsConnectionEpoch: 'docs.next-connection',
    })
    expect(oldInFlight.signal?.aborted).toBe(true)
    await act(async () => oldInFlight.respond(article(oldInFlight.params.docsConnectionEpoch, '# Too late')))
    expect(body()).toBeUndefined()

    await act(async () => {
      document.documentElement.lang = 'zh-CN'
      window.dispatchEvent(new Event('agnes:locale-changed'))
    })
    const translated = await read(3)
    expect(translated.params.locale).toBe('zh-CN')
    expect(newConnection.signal?.aborted).toBe(true)
    await act(async () =>
      newConnection.respond(article(newConnection.params.docsConnectionEpoch, '# Old language')),
    )
    expect(docs()?.querySelector('p')?.textContent).toBe('作者的**纯文本**说明。')
    expect(body()).toBeUndefined()
    await act(async () =>
      translated.respond(article(translated.params.docsConnectionEpoch, '# English fallback')),
    )
    expect(body()?.getAttribute('lang')).toBe('en')
    expect(body()?.querySelector('h1')?.textContent).toBe('English fallback')

    const updated = { ...packageA, version: '2.0.0', integrity: `sha256-${'c'.repeat(64)}` }
    packages = [updated, packageB]
    // The verified overview has both the new row and its context. An unrelated surface read must
    // not keep old Markdown visible or delay the new document request.
    surfaceReply = new Promise<Response>((resolve) => {
      replyToSurfaces = resolve
    })
    let updateRefresh: Promise<void> | undefined
    await act(async () => {
      updateRefresh = mounted.reload()
    })
    expect(body()).toBeUndefined()
    const updatedRead = await read(4)
    expect(updatedRead.params.expectedIntegrity).toBe(updated.integrity)
    await act(async () => {
      replyToSurfaces?.(Response.json({ surfaces: [] }))
      await updateRefresh
    })
    surfaceReply = undefined
    await act(async () =>
      updatedRead.respond(Response.json({ error: { message: 'Private diagnostics' } }, { status: 503 })),
    )
    expect(docs()?.textContent).not.toContain('Private diagnostics')
    expect(docs()?.querySelector('a')?.getAttribute('href')).toBe(packageA.metadata?.docsUrl)

    await clickTab('details')
    await clickTab('docs')
    const previousSelection = await read(5)
    await select(packageB)
    expect(previousSelection.signal?.aborted).toBe(true)
    expect(docs()).toBeNull()
    await clickTab('docs')
    const nextSelection = await read(6)
    expect(nextSelection.params.id).toBe(packageB.id)
    await act(async () => {
      previousSelection.respond(article(previousSelection.params.docsConnectionEpoch, '# Previous selection'))
      nextSelection.respond(
        Response.json({ found: false, docsConnectionEpoch: nextSelection.params.docsConnectionEpoch }),
      )
    })
    expect(body()).toBeUndefined()
    expect(docs()?.querySelector('[role="status"]')?.textContent).toBe('此软件包没有可用文档。')

    await clickTab('details')
    await clickTab('docs')
    const revoked = await read(7)
    const confirmation = document.querySelector<HTMLDialogElement>('#plugin-confirm')
    await act(async () =>
      view?.configureConfirm({
        title: 'Confirm a plugin change',
        description: 'Existing detail remains below this confirmation.',
        label: 'Confirm',
        run: async () => {},
      }),
    )
    expect(confirmation?.open).toBe(true)
    context = { ...context, permissions: [] }
    await act(async () => mounted.reload())
    await act(async () =>
      revoked.respond(article(revoked.params.docsConnectionEpoch, '# Permission revoked')),
    )
    expect(revoked.signal?.aborted).toBe(true)
    expect(tab('docs')).toBeNull()
    expect(confirmation?.open).toBe(true)
    await act(async () => view?.closeConfirm())
    expect(confirmation?.open).toBe(false)
    expect(tab('docs')).toBeNull()
    context = { ...context, permissions: ['packages.read'] }
    await act(async () => mounted.reload())
    expect(docs()).toBeNull()
    await clickTab('docs')
    const removed = await read(8)
    packages = [updated]
    await act(async () => mounted.reload())
    await act(async () => removed.respond(article(removed.params.docsConnectionEpoch, '# Uninstalled')))
    expect(removed.signal?.aborted).toBe(true)
    expect(docs()).toBeNull()

    await select(updated)
    await clickTab('docs')
    const downgrade = await read(9)
    await act(async () => downgrade.respond(new Response(null, { status: 404 })))
    expect(docs()?.querySelector('a')?.getAttribute('href')).toBe(packageA.metadata?.docsUrl)
    context = { ...context, features: [] }
    await act(async () => mounted.reload())
    expect(pending).toHaveLength(10)
    expect(docs()?.querySelector('a')).not.toBeNull()

    context = { ...context, features: ['packages.docs.v1'], docsConnectionEpoch: 'docs.restored-connection' }
    await act(async () => mounted.reload())
    const restored = await read(10)
    expect(restored.params).toEqual({
      ...downgrade.params,
      docsConnectionEpoch: 'docs.restored-connection',
    })
    await act(async () => mounted.reload())
    expect(pending).toHaveLength(11)
    await act(async () => view?.selectTab('discover'))
    await select(catalogEntry)
    await clickTab('docs')
    expect(restored.signal?.aborted).toBe(true)
    await act(async () => restored.respond(article(restored.params.docsConnectionEpoch, '# Installed only')))
    expect(body()).toBeUndefined()
    expect(docs()?.querySelector('a')).not.toBeNull()
    expect(pending).toHaveLength(11)
  } finally {
    replyToSurfaces?.(Response.json({ surfaces: [] }))
    await act(async () => mounted.dispose())
    document.documentElement.lang = previousLanguage
    fetcher.mockRestore()
  }
})

it('coalesces pending-review reads and rejects a response invalidated in flight', async () => {
  const { PluginAdminApi } = await import('@agnes/web-admin/admin/plugins/api')
  const { PluginsPage } = await import('../src/pages/plugins-page.js')
  const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({}))
  const adminContext = {
    profile: 'synthetic',
    clientId: 'web',
    permissions: ['packages.read' as const],
    readOnly: false,
  }
  vi.spyOn(PluginAdminApi, 'context').mockResolvedValue(adminContext)
  vi.spyOn(PluginAdminApi, 'overview').mockResolvedValue({
    context: adminContext,
    inventory: { packages: [] },
  })
  vi.spyOn(PluginAdminApi.prototype, 'list').mockResolvedValue({ packages: [] } as never)
  vi.spyOn(PluginAdminApi.prototype, 'treeList').mockResolvedValue({ nodes: [] } as never)
  vi.spyOn(PluginAdminApi.prototype, 'surfaceLinks').mockResolvedValue({ surfaces: [] })
  vi.spyOn(PluginAdminApi.prototype, 'runtime').mockRejectedValue(new Error('optional'))
  vi.spyOn(PluginAdminApi.prototype, 'composition').mockRejectedValue(new Error('optional'))
  vi.spyOn(PluginAdminApi.prototype, 'catalog').mockResolvedValue({ items: [], nextCursor: null })
  const pins = vi.spyOn(PluginAdminApi.prototype, 'pinsInspect').mockRejectedValue(new Error('forbidden'))
  let hidden = false
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => (hidden ? 'hidden' : 'visible'))
  const reads: ((value: unknown) => void)[] = []
  const failures: ((reason: Error) => void)[] = []
  vi.spyOn(PluginAdminApi.prototype, 'candidatesList').mockImplementation(
    () =>
      new Promise((resolve, reject) => {
        reads.push(resolve as (value: unknown) => void)
        failures.push(reject)
      }),
  )
  for (const id of ['plugin-detail', 'source-dialog', 'plugin-confirm']) {
    const dialog = document.createElement('dialog')
    dialog.id = id
    document.body.append(dialog)
  }
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const context = {
    t: (key: string) => key,
    data: { call: async () => ({}), sessionId: () => undefined, openSettings() {}, startDraft() {} },
  }
  const badge = () => host.querySelector('[data-testid="plugins-tab-review"]')?.textContent
  try {
    await act(async () => root.render(createElement(PluginsPage, { context })))
    await vi.waitFor(() => expect(reads.length).toBe(1))
    await act(async () => reads[0]?.({ candidates: [] }))
    expect(pins).not.toHaveBeenCalled()
    expect(host.querySelector('[data-testid="plugin-held-versions"]')).toBeNull()
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(reads).toHaveLength(1)
    await act(async () => window.dispatchEvent(new Event('agnes:candidates-changed')))
    await vi.waitFor(() => expect(reads.length).toBe(2))
    await act(async () => window.dispatchEvent(new Event('agnes:candidate-count-changed')))
    // True invalidations are queued, never read in parallel or accepted as an older snapshot.
    expect(reads).toHaveLength(2)
    await act(async () => reads[1]?.({ candidates: [{ state: 'review' }] }))
    expect(badge()).not.toContain('1')
    await vi.waitFor(() => expect(reads).toHaveLength(3))
    await act(async () => reads[2]?.({ candidates: [{ state: 'review' }, { state: 'review' }] }))
    await vi.waitFor(() => expect(badge()).toContain('2'))
    await act(async () => window.dispatchEvent(new Event('agnes:candidates-changed')))
    expect(reads).toHaveLength(4)
    await act(async () => failures[3]?.(new Error('unavailable')))
    expect(badge()).toContain('2')
    hidden = true
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      window.dispatchEvent(new Event('agnes:candidates-changed'))
    })
    expect(reads).toHaveLength(4)
    hidden = false
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      window.dispatchEvent(new Event('focus'))
    })
    expect(reads).toHaveLength(5)
    await act(async () => reads[4]?.({ candidates: [{ state: 'review' }] }))
    expect(badge()).toContain('1')
  } finally {
    await act(async () => root.unmount())
    fetcher.mockRestore()
    vi.restoreAllMocks()
  }
})

it.each([false, true])(
  'keeps the chat selector on an empty or failed runtime and recovers after refresh (failed=%s)',
  async (failed) => {
    const host = document.body.appendChild(document.createElement('div')),
      root = createRoot(host)
    let unavailable = failed,
      hasTarget = false
    const configure = vi.fn()
    const call = vi.fn(async (_method: string, params: any) => {
      if (params.service === 'channel.status') return { output: { state: 'failed', code: 'unavailable' } }
      if (unavailable) throw Error('runtime failed')
      return {
        output: {
          instances: [
            {
              id: 'bot',
              version: 4,
              connection: { channel: 'connected', daemon: 'connected' },
              bindings: [],
              targets: hasTarget
                ? [{ id: 'peer', label: 'Verified peer', confirmed: true, unavailable: false }]
                : [],
            },
          ],
        },
      }
    })
    const data = { call } as unknown as HomePageData
    try {
      await act(async () =>
        root.render(
          createElement(SessionBindings, {
            data,
            provider: { extension: 'plugin/wechat' } as any,
            sessionId: 'session',
            instanceIds: ['bot'],
            refreshKey: 'one',
            zh: false,
            onConfigure: configure,
          }),
        ),
      )
      await vi.waitFor(() => expect(host.querySelector('[role="combobox"]')).not.toBeNull())
      const button = (name: string) =>
        [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === name)!
      expect(button('Bind this session').disabled).toBe(true)
      if (failed) {
        expect(host.textContent).toContain('channel failed to start')
        await act(async () => button('Connection settings').click())
        expect(configure).toHaveBeenCalled()
      } else expect(host.textContent).toContain('Send the bot a message')
      unavailable = false
      hasTarget = true
      await act(async () => button('Refresh bindings and targets').click())
      expect(host.textContent).not.toContain('channel failed to start')
      await act(async () =>
        host
          .querySelector('[role="combobox"]')
          ?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })),
      )
      expect(document.body.textContent).toContain('Verified peer')
      expect(
        call.mock.calls.every(
          ([, params]) => !['channel.bind', 'channel.configure', 'channel.retry'].includes(params.service),
        ),
      ).toBe(true)
    } finally {
      await act(async () => root.unmount())
    }
  },
)

describe('dynamic channels tab visibility and recovery', () => {
  const makeChannelPackage = (
    overrides: Partial<PackageInstalledDescriptor> = {},
  ): PackageInstalledDescriptor => ({
    id: '@acme/channel-feishu',
    version: '1.0.0',
    source: { type: 'npm', ref: 'npm:@acme/channel-feishu@1.0.0' },
    integrity: `sha256-${'a'.repeat(64)}`,
    capabilityHash: 'b'.repeat(64),
    trusted: true,
    desired: 'installed-disabled',
    actual: 'not-running',
    provides: ['channel'],
    contributions: [],
    blockers: [],
    metadata: { displayName: 'Feishu Channel', summary: 'Connect Feishu bots', description: 'Feishu' },
    ...overrides,
  })

  async function mountPluginsPage(options: {
    selection?: Record<string, unknown>
    packages?: () => PackageInstalledDescriptor[]
    availability: () => {
      providers: unknown[]
      installedChannels: {
        packageId: string
        state: 'active' | 'disabled' | 'failed' | 'untrusted'
        displayName?: string
      }[]
    }
    overview?: () => unknown
  }) {
    const { PluginAdminApi } = await import('@agnes/web-admin/admin/plugins/api')
    const { homeNavigation } = await import('@agnes/web-client')
    const { PluginsPage } = await import('../src/pages/plugins-page.js')
    const adminContext = {
      profile: 'synthetic',
      clientId: 'web',
      permissions: ['packages.read' as const, 'packages.activate' as const, 'packages.trust' as const],
      readOnly: false,
    }
    const readPackages = () => options.packages?.() ?? []
    const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({}))
    vi.spyOn(PluginAdminApi, 'context').mockResolvedValue(adminContext)
    vi.spyOn(PluginAdminApi, 'overview').mockImplementation(async () => ({
      context: adminContext,
      inventory: { packages: readPackages() },
    }))
    vi.spyOn(PluginAdminApi.prototype, 'list').mockImplementation(
      async () => ({ packages: readPackages() }) as never,
    )
    vi.spyOn(PluginAdminApi.prototype, 'treeList').mockResolvedValue({ nodes: [] } as never)
    vi.spyOn(PluginAdminApi.prototype, 'surfaceLinks').mockResolvedValue({ surfaces: [] })
    vi.spyOn(PluginAdminApi.prototype, 'runtime').mockRejectedValue(new Error('optional'))
    vi.spyOn(PluginAdminApi.prototype, 'composition').mockRejectedValue(new Error('optional'))
    vi.spyOn(PluginAdminApi.prototype, 'catalog').mockResolvedValue({ items: [], nextCursor: null })
    vi.spyOn(PluginAdminApi.prototype, 'candidatesList').mockResolvedValue({ candidates: [] } as never)
    const call = vi.fn(async (method: string) => {
      if (method === 'channels.availability') return options.availability()
      if (method === 'channels.overview') return options.overview?.() ?? { channels: [], sessions: [] }
      return {}
    })
    for (const id of ['plugin-detail', 'source-dialog', 'plugin-confirm']) {
      const dialog = document.createElement('dialog')
      dialog.id = id
      document.body.append(dialog)
    }
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    const render = async (selection = options.selection) => {
      await act(async () =>
        root.render(
          createElement(PluginsPage, {
            context: {
              t: (key: string) => key,
              ...(selection ? { selection } : {}),
              data: {
                call,
                sessionId: () => undefined,
                openSettings() {},
                startDraft() {},
              },
            },
          }),
        ),
      )
    }
    await render()
    return {
      host,
      call,
      homeNavigation,
      render,
      cleanup: async () => {
        await act(async () => root.unmount())
        homeNavigation.close()
        fetcher.mockRestore()
        vi.restoreAllMocks()
      },
    }
  }

  it('hides the Channels tab when 0 channel packages are installed and guides deep-links to the channel market', async () => {
    const mounted = await mountPluginsPage({
      selection: { tab: 'plugins' },
      availability: () => ({ providers: [], installedChannels: [] }),
    })
    try {
      await vi.waitFor(() =>
        expect(mounted.call.mock.calls.some(([method]) => method === 'channels.availability')).toBe(true),
      )
      expect(mounted.host.querySelector('[data-testid="plugins-tab-channels"]')).toBeNull()
      expect(mounted.call.mock.calls.some(([method]) => method === 'channels.context')).toBe(false)

      // Direct deep-link to ?page=plugins&tab=channels shows install guidance without crashing.
      await mounted.render({ tab: 'channels' })
      await vi.waitFor(() =>
        expect(mounted.host.querySelector('[data-testid="channels-install-guidance"]')).not.toBeNull(),
      )
      expect(mounted.host.querySelector('[data-testid="plugins-tab-channels"]')).toBeNull()
      const cta = mounted.host.querySelector<HTMLButtonElement>('[data-testid="channels-browse-market"]')
      expect(cta).not.toBeNull()
      await act(async () => cta!.click())
      expect(mounted.homeNavigation.getSnapshot()).toEqual({
        id: 'plugins',
        selection: { tab: 'market', kind: 'channel' },
      })
    } finally {
      await mounted.cleanup()
    }
  })

  it.each(['disabled', 'failed', 'untrusted'] as const)(
    'keeps the Channels tab visible and surfaces recovery controls for a %s channel package',
    async (state) => {
      const pkg = makeChannelPackage({
        trusted: state !== 'untrusted',
        desired: state === 'failed' ? 'enabled' : 'installed-disabled',
        actual: state === 'failed' ? 'failed' : 'not-running',
      })
      const mounted = await mountPluginsPage({
        selection: { tab: 'channels' },
        packages: () => [pkg],
        availability: () => ({
          providers: [],
          installedChannels: [{ packageId: pkg.id, state, displayName: 'Feishu Channel' }],
        }),
      })
      try {
        await vi.waitFor(() =>
          expect(mounted.host.querySelector('[data-testid="plugins-tab-channels"]')).not.toBeNull(),
        )
        await vi.waitFor(() =>
          expect(
            mounted.host.querySelector(`[data-testid="channel-package-banner-${state}"]`),
          ).not.toBeNull(),
        )
        expect(mounted.host.textContent).toContain('Feishu Channel')
        if (state === 'disabled') {
          expect(mounted.host.querySelector('[data-testid="channel-package-enable"]')).not.toBeNull()
        } else if (state === 'untrusted') {
          expect(mounted.host.querySelector('[data-testid="channel-package-review"]')).not.toBeNull()
        } else {
          expect(mounted.host.querySelector('[data-testid="channel-package-inspect"]')).not.toBeNull()
        }
        // Topbar refresh on the Channels tab dispatches agnes-channels-changed and refreshes availability.
        const channelEvents = vi.fn()
        window.addEventListener('agnes-channels-changed', channelEvents)
        const availBefore = mounted.call.mock.calls.filter(([m]) => m === 'channels.availability').length
        try {
          const refreshButton = mounted.host.querySelector<HTMLButtonElement>(
            '[data-testid="plugins-refresh"]',
          )
          expect(refreshButton?.disabled).toBe(false)
          await act(async () => refreshButton!.click())
          expect(channelEvents).toHaveBeenCalledTimes(1)
          await vi.waitFor(() =>
            expect(
              mounted.call.mock.calls.filter(([m]) => m === 'channels.availability').length,
            ).toBeGreaterThan(availBefore),
          )
        } finally {
          window.removeEventListener('agnes-channels-changed', channelEvents)
        }
      } finally {
        await mounted.cleanup()
      }
    },
  )

  it('updates Channels tab visibility immediately on agnes:plugins-invalidated without waiting for a 5s timer', async () => {
    let installed: {
      packageId: string
      state: 'active' | 'disabled' | 'failed' | 'untrusted'
      displayName?: string
    }[] = []
    const mounted = await mountPluginsPage({
      selection: { tab: 'plugins' },
      availability: () => ({ providers: [], installedChannels: installed }),
    })
    try {
      await vi.waitFor(() =>
        expect(mounted.call.mock.calls.some(([method]) => method === 'channels.availability')).toBe(true),
      )
      expect(mounted.host.querySelector('[data-testid="plugins-tab-channels"]')).toBeNull()

      installed = [{ packageId: '@acme/channel-feishu', state: 'active', displayName: 'Feishu' }]
      await act(async () => window.dispatchEvent(new Event('agnes:plugins-invalidated')))
      await vi.waitFor(() =>
        expect(mounted.host.querySelector('[data-testid="plugins-tab-channels"]')).not.toBeNull(),
      )

      installed = []
      await act(async () => window.dispatchEvent(new Event('agnes:plugins-invalidated')))
      await vi.waitFor(() =>
        expect(mounted.host.querySelector('[data-testid="plugins-tab-channels"]')).toBeNull(),
      )
    } finally {
      await mounted.cleanup()
    }
  })

  it('does not poll channels.overview while inactive', async () => {
    vi.useFakeTimers()
    const { useChannelOverview } = await import('../src/pages/channel-model.js')
    const call = vi.fn(async () => ({ channels: [], sessions: [] }))
    const data = { call } as unknown as HomePageData
    function Probe({ active }: { active: boolean }) {
      useChannelOverview(data, active)
      return null
    }
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    try {
      await act(async () => root.render(createElement(Probe, { active: false })))
      await vi.advanceTimersByTimeAsync(15_000)
      expect(call).not.toHaveBeenCalled()
      await act(async () => root.render(createElement(Probe, { active: true })))
      expect(call).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(call).toHaveBeenCalledTimes(2)
      await act(async () => root.render(createElement(Probe, { active: false })))
      await vi.advanceTimersByTimeAsync(15_000)
      expect(call).toHaveBeenCalledTimes(2)
    } finally {
      await act(async () => root.unmount())
      vi.useRealTimers()
    }
  })
})
