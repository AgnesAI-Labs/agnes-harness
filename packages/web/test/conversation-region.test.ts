/** @vitest-environment happy-dom */

import type { Session } from '@agnes/sdk/browser'
import { act, createElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionBindingOwner } from '../src/app/session-owner.js'
import { createSubmissionController } from '../src/app/submission-controller.js'
import { SubmissionOwner } from '../src/app/submission-owner.js'
import {
  bindPendingDraftChannel,
  type ChannelCaller,
  draftChannelState,
  registerDraftChannelBridge,
  resetDraftChannelRuntime,
  retryDraftChannelBindAndSend,
} from '../src/channels/draft-channel-state.js'
import { CHANNELS_CHANGED } from '../src/pages/channel-model.js'
import { CONVERSATION_SLOT } from '../src/region-slots.js'
import { mountRenderedIndex, resetWebDom } from './web-dom-fixture.js'

// A slot change commits in a few milliseconds, but a loaded runner has taken longer than the fixed
// 20 ms these checks used to sleep. Wait for the rendered state instead.
const committed = { timeout: 5_000 }

describe('rendered conversation region', () => {
  let runtime: Awaited<ReturnType<typeof mountRenderedIndex>> | undefined

  afterEach(async () => {
    resetDraftChannelRuntime()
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

  it('renders no channel capsule and makes zero sessionList calls when 0 channel packages are installed', async () => {
    document.documentElement.lang = 'en'
    const channelCall = vi.fn(async (method: string) => {
      if (method === 'channels.availability') return { providers: [], installedChannels: [] }
      throw new Error(`unexpected ${method}`)
    })
    registerDraftChannelBridge({ channelCall: channelCall as unknown as ChannelCaller })
    runtime = await mountRenderedIndex()
    runtime.session.setSession('session-no-channels')

    await vi.waitFor(() => expect(channelCall).toHaveBeenCalledWith('channels.availability', {}), committed)
    expect(document.querySelector('[data-testid="session-channel-capsule"]')).toBeNull()
    expect(channelCall.mock.calls.some(([method]) => method === 'channels.sessionList')).toBe(false)
  })

  it('shows bound sync capsule in conversation header, switches mode/verbosity, and unbinds in place', async () => {
    document.documentElement.lang = 'en'
    let binding: {
      targetId: string
      label: string
      mode: 'sync' | 'notify-approve' | 'context-only'
      verbosity: 'concise' | 'verbose'
      state: string
    } | null = {
      targetId: 'a'.repeat(32),
      label: 'Release Room',
      mode: 'sync',
      verbosity: 'concise',
      state: 'active',
    }
    let version = 4
    const channelCall = vi.fn(async (method: string, params: Record<string, unknown>) => {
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
                  label: 'Release Bot',
                  version,
                  connection: { channel: 'connected', daemon: 'connected' },
                  targets: [
                    { id: 'a'.repeat(32), label: 'Release Room', confirmed: true, unavailable: false },
                  ],
                  bindings: binding ? [binding] : [],
                },
              ],
            },
          ],
        }
      }
      if (method === 'channels.sessionUpdate') {
        version++
        if (binding) {
          binding = {
            ...binding,
            mode: (params.mode as typeof binding.mode | undefined) ?? binding.mode,
            verbosity: (params.verbosity as typeof binding.verbosity | undefined) ?? binding.verbosity,
          }
        }
        return { version, bindings: binding ? [binding] : [] }
      }
      if (method === 'channels.sessionUnbind') {
        version++
        binding = null
        return { version, bindings: [] }
      }
      if (method === 'channels.overview') return { channels: [], sessions: [] }
      throw new Error(`unexpected ${method}`)
    })
    const changed = vi.fn()
    window.addEventListener(CHANNELS_CHANGED, changed)
    try {
      registerDraftChannelBridge({ channelCall: channelCall as unknown as ChannelCaller })
      runtime = await mountRenderedIndex()
      runtime.session.setSession('session-bound-1')

      const capsule = await vi.waitFor(() => {
        const node = document.querySelector<HTMLButtonElement>('[data-testid="session-channel-capsule"]')
        expect(node?.textContent).toContain('Release Room')
        expect(node?.textContent).toContain('Syncing')
        return node!
      }, committed)

      // Switching document language updates the capsule copy to zh-CN cleanly.
      await act(async () => {
        document.documentElement.lang = 'zh-CN'
      })
      await vi.waitFor(() => expect(capsule.textContent).toContain('同步中'), committed)
      await act(async () => {
        document.documentElement.lang = 'en'
      })
      await vi.waitFor(() => expect(capsule.textContent).toContain('Syncing'), committed)

      await act(async () => capsule.click())
      await vi.waitFor(
        () => expect(document.querySelector('[data-testid="session-channel-popover"]')).toBeTruthy(),
        committed,
      )

      const verboseRadio = document.querySelector<HTMLInputElement>(
        '[data-testid="channel-verbosity-verbose"]',
      )
      expect(verboseRadio).toBeTruthy()
      await act(async () => verboseRadio!.click())
      await vi.waitFor(
        () =>
          expect(channelCall).toHaveBeenCalledWith(
            'channels.sessionUpdate',
            expect.objectContaining({
              sessionId: 'session-bound-1',
              extension: 'plugin/feishu',
              instanceId: 'bot-feishu-1',
              targetId: 'a'.repeat(32),
              verbosity: 'verbose',
              expectedVersion: 4,
            }),
          ),
        committed,
      )

      const notifyRadio = document.querySelector<HTMLInputElement>(
        '[data-testid="channel-mode-notify-approve"]',
      )
      expect(notifyRadio).toBeTruthy()
      await act(async () => notifyRadio!.click())
      await vi.waitFor(
        () =>
          expect(channelCall).toHaveBeenCalledWith(
            'channels.sessionUpdate',
            expect.objectContaining({
              sessionId: 'session-bound-1',
              mode: 'notify-approve',
              expectedVersion: 5,
            }),
          ),
        committed,
      )
      await vi.waitFor(() => expect(capsule.textContent).toContain('Notify'), committed)

      const unbindBtn = document.querySelector<HTMLButtonElement>('[data-testid="channel-binding-unbind"]')
      expect(unbindBtn).toBeTruthy()
      await act(async () => unbindBtn!.click())
      await vi.waitFor(
        () =>
          expect(channelCall).toHaveBeenCalledWith(
            'channels.sessionUnbind',
            expect.objectContaining({
              sessionId: 'session-bound-1',
              extension: 'plugin/feishu',
              instanceId: 'bot-feishu-1',
              targetId: 'a'.repeat(32),
              expectedVersion: 6,
            }),
          ),
        committed,
      )
      expect(changed).toHaveBeenCalled()
    } finally {
      window.removeEventListener(CHANNELS_CHANGED, changed)
    }
  })

  it('pre-selects a draft channel target without creating a session and supports Create & start syncing now', async () => {
    document.documentElement.lang = 'en'
    const targetId = 'b'.repeat(32)
    const prepareComposerSession = vi.fn(async () => {
      runtime?.session.setSession('created-now-1')
      return { id: 'created-now-1' }
    })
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
              instances: [
                {
                  id: 'bot-feishu-draft',
                  label: 'Team Bot',
                  mode: 'shared',
                  version: 2,
                  connection: { channel: 'connected', daemon: 'connected' },
                  credentialRefs: {},
                  allowFrom: [],
                  requireMention: true,
                  bindings: [],
                  unavailable: false,
                  targets: [{ id: targetId, label: 'Design Group', confirmed: true, unavailable: false }],
                },
              ],
            },
          ],
        }
      }
      if (method === 'channels.sessionBind') return { version: 3, bindings: [] }
      if (method === 'channels.sessionList') return { channels: [] }
      throw new Error(`unexpected ${method}`)
    })
    const changed = vi.fn()
    window.addEventListener(CHANNELS_CHANGED, changed)
    try {
      draftChannelState.setWorkspace('/work/project')
      registerDraftChannelBridge({
        channelCall: channelCall as unknown as ChannelCaller,
        prepareComposerSession,
      })
      runtime = await mountRenderedIndex()

      // New draft (sessionId is undefined): capsule is rendered cleanly when channel package is installed.
      const capsule = await vi.waitFor(() => {
        const node = document.querySelector<HTMLButtonElement>('[data-testid="session-channel-capsule"]')
        expect(node).toBeTruthy()
        return node!
      }, committed)
      await act(async () => capsule.click())

      const targetBtn = await vi.waitFor(() => {
        const node = document.querySelector<HTMLButtonElement>(
          `[data-testid="channel-draft-target-${targetId}"]`,
        )
        expect(node).toBeTruthy()
        return node!
      }, committed)
      await act(async () => targetBtn.click())

      // Draft selection stored WITHOUT creating a backend session yet.
      expect(prepareComposerSession).not.toHaveBeenCalled()
      expect(draftChannelState.getSnapshot().selection).toMatchObject({
        extension: 'plugin/feishu',
        instanceId: 'bot-feishu-draft',
        targetId,
        targetLabel: 'Design Group',
        mode: 'sync',
        verbosity: 'concise',
      })
      await vi.waitFor(() => {
        expect(capsule.textContent).toContain('Design Group')
        expect(capsule.textContent).toContain('Pending')
      }, committed)

      const startNow = document.querySelector<HTMLButtonElement>('[data-testid="channel-draft-create-now"]')
      expect(startNow).toBeTruthy()
      await act(async () => startNow!.click())

      await vi.waitFor(() => {
        expect(prepareComposerSession).toHaveBeenCalledTimes(1)
        expect(prepareComposerSession).toHaveBeenCalledWith({ carryDraft: 'move' })
        expect(channelCall).toHaveBeenCalledWith(
          'channels.sessionBind',
          expect.objectContaining({
            sessionId: 'created-now-1',
            extension: 'plugin/feishu',
            instanceId: 'bot-feishu-draft',
            targetId,
            mode: 'sync',
            verbosity: 'concise',
            expectedVersion: 2,
            commandId: expect.any(String),
          }),
        )
      }, committed)
      expect(draftChannelState.getSnapshot().selection).toBeUndefined()
      expect(changed).toHaveBeenCalled()
    } finally {
      window.removeEventListener(CHANNELS_CHANGED, changed)
    }
  })

  it('recovers from Create & start syncing now bind failure without submitComposer and clears bindError on live attach', async () => {
    document.documentElement.lang = 'en'
    const targetId = 'c'.repeat(32)
    let bindFail = true
    let bound = false
    const submitComposer = vi.fn()
    const prepareComposerSession = vi.fn(async (_opts?: { carryDraft?: boolean | 'move' }) => {
      runtime?.session.setSession('created-now-fail-1')
      return { id: 'created-now-fail-1' }
    })
    const provider = {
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
    }
    const channelCall = vi.fn(async (method: string) => {
      if (method === 'channels.availability') {
        return {
          providers: [provider],
          installedChannels: [{ packageId: '@test/feishu', state: 'active', displayName: 'Feishu' }],
        }
      }
      if (method === 'channels.overview') {
        return {
          sessions: [],
          channels: [
            {
              provider,
              instances: [
                {
                  id: 'bot-feishu-draft',
                  label: 'Team Bot',
                  mode: 'shared',
                  version: 2,
                  connection: { channel: 'connected', daemon: 'connected' },
                  credentialRefs: {},
                  allowFrom: [],
                  requireMention: true,
                  bindings: [],
                  unavailable: false,
                  targets: [{ id: targetId, label: 'Ops Room', confirmed: true, unavailable: false }],
                },
              ],
            },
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
                  id: 'bot-feishu-draft',
                  label: 'Team Bot',
                  version: 2,
                  connection: { channel: 'connected', daemon: 'connected' },
                  targets: [{ id: targetId, label: 'Ops Room', confirmed: true, unavailable: false }],
                  bindings: bound
                    ? [{ targetId, label: 'Ops Room', mode: 'sync', verbosity: 'concise', state: 'active' }]
                    : [],
                },
              ],
            },
          ],
        }
      }
      if (method === 'channels.sessionBind') {
        if (bindFail) throw new Error('Temporary bind outage')
        bound = true
        return { version: 3, bindings: [] }
      }
      throw new Error(`unexpected ${method}`)
    })

    draftChannelState.setWorkspace('/work/project')
    registerDraftChannelBridge({
      channelCall: channelCall as unknown as ChannelCaller,
      prepareComposerSession,
      submitComposer,
    })
    runtime = await mountRenderedIndex()

    const capsule = await vi.waitFor(() => {
      const node = document.querySelector<HTMLButtonElement>('[data-testid="session-channel-capsule"]')
      expect(node).toBeTruthy()
      return node!
    }, committed)
    await act(async () => capsule.click())
    const targetBtn = await vi.waitFor(() => {
      const node = document.querySelector<HTMLButtonElement>(
        `[data-testid="channel-draft-target-${targetId}"]`,
      )
      expect(node).toBeTruthy()
      return node!
    }, committed)
    await act(async () => targetBtn.click())
    const startNow = document.querySelector<HTMLButtonElement>('[data-testid="channel-draft-create-now"]')!
    await act(async () => startNow.click())

    // Bind fails on create-now: banner shows create-now actions (Retry / Dismiss, NO Send locally only / message was not sent).
    await vi.waitFor(() => {
      const banner = document.querySelector('[data-testid="draft-channel-bind-error"]')
      expect(banner).not.toBeNull()
      expect(banner?.textContent).not.toContain('message was not sent')
    }, committed)
    expect(prepareComposerSession).toHaveBeenCalledWith({ carryDraft: 'move' })
    expect(document.querySelector('[data-testid="draft-channel-send-local"]')).toBeNull()

    // Clicking Retry invokes bindPendingDraftChannel directly WITHOUT calling submitComposer.
    bindFail = false
    const retryBtn = document.querySelector<HTMLButtonElement>('[data-testid="draft-channel-retry"]')!
    await act(async () => retryBtn.click())
    await vi.waitFor(
      () => expect(document.querySelector('[data-testid="draft-channel-bind-error"]')).toBeNull(),
      committed,
    )
    expect(submitComposer).not.toHaveBeenCalled()
    expect(draftChannelState.getSnapshot().bindError).toBeUndefined()
    expect(draftChannelState.getSnapshot().selection).toBeUndefined()

    // Live handleAttach also clears any stuck bindError for the current session immediately.
    bound = false
    await act(async () => {
      draftChannelState.select({
        extension: 'plugin/feishu',
        instanceId: 'bot-feishu-draft',
        targetId,
        targetLabel: 'Ops Room',
        mode: 'sync',
        verbosity: 'concise',
      })
      draftChannelState.setBindError({
        message: 'Previous bind failed',
        sessionId: 'created-now-fail-1',
        commandId: 'cmd-stuck',
        mode: 'create-now',
      })
    })
    await vi.waitFor(
      () => expect(document.querySelector('[data-testid="draft-channel-bind-error"]')).not.toBeNull(),
      committed,
    )
    const liveCapsule = document.querySelector<HTMLButtonElement>('[data-testid="session-channel-capsule"]')!
    await act(async () => liveCapsule.click())
    const liveTarget = await vi.waitFor(() => {
      const node = document.querySelector<HTMLButtonElement>(
        `[data-testid="channel-live-target-${targetId}"]`,
      )
      expect(node).toBeTruthy()
      return node!
    }, committed)
    await act(async () => liveTarget.click())
    const attachBtn = document.querySelector<HTMLButtonElement>('[data-testid="channel-live-attach"]')!
    await act(async () => attachBtn.click())
    await vi.waitFor(() => {
      expect(draftChannelState.getSnapshot().bindError).toBeUndefined()
      expect(document.querySelector('[data-testid="draft-channel-bind-error"]')).toBeNull()
    }, committed)
  })

  it('shows, updates, syncs version, and clears pending pre-attached draft inside a live session popover, blocks double-click RPCs, and scopes bindCommandId by version/mode/verbosity and deterministic refusal', async () => {
    document.documentElement.lang = 'en'
    const targetId = 'e'.repeat(32)
    let serverVersion = 7
    let deferAttach = false
    let resolveAttach!: () => void
    let failAttachWith: Error | undefined
    const provider = {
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
    }
    const channelCall = vi.fn(async (method: string, _params?: Record<string, unknown>) => {
      if (method === 'channels.availability') {
        return {
          providers: [provider],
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
                  id: 'bot-feishu-live',
                  label: 'Release Bot',
                  version: serverVersion,
                  connection: { channel: 'connected', daemon: 'connected' },
                  targets: [{ id: targetId, label: 'Release Room', confirmed: true, unavailable: false }],
                  bindings: [],
                },
              ],
            },
          ],
        }
      }
      if (method === 'channels.sessionBind') {
        if (deferAttach) {
          await new Promise<void>((resolve) => {
            resolveAttach = resolve
          })
        }
        if (failAttachWith) throw failAttachWith
        return { version: ++serverVersion, bindings: [] }
      }
      if (method === 'channels.overview') return { channels: [], sessions: [] }
      throw new Error(`unexpected ${method}`)
    })

    // Simulate prepareAttachmentSession having opened session-pending-attach while draft.selection is pending.
    draftChannelState.setWorkspace('/work/project')
    draftChannelState.select({
      extension: 'plugin/feishu',
      instanceId: 'bot-feishu-live',
      targetId,
      targetLabel: 'Release Room',
      mode: 'sync',
      verbosity: 'concise',
      expectedVersion: 2,
    })
    draftChannelState.attachPendingSession('session-pending-attach')
    registerDraftChannelBridge({
      channelCall: channelCall as unknown as ChannelCaller,
      prepareComposerSession: vi.fn(async () => ({ id: 'session-pending-attach' })),
    })
    runtime = await mountRenderedIndex()
    runtime.session.setSession('session-pending-attach')

    const capsule = await vi.waitFor(() => {
      const node = document.querySelector<HTMLButtonElement>('[data-testid="session-channel-capsule"]')
      expect(node?.textContent).toContain('Release Room')
      expect(node?.textContent).toContain('Pending')
      return node!
    }, committed)

    // Finding 4: opening the live popover exposes DraftSelectionCard (without Create & start syncing now),
    // syncs expectedVersion from live sessionList (2 -> 7), allows changing mode, and allows clearing!
    await act(async () => capsule.click())
    await vi.waitFor(() => {
      expect(document.querySelector('[data-testid="channel-draft-selection"]')).not.toBeNull()
      expect(draftChannelState.getSnapshot().selection?.expectedVersion).toBe(7)
    }, committed)
    expect(document.querySelector('[data-testid="channel-draft-create-now"]')).toBeNull()

    const draftNotify = document.querySelector<HTMLInputElement>(
      '[data-testid="channel-mode-notify-approve"]',
    )!
    await act(async () => draftNotify.click())
    expect(draftChannelState.getSnapshot().selection?.mode).toBe('notify-approve')

    const clearBtn = document.querySelector<HTMLButtonElement>('[data-testid="channel-draft-clear"]')!
    await act(async () => clearBtn.click())
    await vi.waitFor(() => {
      expect(draftChannelState.getSnapshot().selection).toBeUndefined()
      expect(document.querySelector('[data-testid="channel-draft-selection"]')).toBeNull()
    }, committed)

    // Finding 3 (busyRef) + Finding 11 (bindCommandId key + refusal clear):
    const liveTarget = document.querySelector<HTMLButtonElement>(
      `[data-testid="channel-live-target-${targetId}"]`,
    )!
    await act(async () => liveTarget.click())

    // Synchronous double-click on Attach dispatches only ONE channels.sessionBind RPC.
    deferAttach = true
    failAttachWith = Object.assign(new Error('Conflict'), { code: 'SEMANTIC_REJECTED' })
    const attachBtn = document.querySelector<HTMLButtonElement>('[data-testid="channel-live-attach"]')!
    await act(async () => {
      attachBtn.click()
      attachBtn.click()
    })
    expect(channelCall.mock.calls.filter(([m]) => m === 'channels.sessionBind')).toHaveLength(1)
    await act(async () => resolveAttach())
    await vi.waitFor(
      () => expect(document.querySelector('[data-testid="channel-popover-error"]')).not.toBeNull(),
      committed,
    )

    const bindCalls = () =>
      channelCall.mock.calls
        .filter(([m]) => m === 'channels.sessionBind')
        .map(([, p]) => p as { commandId: string; mode: string; verbosity: string; expectedVersion: number })

    const cmdAfterSemanticReject = bindCalls()[0]!.commandId

    // Retry after deterministic SEMANTIC_REJECTED must mint a FRESH commandId!
    deferAttach = false
    failAttachWith = new Error('temporary network outage')
    await act(async () => attachBtn.click())
    await vi.waitFor(() => expect(bindCalls()).toHaveLength(2), committed)
    const cmdAfterNetworkFail = bindCalls()[1]!.commandId
    expect(cmdAfterNetworkFail).not.toBe(cmdAfterSemanticReject)

    // Unconfirmed network failure with SAME mode/verbosity/version retains commandId on retry...
    await act(async () => attachBtn.click())
    await vi.waitFor(() => expect(bindCalls()).toHaveLength(3), committed)
    expect(bindCalls()[2]!.commandId).toBe(cmdAfterNetworkFail)

    // ...but changing mode (sync -> notify-approve) mints a NEW commandId!
    const liveNotify = document.querySelector<HTMLInputElement>(
      '[data-testid="channel-attach-mode-notify-approve"]',
    )!
    await act(async () => liveNotify.click())
    failAttachWith = undefined
    await act(async () => attachBtn.click())
    await vi.waitFor(() => expect(bindCalls()).toHaveLength(4), committed)
    expect(bindCalls()[3]!.mode).toBe('notify-approve')
    expect(bindCalls()[3]!.commandId).not.toBe(cmdAfterNetworkFail)

    // Round 3 Finding 1: while bindError is active, popover skips background expectedVersion sync so pending retry
    // is not raced, while user mode edit in DraftSelectionCard rotates commandId and bumps draftEpoch.
    serverVersion = 12
    await act(async () => {
      draftChannelState.select({
        extension: 'plugin/feishu',
        instanceId: 'bot-feishu-live',
        targetId,
        targetLabel: 'Release Room',
        mode: 'sync',
        verbosity: 'concise',
        expectedVersion: 7,
        commandId: 'cmd-retry-pinned',
      })
      draftChannelState.attachPendingSession('session-pending-attach')
      draftChannelState.setBindError({
        message: 'Temporary outage',
        sessionId: 'session-pending-attach',
        commandId: 'cmd-retry-pinned',
        mode: 'submit',
      })
    })
    const refreshBtn = document.querySelector<HTMLButtonElement>('[data-testid="channel-popover-refresh"]')!
    await act(async () => refreshBtn.click())
    await vi.waitFor(
      () => expect(document.querySelector('[data-testid="channel-draft-selection"]')).not.toBeNull(),
      committed,
    )
    expect(draftChannelState.getSnapshot().selection?.expectedVersion).toBe(7)
    expect(draftChannelState.getSnapshot().selection?.commandId).toBe('cmd-retry-pinned')
    expect(draftChannelState.getSnapshot().bindError?.commandId).toBe('cmd-retry-pinned')

    const epochBeforeEdit = draftChannelState.epoch()
    const draftContextRadio = document.querySelector<HTMLInputElement>(
      '[data-testid="channel-mode-context-only"]',
    )!
    await act(async () => draftContextRadio.click())
    expect(draftChannelState.getSnapshot().selection?.mode).toBe('context-only')
    expect(draftChannelState.getSnapshot().selection?.commandId).toBeUndefined()
    expect(draftChannelState.getSnapshot().bindError?.commandId).toBeUndefined()
    expect(draftChannelState.epoch()).toBeGreaterThan(epochBeforeEdit)
  })

  it('disables popover controls, guards live Attach & Create Now, and skips background expectedVersion sync while bindPendingDraftChannel is in flight', async () => {
    document.documentElement.lang = 'en'
    const targetId = 'f'.repeat(32)
    let serverVersion = 3
    let sessionListCalls = 0
    let rejectInFlightBind: ((err: Error) => void) | undefined
    let resolveInFlightBind: (() => void) | undefined
    const prepareComposerSession = vi.fn(async () => ({ id: 'should-not-create' }))
    const provider = {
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
    }
    const channelCall = vi.fn(async (method: string) => {
      if (method === 'channels.availability') {
        return {
          providers: [provider],
          installedChannels: [{ packageId: '@test/feishu', state: 'active', displayName: 'Feishu' }],
        }
      }
      if (method === 'channels.overview') {
        return {
          sessions: [],
          channels: [
            {
              provider,
              instances: [
                {
                  id: 'bot-feishu-inflight',
                  label: 'Sync Bot',
                  mode: 'shared',
                  version: serverVersion,
                  connection: { channel: 'connected', daemon: 'connected' },
                  credentialRefs: {},
                  allowFrom: [],
                  requireMention: true,
                  bindings: [],
                  unavailable: false,
                  targets: [{ id: targetId, label: 'Deploy Room', confirmed: true, unavailable: false }],
                },
              ],
            },
          ],
        }
      }
      if (method === 'channels.sessionList') {
        sessionListCalls++
        return {
          channels: [
            {
              extension: 'plugin/feishu',
              providerId: 'feishu',
              instances: [
                {
                  id: 'bot-feishu-inflight',
                  label: 'Sync Bot',
                  version: serverVersion,
                  connection: { channel: 'connected', daemon: 'connected' },
                  targets: [{ id: targetId, label: 'Deploy Room', confirmed: true, unavailable: false }],
                  bindings: [],
                },
              ],
            },
          ],
        }
      }
      if (method === 'channels.sessionBind') {
        await new Promise<void>((resolve, reject) => {
          resolveInFlightBind = resolve
          rejectInFlightBind = reject
        })
        return { version: ++serverVersion, bindings: [] }
      }
      throw new Error(`unexpected ${method}`)
    })

    draftChannelState.setWorkspace('/work/project')
    draftChannelState.select({
      extension: 'plugin/feishu',
      instanceId: 'bot-feishu-inflight',
      targetId,
      targetLabel: 'Deploy Room',
      mode: 'sync',
      verbosity: 'concise',
      expectedVersion: 3,
    })
    draftChannelState.attachPendingSession('session-inflight-ui')
    registerDraftChannelBridge({
      channelCall: channelCall as unknown as ChannelCaller,
      prepareComposerSession,
    })
    runtime = await mountRenderedIndex()
    runtime.session.setSession('session-inflight-ui')

    const capsule = await vi.waitFor(() => {
      const node = document.querySelector<HTMLButtonElement>('[data-testid="session-channel-capsule"]')
      expect(node?.textContent).toContain('Deploy Room')
      return node!
    }, committed)
    await act(async () => capsule.click())

    const liveTarget = await vi.waitFor(() => {
      const node = document.querySelector<HTMLButtonElement>(
        `[data-testid="channel-live-target-${targetId}"]`,
      )
      expect(node).toBeTruthy()
      return node!
    }, committed)
    await act(async () => liveTarget.click())
    const attachBtn = document.querySelector<HTMLButtonElement>('[data-testid="channel-live-attach"]')!
    expect(attachBtn.disabled).toBe(false)

    // Start initial bindPendingDraftChannel (hasBindError === false) and synchronously click Attach BEFORE React re-renders:
    // handleAttach must guard against draftChannelState.getSnapshot().bindInFlight and NOT issue a concurrent sessionBind.
    let inflightPromise!: Promise<boolean>
    await act(async () => {
      inflightPromise = bindPendingDraftChannel({
        sessionId: 'session-inflight-ui',
        createdInThisSubmit: false,
        channelCall: channelCall as unknown as ChannelCaller,
      })
      attachBtn.click()
    })
    expect(channelCall.mock.calls.filter(([m]) => m === 'channels.sessionBind')).toHaveLength(1)
    const initialCommandId = draftChannelState.getSnapshot().selection?.commandId
    expect(initialCommandId).toBeTruthy()

    // While bindInFlight is true, capsule reflects busy and disables DraftSelectionCard & live Attach controls.
    expect(capsule.getAttribute('aria-busy')).toBe('true')
    expect(
      document.querySelector<HTMLInputElement>('[data-testid="channel-mode-notify-approve"]')?.disabled,
    ).toBe(true)
    expect(document.querySelector<HTMLButtonElement>('[data-testid="channel-draft-clear"]')?.disabled).toBe(
      true,
    )
    expect(
      document.querySelector<HTMLButtonElement>(`[data-testid="channel-live-target-${targetId}"]`)?.disabled,
    ).toBe(true)
    expect(document.querySelector<HTMLButtonElement>('[data-testid="channel-live-attach"]')?.disabled).toBe(
      true,
    )
    expect(
      document.querySelector<HTMLButtonElement>('[data-testid="channel-popover-refresh"]')?.disabled,
    ).toBe(true)

    // Round 4 Finding 2: background channels.sessionList refresh during initial bindInFlight (hasBindError === false)
    // MUST NOT mutate selection.expectedVersion or clear selection.commandId.
    serverVersion = 11
    const listCallsBefore = sessionListCalls
    await act(async () => {
      window.dispatchEvent(new Event(CHANNELS_CHANGED))
    })
    await vi.waitFor(() => expect(sessionListCalls).toBeGreaterThan(listCallsBefore), committed)
    expect(draftChannelState.getSnapshot().selection?.expectedVersion).toBe(3)
    expect(draftChannelState.getSnapshot().selection?.commandId).toBe(initialCommandId)

    // When initial bind rejects with a transient error, expectedVersion stays 3 (still paired with bindError.commandId).
    await act(async () => {
      rejectInFlightBind?.(new Error('Transient network error'))
      await inflightPromise.catch(() => undefined)
    })
    expect(draftChannelState.getSnapshot().bindInFlight).toBeUndefined()
    expect(draftChannelState.getSnapshot().selection?.expectedVersion).toBe(3)
    expect(draftChannelState.getSnapshot().bindError?.commandId).toBe(initialCommandId)
    expect(capsule.getAttribute('aria-busy')).toBeNull()

    // Foreign session scoping: an in-flight bind owned by another session does NOT lock this live session capsule.
    await act(async () => {
      draftChannelState.select({
        extension: 'plugin/feishu',
        instanceId: 'bot-feishu-inflight',
        targetId,
        targetLabel: 'Deploy Room',
        mode: 'sync',
        verbosity: 'concise',
        expectedVersion: 11,
      })
      draftChannelState.attachPendingSession('session-other-owner')
    })
    let foreignPromise!: Promise<boolean>
    await act(async () => {
      foreignPromise = bindPendingDraftChannel({
        sessionId: 'session-other-owner',
        createdInThisSubmit: false,
        channelCall: channelCall as unknown as ChannelCaller,
      })
    })
    expect(draftChannelState.getSnapshot().bindInFlight).toBe(true)
    expect(capsule.getAttribute('aria-busy')).toBeNull()
    expect(
      document.querySelector<HTMLButtonElement>(`[data-testid="channel-live-target-${targetId}"]`)?.disabled,
    ).toBe(false)
    await act(async () => {
      resolveInFlightBind?.()
      await foreignPromise
    })

    // Round 5 #1: foreign in-flight bind with NO pendingSessionId (attempt-1 createdInThisSubmit OR bindError.sessionId)
    // must STILL NOT lock session-inflight-ui!
    await act(async () => {
      draftChannelState.select({
        extension: 'plugin/feishu',
        instanceId: 'bot-feishu-inflight',
        targetId,
        targetLabel: 'Deploy Room',
        mode: 'sync',
        verbosity: 'concise',
        expectedVersion: 12,
      })
    })
    let foreignNoPendingPromise!: Promise<boolean>
    await act(async () => {
      foreignNoPendingPromise = bindPendingDraftChannel({
        sessionId: 'session-other-no-pending',
        createdInThisSubmit: true,
        channelCall: channelCall as unknown as ChannelCaller,
      })
    })
    expect(draftChannelState.getSnapshot().pendingSessionId).toBeUndefined()
    expect(draftChannelState.getSnapshot().bindInFlightSessionId).toBe('session-other-no-pending')
    expect(capsule.getAttribute('aria-busy')).toBeNull()
    expect(
      document.querySelector<HTMLButtonElement>(`[data-testid="channel-live-target-${targetId}"]`)?.disabled,
    ).toBe(false)
    await act(async () => {
      resolveInFlightBind?.()
      await foreignNoPendingPromise
    })

    // Draft mode: handleCreateNow synchronously guards against bindInFlight and DraftSelectionCard disables Create Now.
    await act(async () => {
      runtime?.session.setSession(undefined)
      draftChannelState.select({
        extension: 'plugin/feishu',
        instanceId: 'bot-feishu-inflight',
        targetId,
        targetLabel: 'Deploy Room',
        mode: 'sync',
        verbosity: 'concise',
        expectedVersion: 12,
      })
    })
    const draftCapsule = await vi.waitFor(() => {
      const node = document.querySelector<HTMLButtonElement>('[data-testid="session-channel-capsule"]')
      expect(node?.textContent).toContain('Deploy Room')
      return node!
    }, committed)
    await act(async () => draftCapsule.click())
    const createNowBtn = await vi.waitFor(() => {
      const node = document.querySelector<HTMLButtonElement>('[data-testid="channel-draft-create-now"]')
      expect(node).toBeTruthy()
      return node!
    }, committed)
    expect(createNowBtn.disabled).toBe(false)

    // Round 5 #3: when isDraft is true and draft.bindError carries a sessionId, capsule reflects error state
    // and suppresses background expectedVersion sync from channels.overview.
    serverVersion = 25
    await act(async () => {
      draftChannelState.select({
        extension: 'plugin/feishu',
        instanceId: 'bot-feishu-inflight',
        targetId,
        targetLabel: 'Deploy Room',
        mode: 'sync',
        verbosity: 'concise',
        expectedVersion: 12,
        commandId: 'cmd-draft-pinned',
      })
      draftChannelState.setBindError({
        message: 'Previous draft submit failed',
        sessionId: 'sess-prev-draft',
        commandId: 'cmd-draft-pinned',
        mode: 'submit',
      })
    })
    expect(draftCapsule.getAttribute('data-channel-state')).toBe('error')
    const draftRefreshBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="channel-popover-refresh"]',
    )!
    await act(async () => draftRefreshBtn.click())
    await vi.waitFor(() =>
      expect(channelCall.mock.calls.filter(([m]) => m === 'channels.overview').length).toBeGreaterThanOrEqual(
        2,
      ),
    )
    expect(draftChannelState.getSnapshot().selection?.expectedVersion).toBe(12)
    expect(draftChannelState.getSnapshot().selection?.commandId).toBe('cmd-draft-pinned')
    expect(draftChannelState.getSnapshot().bindError?.commandId).toBe('cmd-draft-pinned')

    // Clear bindError before exercising Create Now bindInFlight race.
    await act(async () => {
      draftChannelState.select({
        extension: 'plugin/feishu',
        instanceId: 'bot-feishu-inflight',
        targetId,
        targetLabel: 'Deploy Room',
        mode: 'sync',
        verbosity: 'concise',
        expectedVersion: 25,
      })
    })

    let draftBindPromise!: Promise<boolean>
    await act(async () => {
      draftBindPromise = bindPendingDraftChannel({
        sessionId: 'sess-draft-race',
        createdInThisSubmit: true,
        channelCall: channelCall as unknown as ChannelCaller,
      })
      createNowBtn.click()
    })
    expect(prepareComposerSession).not.toHaveBeenCalled()
    expect(
      document.querySelector<HTMLButtonElement>('[data-testid="channel-draft-create-now"]')?.disabled,
    ).toBe(true)
    await act(async () => {
      resolveInFlightBind?.()
      await draftBindPromise
    })
  })

  it('enforces symmetric live attach lock with DraftChannelBindBanner and synchronously guards handleUpdateBinding & handleUnbind during draft bindInFlight', async () => {
    document.documentElement.lang = 'en'
    const targetId = '9'.repeat(32)
    const activeTargetId = '8'.repeat(32)
    let version = 4
    let showActiveBinding = false
    let resolveBind: (() => void) | undefined
    let rejectBind: ((err: Error) => void) | undefined
    const submitComposer = vi.fn()
    const provider = {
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
    }
    const channelCall = vi.fn(async (method: string) => {
      if (method === 'channels.availability') {
        return {
          providers: [provider],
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
                  id: 'bot-sym',
                  label: 'Sym Bot',
                  version,
                  connection: { channel: 'connected', daemon: 'connected' },
                  targets: [
                    { id: targetId, label: 'Sym Chat', confirmed: true, unavailable: false },
                    { id: activeTargetId, label: 'Bound Chat', confirmed: true, unavailable: false },
                  ],
                  bindings: showActiveBinding
                    ? [
                        {
                          targetId: activeTargetId,
                          label: 'Bound Chat',
                          mode: 'sync',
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
      if (method === 'channels.sessionBind') {
        await new Promise<void>((resolve, reject) => {
          resolveBind = resolve
          rejectBind = reject
        })
        return { version: ++version, bindings: [] }
      }
      if (method === 'channels.sessionUpdate') return { version: ++version, bindings: [] }
      if (method === 'channels.sessionUnbind') return { version: ++version, bindings: [] }
      if (method === 'channels.overview') return { channels: [], sessions: [] }
      throw new Error(`unexpected ${method}`)
    })

    draftChannelState.setWorkspace('/work/sym')
    draftChannelState.select({
      extension: 'plugin/feishu',
      instanceId: 'bot-sym',
      targetId,
      targetLabel: 'Sym Chat',
      mode: 'sync',
      verbosity: 'concise',
      expectedVersion: 4,
    })
    draftChannelState.setBindError({
      message: 'Initial bind failed',
      sessionId: 'session-sym-lock',
      commandId: 'cmd-sym-1',
      mode: 'submit',
    })
    registerDraftChannelBridge({
      channelCall: channelCall as unknown as ChannelCaller,
      submitComposer,
    })
    runtime = await mountRenderedIndex()
    runtime.session.setSession('session-sym-lock')

    // Banner is rendered for session-sym-lock and initially enabled.
    await vi.waitFor(
      () => expect(document.querySelector('[data-testid="draft-channel-bind-error"]')).not.toBeNull(),
      committed,
    )
    expect(document.querySelector<HTMLButtonElement>('[data-testid="draft-channel-retry"]')?.disabled).toBe(
      false,
    )

    const capsule = await vi.waitFor(() => {
      const node = document.querySelector<HTMLButtonElement>('[data-testid="session-channel-capsule"]')
      expect(node).toBeTruthy()
      return node!
    }, committed)
    await act(async () => capsule.click())

    const liveTarget = await vi.waitFor(() => {
      const node = document.querySelector<HTMLButtonElement>(
        `[data-testid="channel-live-target-${targetId}"]`,
      )
      expect(node).toBeTruthy()
      return node!
    }, committed)
    await act(async () => liveTarget.click())

    // Round 5 #2: clicking live Attach acquires per-session live bind lock -> disables DraftChannelBindBanner actions
    // and prevents concurrent retryDraftChannelBindAndSend / bindPendingDraftChannel for session-sym-lock.
    const attachBtn = document.querySelector<HTMLButtonElement>('[data-testid="channel-live-attach"]')!
    await act(async () => attachBtn.click())
    await vi.waitFor(() => expect(rejectBind).toBeTypeOf('function'), committed)
    expect(draftChannelState.getSnapshot().liveBindSessionId).toBe('session-sym-lock')
    expect(document.querySelector<HTMLButtonElement>('[data-testid="draft-channel-retry"]')?.disabled).toBe(
      true,
    )
    expect(
      document.querySelector<HTMLButtonElement>('[data-testid="draft-channel-send-local"]')?.disabled,
    ).toBe(true)
    expect(document.querySelector<HTMLButtonElement>('[data-testid="draft-channel-cancel"]')?.disabled).toBe(
      true,
    )

    retryDraftChannelBindAndSend()
    expect(submitComposer).not.toHaveBeenCalled()
    await expect(
      bindPendingDraftChannel({
        sessionId: 'session-sym-lock',
        createdInThisSubmit: false,
        channelCall: channelCall as unknown as ChannelCaller,
      }),
    ).rejects.toThrow()
    expect(channelCall.mock.calls.filter(([m]) => m === 'channels.sessionBind')).toHaveLength(1)

    // Rejecting live attach releases the lock in finally and re-enables the banner buttons.
    await act(async () => rejectBind?.(new Error('Attach failed')))
    await vi.waitFor(
      () =>
        expect(
          document.querySelector<HTMLButtonElement>('[data-testid="draft-channel-retry"]')?.disabled,
        ).toBe(false),
      committed,
    )
    expect(draftChannelState.getSnapshot().liveBindSessionId).toBeUndefined()

    // Round 5 #5: handleUpdateBinding and handleUnbind synchronously guard against draft bindInFlight for this session.
    showActiveBinding = true
    await act(async () => {
      draftChannelState.clear()
      window.dispatchEvent(new Event(CHANNELS_CHANGED))
    })
    const notifyRadio = await vi.waitFor(() => {
      const node = document.querySelector<HTMLInputElement>('[data-testid="channel-mode-notify-approve"]')
      expect(node).toBeTruthy()
      return node!
    }, committed)
    const unbindBtn = document.querySelector<HTMLButtonElement>('[data-testid="channel-binding-unbind"]')!
    expect(notifyRadio.disabled).toBe(false)
    expect(unbindBtn.disabled).toBe(false)

    // Start draft bind for session-sym-lock and click mode update in the SAME synchronous tick before re-render.
    await act(async () => {
      draftChannelState.select({
        extension: 'plugin/feishu',
        instanceId: 'bot-sym',
        targetId,
        targetLabel: 'Sym Chat',
        mode: 'sync',
        verbosity: 'concise',
        expectedVersion: version,
      })
      draftChannelState.attachPendingSession('session-sym-lock')
    })
    let bindForUpdateGuard!: Promise<boolean>
    await act(async () => {
      bindForUpdateGuard = bindPendingDraftChannel({
        sessionId: 'session-sym-lock',
        createdInThisSubmit: false,
        channelCall: channelCall as unknown as ChannelCaller,
      })
      notifyRadio.click()
    })
    expect(channelCall.mock.calls.filter(([m]) => m === 'channels.sessionUpdate')).toHaveLength(0)
    await act(async () => {
      resolveBind?.()
      await bindForUpdateGuard
    })

    // Start another draft bind for session-sym-lock and click Unbind in the SAME synchronous tick before re-render.
    await act(async () => {
      draftChannelState.select({
        extension: 'plugin/feishu',
        instanceId: 'bot-sym',
        targetId,
        targetLabel: 'Sym Chat',
        mode: 'sync',
        verbosity: 'concise',
        expectedVersion: version,
      })
      draftChannelState.attachPendingSession('session-sym-lock')
    })
    await vi.waitFor(() => expect(unbindBtn.disabled).toBe(false), committed)
    let bindForUnbindGuard!: Promise<boolean>
    await act(async () => {
      bindForUnbindGuard = bindPendingDraftChannel({
        sessionId: 'session-sym-lock',
        createdInThisSubmit: false,
        channelCall: channelCall as unknown as ChannelCaller,
      })
      unbindBtn.click()
    })
    expect(channelCall.mock.calls.filter(([m]) => m === 'channels.sessionUnbind')).toHaveLength(0)
    await act(async () => {
      resolveBind?.()
      await bindForUnbindGuard
    })
  })

  it('keeps S1 locked across S1->S2->S1 switches during draft bind, acquires session lock in handleUpdateBinding & handleUnbind, and blocks same-tick submit Retry + live Attach', async () => {
    document.documentElement.lang = 'en'
    const targetId = '7'.repeat(32)
    const activeTargetId = '6'.repeat(32)
    let version = 4
    let showActiveBinding = true
    const bindResolvers = new Map<string, () => void>()
    let resolveUpdate: (() => void) | undefined
    let rejectUpdate: ((err: Error) => void) | undefined
    let resolveUnbind: (() => void) | undefined
    let resolveRetryList: ((value: unknown) => void) | undefined
    let deferSessionList = false
    const provider = {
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
    }
    const listResponse = () => ({
      channels: [
        {
          extension: 'plugin/feishu',
          providerId: 'feishu',
          instances: [
            {
              id: 'bot-r6-ui',
              label: 'R6 Bot',
              version,
              connection: { channel: 'connected', daemon: 'connected' },
              targets: [
                { id: targetId, label: 'R6 Chat', confirmed: true, unavailable: false },
                { id: activeTargetId, label: 'Bound R6 Chat', confirmed: true, unavailable: false },
              ],
              bindings: showActiveBinding
                ? [
                    {
                      targetId: activeTargetId,
                      label: 'Bound R6 Chat',
                      mode: 'sync',
                      verbosity: 'concise',
                      state: 'active',
                    },
                  ]
                : [],
            },
          ],
        },
      ],
    })
    const channelCall = vi.fn(async (method: string, params?: { sessionId?: string }) => {
      if (method === 'channels.availability') {
        return {
          providers: [provider],
          installedChannels: [{ packageId: '@test/feishu', state: 'active', displayName: 'Feishu' }],
        }
      }
      if (method === 'channels.sessionList') {
        if (deferSessionList) {
          return new Promise((resolve) => {
            resolveRetryList = resolve
          })
        }
        return listResponse()
      }
      if (method === 'channels.sessionBind') {
        await new Promise<void>((resolve) => {
          bindResolvers.set(params?.sessionId ?? '', resolve)
        })
        return { version: ++version, bindings: [] }
      }
      if (method === 'channels.sessionUpdate') {
        await new Promise<void>((resolve, reject) => {
          resolveUpdate = resolve
          rejectUpdate = reject
        })
        return { version: ++version, bindings: [] }
      }
      if (method === 'channels.sessionUnbind') {
        await new Promise<void>((resolve) => {
          resolveUnbind = resolve
        })
        showActiveBinding = false
        return { version: ++version, bindings: [] }
      }
      if (method === 'channels.overview') return { channels: [], sessions: [] }
      throw new Error(`unexpected ${method}`)
    })

    registerDraftChannelBridge({ channelCall: channelCall as unknown as ChannelCaller })
    runtime = await mountRenderedIndex()
    runtime.session.setSession('sess-r6-ui-1')

    const getCapsule = () =>
      document.querySelector<HTMLButtonElement>('[data-testid="session-channel-capsule"]')!
    await vi.waitFor(() => expect(getCapsule()?.textContent).toContain('Bound R6 Chat'), committed)

    // 1. Round 6 #1 in UI: S1 starts draft bind -> switch S1 -> S2 (calls clear()) -> start draft bind on S2 -> switch back to S1.
    // S1 capsule must remain aria-busy="true" and block live Attach until S1's draft bind settles!
    await act(async () => {
      draftChannelState.setWorkspace('/work/r6-ui')
      draftChannelState.select({
        extension: 'plugin/feishu',
        instanceId: 'bot-r6-ui',
        targetId,
        targetLabel: 'R6 Chat',
        mode: 'sync',
        verbosity: 'concise',
        expectedVersion: version,
      })
      draftChannelState.attachPendingSession('sess-r6-ui-1')
    })
    let bindS1!: Promise<boolean>
    await act(async () => {
      bindS1 = bindPendingDraftChannel({
        sessionId: 'sess-r6-ui-1',
        createdInThisSubmit: false,
        channelCall: channelCall as unknown as ChannelCaller,
      })
    })
    await vi.waitFor(() => expect(bindResolvers.has('sess-r6-ui-1')).toBe(true), committed)
    expect(getCapsule().getAttribute('aria-busy')).toBe('true')

    // Switch S1 -> S2 (clears draft snapshot) and start a concurrent draft bind on S2.
    await act(async () => {
      draftChannelState.clear()
      runtime?.session.setSession('sess-r6-ui-2')
    })
    expect(getCapsule().getAttribute('aria-busy')).toBeNull()
    let bindS2!: Promise<boolean>
    await act(async () => {
      draftChannelState.select({
        extension: 'plugin/feishu',
        instanceId: 'bot-r6-ui',
        targetId,
        targetLabel: 'R6 Chat S2',
        mode: 'sync',
        verbosity: 'concise',
        expectedVersion: version,
      })
      bindS2 = bindPendingDraftChannel({
        sessionId: 'sess-r6-ui-2',
        createdInThisSubmit: true,
        channelCall: channelCall as unknown as ChannelCaller,
      })
    })
    await vi.waitFor(() => expect(bindResolvers.has('sess-r6-ui-2')).toBe(true), committed)

    // Switch back S2 -> S1 (calling clear() as sessionController.open does) -> S1 MUST STILL be aria-busy="true"!
    await act(async () => {
      draftChannelState.clear()
      runtime?.session.setSession('sess-r6-ui-1')
    })
    expect(getCapsule().getAttribute('aria-busy')).toBe('true')

    // Settle S2 while S1 is still pending -> S1 MUST STILL stay aria-busy="true"!
    await act(async () => {
      bindResolvers.get('sess-r6-ui-2')?.()
      await bindS2
    })
    expect(getCapsule().getAttribute('aria-busy')).toBe('true')

    // Settle S1 -> S1 unlocks cleanly!
    await act(async () => {
      bindResolvers.get('sess-r6-ui-1')?.()
      await bindS1
    })
    await vi.waitFor(() => expect(getCapsule().getAttribute('aria-busy')).toBeNull(), committed)

    // 2. Round 6 #2: handleUpdateBinding & handleUnbind acquire beginSessionBind(sessionId), locking banner & S1->S2->S1 remounts!
    await act(async () => {
      draftChannelState.select({
        extension: 'plugin/feishu',
        instanceId: 'bot-r6-ui',
        targetId,
        targetLabel: 'R6 Chat',
        mode: 'sync',
        verbosity: 'concise',
        expectedVersion: version,
      })
      draftChannelState.setBindError({
        message: 'Previous bind failed',
        sessionId: 'sess-r6-ui-1',
        commandId: 'cmd-r6-upd',
        mode: 'submit',
      })
    })
    await vi.waitFor(
      () => expect(document.querySelector('[data-testid="draft-channel-bind-error"]')).not.toBeNull(),
      committed,
    )

    await act(async () => getCapsule().click())
    const notifyRadio = await vi.waitFor(() => {
      const node = document.querySelector<HTMLInputElement>('[data-testid="channel-mode-notify-approve"]')
      expect(node).toBeTruthy()
      return node!
    }, committed)
    await act(async () => notifyRadio.click())
    await vi.waitFor(() => expect(rejectUpdate).toBeTypeOf('function'), committed)
    expect(draftChannelState.isSessionBindInFlight('sess-r6-ui-1')).toBe(true)
    expect(document.querySelector<HTMLButtonElement>('[data-testid="draft-channel-retry"]')?.disabled).toBe(
      true,
    )
    await expect(
      bindPendingDraftChannel({
        sessionId: 'sess-r6-ui-1',
        createdInThisSubmit: false,
        channelCall: channelCall as unknown as ChannelCaller,
      }),
    ).rejects.toThrow()

    // Switch S1 -> S2 -> S1 while sessionUpdate is still in flight -> S1 stays busy!
    await act(async () => {
      runtime?.session.setSession('sess-r6-ui-2')
    })
    expect(getCapsule().getAttribute('aria-busy')).toBeNull()
    await act(async () => {
      runtime?.session.setSession('sess-r6-ui-1')
    })
    expect(getCapsule().getAttribute('aria-busy')).toBe('true')

    // Reject sessionUpdate -> releases session lock in finally!
    await act(async () => rejectUpdate?.(new Error('Update failed')))
    await vi.waitFor(
      () => expect(draftChannelState.isSessionBindInFlight('sess-r6-ui-1')).toBe(false),
      committed,
    )
    expect(getCapsule().getAttribute('aria-busy')).toBeNull()
    expect(document.querySelector<HTMLButtonElement>('[data-testid="draft-channel-retry"]')?.disabled).toBe(
      false,
    )
    void resolveUpdate

    // Now test handleUnbind acquiring beginSessionBind(sessionId)!
    await act(async () => getCapsule().click())
    const unbindBtn = await vi.waitFor(() => {
      const node = document.querySelector<HTMLButtonElement>('[data-testid="channel-binding-unbind"]')
      expect(node).toBeTruthy()
      return node!
    }, committed)
    await act(async () => unbindBtn.click())
    await vi.waitFor(() => expect(resolveUnbind).toBeTypeOf('function'), committed)
    expect(draftChannelState.isSessionBindInFlight('sess-r6-ui-1')).toBe(true)
    expect(document.querySelector<HTMLButtonElement>('[data-testid="draft-channel-retry"]')?.disabled).toBe(
      true,
    )
    await expect(
      bindPendingDraftChannel({
        sessionId: 'sess-r6-ui-1',
        createdInThisSubmit: false,
        channelCall: channelCall as unknown as ChannelCaller,
      }),
    ).rejects.toThrow()

    // Switch S1 -> S2 -> S1 while sessionUnbind is still in flight -> S1 stays busy!
    await act(async () => runtime?.session.setSession('sess-r6-ui-2'))
    expect(getCapsule().getAttribute('aria-busy')).toBeNull()
    await act(async () => runtime?.session.setSession('sess-r6-ui-1'))
    expect(getCapsule().getAttribute('aria-busy')).toBe('true')

    await act(async () => resolveUnbind?.())
    await vi.waitFor(
      () => expect(draftChannelState.isSessionBindInFlight('sess-r6-ui-1')).toBe(false),
      committed,
    )
    expect(getCapsule().getAttribute('aria-busy')).toBeNull()

    // 3. Round 6 #3 in UI: same-tick submit-mode Retry + live Attach click does NOT dispatch concurrent live sessionBind!
    const binding = new SessionBindingOwner()
    const submissions = new SubmissionOwner(binding)
    const promptSpy = vi.fn(async () => ({ reason: 'completed' }))
    const liveSession = {
      id: 'sess-r6-ui-1',
      prompt: promptSpy,
      pendingCommands: vi.fn(async () => []),
      setModel: vi.fn(async () => ({ effectiveFromSeq: 1 })),
      setYolo: vi.fn(async () => ({ effectiveFromSeq: 1 })),
    } as unknown as Session
    binding.attach(binding.capture(), { session: liveSession })
    let draftText = 'Retry race prompt'
    const submitCtx = {
      submissions,
      client: { session: { new: vi.fn(async () => liveSession) } },
      clientModules: { locale: { getSnapshot: () => 'en' } },
      composerDraftKey: 'draft-r6-ui',
      composerRuntime: {
        getDraft: () => draftText,
        setDraft: (next: string) => {
          draftText = next
        },
        getAttachmentBlocks: () => [],
        clearImageBlocks: () => {},
        restoreAttachmentBlocks: () => {},
        hasPendingImages: () => false,
      },
      configured: true,
      connected: true,
      get current() {
        return binding.session
      },
      draftBundles: [],
      draftLoop: undefined,
      draftLoopAvailable: () => true,
      draftSessionRequest: () => ({}),
      draftingNew: false,
      initialModelPending: undefined,
      initialPermissionPending: undefined,
      intentionalClose: false,
      knownSessionModel: undefined,
      live: undefined,
      loopCatalogPending: false,
      modelSelectionSeq: 0,
      notice: { setText: vi.fn(), setKind: vi.fn() },
      open: async () => {},
      pendingSessionKey: undefined as string | undefined,
      permissionChangePending: false,
      permissionConnectionEpoch: 0,
      permissionMode: 'workspace' as const,
      permissionRefreshPending: false,
      permissionSelectionSeq: 0,
      projection: undefined,
      recoveredReturns: new Set<string>(),
      references: { getSnapshot: () => [], clear: () => {}, restore: () => {} },
      render: () => {},
      renderControls: () => {},
      renderer: { pinToBottom: () => {} },
      runtimeCatalog: undefined,
      runtimeModels: [],
      selectedModelAvailable: () => true,
      selectedWorkspace: { path: '/work/r6-ui', available: true },
      sessionBinding: binding,
      sessionControls: undefined,
      sessionPending: false,
      sessionTitles: new Map(),
      sessionYoloEnabled: false,
      settingsText: (key: string) => key,
      showError: vi.fn(),
      stopping: false,
      t: (key: string) => key,
      titleRefresh: { start: () => {} },
    }
    createSubmissionController(submitCtx as unknown as Parameters<typeof createSubmissionController>[0])

    await act(async () => getCapsule().click())
    const liveTarget = await vi.waitFor(() => {
      const node = document.querySelector<HTMLButtonElement>(
        `[data-testid="channel-live-target-${targetId}"]`,
      )
      expect(node).toBeTruthy()
      return node!
    }, committed)
    await act(async () => liveTarget.click())
    const attachBtn = document.querySelector<HTMLButtonElement>('[data-testid="channel-live-attach"]')!
    const retryBtn = document.querySelector<HTMLButtonElement>('[data-testid="draft-channel-retry"]')!
    expect(attachBtn.disabled).toBe(false)
    expect(retryBtn.disabled).toBe(false)

    deferSessionList = true
    bindResolvers.clear()
    const bindCountBefore = channelCall.mock.calls.filter(([m]) => m === 'channels.sessionBind').length
    await act(async () => {
      retryBtn.click()
      attachBtn.click()
    })
    // Live Attach must NOT have fired a concurrent channels.sessionBind while submit-mode Retry's sessionList is pending!
    expect(channelCall.mock.calls.filter(([m]) => m === 'channels.sessionBind')).toHaveLength(bindCountBefore)
    expect(draftChannelState.isDraftBindInFlight('sess-r6-ui-1')).toBe(true)
    expect(resolveRetryList).toBeTypeOf('function')

    deferSessionList = false
    await act(async () => resolveRetryList?.(listResponse()))
    await vi.waitFor(() => expect(bindResolvers.has('sess-r6-ui-1')).toBe(true), committed)
    await act(async () => bindResolvers.get('sess-r6-ui-1')?.())
    await vi.waitFor(() => expect(promptSpy).toHaveBeenCalledTimes(1), committed)
  })
})
