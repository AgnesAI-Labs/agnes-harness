/** @vitest-environment happy-dom */

import { attachmentLink, userImagePolicy } from '@agnes/protocol'
import type { Session } from '@agnes/sdk/browser'
import { Composer, type ComposerDependencies, type ComposerHandle, type ComposerView } from '@agnes/web-units'
import { act, createElement, createRef } from 'react'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SessionBindingOwner } from '../src/app/session-owner.js'
import { createSubmissionController } from '../src/app/submission-controller.js'
import { ComposerDrafts } from '../src/composer-drafts.js'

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
  storage.set(drafts.key, 'updated outside the composer')
  drafts.clear()
  expect(new ComposerDrafts(persistent, 'http://synthetic').select('profile', undefined, '')).toBe('')
  drafts.select('profile', undefined, 'separate unsent draft', { carry: true })
  drafts.select('profile', 'bound-session', 'separate unsent draft')
  expect(new ComposerDrafts(persistent, 'http://synthetic').select('profile', undefined, '')).toBe(
    'separate unsent draft',
  )
})

it('restores saved file and skill references with their draft', () => {
  const storage = new Map<string, string>()
  const persistent = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  }
  const openDraft = () => {
    const drafts = new ComposerDrafts(persistent, 'http://synthetic')
    drafts.select('profile', 'session', '')
    return drafts
  }
  const drafts = openDraft()
  const brief = { path: '/synthetic/brief.md', name: 'brief.md', directory: false }
  const references = {
    files: [brief, { ...brief, path: '/synthetic/b/brief.md', label: 'b/brief.md' }],
    skills: [
      {
        name: 'review-brief',
        description: 'Review a product brief.',
        priority: 3,
        source: { scope: 'workspace', rootKey: 'local' },
      },
    ],
  }
  const text = '@brief.md @b/brief.md $review-brief'
  drafts.setReferences(references, text)
  expect(openDraft().readReferences()).toEqual(references)

  storage.set(`${drafts.key}:references`, JSON.stringify({ files: [{ ...brief, label: 42 }] }))
  drafts.setReferences(structuredClone(references), `${text} edited`)
  expect(openDraft().readReferences()).toEqual({ files: [brief], skills: [] })
  expect(drafts.readReferences()).toEqual(references)

  const empty = { files: [], skills: [] }
  drafts.setReferences(empty)
  expect(openDraft().readReferences()).toEqual(empty)
  openDraft().setReferences(references)
  drafts.setReferences({ files: [], skills: [] })
  expect(openDraft().readReferences()).toEqual(references)

  const editing = openDraft()
  editing.setReferences({ files: [], skills: [{ name: 'private' }] }, ` /btw ${text}`)
  expect(openDraft().readReferences()).toEqual(references)
  editing.setReferences(references, text)
  expect(openDraft().readWithReferences()).toEqual({ text: '', references: empty })
  for (const [stored, restored] of [
    ['', ''],
    ['  ', '  '],
    [`/btw ${text}`, ''],
  ] as const) {
    storage.set(drafts.key, stored)
    expect(openDraft().readWithReferences()).toEqual({ text: restored, references: empty })
  }
  storage.set(drafts.key, text)
  expect(openDraft().readWithReferences()).toEqual({ text, references })
  editing.save({ text, references })
  // The queue-return handler writes the main draft directly to local storage.
  storage.set(drafts.key, `${text}\nreturned queue item`)
  editing.save({ text: '/btw private question', references: empty })
  expect(editing.readWithReferences()).toEqual({ text: `${text}\nreturned queue item`, references })
  const denied = new ComposerDrafts(
    {
      ...persistent,
      getItem(key) {
        if (key === drafts.key) throw new Error('read denied')
        return persistent.getItem(key)
      },
    },
    'http://synthetic',
  )
  denied.select('profile', 'session', '')
  expect(denied.readReferences()).toEqual(references)
  expect(denied.readWithReferences()).toEqual({ text: '', references: empty })
})

it('keeps failed reference edits in memory and retries them when storage recovers', () => {
  const storage = new Map<string, string>()
  let blocked = false
  const persistent = {
    getItem(key: string) {
      if (blocked) throw new Error('read denied')
      return storage.get(key) ?? null
    },
    setItem(key: string, value: string) {
      if (blocked) throw new Error('write denied')
      storage.set(key, value)
    },
  }
  const drafts = new ComposerDrafts(persistent, 'http://synthetic')
  const saved = { files: [], skills: [{ name: 'review', source: { scope: 'workspace', rootKey: 'a' } }] }
  const edited = { files: [], skills: [{ name: 'review', source: { scope: 'workspace', rootKey: 'b' } }] }
  drafts.setReferences(saved)
  blocked = true
  drafts.setReferences(edited)
  expect(drafts.readReferences()).toEqual(edited)
  drafts.setReferences(saved)
  expect(drafts.readReferences()).toEqual(saved)
  drafts.setReferences(edited)
  blocked = false
  expect(new ComposerDrafts(persistent, 'http://synthetic').readReferences()).toEqual(saved)
  drafts.setReferences(edited)
  expect(new ComposerDrafts(persistent, 'http://synthetic').readReferences()).toEqual(edited)
})

it('switches drafts with their references, carries them on request and drops a lone @', () => {
  const storage = new Map<string, string>()
  const persistent = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  }
  const drafts = new ComposerDrafts(persistent, 'http://synthetic')
  const brief = {
    files: [
      { path: '/synthetic/b/brief.md', name: 'brief.md', directory: false, label: 'b/brief.md' },
      { path: '/synthetic/brief.md', name: 'brief.md', directory: false },
    ],
    skills: [{ name: 'review-brief' }],
  }
  const current = { text: '@b/brief.md @brief.md $review-brief', references: brief }
  const empty = { text: '', references: { files: [], skills: [] } }
  const target = new ComposerDrafts(persistent, 'http://synthetic')
  target.select('profile', 'two', '')
  target.setReferences(brief)
  drafts.select('profile', 'one', '')
  expect.soft(drafts.selectWithReferences('profile', 'two', current)).toEqual(empty)
  const source = {
    text: '@brief.md',
    references: {
      files: [{ path: '/synthetic/a/brief.md', name: 'brief.md', directory: false }],
      skills: [],
    },
  }
  expect.soft(target.selectWithReferences('profile', 'one', source, { preserve: true })).toEqual(source)
  expect(target.readReferences()).toEqual(brief)
  const restored = drafts.selectWithReferences('profile', 'one', { text: '', references: brief })
  expect(restored).toEqual(current)
  expect(drafts.selectWithReferences('profile', 'three', restored, { carry: true, preserve: true })).toEqual(
    current,
  )
  const reloaded = new ComposerDrafts(persistent, 'http://synthetic')
  expect(reloaded.select('profile', 'three', '')).toBe(current.text)
  expect(reloaded.readReferences()).toEqual(brief)

  const aside = { text: '/btw question', references: source.references }
  expect(drafts.selectWithReferences('profile', 'one', aside, { preserve: true })).toEqual(current)
  expect(drafts.selectWithReferences('profile', 'four', aside, { carry: true })).toEqual(empty)
  expect(reloaded.read()).toBe(current.text)
  expect(reloaded.readReferences()).toEqual(brief)
  expect(
    drafts.selectWithReferences('profile', 'five', { text: '@', references: brief }, { carry: true }),
  ).toEqual(empty)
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
  const draftUploads = { current: null }
  const render = () =>
    root.render(
      createElement(Composer, {
        key: String(opened),
        ref: handle,
        draftUploads,
        dependencies,
        initialDraft: drafts.read(),
        initialView: {
          ...draftView,
          hasSession: true,
          workspace: { ...draftView.workspace, visible: !opened },
        },
        // 与 app.ts 的 selectComposerDraft 一致，新会话建立时把草稿迁移过去。
        prepareUploadSession: async () => {
          const id = 'opened-session'
          if (!opened) {
            opened = true
            drafts.select('profile', id, handle.current?.getDraft() ?? '', { carry: true })
            // 冷启动时刷新插件列表可能在会话创建完成前替换输入框。
            flushSync(render)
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
    )
  await act(render)

  const input = host.querySelector('textarea')
  if (!input) throw new Error('missing composer input')
  const text = '技能提示词：检查发布'
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(input, text)
  await act(async () => input.dispatchEvent(new Event('input', { bubbles: true })))
  expect(handle.current?.getDraft()).toBe(text)

  const saved = { type: 'image', data: PNG_DATA, mimeType: 'image/png' } as const
  await act(async () => handle.current?.restoreImageBlocks([saved]))
  await act(async () => {
    input.dispatchEvent(imagePasteEvent([pngFile()]))
    await vi.waitFor(() => expect(handle.current?.getAttachmentBlocks()).toHaveLength(2))
  })

  expect(opened).toBe(true)
  // 上传预建会话后文字仍在输入框里，附件也出现在同一条草稿上。
  expect(handle.current?.getDraft()).toBe(text)
  expect(host.querySelector('textarea')?.value).toBe(text)
  expect(handle.current?.getAttachmentBlocks()).toContainEqual(saved)
  expect(host.querySelector('[data-testid="attachment-ready"]')).not.toBeNull()
  // 刷新页面会新建实例，只能从新会话 key 的存储里读回文字。
  expect(new ComposerDrafts(persistent, 'http://synthetic').select('profile', 'opened-session', '')).toBe(
    text,
  )
})

it('shares attachment and composer session creation and carries the draft', async () => {
  const binding = new SessionBindingOwner()
  const created = { id: 'created' } as Session
  const opened: { carryDraft?: boolean; preserveSending?: boolean }[] = []
  const context = {
    get current() {
      return binding.session
    },
    draftingNew: true,
    selectedWorkspace: { path: '/synthetic/work', available: true },
    sessionPending: false,
    sessionBinding: binding,
    renderControls() {},
    draftLoopAvailable: () => true,
    loopCatalogPending: false,
    draftBundles: [],
    draftSessionRequest: () => ({}),
    client: { session: { new: vi.fn(async () => created) } },
    open: async (_id: string, options: { carryDraft?: boolean; preserveSending?: boolean }) => {
      opened.push(options)
      binding.attach(binding.capture(), { session: created })
    },
    t: (key: string) => key,
    settingsText: (key: string) => key,
  } as unknown as Parameters<typeof createSubmissionController>[0]
  const drafts = new ComposerDrafts(sessionStorage, 'synthetic')
  const controller = createSubmissionController(context, () => drafts)
  const attachment = controller.prepareAttachmentSession()
  const composer = controller.prepareComposerSession()
  await expect(attachment).resolves.toBe('created')
  await expect(composer).resolves.toBe(created)
  expect(context.client.session.new).toHaveBeenCalledTimes(1)
  // carry 把文字写进新会话 key；preserveSending 同时保留提交快照，两者叠加时 carry 生效。
  expect(opened).toEqual([expect.objectContaining({ carryDraft: true, preserveSending: true })])
})

it('ignores a stale session opening after a different draft creates its session', async () => {
  const binding = new SessionBindingOwner()
  const resolvers: Array<(session: Session) => void> = []
  const context = {
    get current() {
      return binding.session
    },
    draftingNew: true,
    selectedWorkspace: { path: '/synthetic/work', available: true },
    sessionPending: false,
    sessionBinding: binding,
    renderControls() {},
    draftLoopAvailable: () => true,
    loopCatalogPending: false,
    draftBundles: [],
    draftSessionRequest: () => ({}),
    client: {
      session: {
        new: () => new Promise<Session>((resolve) => resolvers.push(resolve)),
      },
    },
    open: async (id: string, options: { created: Session }) => {
      context.draftingNew = false
      const { binding: next } = binding.begin(id)
      binding.attach(next, { session: options.created })
      context.sessionPending = false
    },
    t: (key: string) => key,
    settingsText: (key: string) => key,
  }
  const drafts = new ComposerDrafts(sessionStorage, 'synthetic')
  const controller = createSubmissionController(
    context as unknown as Parameters<typeof createSubmissionController>[0],
    () => drafts,
  )
  const previous = controller.prepareComposerSession()
  binding.begin()
  context.sessionPending = false
  const selected = controller.prepareComposerSession()
  const session = { id: 'selected-draft' } as Session
  const [finishPrevious, finishSelected] = resolvers
  if (!finishPrevious || !finishSelected) throw new Error('both drafts should start a session')
  finishSelected(session)
  await expect(selected).resolves.toBe(session)
  finishPrevious({ id: 'previous-draft' } as Session)
  await expect(previous).rejects.toThrow('app.session.selectionChanged')
  expect(binding.session).toBe(session)
})
