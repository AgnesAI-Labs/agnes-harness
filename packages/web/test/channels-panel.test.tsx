/** @vitest-environment happy-dom */

import { homeNavigation } from '@agnes/web-client'
import { getByRole, queryByRole } from '@testing-library/dom'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { callChannel } from '../src/pages/channel-api.js'
import { ChannelDialogHost } from '../src/pages/channel-dialog.js'
import { closeChannelDialog } from '../src/pages/channel-dialog-state.js'
import { CHANNELS_CHANGED } from '../src/pages/channel-model.js'
import { ChannelsPanel } from '../src/pages/channels.js'
import type { HomePageData } from '../src/pages/host.js'

const wechat = {
  extension: 'plugin/wechat',
  bindingAvailable: true,
  manifest: { id: 'wechat', displayName: 'WeChat', auth: { modes: ['qr'], sessionBinding: true } },
}
const feishu = {
  extension: 'plugin/feishu',
  bindingAvailable: true,
  manifest: { id: 'feishu', displayName: 'Feishu', auth: { modes: ['qr'], sessionBinding: true } },
}
const attemptId = 'd'.repeat(32)
const qr = {
  state: 'qr',
  attemptId,
  qrPayload: 'synthetic-wechat-code',
  expiresAt: '2100-01-01T00:00:00Z',
}
const sessionId = 'channel:temporary-conversation'
const instanceId = 'wechat-bot'

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function connectedBot(channel = 'connected') {
  return {
    id: instanceId,
    label: 'Work bot',
    version: 1,
    connection: { channel, daemon: 'connected' },
    unavailable: false,
    bindings: [{ sessionId, sessionTitle: 'Temporary conversation', label: 'Owner', state: 'active' }],
  }
}

async function mountChannels(
  call: unknown,
  options?: { approval?: unknown; language?: 'en' | 'zh-CN'; openConversation?(id: string): void },
) {
  const previousLanguage = document.documentElement.lang
  document.documentElement.lang = options?.language ?? 'en'
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const data = { call, requestProfileApproval: options?.approval } as HomePageData
  const authScope = () => 'bot-only-channels'
  await act(async () => {
    homeNavigation.open('plugins', { tab: 'channels' })
    root.render(
      createElement(
        'div',
        null,
        createElement(ChannelsPanel, { data }),
        createElement(ChannelDialogHost, { data, authScope, openConversation: options?.openConversation }),
      ),
    )
  })
  return {
    host,
    dispose: async () => {
      await act(async () => {
        closeChannelDialog()
        homeNavigation.close()
        root.unmount()
      })
      sessionStorage.removeItem(`agnes:wechat-session:${JSON.stringify([authScope(), wechat.extension])}`)
      sessionStorage.removeItem(`agnes:wechat-session:${JSON.stringify([authScope(), feishu.extension])}`)
      host.remove()
      document.documentElement.lang = previousLanguage
    },
  }
}

it('offers robot binding only for verified QR providers and keeps legacy conversation links readable', async () => {
  const legacyFeishu = { ...feishu, manifest: { id: 'feishu', displayName: 'Feishu' } }
  const call = vi.fn(async () => ({
    channels: [
      { provider: wechat, instances: [] },
      { provider: legacyFeishu, instances: [{ ...connectedBot('stopped'), mode: 'dedicated' }] },
    ],
  }))
  const page = await mountChannels(call)
  try {
    await vi.waitFor(() => expect(getByRole(page.host, 'button', { name: 'Bind WeChat' })).toBeTruthy())
    const legacy = getByRole(page.host, 'region', { name: 'Feishu' })
    expect(queryByRole(legacy, 'button', { name: 'Bind Feishu' })).toBeNull()
    expect(legacy.textContent).toContain('does not support bot binding')
    expect(getByRole(legacy, 'link', { name: 'Enter conversation' }).getAttribute('href')).toBe(
      `?session=${encodeURIComponent(sessionId)}`,
    )
    expect(page.host.textContent).not.toMatch(/Shared|Dedicated|Move to session|Attach chat target/)
  } finally {
    await page.dispose()
  }
})

it('replays an unconfirmed binding, then leaves Channels open with a link to the created chat', async () => {
  const receipt = {
    state: 'approval-required',
    operationId: 'approval-operation',
    decision: { id: 'wechat-approval', sessionId: null, profileId: 'local-dev' },
  }
  const bound = { state: 'bound', attemptId, instanceId, sessionId, created: true }
  let list = [] as ReturnType<typeof connectedBot>[]
  let start = () => ({ state: 'approval-required', attemptId, receipt }) as object
  let poll = () => Promise.resolve<object>(qr)
  const call = vi.fn(async (method: string, _params: unknown) => {
    switch (method) {
      case 'channels.overview':
        return { channels: [{ provider: wechat, instances: list }] }
      case 'channels.auth.start':
        return start()
      case 'channels.auth.poll':
        return poll()
      default:
        throw new Error(`Unexpected method ${method}`)
    }
  })
  const approval = vi.fn()
  const openConversation = vi.fn()
  const page = await mountChannels(call, { approval, openConversation })
  try {
    const bind = await vi.waitFor(() => getByRole(page.host, 'button', { name: 'Bind WeChat' }))
    await act(async () => bind.click())
    await vi.waitFor(() => expect(approval).toHaveBeenCalledWith(receipt))
    const startParams = call.mock.calls.find(([method]) => method === 'channels.auth.start')?.[1]
    expect(startParams).toEqual({
      mode: 'qr',
      extension: wechat.extension,
      bind: { kind: 'new-session', operationId: expect.stringMatching(/^[a-f0-9-]{36}$/u) },
    })
    await vi.waitFor(() => expect(document.querySelector('[data-testid="channel-auth-qr"] svg')).toBeTruthy())

    poll = () => Promise.reject(new Error('unconfirmed binding'))
    await vi.waitFor(() => expect(document.body.textContent).toContain('Binding could not be confirmed'))
    list = [connectedBot()]
    start = () => bound
    const address = location.href
    await act(async () => getByRole(document.body, 'button', { name: 'Try again' }).click())
    await vi.waitFor(() => {
      expect(queryByRole(document.body, 'dialog', { name: 'Bind WeChat' })).toBeNull()
      expect(homeNavigation.getSnapshot()).toEqual({ id: 'plugins', selection: { tab: 'channels' } })
      expect(location.href).toBe(address)
      expect(getByRole(page.host, 'link', { name: 'Enter conversation' }).getAttribute('href')).toBe(
        `?session=${encodeURIComponent(sessionId)}`,
      )
    })
    expect(call.mock.calls.filter(([method]) => method === 'channels.auth.start')).toEqual([
      ['channels.auth.start', startParams],
      ['channels.auth.start', startParams],
    ])
    expect(call.mock.calls.some(([method]) => method === 'channels.auth.cancel')).toBe(false)
    expect(openConversation).not.toHaveBeenCalled()
  } finally {
    await page.dispose()
  }
})

it.each(['current', 'left page', 'asked to cancel'] as const)(
  'only enters a new Feishu conversation from a current uncancelled dialog (%s)',
  async (selection) => {
    const bound = deferred<object>()
    const cancel = deferred<object>()
    const openConversation = vi.fn()
    let connected = false
    const call = vi.fn(async (method: string) => {
      if (method === 'channels.overview') {
        return { channels: [{ provider: feishu, instances: connected ? [connectedBot()] : [] }] }
      }
      if (method === 'channels.auth.start') return qr
      if (method === 'channels.auth.poll') return bound.promise
      if (method === 'channels.auth.cancel') return cancel.promise
      throw new Error(`Unexpected method ${method}`)
    })
    const page = await mountChannels(call, { openConversation })
    try {
      const bind = await vi.waitFor(() => getByRole(page.host, 'button', { name: 'Bind Feishu' }))
      await act(async () => bind.click())
      await vi.waitFor(() => expect(call).toHaveBeenCalledWith('channels.auth.poll', expect.anything()))
      if (selection === 'left page') await act(async () => homeNavigation.open('agents'))
      if (selection === 'asked to cancel') {
        await act(async () => getByRole(document.body, 'button', { name: 'Cancel' }).click())
        expect(call).toHaveBeenCalledWith('channels.auth.cancel', expect.anything())
      }
      connected = true
      await act(async () =>
        bound.resolve({ state: 'bound', attemptId, instanceId, sessionId, created: true }),
      )
      await act(async () => cancel.resolve({ cancelled: false }))
      expect(queryByRole(document.body, 'dialog', { name: 'Bind Feishu' })).toBeNull()
      if (selection === 'current') expect(openConversation).toHaveBeenCalledExactlyOnceWith(sessionId)
      else expect(openConversation).not.toHaveBeenCalled()
      if (selection === 'left page') expect(homeNavigation.getSnapshot()?.id).toBe('agents')
      else {
        const link = await vi.waitFor(() => getByRole(page.host, 'link', { name: 'Enter conversation' }))
        expect(link.getAttribute('href')).toBe(`?session=${encodeURIComponent(sessionId)}`)
      }
    } finally {
      await page.dispose()
    }
  },
)

it.each([
  ['https://applink.feishu.cn/client/bot/open?appId=cli_robot', true],
  ['https://applink.larksuite.com/client/bot/open?appId=cli_robot-_1', true],
  ['https://applink.feishu.cn.invalid/client/bot/open?appId=cli_robot', false],
  ['https://applink.feishu.cn/client/bot/open?appId=cli_robot&redirect=https://invalid.example', false],
])('keeps the Feishu hint readable and links trusted robot destinations (%s)', async (url, trusted) => {
  const hint = `打开机器人（${url}），发送一条消息。`
  const call = vi.fn(async (method: string) => {
    if (method === 'channels.overview') return { channels: [{ provider: feishu, instances: [] }] }
    return { state: 'scanned', attemptId, hint }
  })
  const page = await mountChannels(call)
  try {
    const bind = await vi.waitFor(() => getByRole(page.host, 'button', { name: 'Bind Feishu' }))
    await act(async () => bind.click())
    const dialog = getByRole(document.body, 'dialog', { name: 'Bind Feishu' })
    await vi.waitFor(() => expect(dialog.textContent).toContain(hint))
    const link = queryByRole(dialog, 'link', { name: url })
    if (trusted) {
      expect(link?.getAttribute('href')).toBe(url)
      expect(link?.getAttribute('target')).toBe('_blank')
      expect(link?.getAttribute('rel')).toBe('noopener noreferrer')
    } else expect(link).toBeNull()
  } finally {
    await page.dispose()
  }
})

it.each([
  [wechat, '微信'],
  [feishu, '飞书'],
])('reauthorizes only the bound robot and leaves its conversation openable (%j)', async (provider, name) => {
  const call = vi.fn(async (method: string, _params: unknown) => {
    if (method === 'channels.auth.start') return { state: 'bound', attemptId, instanceId, sessionId }
    return {
      channels: [
        {
          provider: { ...provider, manifest: { ...provider.manifest, displayNames: { 'zh-CN': name } } },
          configurationRevision: 'rev',
          instances: [connectedBot('auth-expired')],
        },
      ],
    }
  })
  const openConversation = vi.fn()
  const page = await mountChannels(call, { language: 'zh-CN', openConversation })
  try {
    const reauthorize = await vi.waitFor(() => getByRole(page.host, 'button', { name: `重新授权${name}` }))
    expect(page.host.textContent).toContain('认证已过期')
    await act(async () => reauthorize.click())
    await vi.waitFor(() => {
      expect(call).toHaveBeenCalledWith('channels.auth.start', {
        extension: provider.extension,
        mode: 'qr',
        bind: { sessionId, instanceId },
      })
      expect(queryByRole(document.body, 'dialog', { name: `重新授权${name}` })).toBeNull()
    })
    expect(getByRole(page.host, 'link', { name: '进入对话' }).getAttribute('href')).toBe(
      `?session=${encodeURIComponent(sessionId)}`,
    )
    expect(openConversation).not.toHaveBeenCalled()
  } finally {
    await page.dispose()
  }
})

it('coalesces a Channels invalidation while the current overview is in flight', async () => {
  const resolvers: ((value: unknown) => void)[] = []
  const call = vi.fn(() => new Promise((resolve) => resolvers.push(resolve)))
  const page = await mountChannels(call)
  const overview = (label: string) => ({
    channels: [{ provider: wechat, instances: [{ ...connectedBot(), label }] }],
  })
  try {
    await vi.waitFor(() => expect(resolvers).toHaveLength(1))
    await act(async () => window.dispatchEvent(new Event(CHANNELS_CHANGED)))
    await act(async () => resolvers[0]?.(overview('Stale bot')))
    await vi.waitFor(() => expect(resolvers).toHaveLength(2))
    expect(page.host.textContent).not.toContain('Stale bot')
    await act(async () => resolvers[1]?.(overview('Current bot')))
    await vi.waitFor(() => expect(page.host.textContent).toContain('Current bot'))
  } finally {
    await page.dispose()
  }
})

it('passes the native channel refusal code and reason through the browser client', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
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
    ),
  )
  try {
    await expect(callChannel('channels.remove', {})).rejects.toMatchObject({
      code: 'CHANNEL_REFUSED',
      reason: 'exists',
    })
  } finally {
    vi.unstubAllGlobals()
  }
})
