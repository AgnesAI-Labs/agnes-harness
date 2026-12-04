/** @vitest-environment happy-dom */

import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  type ChannelCaller,
  channelBindingsStore,
  registerChannelCaller,
  resetChannelBindingsRuntime,
} from '../src/channels/draft-channel-state.js'
import { CHANNELS_CHANGED } from '../src/pages/channel-model.js'
import { CONVERSATION_SLOT } from '../src/region-slots.js'
import { WorkspaceSessions } from '../src/sidebar-session-list.js'
import { enT } from './helpers/locale.js'
import { mountRenderedIndex, resetWebDom } from './web-dom-fixture.js'

// A slot change commits in a few milliseconds, but a loaded runner has taken longer than the fixed
// 20 ms these checks used to sleep. Wait for the rendered state instead.
const committed = { timeout: 5_000 }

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
                    label: 'Platform Ops',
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
  registerChannelCaller(channelCall as ChannelCaller)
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
    resetChannelBindingsRuntime()
    await act(async () => root.unmount())
    host.remove()
    document.documentElement.lang = language
  }
})

it('refreshes sidebar badges without an old read replacing a newer one', async () => {
  const availResolvers: Array<(value: unknown) => void> = []
  const storeCall = vi.fn((method: string) => {
    if (method === 'channels.availability') {
      return new Promise((resolve) => {
        availResolvers.push(resolve)
      })
    }
    if (method === 'channels.overview') return Promise.resolve({ channels: [] })
    throw new Error(`unexpected ${method}`)
  })
  registerChannelCaller(storeCall as ChannelCaller)
  const unsub1 = channelBindingsStore.subscribe(() => {})
  await vi.waitFor(() => expect(availResolvers).toHaveLength(1))
  channelBindingsStore.reset()
  unsub1()
  const unsub2 = channelBindingsStore.subscribe(() => {})
  await vi.waitFor(() => expect(availResolvers).toHaveLength(2))
  // Old run settles AFTER reset started run #2.
  availResolvers[0]!({ providers: [], installedChannels: [] })
  await Promise.resolve()
  await Promise.resolve()
  // Dispatching CHANNELS_CHANGED while run #2 is STILL in-flight must NOT start a concurrent run #3.
  window.dispatchEvent(new Event(CHANNELS_CHANGED))
  await Promise.resolve()
  expect(availResolvers).toHaveLength(2)
  availResolvers[1]!({ providers: [], installedChannels: [] })
  await vi.waitFor(() => expect(availResolvers).toHaveLength(3))
  availResolvers[2]!({ providers: [], installedChannels: [] })
  await vi.waitFor(() => expect(channelBindingsStore.getSnapshot().loaded).toBe(true))
  unsub2()
})

describe('rendered conversation region', () => {
  let runtime: Awaited<ReturnType<typeof mountRenderedIndex>> | undefined

  afterEach(async () => {
    resetChannelBindingsRuntime()
    await runtime?.dispose()
    runtime = undefined
    resetWebDom()
    document.documentElement.lang = 'en'
  })

  it('renders the outer component boundary with all existing child region mounts', async () => {
    runtime = await mountRenderedIndex()
    const conversation = document.querySelector('#conversation-shell')
    await vi.waitFor(
      () =>
        expect(conversation?.querySelector('[data-slot="ui:empty-state"] #empty-state-title')).toBeTruthy(),
      committed,
    )
    expect(conversation?.querySelector('[data-slot="ui:conversation"]')).toBeTruthy()
    expect(conversation?.querySelector('[data-slot="ui:transcript"] #transcript-content')).toBeTruthy()
    expect(conversation?.querySelector('[data-slot="ui:empty-state"] #empty-state-title')).toBeTruthy()
    expect(conversation?.querySelector('#new-content')).toBeInstanceOf(HTMLButtonElement)
    expect(document.querySelector('[data-slot="ui:approval"] #approval-content')).toBeTruthy()
    expect(document.querySelector('[data-slot="ui:composer"] #prompt')).toBeTruthy()
  })

  it('shadows only the conversation boundary and restores child mounts after unload', async () => {
    runtime = await mountRenderedIndex()
    const conversation = document.querySelector('#conversation-shell')
    const remove = runtime.registry.register(
      {
        name: CONVERSATION_SLOT as string,
        id: 'fixture-conversation-shadow',
        owner: 'fixture',
        priority: -1,
      },
      () => createElement('div', { id: 'shadow-conversation' }, '替换对话容器'),
    )
    await vi.waitFor(() => {
      expect(conversation?.querySelector('#shadow-conversation')?.textContent).toBe('替换对话容器')
      expect(conversation?.querySelector('#transcript')).toBeNull()
      expect(conversation?.querySelector('#empty-state')).toBeNull()
    }, committed)
    expect(document.querySelector('[data-slot="ui:approval"] #approval-content')).toBeTruthy()
    expect(document.querySelector('[data-slot="ui:composer"] #prompt')).toBeTruthy()

    remove()
    await vi.waitFor(() => {
      expect(conversation?.querySelector('#shadow-conversation')).toBeNull()
      expect(conversation?.querySelector('[data-slot="ui:transcript"] #transcript-content')).toBeTruthy()
      expect(conversation?.querySelector('[data-slot="ui:empty-state"] #empty-state-title')).toBeTruthy()
    }, committed)
  })

  it('mounts session header child outlets only after a session becomes available', async () => {
    runtime = await mountRenderedIndex()
    runtime.session.setSession('session-header-1')
    const remove = runtime.registry.register(
      {
        name: 'conversation.session.header.actions',
        id: 'fixture-session-header-action',
        owner: 'fixture',
      },
      ({ owner }: { owner: { sessionId: string } }) =>
        createElement(
          'button',
          { id: 'fixture-session-header-action-button', type: 'button' },
          owner.sessionId,
        ),
    )
    await vi.waitFor(() => {
      expect(document.querySelector('.conversation-session-header')).toBeTruthy()
      expect(document.querySelector('#fixture-session-header-action-button')?.textContent).toBe(
        'session-header-1',
      )
    }, committed)
    remove()
  })

  it('leaves channel management off the draft and existing conversation headers even with a channel installed', async () => {
    const channelCall = vi.fn(async (method: string) => {
      if (method === 'channels.availability') return { providers: [{ extension: 'plugin/wechat' }] }
      if (method === 'channels.overview') return { channels: [] }
      throw new Error(`unexpected ${method}`)
    })
    registerChannelCaller(channelCall as ChannelCaller)
    runtime = await mountRenderedIndex()
    await vi.waitFor(() => expect(channelCall).toHaveBeenCalledWith('channels.overview', {}), committed)
    expect(document.querySelector('[data-testid="session-channel-capsule"]')).toBeNull()

    runtime.session.setSession('session-with-channel-plugin')
    await vi.waitFor(
      () => expect(document.querySelector('.conversation-session-header')).toBeTruthy(),
      committed,
    )
    expect(document.querySelector('[data-testid="session-channel-capsule"]')).toBeNull()
    expect(channelCall.mock.calls.some(([method]) => method === 'channels.sessionList')).toBe(false)
  })
})
