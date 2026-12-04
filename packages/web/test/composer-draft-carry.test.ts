/** @vitest-environment happy-dom */

import { Context } from '@agnes/cordis'
import { attachmentLink, userImagePolicy } from '@agnes/protocol'
import type { Session } from '@agnes/sdk/browser'
import { SessionService } from '@agnes/web-client'
import { Composer, type ComposerDependencies, type ComposerHandle, type ComposerView } from '@agnes/web-units'
import { act, createElement, createRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createSessionController } from '../src/app/session-controller.js'
import { SessionBindingOwner } from '../src/app/session-owner.js'
import { createSubmissionController } from '../src/app/submission-controller.js'
import { SubmissionOwner } from '../src/app/submission-owner.js'
import {
  bindPendingDraftChannel,
  type ChannelCaller,
  channelBindingsStore,
  draftChannelState,
  registerDraftChannelBridge,
  resetDraftChannelRuntime,
  retryDraftChannelBindAndSend,
} from '../src/channels/draft-channel-state.js'
import { DraftChannelBindBanner } from '../src/channels/session-channel-capsule.js'
import { ComposerDrafts } from '../src/composer-drafts.js'
import { CHANNELS_CHANGED } from '../src/pages/channel-model.js'

let host: HTMLDivElement
let root: Root
let originalCreateObjectURL: PropertyDescriptor | undefined
let originalRevokeObjectURL: PropertyDescriptor | undefined

const dependencies: ComposerDependencies = {
  translate: (key, vars) => {
    if (!vars) return key
    return key.replace(/\{(\w+)\}/g, (match, name: string) =>
      Object.hasOwn(vars, name) ? String(vars[name]) : match,
    )
  },
  ModelPicker: () => null,
  PermissionPicker: () => null,
  UsagePanel: () => null,
  isSubmitShortcut: () => false,
}

const draftView: ComposerView = {
  imagePolicy: userImagePolicy({ input: ['text', 'image'] }),
  cancel: { disabled: true, hidden: true, label: '停止' },
  connected: true,
  configured: true,
  hasSession: false,
  hint: { kind: 'shortcut', text: 'Enter 发送，Shift+Enter 换行' },
  input: { disabled: false, placeholder: '描述你想完成的事…' },
  loading: false,
  model: { accessibleName: 'model', disabled: false, label: 'model', options: [], pending: false },
  permission: { disabled: false, pending: false, selected: 'workspace' },
  sending: false,
  send: { disabled: false, label: '发送', mode: 'idle', title: '发送' },
  stopping: false,
  usage: undefined,
  workspace: { disabled: false, label: 'workspace', title: 'workspace' },
}

const PNG_DATA =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const pngBytes = Uint8Array.from(atob(PNG_DATA), (character) => character.charCodeAt(0))
const pngFile = () => new File([Uint8Array.from(pngBytes)], 'one.png', { type: 'image/png' })

const imagePasteEvent = (files: File[]) => {
  const event = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'clipboardData', {
    value: {
      files,
      items: files.map((file) => ({ kind: 'file', getAsFile: () => file })),
      getData: () => '',
    },
  })
  return event
}

const response = (value: unknown) => ({ ok: true, json: async () => value }) as Response

beforeEach(() => {
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { configurable: true, value: true })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  originalCreateObjectURL = Object.getOwnPropertyDescriptor(URL, 'createObjectURL')
  originalRevokeObjectURL = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL')
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: vi.fn(() => 'blob:preview') })
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() })
  // 与 composer-images 用例相同的上传桩：限额、开始上传即返回附件引用，不碰真实服务器。
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (!init?.method)
        return response({
          limits: { maxBytes: 1024 * 1024, chunkBytes: 512 * 1024, allowedMimeTypes: [] },
        })
      const body = JSON.parse(String(init.body)) as {
        operation: string
        uploadId: string
        name: string
        mimeType: string
        size: number
      }
      if (body.operation === 'start')
        return response({
          attachment: attachmentLink(
            { sha256: 'a'.repeat(64), size: body.size, mime: body.mimeType },
            body.name,
            { receiptId: body.uploadId, image: { width: 1, height: 1 } },
          ),
        })
      return response({})
    }),
  )
})

afterEach(async () => {
  resetDraftChannelRuntime()
  await act(async () => root.unmount())
  host.remove()
  if (originalCreateObjectURL) Object.defineProperty(URL, 'createObjectURL', originalCreateObjectURL)
  else Reflect.deleteProperty(URL, 'createObjectURL')
  if (originalRevokeObjectURL) Object.defineProperty(URL, 'revokeObjectURL', originalRevokeObjectURL)
  else Reflect.deleteProperty(URL, 'revokeObjectURL')
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('can clear the currently selected saved draft', () => {
  const storage = new Map<string, string>()
  const persistent = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  }
  const drafts = new ComposerDrafts(persistent, 'http://synthetic')
  drafts.select('profile', undefined, '')
  expect(drafts.select('profile', undefined, '@', { preserve: true })).toBe('@')
  drafts.clear()
  expect(new ComposerDrafts(persistent, 'http://synthetic').select('profile', undefined, '')).toBe('')
  drafts.select('profile', undefined, 'separate unsent draft', { carry: true })
  drafts.select('profile', 'bound-session', 'separate unsent draft')
  expect(drafts.hasUnassignedDraft('profile')).toBe(true)
  expect(new ComposerDrafts(persistent, 'http://synthetic').select('profile', undefined, '')).toBe(
    'separate unsent draft',
  )
  drafts.select('profile', undefined, '')
  const files = [{ path: '/synthetic/brief.md', name: 'brief.md', directory: false }]
  drafts.selectWithReferences(
    'profile',
    'new-session',
    { text: 'move me', references: { files, skills: [] } },
    { carry: 'move' },
  )
  expect(drafts.hasUnassignedDraft('profile')).toBe(false)
  expect(drafts.read()).toBe('move me')
  expect(drafts.readReferences().files).toEqual(files)
})

it('restores saved file and skill references with their draft', () => {
  const storage = new Map<string, string>()
  const persistent = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  }
  const drafts = new ComposerDrafts(persistent, 'http://synthetic')
  drafts.select('profile', 'session', '')
  drafts.setReferences({
    files: [{ path: '/synthetic/brief.md', name: 'brief.md', directory: false }],
    skills: [{ name: 'review-brief', description: 'Review a product brief.', priority: 3 }],
  })

  const restored = new ComposerDrafts(persistent, 'http://synthetic')
  restored.select('profile', 'session', '')
  expect(restored.readReferences()).toEqual({
    files: [{ path: '/synthetic/brief.md', name: 'brief.md', directory: false }],
    skills: [{ name: 'review-brief', description: 'Review a product brief.', priority: 3 }],
  })
})

it('switches drafts with their references, carries them on request and drops a lone @', () => {
  const storage = new Map<string, string>()
  const drafts = new ComposerDrafts(
    { getItem: (key: string) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
    'http://synthetic',
  )
  const brief = {
    files: [{ path: '/synthetic/brief.md', name: 'brief.md', directory: false }],
    skills: [{ name: 'review-brief' }],
  }
  drafts.select('profile', 'one', '')
  expect(drafts.selectWithReferences('profile', 'two', { text: '@brief.md', references: brief })).toEqual({
    text: '',
    references: { files: [], skills: [] },
  })
  expect(drafts.selectWithReferences('profile', 'one', { text: '', references: brief })).toEqual({
    text: '@brief.md',
    references: brief,
  })
  expect(
    drafts.selectWithReferences(
      'profile',
      'three',
      { text: '$review-brief', references: brief },
      { carry: true },
    ),
  ).toEqual({ text: '$review-brief', references: brief })
  expect(
    drafts.selectWithReferences('profile', 'four', { text: '@', references: brief }, { carry: true }),
  ).toEqual({ text: '', references: { files: [], skills: [] } })
  expect(drafts.read()).toBe('')
})

it('keeps typed text when an upload opens the session and persists it under the new key', async () => {
  const handle = createRef<ComposerHandle>()
  const storage = new Map<string, string>()
  const persistent = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storage.set(key, value)
    },
  }
  const drafts = new ComposerDrafts(persistent, 'http://synthetic')
  let opened = false
  await act(async () =>
    root.render(
      createElement(Composer, {
        ref: handle,
        dependencies,
        initialDraft: '',
        initialView: draftView,
        // 与 app.ts 的 selectComposerDraft 一致：新会话建立时把草稿迁移过去，再清掉旧的附件代次。
        prepareUploadSession: async () => {
          const id = 'opened-session'
          if (!opened) {
            opened = true
            handle.current?.setDraft(drafts.select('profile', id, handle.current.getDraft(), { carry: true }))
            handle.current?.clearImageBlocks()
            handle.current?.render({ ...draftView, hasSession: true })
          }
          return id
        },
        onCancel() {},
        onDraftChange() {},
        onError() {},
        onModelSelect: async () => false,
        onPermissionSelect: async () => false,
        onSubmit() {},
        onWorkspace() {},
      }),
    ),
  )

  const input = host.querySelector('textarea')
  if (!input) throw new Error('missing composer input')
  const text = '技能提示词：检查发布'
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(input, text)
  await act(async () => input.dispatchEvent(new Event('input', { bubbles: true })))
  expect(handle.current?.getDraft()).toBe(text)

  await act(async () => input.dispatchEvent(imagePasteEvent([pngFile()])))
  await vi.waitFor(() => expect(handle.current?.getAttachmentBlocks()).toHaveLength(1))

  expect(opened).toBe(true)
  // 上传预建会话后文字仍在输入框里，附件也出现在同一条草稿上。
  expect(handle.current?.getDraft()).toBe(text)
  expect(input.value).toBe(text)
  expect(host.querySelector('[data-testid="attachment-ready"]')).not.toBeNull()
  // 刷新页面会新建实例，只能从新会话 key 的存储里读回文字。
  expect(new ComposerDrafts(persistent, 'http://synthetic').select('profile', 'opened-session', '')).toBe(
    text,
  )
})

it('asks the attachment session to carry the draft into the new session key', async () => {
  const binding = new SessionBindingOwner()
  const created = { id: 'created' } as Session
  const opened: { carryDraft?: boolean; preserveSending?: boolean }[] = []
  const context = {
    current: undefined,
    draftingNew: true,
    selectedWorkspace: { path: '/synthetic/work', available: true },
    sessionPending: false,
    sessionBinding: binding,
    renderControls() {},
    draftLoopAvailable: () => true,
    loopCatalogPending: false,
    draftBundles: [],
    draftSessionRequest: () => ({}),
    client: { session: { new: async () => created } },
    open: async (_id: string, options: { carryDraft?: boolean; preserveSending?: boolean }) => {
      opened.push(options)
      binding.attach(binding.capture(), { session: created })
    },
    t: (key: string) => key,
    settingsText: (key: string) => key,
  } as unknown as Parameters<typeof createSubmissionController>[0]
  await expect(createSubmissionController(context).prepareAttachmentSession()).resolves.toBe('created')
  // carry 把文字写进新会话 key；preserveSending 同时保留提交快照，两者叠加时 carry 生效。
  expect(opened).toEqual([expect.objectContaining({ carryDraft: true, preserveSending: true })])
})

it('clears stale draft channel selection when workspace switches', () => {
  draftChannelState.setWorkspace('/work/alpha')
  draftChannelState.select({
    extension: 'plugin/feishu',
    instanceId: 'bot-1',
    targetId: 'c'.repeat(32),
    targetLabel: 'Alpha Chat',
    mode: 'sync',
    verbosity: 'concise',
  })
  expect(draftChannelState.getSnapshot().selection?.targetLabel).toBe('Alpha Chat')
  // Same workspace preserves selection.
  draftChannelState.setWorkspace('/work/alpha')
  expect(draftChannelState.getSnapshot().selection?.targetLabel).toBe('Alpha Chat')
  // Switching workspace clears stale draft selection cleanly.
  draftChannelState.setWorkspace('/work/beta')
  expect(draftChannelState.getSnapshot().selection).toBeUndefined()
  expect(draftChannelState.getSnapshot().bindError).toBeUndefined()
})

it('aborts first draft submission fail-closed when channels.sessionBind fails, preserves draft, and supports Retry / Send locally / Cancel', async () => {
  document.documentElement.lang = 'en'
  const createHarness = (
    bindBehavior: () => Promise<unknown>,
    sessionListBehavior?: () => Promise<unknown>,
  ) => {
    const binding = new SessionBindingOwner()
    const submissions = new SubmissionOwner(binding)
    const prompt = vi.fn(async (..._args: Parameters<Session['prompt']>) => ({ reason: 'completed' }))
    const created = {
      id: 'draft-session-1',
      prompt,
      pendingCommands: vi.fn(async () => []),
      setModel: vi.fn(async () => ({ effectiveFromSeq: 1 })),
      setYolo: vi.fn(async () => ({ effectiveFromSeq: 1 })),
    } as unknown as Session
    const sessionNew = vi.fn(async () => created)
    const channelCall = vi.fn(async (method: string, _params: unknown) => {
      if (method === 'channels.sessionBind') return bindBehavior()
      if (method === 'channels.sessionList') {
        return sessionListBehavior
          ? sessionListBehavior()
          : {
              channels: [
                {
                  extension: 'plugin/feishu',
                  providerId: 'feishu',
                  instances: [
                    {
                      id: 'bot-feishu-1',
                      label: 'Release Bot',
                      version: 3,
                      connection: { channel: 'connected', daemon: 'connected' },
                      targets: [
                        { id: 'd'.repeat(32), label: 'Release Chat', confirmed: true, unavailable: false },
                      ],
                      bindings: [],
                    },
                  ],
                },
              ],
            }
      }
      throw new Error(`unexpected ${method}`)
    })
    let draft = 'Ship the release notes'
    const showError = vi.fn()
    const openCalls: Record<string, unknown>[] = []
    const context = {
      submissions,
      client: { session: { new: sessionNew } },
      clientModules: { locale: { getSnapshot: () => 'en' } },
      composerDraftKey: 'draft-key',
      composerRuntime: {
        getDraft: () => draft,
        setDraft: (next: string) => {
          draft = next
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
      draftingNew: true,
      initialModelPending: undefined,
      initialPermissionPending: undefined,
      intentionalClose: false,
      knownSessionModel: undefined,
      live: undefined,
      loopCatalogPending: false,
      modelSelectionSeq: 0,
      notice: { setText: vi.fn(), setKind: vi.fn() },
      open: async (_id: string, options: Record<string, unknown>) => {
        openCalls.push(options)
        context.draftingNew = false
        context.sessionYoloEnabled = false
        binding.attach(binding.capture(), { session: created })
      },
      pendingSessionKey: undefined as string | undefined,
      permissionChangePending: false,
      permissionConnectionEpoch: 0,
      permissionMode: 'workspace' as const,
      permissionRefreshPending: false,
      permissionSelectionSeq: 0,
      projection: undefined,
      recoveredReturns: new Set<string>(),
      references: {
        getSnapshot: () => [],
        clear: () => {},
        restore: () => {},
      },
      render: () => {},
      renderControls: () => {},
      renderer: { pinToBottom: () => {} },
      runtimeCatalog: undefined,
      runtimeModels: [],
      selectedModelAvailable: () => true,
      selectedWorkspace: { path: '/work/release', available: true },
      sessionBinding: binding,
      sessionControls: undefined,
      sessionPending: false,
      sessionTitles: new Map(),
      sessionYoloEnabled: undefined as boolean | undefined,
      settingsText: (key: string) => key,
      showError,
      stopping: false,
      t: (key: string) => key,
      titleRefresh: { start: () => {} },
    }
    registerDraftChannelBridge({ channelCall: channelCall as unknown as ChannelCaller })
    const controller = createSubmissionController(
      context as unknown as Parameters<typeof createSubmissionController>[0],
    )
    return {
      controller,
      sessionNew,
      channelCall,
      openCalls,
      prompt,
      showError,
      notice: context.notice,
      getDraft: () => draft,
      setDraft: context.composerRuntime.setDraft,
    }
  }

  // Case 1: Fail-closed on bind rejection, then Retry reuses created sessionId & stable commandId when version is unchanged.
  let shouldFail = true
  const h1 = createHarness(async () => {
    if (shouldFail) throw new Error('Channel target already bound')
    return { version: 4, bindings: [] }
  })
  const changed = vi.fn()
  window.addEventListener(CHANNELS_CHANGED, changed)
  try {
    draftChannelState.setWorkspace('/work/release')
    draftChannelState.select({
      extension: 'plugin/feishu',
      instanceId: 'bot-feishu-1',
      targetId: 'd'.repeat(32),
      targetLabel: 'Release Chat',
      mode: 'sync',
      verbosity: 'concise',
      expectedVersion: 3,
    })

    await act(async () => root.render(createElement(DraftChannelBindBanner)))
    await act(async () => h1.controller.submitComposer())

    await vi.waitFor(() => {
      expect(h1.sessionNew).toHaveBeenCalledTimes(1)
      expect(h1.channelCall).toHaveBeenCalledTimes(1)
      expect(draftChannelState.getSnapshot().bindError).toBeDefined()
    })
    // Fail-closed: prompt was NOT sent and draft text was preserved.
    expect(h1.prompt).not.toHaveBeenCalled()
    expect(h1.getDraft()).toBe('Ship the release notes')
    expect(host.querySelector('[data-testid="draft-channel-bind-error"]')).not.toBeNull()

    const firstBindParams = h1.channelCall.mock.calls[0]?.[1] as {
      sessionId: string
      commandId: string
      expectedVersion: number
    }
    expect(firstBindParams.sessionId).toBe('draft-session-1')
    expect(firstBindParams.commandId).toBeTruthy()

    // Retry bind & send: reuses the SAME created sessionId and stable commandId when version is still 3.
    shouldFail = false
    const retryBtn = host.querySelector<HTMLButtonElement>('[data-testid="draft-channel-retry"]')
    expect(retryBtn).not.toBeNull()
    await act(async () => retryBtn!.click())

    await vi.waitFor(() => expect(h1.prompt).toHaveBeenCalledTimes(1))
    expect(h1.sessionNew).toHaveBeenCalledTimes(1)
    const bindCalls1 = h1.channelCall.mock.calls.filter(([method]) => method === 'channels.sessionBind')
    expect(bindCalls1).toHaveLength(2)
    expect(bindCalls1[1]?.[1]).toEqual(firstBindParams)
    expect(draftChannelState.getSnapshot().selection).toBeUndefined()
    expect(draftChannelState.getSnapshot().bindError).toBeUndefined()
    expect(changed).toHaveBeenCalled()
  } finally {
    window.removeEventListener(CHANNELS_CHANGED, changed)
  }

  // Case 2: Send locally only clears selection and sends on the created session without re-calling bind.
  await act(async () => resetDraftChannelRuntime())
  const h2 = createHarness(async () => {
    throw Object.assign(new Error('Bot disconnected'), { code: 'SEMANTIC_REJECTED' })
  })
  await act(async () => {
    draftChannelState.setWorkspace('/work/release')
    draftChannelState.select({
      extension: 'plugin/feishu',
      instanceId: 'bot-feishu-1',
      targetId: 'e'.repeat(32),
      targetLabel: 'Ops Chat',
      mode: 'notify-approve',
      verbosity: 'concise',
    })
  })
  await act(async () => h2.controller.submitComposer())
  await vi.waitFor(() => expect(draftChannelState.getSnapshot().bindError).toBeDefined())
  expect(h2.prompt).not.toHaveBeenCalled()
  expect(h2.getDraft()).toBe('Ship the release notes')

  const localBtn = host.querySelector<HTMLButtonElement>('[data-testid="draft-channel-send-local"]')
  expect(localBtn).not.toBeNull()
  await act(async () => localBtn!.click())
  await vi.waitFor(() => expect(h2.prompt).toHaveBeenCalledTimes(1))
  expect(h2.sessionNew).toHaveBeenCalledTimes(1)
  expect(h2.channelCall.mock.calls.filter(([m]) => m === 'channels.sessionBind')).toHaveLength(1)
  expect(draftChannelState.getSnapshot().selection).toBeUndefined()

  // An unconfirmed result leaves the draft available for binding recovery.
  await act(async () => resetDraftChannelRuntime())
  const unconfirmed = createHarness(async () => {
    expect(sessionStorage.getItem('draft-key')).toBe('Ship the release notes')
    throw Object.assign(new Error('Binding outcome unknown'), { code: 'OUTCOME_UNKNOWN' })
  })
  sessionStorage.setItem('draft-key', 'Ship the release notes')
  await act(async () => {
    draftChannelState.setWorkspace('/work/release')
    draftChannelState.select({
      extension: 'plugin/feishu',
      instanceId: 'bot-feishu-1',
      targetId: 'd'.repeat(32),
      targetLabel: 'Release Chat',
      mode: 'sync',
      verbosity: 'concise',
      expectedVersion: 3,
    })
    unconfirmed.controller.submitComposer()
  })
  await vi.waitFor(() => {
    expect(host.querySelector('[data-testid="draft-channel-bind-error"]')?.textContent).toContain(
      'Channel binding could not be confirmed.',
    )
    expect(host.querySelector<HTMLButtonElement>('[data-testid="draft-channel-send-local"]')?.disabled).toBe(
      true,
    )
    expect(host.querySelector<HTMLButtonElement>('[data-testid="draft-channel-cancel"]')?.disabled).toBe(true)
    expect(host.querySelector<HTMLButtonElement>('[data-testid="draft-channel-retry"]')?.disabled).toBe(false)
  })
  expect(unconfirmed.prompt).not.toHaveBeenCalled()
  expect(unconfirmed.getDraft()).toBe('Ship the release notes')
  await act(async () => {
    draftChannelState.clear()
    draftChannelState.restoreForSession('some-other-session')
  })
  expect(draftChannelState.getSnapshot().bindError).toBeUndefined()
  await act(async () => draftChannelState.restoreForSession('draft-session-1'))
  expect(draftChannelState.getSnapshot().bindError?.outcomeUnknown).toBe(true)
  const continueInLocalDraft = vi.fn()
  await act(async () => {
    registerDraftChannelBridge({ continueInLocalDraft })
    host.querySelector<HTMLButtonElement>('[data-testid="draft-channel-new-local-draft"]')?.click()
  })
  expect(continueInLocalDraft).toHaveBeenCalledWith('draft-session-1')
  expect(unconfirmed.prompt).not.toHaveBeenCalled()

  // Case 3: Cancel dismisses the error and preserves draft text without sending.
  await act(async () => resetDraftChannelRuntime())
  const h3 = createHarness(async () => {
    throw Object.assign(new Error('Workspace disallowed'), { code: 'SEMANTIC_REJECTED' })
  })
  await act(async () => {
    draftChannelState.setWorkspace('/work/release')
    draftChannelState.select({
      extension: 'plugin/feishu',
      instanceId: 'bot-feishu-1',
      targetId: 'f'.repeat(32),
      targetLabel: 'Audit Chat',
      mode: 'sync',
      verbosity: 'verbose',
    })
  })
  await act(async () => h3.controller.submitComposer())
  await vi.waitFor(() => expect(draftChannelState.getSnapshot().bindError).toBeDefined())
  const cancelBtn = host.querySelector<HTMLButtonElement>('[data-testid="draft-channel-cancel"]')
  expect(cancelBtn).not.toBeNull()
  await act(async () => cancelBtn!.click())
  expect(draftChannelState.getSnapshot().bindError).toBeUndefined()
  expect(draftChannelState.getSnapshot().selection).toBeUndefined()
  expect(h3.prompt).not.toHaveBeenCalled()
  expect(h3.getDraft()).toBe('Ship the release notes')

  // Case 4 (Finding 1): When attachment/reference opens session BEFORE first Send, first Send STILL runs fail-closed bind!
  await act(async () => resetDraftChannelRuntime())
  let preOpenFail = true
  let finishBind!: () => void
  let finishRetry!: () => void
  const holdBind = new Promise<void>((resolve) => {
    finishBind = resolve
  })
  const holdRetry = new Promise<void>((resolve) => {
    finishRetry = resolve
  })
  const h4 = createHarness(async () => {
    await holdBind
    if (preOpenFail) throw new Error('Bind failed after attachment open')
    await holdRetry
    return { version: 4, bindings: [] }
  })
  draftChannelState.setWorkspace('/work/release')
  draftChannelState.select({
    extension: 'plugin/feishu',
    instanceId: 'bot-feishu-1',
    targetId: 'd'.repeat(32),
    targetLabel: 'Release Chat',
    mode: 'sync',
    verbosity: 'concise',
    expectedVersion: 3,
  })
  await expect(h4.controller.prepareAttachmentSession()).resolves.toBe('draft-session-1')
  expect(h4.openCalls[0]).toMatchObject({ preserveDraftChannel: true, carryDraft: 'move' })
  expect(draftChannelState.getSnapshot().pendingSessionId).toBe('draft-session-1')
  const activeBind = bindPendingDraftChannel({
    sessionId: 'draft-session-1',
    mode: 'create-now',
    createdInThisSubmit: false,
  })
  void activeBind.catch(() => undefined)
  await vi.waitFor(() => expect(h4.channelCall).toHaveBeenCalledTimes(1))
  await act(async () => {
    draftChannelState.clear()
    draftChannelState.restoreForSession('draft-session-1')
    h4.controller.submitComposer()
    expect(h4.controller.submitImageEdit({ prompt: 'Edit the image' }, 'draft-session-1')).toBe(false)
  })
  expect(h4.prompt).not.toHaveBeenCalled()
  finishBind()
  await expect(activeBind).rejects.toThrow('Bind failed')
  await vi.waitFor(() => expect(draftChannelState.getSnapshot().bindError).toBeDefined())
  expect(h4.prompt).not.toHaveBeenCalled()
  expect(h4.getDraft()).toBe('Ship the release notes')
  preOpenFail = false
  await act(async () => h4.controller.submitComposer())
  await vi.waitFor(() =>
    expect(h4.channelCall.mock.calls.filter(([method]) => method === 'channels.sessionBind')).toHaveLength(2),
  )
  h4.setDraft('Updated release notes')
  finishRetry()
  await vi.waitFor(() =>
    expect(h4.notice.setText).toHaveBeenCalledWith(expect.stringContaining('draft changed')),
  )
  expect(h4.prompt).not.toHaveBeenCalled()
  expect(h4.getDraft()).toBe('Updated release notes')
  await act(async () => h4.controller.submitComposer())
  await vi.waitFor(() => expect(h4.prompt).toHaveBeenCalledTimes(1))
  expect(h4.prompt.mock.calls[0]?.[0]).toEqual([{ type: 'text', text: 'Updated release notes' }])

  // Case 5 (Finding 9): Retry refreshes stale expectedVersion via channels.sessionList and mints a fresh commandId;
  // if target became unavailable, Retry fails closed without calling channels.sessionBind.
  await act(async () => resetDraftChannelRuntime())
  let serverVersion = 5
  let targetUnavailable = false
  let conflictOnce = true
  const h5 = createHarness(
    async () => {
      if (conflictOnce) {
        conflictOnce = false
        throw new Error('VERSION_CONFLICT')
      }
      return { version: serverVersion + 1, bindings: [] }
    },
    async () => ({
      channels: [
        {
          extension: 'plugin/feishu',
          providerId: 'feishu',
          instances: [
            {
              id: 'bot-feishu-1',
              label: 'Release Bot',
              version: serverVersion,
              connection: { channel: 'connected', daemon: 'connected' },
              targets: [
                {
                  id: 'd'.repeat(32),
                  label: 'Release Chat',
                  confirmed: true,
                  unavailable: targetUnavailable,
                },
              ],
              bindings: [],
            },
          ],
        },
      ],
    }),
  )
  draftChannelState.setWorkspace('/work/release')
  draftChannelState.select({
    extension: 'plugin/feishu',
    instanceId: 'bot-feishu-1',
    targetId: 'd'.repeat(32),
    targetLabel: 'Release Chat',
    mode: 'sync',
    verbosity: 'concise',
    expectedVersion: 3,
  })
  await act(async () => h5.controller.submitComposer())
  await vi.waitFor(() => expect(draftChannelState.getSnapshot().bindError).toBeDefined())
  const staleBindParams = h5.channelCall.mock.calls.find(([m]) => m === 'channels.sessionBind')?.[1] as {
    expectedVersion: number
    commandId: string
  }
  expect(staleBindParams.expectedVersion).toBe(3)

  // First retry sees target unavailable -> fails closed without calling sessionBind a second time.
  targetUnavailable = true
  await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="draft-channel-retry"]')?.click())
  await vi.waitFor(() =>
    expect(h5.channelCall).toHaveBeenCalledWith('channels.sessionList', { sessionId: 'draft-session-1' }),
  )
  expect(h5.channelCall.mock.calls.filter(([m]) => m === 'channels.sessionBind')).toHaveLength(1)
  expect(h5.prompt).not.toHaveBeenCalled()

  // Next retry sees target available at version 5 -> updates expectedVersion to 5 and mints a NEW commandId.
  targetUnavailable = false
  serverVersion = 5
  await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="draft-channel-retry"]')?.click())
  await vi.waitFor(() => expect(h5.prompt).toHaveBeenCalledTimes(1))
  const refreshedBindCalls = h5.channelCall.mock.calls.filter(([m]) => m === 'channels.sessionBind')
  expect(refreshedBindCalls).toHaveLength(2)
  const secondBindParams = refreshedBindCalls[1]?.[1] as { expectedVersion: number; commandId: string }
  expect(secondBindParams.expectedVersion).toBe(5)
  expect(secondBindParams.commandId).not.toBe(staleBindParams.commandId)
})

it('clears draft channel state on forked open without preserveDraftChannel and gates DraftChannelBindBanner to active sessionId', async () => {
  document.documentElement.lang = 'en'
  const sessionService = new SessionService(new Context())
  sessionService.setSession('session-s1')

  draftChannelState.setWorkspace('/work/release')
  draftChannelState.select({
    extension: 'plugin/feishu',
    instanceId: 'bot-feishu-1',
    targetId: 'd'.repeat(32),
    targetLabel: 'Release Chat',
    mode: 'sync',
    verbosity: 'concise',
  })
  draftChannelState.setBindError({
    message: 'Target busy',
    sessionId: 'session-s1',
    commandId: 'cmd-s1',
    mode: 'submit',
  })

  await act(async () => root.render(createElement(DraftChannelBindBanner, { session: sessionService })))
  expect(host.querySelector('[data-testid="draft-channel-bind-error"]')).not.toBeNull()

  // Switching active session to a forked/other session hides the banner even before state is cleared.
  await act(async () => sessionService.setSession('session-forked-2'))
  expect(host.querySelector('[data-testid="draft-channel-bind-error"]')).toBeNull()

  // Opening a forked session (created without preserveDraftChannel) clears draftChannelState.
  const binding = new SessionBindingOwner()
  const forked = {
    id: 'session-forked-2',
    onPermissionRequest: () => () => {},
    detach: async () => {},
  } as unknown as Session
  const sessionController = createSessionController(
    {
      sessionBinding: binding,
      get current() {
        return binding.session
      },
      clientModules: {
        session: sessionService,
        reconciler: { reconcileNow: async () => {} },
      },
      client: { session: { runtime: async () => ({}), list: async () => ({ items: [] }) } },
      submissions: {},
      references: { clear() {} },
      selectComposerDraft() {},
      topbarRuntime: { setStatus() {} },
      approvalRuntime: { render() {} },
      readOnlyController: { clear() {}, clearPreview() {}, preview: async () => {}, verify() {} },
      clearSessionRecovery() {},
      render() {},
      renderControls() {},
      renderer: { reset() {} },
      sessionRows: [],
      workspaceRows: [],
      sessionTitles: new Map(),
      receipts: new Map(),
      t: (key: string) => key,
    } as never,
    binding,
  )
  // open() clears draftChannelState synchronously before awaiting live projection.
  void sessionController.open('session-forked-2', { created: forked }).catch(() => undefined)
  expect(draftChannelState.getSnapshot().selection).toBeUndefined()
  expect(draftChannelState.getSnapshot().bindError).toBeUndefined()
})

it('treats pending/waiting bindings as not yet active on retry, deduplicates in-flight binds, fences post-await mutations by epoch, and shares attachment/composer session creation', async () => {
  const targetId = 'a'.repeat(32)

  // 1. Finding 1: pending/waiting binding in channels.sessionList must NOT short-circuit as alreadyBound.
  draftChannelState.setWorkspace('/work/alpha')
  const epochBeforeSameWs = draftChannelState.epoch()
  draftChannelState.setWorkspace('/work/alpha')
  expect(draftChannelState.epoch()).toBe(epochBeforeSameWs)
  draftChannelState.setWorkspace('/work/beta')
  expect(draftChannelState.epoch()).toBeGreaterThan(epochBeforeSameWs)

  draftChannelState.select({
    extension: 'plugin/feishu',
    instanceId: 'bot-1',
    targetId,
    targetLabel: 'Ops Chat',
    mode: 'sync',
    verbosity: 'concise',
    expectedVersion: 3,
  })
  draftChannelState.attachPendingSession('sess-pending')
  draftChannelState.setBindError({
    message: 'Unconfirmed bind',
    sessionId: 'sess-pending',
    commandId: 'cmd-orig',
    mode: 'submit',
  })

  const pendingCall = vi.fn(async (method: string, _params?: unknown) => {
    if (method === 'channels.sessionList') {
      return {
        channels: [
          {
            extension: 'plugin/feishu',
            providerId: 'feishu',
            instances: [
              {
                id: 'bot-1',
                label: 'Ops Bot',
                version: 4,
                connection: { channel: 'connected', daemon: 'connected' },
                targets: [{ id: targetId, label: 'Ops Chat', confirmed: true, unavailable: false }],
                bindings: [
                  { targetId, label: 'Ops Chat', mode: 'sync', verbosity: 'concise', state: 'pending' },
                ],
              },
            ],
          },
        ],
      }
    }
    if (method === 'channels.sessionBind') return { version: 5, bindings: [] }
    throw new Error(`unexpected ${method}`)
  })

  await expect(
    bindPendingDraftChannel({
      sessionId: 'sess-pending',
      createdInThisSubmit: false,
      channelCall: pendingCall as unknown as ChannelCaller,
    }),
  ).resolves.toBe(true)

  const bindAfterPending = pendingCall.mock.calls.filter(([method]) => method === 'channels.sessionBind')
  expect(bindAfterPending).toHaveLength(1)
  expect(bindAfterPending[0]?.[1]).toMatchObject({
    sessionId: 'sess-pending',
    expectedVersion: 4,
  })
  expect((bindAfterPending[0]?.[1] as { commandId?: string } | undefined)?.commandId).not.toBe('cmd-orig')

  // 2. Finding 3: deduplicate concurrent binds, persist commandId before await, ignore foreign bindError, and fence post-await mutations on epoch change.
  resetDraftChannelRuntime()
  draftChannelState.setWorkspace('/work/beta')
  draftChannelState.select({
    extension: 'plugin/feishu',
    instanceId: 'bot-1',
    targetId,
    targetLabel: 'Chat One',
    mode: 'sync',
    verbosity: 'concise',
    expectedVersion: 1,
  })
  // Foreign bindError for another session must NOT be consulted when binding sess-new.
  draftChannelState.setBindError({
    message: 'Foreign error',
    sessionId: 'sess-other',
    commandId: 'cmd-foreign',
    mode: 'create-now',
  })
  let resolveBind!: () => void
  const dedupCall = vi.fn(async (method: string) => {
    if (method === 'channels.sessionBind') {
      await new Promise<void>((resolve) => {
        resolveBind = resolve
      })
      return { version: 2, bindings: [] }
    }
    throw new Error(`unexpected ${method}`)
  })
  const firstBind = bindPendingDraftChannel({
    sessionId: 'sess-new',
    createdInThisSubmit: true,
    channelCall: dedupCall as unknown as ChannelCaller,
  })
  // Minted commandId persisted synchronously onto selection BEFORE channels.sessionBind settles, and not cmd-foreign!
  const persistedCmd = draftChannelState.getSnapshot().selection?.commandId
  expect(persistedCmd).toBeTruthy()
  expect(persistedCmd).not.toBe('cmd-foreign')
  // Concurrent call for same (sessionId, epoch) returns same in-flight work without issuing a 2nd RPC.
  const secondBind = bindPendingDraftChannel({
    sessionId: 'sess-new',
    createdInThisSubmit: true,
    channelCall: dedupCall as unknown as ChannelCaller,
  })
  expect(dedupCall.mock.calls.filter(([m]) => m === 'channels.sessionBind')).toHaveLength(1)

  // User starts a NEW draft while the first bind is still in flight -> epoch advances!
  draftChannelState.select({
    extension: 'plugin/feishu',
    instanceId: 'bot-2',
    targetId: 'b'.repeat(32),
    targetLabel: 'Chat Two',
    mode: 'notify-approve',
    verbosity: 'verbose',
    expectedVersion: 9,
  })
  resolveBind()
  await Promise.all([firstBind, secondBind])
  // Stale bind settling MUST NOT wipe the newly selected draft!
  expect(draftChannelState.getSnapshot().selection?.targetLabel).toBe('Chat Two')

  // Also fence error path: stale bind rejecting after epoch change must NOT write stale bindError onto the new draft!
  let rejectStaleBind!: (err: Error) => void
  const staleRejectCall = vi.fn(async (method: string) => {
    if (method === 'channels.sessionBind') {
      return new Promise((_, reject) => {
        rejectStaleBind = reject
      })
    }
    throw new Error(`unexpected ${method}`)
  })
  const staleRejection = bindPendingDraftChannel({
    sessionId: 'sess-stale-err',
    createdInThisSubmit: true,
    channelCall: staleRejectCall as unknown as ChannelCaller,
  })
  draftChannelState.select({
    extension: 'plugin/feishu',
    instanceId: 'bot-3',
    targetId: 'c'.repeat(32),
    targetLabel: 'Chat Three',
    mode: 'sync',
    verbosity: 'concise',
    expectedVersion: 2,
  })
  rejectStaleBind(new Error('network timeout'))
  await expect(staleRejection).rejects.toThrow('network timeout')
  expect(draftChannelState.getSnapshot().bindError).toBeUndefined()
  expect(draftChannelState.getSnapshot().selection?.targetLabel).toBe('Chat Three')

  // 3. Finding 5: concurrent prepareAttachmentSession and prepareComposerSession join ONE session.new call.
  resetDraftChannelRuntime()
  const binding = new SessionBindingOwner()
  const createdSession = { id: 'unified-sess-1' } as Session
  let resolveSessionNew!: (session: Session) => void
  const sessionNew = vi.fn(
    () =>
      new Promise<Session>((resolve) => {
        resolveSessionNew = resolve
      }),
  )
  const openOpts: Record<string, unknown>[] = []
  const unifiedContext = {
    get current() {
      return binding.session
    },
    draftingNew: true,
    selectedWorkspace: { path: '/synthetic/work', available: true },
    sessionPending: false,
    sessionBinding: binding,
    renderControls: vi.fn(),
    draftLoopAvailable: () => true,
    loopCatalogPending: false,
    draftBundles: [],
    draftSessionRequest: () => ({ preset: 'standard', permission: 'default' }),
    client: { session: { new: sessionNew } },
    open: async (id: string, options: Record<string, unknown>) => {
      openOpts.push(options)
      unifiedContext.draftingNew = false
      const { binding: next } = binding.begin(id)
      binding.attach(next, { session: createdSession })
      unifiedContext.sessionPending = false
    },
    t: (key: string) => key,
    settingsText: (key: string) => key,
  }
  const unifiedController = createSubmissionController(
    unifiedContext as unknown as Parameters<typeof createSubmissionController>[0],
  )
  const attachPromise = unifiedController.prepareAttachmentSession()
  expect(unifiedContext.sessionPending).toBe(true)
  const composerPromise = unifiedController.prepareComposerSession({ carryDraft: true })
  expect(sessionNew).toHaveBeenCalledTimes(1)
  resolveSessionNew(createdSession)
  const [attachedId, preparedSession] = await Promise.all([attachPromise, composerPromise])
  expect(attachedId).toBe('unified-sess-1')
  expect(preparedSession.id).toBe('unified-sess-1')
  expect(unifiedContext.sessionPending).toBe(false)
  expect(openOpts).toEqual([expect.objectContaining({ carryDraft: true, preserveDraftChannel: true })])

  // 4. Finding 9: channelBindingsStore.runRefresh does not let an older reset run clobber a newer inflight run.
  resetDraftChannelRuntime()
  const availResolvers: Array<(value: unknown) => void> = []
  const storeCall = vi.fn((method: string) => {
    if (method === 'channels.availability') {
      return new Promise((resolve) => {
        availResolvers.push(resolve)
      })
    }
    if (method === 'channels.overview') return Promise.resolve({ sessions: [], channels: [] })
    throw new Error(`unexpected ${method}`)
  })
  registerDraftChannelBridge({ channelCall: storeCall as unknown as ChannelCaller })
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

it('rotates commandId on expectedVersion/mode/verbosity mutations and deterministic refusals, fences mid-refresh cancellation fail-closed, and fences openingSession by sessionBinding epoch', async () => {
  document.documentElement.lang = 'en'
  const targetId = 'c'.repeat(32)

  // 1. Finding 1 (Path A & B): expectedVersion/mode/verbosity mutation rotates commandId; mode/verbosity bumps epoch;
  // deterministic refusals (ID_CONFLICT / SEMANTIC_REJECTED / CAPABILITY_DENIED / INVALID_REQUEST) clear pinned commandId.
  draftChannelState.setWorkspace('/work/rot')
  draftChannelState.select({
    extension: 'plugin/feishu',
    instanceId: 'bot-rot',
    targetId,
    targetLabel: 'Rot Chat',
    mode: 'sync',
    verbosity: 'concise',
    expectedVersion: 3,
    commandId: 'cmd-old-1',
  })
  draftChannelState.attachPendingSession('sess-rot')

  // Path A1: mutating expectedVersion without explicit commandId clears selection.commandId when no bindError is active,
  // while once bindError IS active, version-only background updates are suppressed (explicit { expectedVersion, commandId } still applies).
  const epochBeforeVersion = draftChannelState.epoch()
  draftChannelState.updateSelection({ expectedVersion: 4 })
  expect(draftChannelState.epoch()).toBe(epochBeforeVersion)
  expect(draftChannelState.getSnapshot().selection?.expectedVersion).toBe(4)
  expect(draftChannelState.getSnapshot().selection?.commandId).toBeUndefined()

  draftChannelState.updateSelection({ commandId: 'cmd-old-1' })
  draftChannelState.setBindError({
    message: 'Unconfirmed',
    sessionId: 'sess-rot',
    commandId: 'cmd-old-1',
    mode: 'submit',
  })
  draftChannelState.updateSelection({ expectedVersion: 9 })
  expect(draftChannelState.getSnapshot().selection?.expectedVersion).toBe(4)
  expect(draftChannelState.getSnapshot().selection?.commandId).toBe('cmd-old-1')
  expect(draftChannelState.getSnapshot().bindError?.commandId).toBe('cmd-old-1')

  // Explicit { expectedVersion, commandId } (as used by refreshDraftBindVersion) still updates cleanly during bindError.
  draftChannelState.updateSelection({ expectedVersion: 4, commandId: 'cmd-old-1' })
  draftChannelState.updateSelection({ expectedVersion: 6, commandId: 'cmd-refreshed-6' })
  expect(draftChannelState.getSnapshot().selection?.expectedVersion).toBe(6)
  expect(draftChannelState.getSnapshot().selection?.commandId).toBe('cmd-refreshed-6')
  expect(draftChannelState.getSnapshot().bindError?.commandId).toBe('cmd-refreshed-6')
  // Restore version 4 without commandId so the ID_CONFLICT check below exercises fresh minting on deterministic refusal.
  draftChannelState.setBindError({
    message: 'Unconfirmed',
    sessionId: 'sess-rot',
    mode: 'submit',
  })
  draftChannelState.updateSelection({ expectedVersion: 4, commandId: 'cmd-before-conflict' })

  // Path A2: deterministic ID_CONFLICT refusal clears selection.commandId and omits bindError.commandId so retry mints a fresh commandId even if version is unchanged.
  let refuseCode: string | undefined = 'ID_CONFLICT'
  const rotCall = vi.fn(async (method: string, _params?: unknown) => {
    if (method === 'channels.sessionList') {
      return {
        channels: [
          {
            extension: 'plugin/feishu',
            providerId: 'feishu',
            instances: [
              {
                id: 'bot-rot',
                label: 'Rot Bot',
                version: 4,
                connection: { channel: 'connected', daemon: 'connected' },
                targets: [{ id: targetId, label: 'Rot Chat', confirmed: true, unavailable: false }],
                bindings: [],
              },
            ],
          },
        ],
      }
    }
    if (method === 'channels.sessionBind') {
      if (refuseCode) {
        const code = refuseCode
        refuseCode = undefined
        throw Object.assign(new Error(`Refused: ${code}`), { code })
      }
      return { version: 5, bindings: [] }
    }
    throw new Error(`unexpected ${method}`)
  })

  await expect(
    bindPendingDraftChannel({
      sessionId: 'sess-rot',
      createdInThisSubmit: false,
      channelCall: rotCall as unknown as ChannelCaller,
    }),
  ).rejects.toThrow('Refused: ID_CONFLICT')

  const firstAttemptCmd = (
    rotCall.mock.calls.find(([m]) => m === 'channels.sessionBind')?.[1] as { commandId?: string } | undefined
  )?.commandId
  expect(firstAttemptCmd).toBe('cmd-before-conflict')
  expect(draftChannelState.getSnapshot().selection?.commandId).toBeUndefined()
  expect(draftChannelState.getSnapshot().bindError?.commandId).toBeUndefined()

  // Retry after deterministic ID_CONFLICT (with same server version 4) mints a FRESH commandId.
  await expect(
    bindPendingDraftChannel({
      sessionId: 'sess-rot',
      createdInThisSubmit: false,
      channelCall: rotCall as unknown as ChannelCaller,
    }),
  ).resolves.toBe(true)
  const rotBindCalls = rotCall.mock.calls.filter(([m]) => m === 'channels.sessionBind')
  expect(rotBindCalls).toHaveLength(2)
  const secondAttemptCmd = (rotBindCalls[1]?.[1] as { commandId?: string } | undefined)?.commandId
  expect(secondAttemptCmd).toBeTruthy()
  expect(secondAttemptCmd).not.toBe(firstAttemptCmd)

  // Path B: editing mode or verbosity clears commandId on selection & bindError AND bumps draftEpoch so in-flight bind is fenced.
  resetDraftChannelRuntime()
  draftChannelState.setWorkspace('/work/rot')
  draftChannelState.select({
    extension: 'plugin/feishu',
    instanceId: 'bot-rot',
    targetId,
    targetLabel: 'Rot Chat',
    mode: 'sync',
    verbosity: 'concise',
    expectedVersion: 5,
    commandId: 'cmd-mode-1',
  })
  draftChannelState.attachPendingSession('sess-mode')
  draftChannelState.setBindError({
    message: 'Unconfirmed',
    sessionId: 'sess-mode',
    commandId: 'cmd-mode-1',
    mode: 'submit',
  })
  const epochBeforeMode = draftChannelState.epoch()
  draftChannelState.updateSelection({ mode: 'notify-approve' })
  expect(draftChannelState.epoch()).toBeGreaterThan(epochBeforeMode)
  expect(draftChannelState.getSnapshot().selection?.commandId).toBeUndefined()
  expect(draftChannelState.getSnapshot().bindError?.commandId).toBeUndefined()

  const epochBeforeVerbosity = draftChannelState.epoch()
  draftChannelState.updateSelection({ verbosity: 'verbose' })
  expect(draftChannelState.epoch()).toBeGreaterThan(epochBeforeVerbosity)

  // Path B2: editing mode while bindPendingDraftChannel awaits channels.sessionList aborts stale bind without clobbering edited selection or leaving bindInFlight stuck.
  let resolveEditList!: (value: unknown) => void
  const editRaceCall = vi.fn(async (method: string) => {
    if (method === 'channels.sessionList') {
      return new Promise((resolve) => {
        resolveEditList = resolve
      })
    }
    if (method === 'channels.sessionBind') return { version: 6, bindings: [] }
    throw new Error(`unexpected ${method}`)
  })
  const editRaceBind = bindPendingDraftChannel({
    sessionId: 'sess-mode',
    createdInThisSubmit: false,
    channelCall: editRaceCall as unknown as ChannelCaller,
  })
  await vi.waitFor(() => expect(resolveEditList).toBeTypeOf('function'))
  expect(draftChannelState.getSnapshot().bindInFlight).toBe(true)
  draftChannelState.updateSelection({ mode: 'context-only' })
  // Round 4 Scope C: updateSelection must NOT strip bindInFlight while the bind is still executing.
  expect(draftChannelState.getSnapshot().bindInFlight).toBe(true)
  resolveEditList({
    channels: [
      {
        extension: 'plugin/feishu',
        providerId: 'feishu',
        instances: [
          {
            id: 'bot-rot',
            label: 'Rot Bot',
            version: 5,
            connection: { channel: 'connected', daemon: 'connected' },
            targets: [{ id: targetId, label: 'Rot Chat', confirmed: true, unavailable: false }],
            bindings: [],
          },
        ],
      },
    ],
  })
  await expect(editRaceBind).rejects.toThrow('Draft channel binding cancelled')
  expect(editRaceCall.mock.calls.filter(([m]) => m === 'channels.sessionBind')).toHaveLength(0)
  expect(draftChannelState.getSnapshot().selection?.mode).toBe('context-only')
  expect(draftChannelState.getSnapshot().bindInFlight).toBeUndefined()

  // 2. Finding 2: Cancelling draft while refreshDraftBindVersion (channels.sessionList) is in flight during
  // "Retry bind & send" aborts submitBlocks fail-closed (session.prompt NOT called, draft preserved),
  // and DraftChannelBindBanner disables Retry/Send local/Cancel while submit retry is in flight.
  resetDraftChannelRuntime()
  const binding2 = new SessionBindingOwner()
  const submissions2 = new SubmissionOwner(binding2)
  const prompt2 = vi.fn(async () => ({ reason: 'completed' }))
  const session2 = {
    id: 'sess-cancel-mid-refresh',
    prompt: prompt2,
    pendingCommands: vi.fn(async () => []),
    setModel: vi.fn(async () => ({ effectiveFromSeq: 1 })),
    setYolo: vi.fn(async () => ({ effectiveFromSeq: 1 })),
  } as unknown as Session
  let resolveSessionList!: (value: unknown) => void
  let failInitialBind = true
  const cancelCall = vi.fn(async (method: string) => {
    if (method === 'channels.sessionBind') {
      if (failInitialBind) {
        failInitialBind = false
        throw new Error('Temporary outage')
      }
      return { version: 4, bindings: [] }
    }
    if (method === 'channels.sessionList') {
      return new Promise((resolve) => {
        resolveSessionList = resolve
      })
    }
    throw new Error(`unexpected ${method}`)
  })
  let draftText2 = 'Do not send unbound'
  const ctx2 = {
    submissions: submissions2,
    client: { session: { new: vi.fn(async () => session2) } },
    clientModules: { locale: { getSnapshot: () => 'en' } },
    composerDraftKey: 'draft-key-2',
    composerRuntime: {
      getDraft: () => draftText2,
      setDraft: (next: string) => {
        draftText2 = next
      },
      getAttachmentBlocks: () => [],
      clearImageBlocks: () => {},
      restoreAttachmentBlocks: () => {},
      hasPendingImages: () => false,
    },
    configured: true,
    connected: true,
    get current() {
      return binding2.session
    },
    draftBundles: [],
    draftLoop: undefined,
    draftLoopAvailable: () => true,
    draftSessionRequest: () => ({}),
    draftingNew: true,
    initialModelPending: undefined,
    initialPermissionPending: undefined,
    intentionalClose: false,
    knownSessionModel: undefined,
    live: undefined,
    loopCatalogPending: false,
    modelSelectionSeq: 0,
    notice: { setText: vi.fn(), setKind: vi.fn() },
    open: async () => {
      ctx2.draftingNew = false
      ctx2.sessionYoloEnabled = false
      binding2.attach(binding2.capture(), { session: session2 })
    },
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
    selectedWorkspace: { path: '/work/cancel', available: true },
    sessionBinding: binding2,
    sessionControls: undefined,
    sessionPending: false,
    sessionTitles: new Map(),
    sessionYoloEnabled: undefined as boolean | undefined,
    settingsText: (key: string) => key,
    showError: vi.fn(),
    stopping: false,
    t: (key: string) => key,
    titleRefresh: { start: () => {} },
  }
  registerDraftChannelBridge({ channelCall: cancelCall as unknown as ChannelCaller })
  const controller2 = createSubmissionController(
    ctx2 as unknown as Parameters<typeof createSubmissionController>[0],
  )
  draftChannelState.setWorkspace('/work/cancel')
  draftChannelState.select({
    extension: 'plugin/feishu',
    instanceId: 'bot-cancel',
    targetId,
    targetLabel: 'Cancel Chat',
    mode: 'sync',
    verbosity: 'concise',
    expectedVersion: 3,
  })
  await act(async () => root.render(createElement(DraftChannelBindBanner)))
  await act(async () => controller2.submitComposer())
  await vi.waitFor(() => expect(draftChannelState.getSnapshot().bindError).toBeDefined())
  expect(prompt2).not.toHaveBeenCalled()

  // Click Retry bind & send -> channels.sessionList is now in flight; banner buttons reflect in-flight retry state!
  const retryBtn2 = host.querySelector<HTMLButtonElement>('[data-testid="draft-channel-retry"]')!
  await act(async () => retryBtn2.click())
  await vi.waitFor(() => expect(resolveSessionList).toBeTypeOf('function'))
  expect(host.querySelector<HTMLButtonElement>('[data-testid="draft-channel-retry"]')?.disabled).toBe(true)
  expect(host.querySelector<HTMLButtonElement>('[data-testid="draft-channel-cancel"]')?.disabled).toBe(true)

  // Clear/cancel pending draft channel while refreshDraftBindVersion is awaiting channels.sessionList.
  await act(async () => draftChannelState.clear())
  await act(async () =>
    resolveSessionList({
      channels: [
        {
          extension: 'plugin/feishu',
          providerId: 'feishu',
          instances: [
            {
              id: 'bot-cancel',
              label: 'Cancel Bot',
              version: 3,
              connection: { channel: 'connected', daemon: 'connected' },
              targets: [{ id: targetId, label: 'Cancel Chat', confirmed: true, unavailable: false }],
              bindings: [],
            },
          ],
        },
      ],
    }),
  )
  await vi.waitFor(() => expect(draftText2).toBe('Do not send unbound'))
  expect(prompt2).not.toHaveBeenCalled()
  expect(cancelCall.mock.calls.filter(([m]) => m === 'channels.sessionBind')).toHaveLength(1)
  expect(draftChannelState.getSnapshot().bindError).toBeUndefined()

  // 3. Finding 3: Switching away from Draft 1 while Draft 1's session.new() is pending allows Draft 2 to start its own session.new() cleanly.
  resetDraftChannelRuntime()
  const binding3 = new SessionBindingOwner()
  const resolvers3: Array<(session: Session) => void> = []
  const sessionNew3 = vi.fn(
    () =>
      new Promise<Session>((resolve) => {
        resolvers3.push(resolve)
      }),
  )
  const ctx3 = {
    get current() {
      return binding3.session
    },
    draftingNew: true,
    selectedWorkspace: { path: '/work/draft-switch', available: true },
    sessionPending: false,
    sessionBinding: binding3,
    renderControls: vi.fn(),
    draftLoopAvailable: () => true,
    loopCatalogPending: false,
    draftBundles: [],
    draftSessionRequest: () => ({ preset: 'standard', permission: 'default' }),
    client: { session: { new: sessionNew3 } },
    open: async (id: string, options: { created?: Session }) => {
      ctx3.draftingNew = false
      const { binding: next } = binding3.begin(id)
      binding3.attach(next, { session: options.created! })
      ctx3.sessionPending = false
    },
    t: (key: string) => key,
    settingsText: (key: string) => key,
  }
  const controller3 = createSubmissionController(
    ctx3 as unknown as Parameters<typeof createSubmissionController>[0],
  )

  const draft1Promise = controller3.prepareComposerSession()
  expect(sessionNew3).toHaveBeenCalledTimes(1)
  expect(ctx3.sessionPending).toBe(true)

  // User switches away to Draft 2 before Draft 1's session.new() resolves!
  binding3.begin()
  ctx3.draftingNew = true
  ctx3.sessionPending = false

  const draft2Promise = controller3.prepareComposerSession()
  expect(sessionNew3).toHaveBeenCalledTimes(2)

  // Resolve Draft 2's session.new() first -> succeeds cleanly!
  const sessionDraft2 = { id: 'draft-2-sess' } as Session
  resolvers3[1]!(sessionDraft2)
  await expect(draft2Promise).resolves.toBe(sessionDraft2)

  // Resolve Draft 1's stale session.new() later -> rejects cleanly with selectionChanged without clobbering Draft 2.
  resolvers3[0]!({ id: 'draft-1-stale' } as Session)
  await expect(draft1Promise).rejects.toThrow('app.session.selectionChanged')
  expect(binding3.session).toBe(sessionDraft2)
})

it('preserves bindInFlight across edits, clears same-target draft on confirmed bind/alreadyBound without clearing different drafts, and ignores version-only updates during bindInFlight', async () => {
  const targetId = 'd'.repeat(32)
  const makeListResponse = (version: number, alreadyBound: boolean) => ({
    channels: [
      {
        extension: 'plugin/feishu',
        providerId: 'feishu',
        instances: [
          {
            id: 'bot-r4',
            label: 'R4 Bot',
            version,
            connection: { channel: 'connected', daemon: 'connected' },
            targets: [{ id: targetId, label: 'R4 Chat', confirmed: true, unavailable: false }],
            bindings: alreadyBound
              ? [{ targetId, label: 'R4 Chat', mode: 'sync', verbosity: 'concise', state: 'active' }]
              : [],
          },
        ],
      },
    ],
  })

  // 1a. Editing mode while channels.sessionBind is in flight keeps bindInFlight true until settled,
  // and server-confirmed sessionBind clears the same session/target draft (no zombie bindError or stale pendingSessionId).
  draftChannelState.setWorkspace('/work/r4')
  draftChannelState.select({
    extension: 'plugin/feishu',
    instanceId: 'bot-r4',
    targetId,
    targetLabel: 'R4 Chat',
    mode: 'sync',
    verbosity: 'concise',
    expectedVersion: 4,
    commandId: 'cmd-r4-1',
  })
  draftChannelState.attachPendingSession('sess-r4-confirm')
  draftChannelState.setBindError({
    message: 'Transient failure',
    sessionId: 'sess-r4-confirm',
    commandId: 'cmd-r4-1',
    mode: 'submit',
  })

  let resolveConfirmBind!: () => void
  const confirmCall = vi.fn(async (method: string) => {
    if (method === 'channels.sessionList') return makeListResponse(4, false)
    if (method === 'channels.sessionBind') {
      await new Promise<void>((resolve) => {
        resolveConfirmBind = resolve
      })
      return { version: 5, bindings: [] }
    }
    throw new Error(`unexpected ${method}`)
  })

  const confirmPromise = bindPendingDraftChannel({
    sessionId: 'sess-r4-confirm',
    createdInThisSubmit: false,
    channelCall: confirmCall as unknown as ChannelCaller,
  })
  await vi.waitFor(() => expect(resolveConfirmBind).toBeTypeOf('function'))
  expect(draftChannelState.getSnapshot().bindInFlight).toBe(true)

  const epochBeforeBindEdit = draftChannelState.epoch()
  draftChannelState.updateSelection({ mode: 'context-only' })
  expect(draftChannelState.epoch()).toBeGreaterThan(epochBeforeBindEdit)
  expect(draftChannelState.getSnapshot().bindInFlight).toBe(true)

  resolveConfirmBind()
  await expect(confirmPromise).resolves.toBe(true)
  expect(draftChannelState.getSnapshot().selection).toBeUndefined()
  expect(draftChannelState.getSnapshot().bindError).toBeUndefined()
  expect(draftChannelState.getSnapshot().pendingSessionId).toBeUndefined()
  expect(draftChannelState.getSnapshot().bindInFlight).toBeUndefined()

  // 1b. Round 6 #4: editing mode or cancelling while channels.sessionList is in flight MUST check epoch BEFORE
  // treating refreshed.alreadyBound as a confirmed match — aborting fail-closed and preserving the edited selection.
  resetDraftChannelRuntime()
  draftChannelState.setWorkspace('/work/r4')
  draftChannelState.select({
    extension: 'plugin/feishu',
    instanceId: 'bot-r4',
    targetId,
    targetLabel: 'R4 Chat',
    mode: 'sync',
    verbosity: 'concise',
    expectedVersion: 4,
    commandId: 'cmd-r4-2',
  })
  draftChannelState.attachPendingSession('sess-r4-already')
  draftChannelState.setBindError({
    message: 'Unconfirmed bind',
    sessionId: 'sess-r4-already',
    commandId: 'cmd-r4-2',
    mode: 'submit',
  })

  let resolveAlreadyList!: (value: unknown) => void
  const alreadyCall = vi.fn(async (method: string) => {
    if (method === 'channels.sessionList') {
      return new Promise((resolve) => {
        resolveAlreadyList = resolve
      })
    }
    throw new Error(`unexpected ${method}`)
  })

  const alreadyPromise = bindPendingDraftChannel({
    sessionId: 'sess-r4-already',
    createdInThisSubmit: false,
    channelCall: alreadyCall as unknown as ChannelCaller,
  })
  await vi.waitFor(() => expect(resolveAlreadyList).toBeTypeOf('function'))
  draftChannelState.updateSelection({ mode: 'notify-approve' })
  expect(draftChannelState.getSnapshot().bindInFlight).toBe(true)

  resolveAlreadyList(makeListResponse(5, true))
  await expect(alreadyPromise).rejects.toThrow('Draft channel binding cancelled')
  expect(alreadyCall.mock.calls.filter(([m]) => m === 'channels.sessionBind')).toHaveLength(0)
  expect(draftChannelState.getSnapshot().selection?.mode).toBe('notify-approve')
  expect(draftChannelState.getSnapshot().pendingSessionId).toBe('sess-r4-already')
  expect(draftChannelState.getSnapshot().bindInFlight).toBeUndefined()

  // Also verify mid-refresh cancellation (clear()) rejects fail-closed even when sessionList returns alreadyBound: true.
  let resolveCancelAlreadyList!: (value: unknown) => void
  const cancelAlreadyCall = vi.fn(async (method: string) => {
    if (method === 'channels.sessionList') {
      return new Promise((resolve) => {
        resolveCancelAlreadyList = resolve
      })
    }
    throw new Error(`unexpected ${method}`)
  })
  const cancelAlreadyPromise = bindPendingDraftChannel({
    sessionId: 'sess-r4-already',
    createdInThisSubmit: false,
    channelCall: cancelAlreadyCall as unknown as ChannelCaller,
  })
  await vi.waitFor(() => expect(resolveCancelAlreadyList).toBeTypeOf('function'))
  draftChannelState.clear()
  resolveCancelAlreadyList({
    channels: [
      {
        extension: 'plugin/feishu',
        providerId: 'feishu',
        instances: [
          {
            id: 'bot-r4',
            label: 'R4 Bot',
            version: 5,
            connection: { channel: 'connected', daemon: 'connected' },
            targets: [{ id: targetId, label: 'R4 Chat', confirmed: true, unavailable: false }],
            bindings: [
              { targetId, label: 'R4 Chat', mode: 'notify-approve', verbosity: 'concise', state: 'active' },
            ],
          },
        ],
      },
    ],
  })
  await expect(cancelAlreadyPromise).rejects.toThrow('Draft channel binding cancelled')
  expect(cancelAlreadyCall.mock.calls.filter(([m]) => m === 'channels.sessionBind')).toHaveLength(0)

  // 1c. Safety invariant: settling a confirmed bind for sess-r4-old MUST NOT clear a brand-new draft even with the same target.
  resetDraftChannelRuntime()
  draftChannelState.setWorkspace('/work/r4')
  draftChannelState.select({
    extension: 'plugin/feishu',
    instanceId: 'bot-r4',
    targetId,
    targetLabel: 'R4 Chat',
    mode: 'sync',
    verbosity: 'concise',
    expectedVersion: 4,
  })
  draftChannelState.attachPendingSession('sess-r4-old')
  let resolveOldBind!: () => void
  const oldCall = vi.fn(async (method: string) => {
    if (method === 'channels.sessionBind') {
      await new Promise<void>((resolve) => {
        resolveOldBind = resolve
      })
      return { version: 5, bindings: [] }
    }
    throw new Error(`unexpected ${method}`)
  })
  const oldPromise = bindPendingDraftChannel({
    sessionId: 'sess-r4-old',
    createdInThisSubmit: true,
    channelCall: oldCall as unknown as ChannelCaller,
  })
  await vi.waitFor(() => expect(resolveOldBind).toBeTypeOf('function'))
  // User starts a new draft for another session (same targetId, different pendingSessionId).
  draftChannelState.select({
    extension: 'plugin/feishu',
    instanceId: 'bot-r4',
    targetId,
    targetLabel: 'R4 Chat Fresh',
    mode: 'notify-approve',
    verbosity: 'concise',
    expectedVersion: 5,
  })
  draftChannelState.attachPendingSession('sess-r4-new')
  resolveOldBind()
  await expect(oldPromise).resolves.toBe(true)
  expect(draftChannelState.getSnapshot().selection?.targetLabel).toBe('R4 Chat Fresh')
  expect(draftChannelState.getSnapshot().pendingSessionId).toBe('sess-r4-new')

  // 2. Defense-in-depth: version-only background updateSelection({ expectedVersion }) is ignored while bindInFlight is true,
  // preserving expectedVersion/commandId pairing across failure so subsequent Retry mints a fresh commandId for the new version.
  resetDraftChannelRuntime()
  draftChannelState.setWorkspace('/work/r4')
  draftChannelState.select({
    extension: 'plugin/feishu',
    instanceId: 'bot-r4',
    targetId,
    targetLabel: 'R4 Chat',
    mode: 'sync',
    verbosity: 'concise',
    expectedVersion: 3,
  })
  draftChannelState.attachPendingSession('sess-r4-ver')

  let rejectInitialBind!: (err: Error) => void
  let failOnce = true
  const verCall = vi.fn(async (method: string, _params?: unknown) => {
    if (method === 'channels.sessionBind') {
      if (failOnce) {
        failOnce = false
        return new Promise((_, reject) => {
          rejectInitialBind = reject
        })
      }
      return { version: 10, bindings: [] }
    }
    if (method === 'channels.sessionList') return makeListResponse(9, false)
    throw new Error(`unexpected ${method}`)
  })

  const initialPromise = bindPendingDraftChannel({
    sessionId: 'sess-r4-ver',
    createdInThisSubmit: true,
    channelCall: verCall as unknown as ChannelCaller,
  })
  await vi.waitFor(() => expect(rejectInitialBind).toBeTypeOf('function'))
  const mintedCmd = draftChannelState.getSnapshot().selection?.commandId
  expect(mintedCmd).toBeTruthy()
  expect(draftChannelState.getSnapshot().bindInFlight).toBe(true)
  expect(draftChannelState.getSnapshot().bindError).toBeUndefined()

  // Background expectedVersion sync arrives while initial bind is in flight -> MUST be ignored!
  draftChannelState.updateSelection({ expectedVersion: 9 })
  expect(draftChannelState.getSnapshot().selection?.expectedVersion).toBe(3)
  expect(draftChannelState.getSnapshot().selection?.commandId).toBe(mintedCmd)

  rejectInitialBind(new Error('Transient timeout'))
  await expect(initialPromise).rejects.toThrow('Transient timeout')
  expect(draftChannelState.getSnapshot().selection?.expectedVersion).toBe(3)
  expect(draftChannelState.getSnapshot().bindError?.commandId).toBe(mintedCmd)

  // Retry refreshes version (3 -> 9) and mints a FRESH commandId rather than reusing mintedCmd with version 9.
  await expect(
    bindPendingDraftChannel({
      sessionId: 'sess-r4-ver',
      createdInThisSubmit: false,
      channelCall: verCall as unknown as ChannelCaller,
    }),
  ).resolves.toBe(true)
  const retryBindCalls = verCall.mock.calls.filter(([m]) => m === 'channels.sessionBind')
  expect(retryBindCalls).toHaveLength(2)
  expect(retryBindCalls[1]?.[1]).toMatchObject({ expectedVersion: 9 })
  expect((retryBindCalls[1]?.[1] as { commandId?: string } | undefined)?.commandId).not.toBe(mintedCmd)

  // 3. Round 5 #1: attempt-1 bind without pre-attached pendingSessionId records bindInFlightSessionId
  // and still clears confirmed draft even when mode was edited mid-bind.
  resetDraftChannelRuntime()
  draftChannelState.setWorkspace('/work/r5')
  draftChannelState.select({
    extension: 'plugin/feishu',
    instanceId: 'bot-r5',
    targetId,
    targetLabel: 'R5 Chat',
    mode: 'sync',
    verbosity: 'concise',
    expectedVersion: 2,
  })
  let resolveAttempt1!: () => void
  const attempt1Call = vi.fn(async (method: string) => {
    if (method === 'channels.sessionBind') {
      await new Promise<void>((resolve) => {
        resolveAttempt1 = resolve
      })
      return { version: 3, bindings: [] }
    }
    throw new Error(`unexpected ${method}`)
  })
  const attempt1Promise = bindPendingDraftChannel({
    sessionId: 'sess-r5-attempt1',
    createdInThisSubmit: true,
    channelCall: attempt1Call as unknown as ChannelCaller,
  })
  await vi.waitFor(() => expect(resolveAttempt1).toBeTypeOf('function'))
  expect(draftChannelState.getSnapshot().pendingSessionId).toBeUndefined()
  expect(draftChannelState.getSnapshot().bindInFlight).toBe(true)
  expect(draftChannelState.getSnapshot().bindInFlightSessionId).toBe('sess-r5-attempt1')

  // Editing mode bumps draftEpoch while keeping bindInFlightSessionId intact.
  draftChannelState.updateSelection({ mode: 'context-only' })
  expect(draftChannelState.getSnapshot().bindInFlightSessionId).toBe('sess-r5-attempt1')
  resolveAttempt1()
  await expect(attempt1Promise).resolves.toBe(true)
  expect(draftChannelState.getSnapshot().selection).toBeUndefined()
  expect(draftChannelState.getSnapshot().bindInFlight).toBeUndefined()
  expect(draftChannelState.getSnapshot().bindInFlightSessionId).toBeUndefined()

  // 4. Round 5 #2: per-session live attach lock blocks concurrent bindPendingDraftChannel & retryDraftChannelBindAndSend
  // and disables DraftChannelBindBanner actions for that session only.
  resetDraftChannelRuntime()
  const liveSubmitSpy = vi.fn()
  const liveChannelSpy = vi.fn(async () => ({ version: 4, bindings: [] }))
  registerDraftChannelBridge({
    channelCall: liveChannelSpy as unknown as ChannelCaller,
    submitComposer: liveSubmitSpy,
  })
  draftChannelState.setWorkspace('/work/r5')
  draftChannelState.select({
    extension: 'plugin/feishu',
    instanceId: 'bot-r5',
    targetId,
    targetLabel: 'R5 Chat',
    mode: 'sync',
    verbosity: 'concise',
    expectedVersion: 2,
  })
  draftChannelState.setBindError({
    message: 'Transient failure',
    sessionId: 'sess-r5-live',
    commandId: 'cmd-r5-live',
    mode: 'submit',
  })
  const liveSessionSvc = new SessionService(new Context())
  liveSessionSvc.setSession('sess-r5-live')
  await act(async () => root.render(createElement(DraftChannelBindBanner, { session: liveSessionSvc })))
  expect(host.querySelector<HTMLButtonElement>('[data-testid="draft-channel-retry"]')?.disabled).toBe(false)

  let releaseLive!: () => void
  await act(async () => {
    releaseLive = draftChannelState.beginSessionBind('sess-r5-live')
  })
  expect(draftChannelState.getSnapshot().liveBindSessionId).toBe('sess-r5-live')
  expect(draftChannelState.isSessionBindInFlight('sess-r5-live')).toBe(true)
  expect(draftChannelState.isSessionBindInFlight('sess-r5-other')).toBe(false)
  expect(host.querySelector<HTMLButtonElement>('[data-testid="draft-channel-retry"]')?.disabled).toBe(true)
  expect(host.querySelector<HTMLButtonElement>('[data-testid="draft-channel-send-local"]')?.disabled).toBe(
    true,
  )
  expect(host.querySelector<HTMLButtonElement>('[data-testid="draft-channel-cancel"]')?.disabled).toBe(true)

  retryDraftChannelBindAndSend()
  expect(liveSubmitSpy).not.toHaveBeenCalled()
  await expect(
    bindPendingDraftChannel({
      sessionId: 'sess-r5-live',
      createdInThisSubmit: false,
      channelCall: liveChannelSpy as unknown as ChannelCaller,
    }),
  ).rejects.toThrow()
  expect(liveChannelSpy).not.toHaveBeenCalled()
  // Live attach lock for sess-r5-live does NOT block an unrelated session.
  await expect(
    bindPendingDraftChannel({
      sessionId: 'sess-r5-other',
      createdInThisSubmit: true,
      channelCall: liveChannelSpy as unknown as ChannelCaller,
    }),
  ).resolves.toBe(true)
  expect(liveChannelSpy).toHaveBeenCalledTimes(1)
  // Clearing draft state while live attach is still held preserves liveBindSessionId until released.
  expect(draftChannelState.getSnapshot().liveBindSessionId).toBe('sess-r5-live')
  await act(async () => {
    releaseLive()
    releaseLive()
  })
  expect(draftChannelState.getSnapshot().liveBindSessionId).toBeUndefined()
  expect(draftChannelState.isSessionBindInFlight('sess-r5-live')).toBe(false)

  // 5. Round 5 #4: refreshDraftBindVersion verifies mode and verbosity before returning alreadyBound: true.
  resetDraftChannelRuntime()
  const makeModeList = (version: number, mode: string, verbosity: string) => ({
    channels: [
      {
        extension: 'plugin/feishu',
        providerId: 'feishu',
        instances: [
          {
            id: 'bot-r5',
            label: 'R5 Bot',
            version,
            connection: { channel: 'connected', daemon: 'connected' },
            targets: [{ id: targetId, label: 'R5 Chat', confirmed: true, unavailable: false }],
            bindings: [{ targetId, label: 'R5 Chat', mode, verbosity, state: 'active' }],
          },
        ],
      },
    ],
  })

  // 5a: User switched from sync/verbose to context-only before Retry -> must NOT short-circuit alreadyBound.
  draftChannelState.setWorkspace('/work/r5')
  draftChannelState.select({
    extension: 'plugin/feishu',
    instanceId: 'bot-r5',
    targetId,
    targetLabel: 'R5 Chat',
    mode: 'sync',
    verbosity: 'verbose',
    expectedVersion: 4,
    commandId: 'cmd-r5-mode',
  })
  draftChannelState.attachPendingSession('sess-r5-mode')
  draftChannelState.setBindError({
    message: 'Unconfirmed timeout',
    sessionId: 'sess-r5-mode',
    commandId: 'cmd-r5-mode',
    mode: 'submit',
  })
  draftChannelState.updateSelection({ mode: 'context-only' })
  const modeMismatchCall = vi.fn(async (method: string, _params?: unknown) => {
    if (method === 'channels.sessionList') return makeModeList(5, 'sync', 'verbose')
    if (method === 'channels.sessionBind') return { version: 6, bindings: [] }
    throw new Error(`unexpected ${method}`)
  })
  await expect(
    bindPendingDraftChannel({
      sessionId: 'sess-r5-mode',
      createdInThisSubmit: false,
      channelCall: modeMismatchCall as unknown as ChannelCaller,
    }),
  ).resolves.toBe(true)
  const modeBindCalls = modeMismatchCall.mock.calls.filter(([m]) => m === 'channels.sessionBind')
  expect(modeBindCalls).toHaveLength(1)
  expect(modeBindCalls[0]?.[1]).toMatchObject({
    sessionId: 'sess-r5-mode',
    mode: 'context-only',
    expectedVersion: 5,
  })
  expect((modeBindCalls[0]?.[1] as { commandId?: string } | undefined)?.commandId).not.toBe('cmd-r5-mode')

  // 5b: User switched sync/concise -> sync/verbose before Retry -> verbosity mismatch also dispatches sessionBind.
  resetDraftChannelRuntime()
  draftChannelState.setWorkspace('/work/r5')
  draftChannelState.select({
    extension: 'plugin/feishu',
    instanceId: 'bot-r5',
    targetId,
    targetLabel: 'R5 Chat',
    mode: 'sync',
    verbosity: 'concise',
    expectedVersion: 4,
    commandId: 'cmd-r5-verb',
  })
  draftChannelState.attachPendingSession('sess-r5-verb')
  draftChannelState.setBindError({
    message: 'Unconfirmed timeout',
    sessionId: 'sess-r5-verb',
    commandId: 'cmd-r5-verb',
    mode: 'submit',
  })
  draftChannelState.updateSelection({ verbosity: 'verbose' })
  const verbMismatchCall = vi.fn(async (method: string, _params?: unknown) => {
    if (method === 'channels.sessionList') return makeModeList(5, 'sync', 'concise')
    if (method === 'channels.sessionBind') return { version: 6, bindings: [] }
    throw new Error(`unexpected ${method}`)
  })
  await expect(
    bindPendingDraftChannel({
      sessionId: 'sess-r5-verb',
      createdInThisSubmit: false,
      channelCall: verbMismatchCall as unknown as ChannelCaller,
    }),
  ).resolves.toBe(true)
  const verbBindCalls = verbMismatchCall.mock.calls.filter(([m]) => m === 'channels.sessionBind')
  expect(verbBindCalls).toHaveLength(1)
  expect(verbBindCalls[0]?.[1]).toMatchObject({
    sessionId: 'sess-r5-verb',
    mode: 'sync',
    verbosity: 'verbose',
    expectedVersion: 5,
  })

  // 5c: Non-sync mode (context-only) ignores verbosity difference and short-circuits as alreadyBound.
  resetDraftChannelRuntime()
  draftChannelState.setWorkspace('/work/r5')
  draftChannelState.select({
    extension: 'plugin/feishu',
    instanceId: 'bot-r5',
    targetId,
    targetLabel: 'R5 Chat',
    mode: 'context-only',
    verbosity: 'verbose',
    expectedVersion: 4,
    commandId: 'cmd-r5-ctx',
  })
  draftChannelState.attachPendingSession('sess-r5-ctx')
  draftChannelState.setBindError({
    message: 'Unconfirmed timeout',
    sessionId: 'sess-r5-ctx',
    commandId: 'cmd-r5-ctx',
    mode: 'submit',
  })
  const ctxMatchCall = vi.fn(async (method: string) => {
    if (method === 'channels.sessionList') return makeModeList(5, 'context-only', 'concise')
    throw new Error(`unexpected ${method}`)
  })
  await expect(
    bindPendingDraftChannel({
      sessionId: 'sess-r5-ctx',
      createdInThisSubmit: false,
      channelCall: ctxMatchCall as unknown as ChannelCaller,
    }),
  ).resolves.toBe(true)
  expect(ctxMatchCall.mock.calls.filter(([m]) => m === 'channels.sessionBind')).toHaveLength(0)

  // 6. Round 5 #6: synchronous throw from channelCall clears bindInFlight & bindInFlightSessionId
  // even when an older stale inflightBind from a prior epoch is still unsettled.
  resetDraftChannelRuntime()
  draftChannelState.setWorkspace('/work/r5')
  draftChannelState.select({
    extension: 'plugin/feishu',
    instanceId: 'bot-r5',
    targetId,
    targetLabel: 'Stale Chat',
    mode: 'sync',
    verbosity: 'concise',
    expectedVersion: 1,
  })
  let resolveStaleEpoch!: () => void
  const staleEpochCall = vi.fn(async () => {
    await new Promise<void>((resolve) => {
      resolveStaleEpoch = resolve
    })
    return { version: 2, bindings: [] }
  })
  const staleEpochPromise = bindPendingDraftChannel({
    sessionId: 'sess-r5-stale-epoch',
    createdInThisSubmit: true,
    channelCall: staleEpochCall as unknown as ChannelCaller,
  })
  await vi.waitFor(() => expect(resolveStaleEpoch).toBeTypeOf('function'))
  expect(draftChannelState.getSnapshot().bindInFlight).toBe(true)

  // Start a new draft epoch while staleEpochPromise is still unsettled, then throw synchronously in channelCall.
  draftChannelState.select({
    extension: 'plugin/feishu',
    instanceId: 'bot-r5',
    targetId: 'e'.repeat(32),
    targetLabel: 'Sync Throw Chat',
    mode: 'sync',
    verbosity: 'concise',
    expectedVersion: 2,
  })
  const syncThrowCall = (() => {
    throw new Error('synchronous transport failure')
  }) as unknown as ChannelCaller
  await expect(
    bindPendingDraftChannel({
      sessionId: 'sess-r5-sync-throw',
      createdInThisSubmit: true,
      channelCall: syncThrowCall,
    }),
  ).rejects.toThrow('synchronous transport failure')
  expect(draftChannelState.getSnapshot().bindInFlight).toBeUndefined()
  expect(draftChannelState.getSnapshot().bindInFlightSessionId).toBeUndefined()
  expect(draftChannelState.getSnapshot().bindError?.sessionId).toBe('sess-r5-sync-throw')

  // Settling the older stale epoch later must not disturb a newer in-flight bind.
  let resolveNewerEpoch!: () => void
  const newerEpochCall = vi.fn(async () => {
    await new Promise<void>((resolve) => {
      resolveNewerEpoch = resolve
    })
    return { version: 3, bindings: [] }
  })
  draftChannelState.select({
    extension: 'plugin/feishu',
    instanceId: 'bot-r5',
    targetId: 'f'.repeat(32),
    targetLabel: 'Newer Chat',
    mode: 'sync',
    verbosity: 'concise',
    expectedVersion: 3,
  })
  const newerPromise = bindPendingDraftChannel({
    sessionId: 'sess-r5-newer',
    createdInThisSubmit: true,
    channelCall: newerEpochCall as unknown as ChannelCaller,
  })
  await vi.waitFor(() => expect(resolveNewerEpoch).toBeTypeOf('function'))
  resolveStaleEpoch()
  await expect(staleEpochPromise).resolves.toBe(true)
  expect(draftChannelState.getSnapshot().bindInFlight).toBe(true)
  expect(draftChannelState.getSnapshot().bindInFlightSessionId).toBe('sess-r5-newer')
  resolveNewerEpoch()
  await expect(newerPromise).resolves.toBe(true)
  expect(draftChannelState.getSnapshot().bindInFlight).toBeUndefined()
  expect(draftChannelState.getSnapshot().bindInFlightSessionId).toBeUndefined()
})

it('preserves active draft binds across clear/workspace/select and concurrent sessions, eliminates submit-retry microtask window fail-closed, and scopes banner create-now retrying state by sessionId', async () => {
  document.documentElement.lang = 'en'
  const targetId = 'a'.repeat(32)

  // 1. Round 6 #1: active draft binds survive clear(), setWorkspace(), resetForWorkspace(), select(), and concurrent S2 bind.
  resetDraftChannelRuntime()
  draftChannelState.setWorkspace('/work/r6-a')
  draftChannelState.select({
    extension: 'plugin/feishu',
    instanceId: 'bot-r6',
    targetId,
    targetLabel: 'R6 Chat S1',
    mode: 'sync',
    verbosity: 'concise',
    expectedVersion: 1,
  })
  draftChannelState.attachPendingSession('sess-r6-1')

  let resolveS1!: () => void
  let resolveS2!: () => void
  const multiCall = vi.fn(async (method: string, params: { sessionId?: string }) => {
    if (method === 'channels.sessionBind') {
      await new Promise<void>((resolve) => {
        if (params.sessionId === 'sess-r6-1') resolveS1 = resolve
        else resolveS2 = resolve
      })
      return { version: 2, bindings: [] }
    }
    throw new Error(`unexpected ${method}`)
  })

  const bindS1 = bindPendingDraftChannel({
    sessionId: 'sess-r6-1',
    createdInThisSubmit: false,
    channelCall: multiCall as unknown as ChannelCaller,
  })
  await vi.waitFor(() => expect(resolveS1).toBeTypeOf('function'))
  expect(draftChannelState.isDraftBindInFlight('sess-r6-1')).toBe(true)
  expect(draftChannelState.getSnapshot().activeDraftBindSessionIds).toContain('sess-r6-1')

  draftChannelState.clear()
  expect(draftChannelState.isDraftBindInFlight('sess-r6-1')).toBe(true)
  expect(draftChannelState.getSnapshot().activeDraftBindSessionIds).toContain('sess-r6-1')

  draftChannelState.setWorkspace('/work/r6-b')
  expect(draftChannelState.isDraftBindInFlight('sess-r6-1')).toBe(true)
  expect(draftChannelState.getSnapshot().activeDraftBindSessionIds).toContain('sess-r6-1')

  draftChannelState.resetForWorkspace('/work/r6-c')
  expect(draftChannelState.isDraftBindInFlight('sess-r6-1')).toBe(true)
  expect(draftChannelState.getSnapshot().activeDraftBindSessionIds).toContain('sess-r6-1')

  // Start a second concurrent draft bind on sess-r6-2 while sess-r6-1 is still in flight.
  draftChannelState.select({
    extension: 'plugin/feishu',
    instanceId: 'bot-r6',
    targetId: 'b'.repeat(32),
    targetLabel: 'R6 Chat S2',
    mode: 'notify-approve',
    verbosity: 'concise',
    expectedVersion: 2,
  })
  expect(draftChannelState.isDraftBindInFlight('sess-r6-1')).toBe(true)
  const bindS2 = bindPendingDraftChannel({
    sessionId: 'sess-r6-2',
    createdInThisSubmit: true,
    channelCall: multiCall as unknown as ChannelCaller,
  })
  await vi.waitFor(() => expect(resolveS2).toBeTypeOf('function'))
  expect(draftChannelState.isDraftBindInFlight('sess-r6-1')).toBe(true)
  expect(draftChannelState.isDraftBindInFlight('sess-r6-2')).toBe(true)
  expect(draftChannelState.getSnapshot().activeDraftBindSessionIds).toEqual(
    expect.arrayContaining(['sess-r6-1', 'sess-r6-2']),
  )

  // Settle S2 first -> S2 unlocks while S1 stays locked!
  resolveS2()
  await expect(bindS2).resolves.toBe(true)
  expect(draftChannelState.isDraftBindInFlight('sess-r6-2')).toBe(false)
  expect(draftChannelState.isDraftBindInFlight('sess-r6-1')).toBe(true)
  expect(draftChannelState.getSnapshot().activeDraftBindSessionIds).toEqual(['sess-r6-1'])

  // User starts a newer draft on S3 (even with same targetId) before S1 settles -> S1 completion must NOT clear S3.
  draftChannelState.select({
    extension: 'plugin/feishu',
    instanceId: 'bot-r6',
    targetId,
    targetLabel: 'R6 Chat S3',
    mode: 'sync',
    verbosity: 'concise',
    expectedVersion: 3,
  })
  draftChannelState.attachPendingSession('sess-r6-3')
  resolveS1()
  await expect(bindS1).resolves.toBe(true)
  expect(draftChannelState.isDraftBindInFlight('sess-r6-1')).toBe(false)
  expect(draftChannelState.getSnapshot().activeDraftBindSessionIds).toBeUndefined()
  expect(draftChannelState.getSnapshot().selection?.targetLabel).toBe('R6 Chat S3')
  expect(draftChannelState.getSnapshot().pendingSessionId).toBe('sess-r6-3')

  // 2. Round 6 #3: same-tick submit-mode Retry + Cancel / programmatic clear() fails closed with zero microtask gap.
  resetDraftChannelRuntime()
  const binding3 = new SessionBindingOwner()
  const submissions3 = new SubmissionOwner(binding3)
  const prompt3 = vi.fn(async () => ({ reason: 'completed' }))
  const session3 = {
    id: 'sess-r6-retry',
    prompt: prompt3,
    pendingCommands: vi.fn(async () => []),
    setModel: vi.fn(async () => ({ effectiveFromSeq: 1 })),
    setYolo: vi.fn(async () => ({ effectiveFromSeq: 1 })),
  } as unknown as Session
  const sessionNew3 = vi.fn(async () => session3)
  let failOnce3 = true
  let resolveRetryList3!: (value: unknown) => void
  const retryCall3 = vi.fn(async (method: string) => {
    if (method === 'channels.sessionBind') {
      if (failOnce3) {
        failOnce3 = false
        throw new Error('Transient error')
      }
      return { version: 4, bindings: [] }
    }
    if (method === 'channels.sessionList') {
      return new Promise((resolve) => {
        resolveRetryList3 = resolve
      })
    }
    throw new Error(`unexpected ${method}`)
  })
  let draft3 = 'Must stay fail-closed'
  const ctx3 = {
    submissions: submissions3,
    client: { session: { new: sessionNew3 } },
    clientModules: { locale: { getSnapshot: () => 'en' } },
    composerDraftKey: 'draft-r6-key',
    composerRuntime: {
      getDraft: () => draft3,
      setDraft: (next: string) => {
        draft3 = next
      },
      getAttachmentBlocks: () => [],
      clearImageBlocks: () => {},
      restoreAttachmentBlocks: () => {},
      hasPendingImages: () => false,
    },
    configured: true,
    connected: true,
    get current() {
      return binding3.session
    },
    draftBundles: [],
    draftLoop: undefined,
    draftLoopAvailable: () => true,
    draftSessionRequest: () => ({}),
    draftingNew: true,
    initialModelPending: undefined,
    initialPermissionPending: undefined,
    intentionalClose: false,
    knownSessionModel: undefined,
    live: undefined,
    loopCatalogPending: false,
    modelSelectionSeq: 0,
    notice: { setText: vi.fn(), setKind: vi.fn() },
    open: async () => {
      ctx3.draftingNew = false
      ctx3.sessionYoloEnabled = false
      binding3.attach(binding3.capture(), { session: session3 })
    },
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
    selectedWorkspace: { path: '/work/r6-retry', available: true },
    sessionBinding: binding3,
    sessionControls: undefined,
    sessionPending: false,
    sessionTitles: new Map(),
    sessionYoloEnabled: undefined as boolean | undefined,
    settingsText: (key: string) => key,
    showError: vi.fn(),
    stopping: false,
    t: (key: string) => key,
    titleRefresh: { start: () => {} },
  }
  registerDraftChannelBridge({ channelCall: retryCall3 as unknown as ChannelCaller })
  const controller3 = createSubmissionController(
    ctx3 as unknown as Parameters<typeof createSubmissionController>[0],
  )
  const retrySessionSvc = new SessionService(new Context())
  draftChannelState.setWorkspace('/work/r6-retry')
  draftChannelState.select({
    extension: 'plugin/feishu',
    instanceId: 'bot-r6',
    targetId,
    targetLabel: 'R6 Retry Chat',
    mode: 'sync',
    verbosity: 'concise',
    expectedVersion: 3,
  })
  await act(async () => root.render(createElement(DraftChannelBindBanner, { session: retrySessionSvc })))

  // 2a: First-time New Draft Send + same-tick draftChannelState.clear() aborts fail-closed without session.new or session.prompt.
  await act(async () => {
    controller3.submitComposer()
    draftChannelState.clear()
  })
  await vi.waitFor(() => expect(draft3).toBe('Must stay fail-closed'))
  expect(sessionNew3).not.toHaveBeenCalled()
  expect(prompt3).not.toHaveBeenCalled()

  // Trigger real first submit failure so session exists and submit-mode bindError is shown.
  draftChannelState.select({
    extension: 'plugin/feishu',
    instanceId: 'bot-r6',
    targetId,
    targetLabel: 'R6 Retry Chat',
    mode: 'sync',
    verbosity: 'concise',
    expectedVersion: 3,
  })
  await act(async () => controller3.submitComposer())
  await vi.waitFor(() => expect(draftChannelState.getSnapshot().bindError).toBeDefined())
  await act(async () => retrySessionSvc.setSession('sess-r6-retry'))
  expect(prompt3).not.toHaveBeenCalled()

  // 2b: Same-tick Retry click + Cancel click: lock is acquired synchronously so Cancel click is blocked.
  const retryBtn = host.querySelector<HTMLButtonElement>('[data-testid="draft-channel-retry"]')!
  const cancelBtn = host.querySelector<HTMLButtonElement>('[data-testid="draft-channel-cancel"]')!
  let syncInFlightAfterRetry = false
  await act(async () => {
    retryBtn.click()
    syncInFlightAfterRetry = draftChannelState.isDraftBindInFlight('sess-r6-retry')
    cancelBtn.click()
  })
  expect(syncInFlightAfterRetry).toBe(true)
  expect(draftChannelState.getSnapshot().selection).toBeDefined()
  expect(draftChannelState.getSnapshot().bindError).toBeDefined()

  // Now programmatically clear() while channels.sessionList is still pending, then resolve with alreadyBound: true ->
  // must STILL abort fail-closed (no prompt, no 2nd bind, draft restored)!
  await act(async () => draftChannelState.clear())
  await act(async () =>
    resolveRetryList3({
      channels: [
        {
          extension: 'plugin/feishu',
          providerId: 'feishu',
          instances: [
            {
              id: 'bot-r6',
              label: 'R6 Bot',
              version: 3,
              connection: { channel: 'connected', daemon: 'connected' },
              targets: [{ id: targetId, label: 'R6 Retry Chat', confirmed: true, unavailable: false }],
              bindings: [
                { targetId, label: 'R6 Retry Chat', mode: 'sync', verbosity: 'concise', state: 'active' },
              ],
            },
          ],
        },
      ],
    }),
  )
  await vi.waitFor(() => expect(draft3).toBe('Must stay fail-closed'))
  expect(prompt3).not.toHaveBeenCalled()
  expect(retryCall3.mock.calls.filter(([m]) => m === 'channels.sessionBind')).toHaveLength(1)

  // 3. Round 6 #5: DraftChannelBindBanner local create-now retrying state/ref is scoped by sessionId.
  resetDraftChannelRuntime()
  const bannerSvc = new SessionService(new Context())
  bannerSvc.setSession('sess-banner-1')
  const listResolvers = new Map<string, (value: unknown) => void>()
  const bannerCall = vi.fn(async (method: string, params: { sessionId?: string }) => {
    if (method === 'channels.sessionList') {
      return new Promise((resolve) => {
        listResolvers.set(params.sessionId ?? '', resolve)
      })
    }
    if (method === 'channels.sessionBind') return { version: 2, bindings: [] }
    throw new Error(`unexpected ${method}`)
  })
  registerDraftChannelBridge({ channelCall: bannerCall as unknown as ChannelCaller })
  draftChannelState.setWorkspace('/work/r6-banner')
  draftChannelState.select({
    extension: 'plugin/feishu',
    instanceId: 'bot-r6',
    targetId,
    targetLabel: 'Banner Chat 1',
    mode: 'sync',
    verbosity: 'concise',
    expectedVersion: 1,
  })
  draftChannelState.setBindError({
    message: 'Create-now failed S1',
    sessionId: 'sess-banner-1',
    commandId: 'cmd-b1',
    mode: 'create-now',
  })
  await act(async () => root.render(createElement(DraftChannelBindBanner, { session: bannerSvc })))

  // Click create-now Retry on S1 -> S1 banner is disabled.
  const b1Retry = host.querySelector<HTMLButtonElement>('[data-testid="draft-channel-retry"]')!
  await act(async () => b1Retry.click())
  await vi.waitFor(() => expect(listResolvers.has('sess-banner-1')).toBe(true))
  expect(host.querySelector<HTMLButtonElement>('[data-testid="draft-channel-retry"]')?.disabled).toBe(true)

  // Switch to S2 with its own create-now bindError while S1 is STILL in flight -> S2 banner MUST stay enabled!
  await act(async () => {
    bannerSvc.setSession('sess-banner-2')
    draftChannelState.select({
      extension: 'plugin/feishu',
      instanceId: 'bot-r6',
      targetId: 'b'.repeat(32),
      targetLabel: 'Banner Chat 2',
      mode: 'sync',
      verbosity: 'concise',
      expectedVersion: 1,
    })
    draftChannelState.setBindError({
      message: 'Create-now failed S2',
      sessionId: 'sess-banner-2',
      commandId: 'cmd-b2',
      mode: 'create-now',
    })
  })
  const b2Retry = host.querySelector<HTMLButtonElement>('[data-testid="draft-channel-retry"]')!
  expect(b2Retry.disabled).toBe(false)
  await act(async () => b2Retry.click())
  await vi.waitFor(() => expect(listResolvers.has('sess-banner-2')).toBe(true))
  expect(host.querySelector<HTMLButtonElement>('[data-testid="draft-channel-retry"]')?.disabled).toBe(true)

  // Settle S1 and S2 cleanly.
  const emptyList = {
    channels: [
      {
        extension: 'plugin/feishu',
        providerId: 'feishu',
        instances: [
          {
            id: 'bot-r6',
            label: 'R6 Bot',
            version: 1,
            connection: { channel: 'connected', daemon: 'connected' },
            targets: [
              { id: targetId, label: 'Banner Chat 1', confirmed: true, unavailable: false },
              { id: 'b'.repeat(32), label: 'Banner Chat 2', confirmed: true, unavailable: false },
            ],
            bindings: [],
          },
        ],
      },
    ],
  }
  await act(async () => {
    listResolvers.get('sess-banner-1')?.(emptyList)
    listResolvers.get('sess-banner-2')?.(emptyList)
  })
  await vi.waitFor(() => expect(draftChannelState.isDraftBindInFlight()).toBe(false))
})
