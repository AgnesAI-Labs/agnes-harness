import type { Session } from '@agnes/sdk/browser'
import { SessionBindingOwner } from '../src/app/session-owner.js'
import { SubmissionOwner } from '../src/app/submission-owner.js'
/** @vitest-environment happy-dom */

import { type ContentBlock, rpcError } from '@agnes/protocol'
import { createClient, type JsonRpcMessage, memoryJournal, type PendingCommand } from '@agnes/sdk'
import { JsonRpcError, localStorageJournal } from '@agnes/sdk/browser'
import { fileMentionBlock, fileMentionOf } from '@agnes/web-ui'
import { afterEach, expect, it, vi } from 'vitest'
import { createCommandController } from '../src/app/command-controller.js'
import { showCommandFeedback } from '../src/app/command-feedback.js'
import { createSubmissionController } from '../src/app/submission-controller.js'
import { type ComposerDraftReferences, ComposerDrafts, switchComposerDraft } from '../src/composer-drafts.js'
import { enT, zhT } from './helpers/locale.js'

// While the agent runs, Enter queues a follow-up (sent when the turn ends) and ⌘/Ctrl+Enter sends
// guidance (a steer, joining when the current step ends). A queued follow-up can be promoted to
// guidance, and interrupting stays available.

function runningSession(facts: unknown[] = []) {
  return {
    id: 'session',
    steer: vi.fn(async () => 2),
    followUp: vi.fn(async () => 2),
    prompt: vi.fn(async () => undefined),
    interrupt: vi.fn(async () => 2),
    promoteQueued: vi.fn(async () => 2),
    pendingCommands: vi.fn(async (): Promise<PendingCommand[]> => []),
    checkCommand: vi.fn(async (_commandId: string) => {}),
    removeQueued: vi.fn(async () => 2),
    controls: vi.fn(async ({ afterSeq = 0 } = {}) => ({
      facts: facts.slice(afterSeq, afterSeq + 3),
      factsThrough: Math.min(afterSeq + 3, facts.length),
      factsMore: afterSeq + 3 < facts.length,
      controls: { steer: true, interrupt: true, pause: true, cancel: true },
      paused: false,
      pending: [
        {
          itemId: 'q1',
          target: 'next-turn',
          kind: 'follow_up',
          content: [
            { type: 'text', text: '主色换成深蓝' },
            { type: 'image', mimeType: 'image/png', data: 'AA==' },
          ],
        },
      ],
    })),
  }
}

const openDrafts = () => new ComposerDrafts(sessionStorage, 'synthetic')
const empty = { files: [], skills: [] }
const report = { path: '/synthetic/a/report.md', name: 'report.md', directory: false }
const original = '@b/report.md @report.md $review'
const selected = {
  files: [{ ...report, path: '/synthetic/b/report.md', label: 'b/report.md' }, report],
  skills: [{ name: 'review', source: { scope: 'workspace', rootKey: 'original' } }],
}

function submission(
  session: ReturnType<typeof runningSession>,
  draft = '补充一条',
  references: readonly { source: string; id: string; label: string }[] = [],
  attachments: ContentBlock[] = [],
  inline: ComposerDraftReferences = empty,
) {
  let owner: ComposerDrafts
  const drafts = () => (owner ??= openDrafts())
  const sessionBinding = new SessionBindingOwner()
  const context = {
    current: session,
    projection: {
      sessionId: session.id,
      opState: { phase: 'model' } as { phase: string } | null,
      pendingInputs: [],
    },
    sessionControls: {
      sessionId: session.id,
      value: { controls: { steer: true, interrupt: true, pause: true, cancel: true } },
    },
    composerRuntime: {
      getDraft: () => draft,
      setDraft: vi.fn((value: string) => {
        draft = value
      }),
      getDraftReferences: () => inline,
      restoreDraftReferences(value: ComposerDraftReferences) {
        inline = value
      },
      restoreAttachmentBlocks(value: ContentBlock[]) {
        // After a remount only the draft snapshot supplies inline file links.
        attachments = value.filter((block) => !fileMentionOf(block))
      },
      getAttachmentBlocks: () => [...attachments, ...inline.files.map(fileMentionBlock)],
      clearImageBlocks() {
        attachments = []
      },
      hasPendingImages: () => false,
    },
    references: {
      getSnapshot: () => references,
      clear() {
        references = []
      },
      restore(value: typeof references) {
        references = value
      },
    },
    configured: true,
    connected: true,
    intentionalClose: false,
    selectedModelAvailable: () => true,
    permissionChangePending: false,
    permissionRefreshPending: false,
    sessionYoloEnabled: false,
    stopping: false,
    sessionPending: false,
    runtimeModels: [],
    recoveredReturns: new Set<string>(),
    permissionConnectionEpoch: 0,
    sessionBinding,
    submissions: new SubmissionOwner(sessionBinding),
    notice: {
      setText: vi.fn(),
      setKind: vi.fn(),
      offer: vi.fn<(action: { label: string; run(): void }) => void>(),
    },
    renderer: { pinToBottom: vi.fn() },
    renderControls: vi.fn(),
    render: vi.fn(),
    showError: vi.fn(),
    sessionTitles: new Map(),
    titleRefresh: { start: vi.fn() },
    live: { refresh: vi.fn() },
    clientModules: { locale: { getSnapshot: () => 'zh-CN' } },
    get composerDraftKey() {
      return drafts().key
    },
    t: enT,
  }
  context.sessionBinding.attach(context.sessionBinding.capture(), { session: session as unknown as Session })
  return {
    ...createSubmissionController(
      context as unknown as Parameters<typeof createSubmissionController>[0],
      drafts,
    ),
    context,
    drafts,
  }
}

const returned = 'agnes-return:session:1'
const other = 'agnes-return:other:1'

function draftStorage(
  context: ReturnType<typeof submission>['context'],
  failure?: 'remove' | 'draft' | 'sent' | 'unavailable',
) {
  const storage = new Storage()
  for (const key of [returned, other]) {
    context.recoveredReturns.add(key)
    storage.setItem(key, 'pending')
  }
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => storage.getItem(key),
    removeItem(key: string) {
      if (failure === 'remove' || failure === 'unavailable') throw new Error('cannot remove draft')
      storage.removeItem(key)
    },
    setItem(key: string, value: string) {
      if (failure === 'unavailable' || (failure === 'draft' && key === context.composerDraftKey))
        throw new Error('cannot write draft')
      if (failure === 'sent' && key === returned) throw new Error('cannot mark sent')
      storage.setItem(key, value)
    },
  })
  return storage
}

afterEach(() => {
  vi.unstubAllGlobals()
})

const returnedFile = (seq: number) =>
  ({ type: 'file', name: `${seq}.txt`, mimeType: 'text/plain', data: 'eA==' }) as const
const image = { type: 'image', mimeType: 'image/png', data: 'AA==' } as const

function cancellation(draft = 'editing', count = 1) {
  const session = runningSession(
    Array.from({ length: count }, (_, index) => ({
      seq: index + 1,
      action: 'cancel',
      outcome: 'requested',
      details: {
        returned: [
          { content: [{ type: 'text', text: `queued ${index + 1}` }, returnedFile(index + 1), image] },
        ],
      },
    })),
  )
  const context = { ...submission(session, draft, [], [image]).context, controlsHistory: new Map() }
  const controller = createCommandController(
    context as unknown as Parameters<typeof createCommandController>[0],
  )
  const refresh = () => controller.refreshSessionControls(session as unknown as Session)
  return { session, context, composer: context.composerRuntime, controller, refresh }
}

it.each([
  ['draft', 1, false],
  ['pending', 1, false],
  ['pending', 4, false],
  ['none', 4, true],
  ['draft', 1, true],
  ['pending', 1, true],
] as const)(
  'returns canceled input across pages: write failure %s at %i, read failure at 4: %s',
  async (failure, seq, unreadable) => {
    const { session, context, composer, refresh } = cancellation('editing', 5)
    const storage = new Storage()
    const key = (n: number) => `agnes-return:session:${n}`
    storage.setItem(context.composerDraftKey, composer.getDraft())
    storage.setItem(key(2), 'sent')
    storage.setItem(key(3), 'pending')
    vi.stubGlobal('sessionStorage', {
      getItem(name: string) {
        if (unreadable && name === key(4)) throw new Error('unreadable')
        return storage.getItem(name)
      },
      setItem(name: string, value: string) {
        if (
          (failure === 'draft' && name === context.composerDraftKey) ||
          (failure === 'pending' && name === key(seq))
        )
          throw new Error('quota')
        storage.setItem(name, value)
      },
    })
    await refresh()
    const attachments = (ids: number[]) => [image, ...ids.flatMap((id) => [returnedFile(id), image])]
    expect(storage.getItem(context.composerDraftKey)).toBe(seq === 1 ? 'editing' : 'editing\nqueued 1')
    expect([1, 2, 3, 4, 5].map((id) => storage.getItem(key(id)))).toEqual([
      seq === 1 ? null : 'pending',
      'sent',
      'pending',
      null,
      null,
    ])
    if (unreadable) {
      expect(composer.getDraft()).toBe('editing\nqueued 1')
      expect(composer.getAttachmentBlocks()).toEqual(attachments([1, 3]))
      vi.stubGlobal('sessionStorage', storage)
    }
    await refresh()
    await refresh()
    vi.stubGlobal('sessionStorage', storage)
    const draft = 'editing\nqueued 1\nqueued 4\nqueued 5'
    expect(composer.getDraft()).toBe(draft)
    expect(composer.getAttachmentBlocks()).toEqual(attachments([1, 3, 4, 5]))
    expect(context.render).toHaveBeenCalled()
    expect(context.recoveredReturns).toEqual(new Set([1, 3, 4, 5].map(key)))
    expect(session.prompt).not.toHaveBeenCalled()
    expect(session.steer).not.toHaveBeenCalled()
    expect(session.followUp).not.toHaveBeenCalled()
    const reopened = cancellation(storage.getItem(context.composerDraftKey) ?? '', 5)
    await reopened.refresh()
    expect(reopened.composer.getDraft()).toBe(draft)
    expect(reopened.composer.getAttachmentBlocks()).toEqual(attachments([1, 3, 4, 5]))
    expect(storage.getItem(key(5))).toBe('pending')
  },
)

it.each(['sent', 'pending', null])(
  'waits for a readable %s return marker without blocking controls',
  async (marker) => {
    const { context, composer, refresh } = cancellation()
    const storage = new Storage()
    if (marker) storage.setItem(returned, marker)
    vi.stubGlobal('sessionStorage', {
      getItem() {
        throw new Error('unreadable')
      },
    })
    await refresh()
    expect(context.sessionControls.value).toMatchObject({ paused: false })
    expect(context.render).toHaveBeenCalled()
    expect(composer.getDraft()).toBe('editing')
    expect(composer.getAttachmentBlocks()).toEqual([image])
    expect(context.recoveredReturns.has(returned)).toBe(false)
    vi.stubGlobal('sessionStorage', storage)
    await refresh()
    await refresh()
    expect(composer.getDraft()).toBe(marker ? 'editing' : 'editing\nqueued 1')
    expect(composer.getAttachmentBlocks()).toEqual(
      marker === 'sent' ? [image] : [image, returnedFile(1), image],
    )
    expect(storage.getItem(returned)).toBe(marker ?? 'pending')
    expect(storage.getItem(context.composerDraftKey)).toBe(marker ? null : 'editing\nqueued 1')
  },
)

it.each(['failed read', 'unapplied read', 'reconnect'])(
  'resumes only current returns after leaving /btw: %s',
  async (change) => {
    const { context, controller, session, composer, refresh } = cancellation('/btw private')
    vi.stubGlobal('sessionStorage', new Storage())
    await refresh()
    expect(composer.getDraft()).toBe('/btw private')
    expect(composer.getAttachmentBlocks()).toEqual([image])
    expect(context.recoveredReturns.size).toBe(0)
    expect(sessionStorage.length).toBe(0)
    if (change === 'failed read') {
      session.controls.mockRejectedValueOnce(new Error('controls unavailable'))
      await expect(refresh()).rejects.toThrow('controls unavailable')
    } else if (change === 'reconnect') {
      context.connected = false
      context.permissionConnectionEpoch++
      context.connected = true
    }
    const apply =
      change === 'unapplied read'
        ? await controller.readSessionControls(session as unknown as Session)
        : undefined
    composer.setDraft('main')
    controller.resumeDeferredReturns()
    if (change !== 'failed read') {
      expect(composer.getDraft()).toBe('main')
      expect(composer.getAttachmentBlocks()).toEqual([image])
      expect(sessionStorage.getItem(returned)).toBeNull()
      if (apply) await apply()
      else await refresh()
    }
    controller.resumeDeferredReturns()
    expect(composer.getDraft()).toBe('main\nqueued 1')
    expect(composer.getAttachmentBlocks()).toEqual([image, returnedFile(1), image])
    expect(sessionStorage.getItem(returned)).toBe('pending')
  },
)

it.each(['switch', 'disconnect'])('ignores a late return after %s', async (change) => {
  const { context, controller, session, composer } = cancellation()
  vi.stubGlobal('sessionStorage', new Storage())
  const apply = await controller.readSessionControls(session as unknown as Session)
  if (change === 'switch') {
    context.current = { ...runningSession(), id: 'other' }
    const { binding } = context.sessionBinding.begin('other')
    context.sessionBinding.attach(binding, { session: context.current as unknown as Session })
  } else context.connected = false
  await apply()
  expect(composer.getDraft()).toBe('editing')
  expect(composer.getAttachmentBlocks()).toEqual([image])
  expect(sessionStorage.getItem(returned)).toBeNull()
  expect(context.recoveredReturns.size).toBe(0)
})

it.each([
  ['prompt', undefined],
  ['prompt', 'remove'],
  ['followUp', undefined],
  ['followUp', 'remove'],
  ['followUp', 'sent'],
  ['steer', undefined],
  ['prompt', 'pending'],
  ['followUp', 'pending'],
  ['steer', 'pending'],
  ['prompt', 'rpc refusal'],
  ['prompt', 'unknown error'],
  ['followUp', 'unknown error'],
  ['steer', 'unknown error'],
  ['prompt', 'untracked outcome unknown'],
] as const)('sends once via %s unless blocked before dispatch: %s', async (method, scenario) => {
  const session = runningSession()
  const blocked = scenario === 'pending'
  const uncertain = scenario === 'unknown error' || scenario === 'untracked outcome unknown'
  if (blocked)
    session.pendingCommands.mockResolvedValue([
      { commandId: 'prior', method: '_agnes/v1/submit', params: {} },
    ])
  if (scenario === 'rpc refusal') {
    const reply = { code: -32603, message: 'Synthetic refusal' }
    session.prompt.mockRejectedValueOnce(
      new JsonRpcError(reply as ConstructorParameters<typeof JsonRpcError>[0]),
    )
  }
  if (scenario === 'unknown error') session[method].mockRejectedValueOnce(new Error('unknown outcome'))
  if (scenario === 'untracked outcome unknown')
    session[method].mockRejectedValueOnce(new JsonRpcError(rpcError('OUTCOME_UNKNOWN')))
  const failure = scenario === 'remove' || scenario === 'sent' ? scenario : undefined
  const text = failure ? '补充一条' : original
  const inline = failure ? empty : selected
  const attachments = uncertain ? [returnedFile(1)] : []
  const { context, submitComposer, drafts } = submission(session, text, [], attachments, inline)
  if (method === 'prompt') context.projection.opState = null
  const storage = draftStorage(context, failure)
  storage.setItem(context.composerDraftKey, text)
  drafts().setReferences(inline, text)
  const second = 'agnes-return:session:2'
  context.recoveredReturns.add(second)
  storage.setItem(second, 'pending')
  submitComposer({ steer: method === 'steer' })
  const composer = context.composerRuntime
  expect(composer.getDraft()).toBe('')
  expect(storage.getItem(context.composerDraftKey)).toBe(failure === 'remove' ? '' : null)
  if (!scenario) composer.setDraft(original)
  expect(composer.getDraftReferences()).toEqual(empty)
  expect(composer.getAttachmentBlocks()).toEqual([])
  await vi.waitFor(() => expect(context.submissions.sending).toBe(false))
  for (const route of ['prompt', 'followUp', 'steer'] as const)
    expect(session[route]).toHaveBeenCalledTimes(!blocked && route === method ? 1 : 0)
  if (blocked || scenario === 'rpc refusal' || uncertain) {
    const references = uncertain ? empty : selected
    expect(composer.getDraft()).toBe(original)
    expect(composer.getDraftReferences()).toEqual(references)
    expect(composer.getAttachmentBlocks()).toEqual([
      ...attachments,
      ...references.files.map(fileMentionBlock),
    ])
    expect(drafts().readReferences()).toEqual(references)
    expect(openDrafts().readWithReferences()).toEqual({ text: original, references })
    if (uncertain) {
      await vi.waitFor(() => expect(context.notice.setKind).toHaveBeenLastCalledWith('warning'))
      const message = context.notice.setText.mock.lastCall?.[0] as () => string
      expect(message()).toContain('Check the conversation before sending again')
      context.t = zhT
      expect(message()).toContain('再次发送前请先核对会话')
      expect(message()).toContain('重新选择')
      expect(context.notice.offer).not.toHaveBeenCalled()
      context.sessionBinding.begin('different-session')
      expect(message()).toBe('')
    }
    expect(storage.getItem(second)).toBe('pending')
    return
  }
  expect(session[method]).toHaveBeenCalledWith(
    [{ type: 'text', text }, ...inline.files.map(fileMentionBlock)],
    {
      references: [],
      ...(method === 'prompt' ? { titleLocale: 'zh-CN' } : {}),
    },
  )
  expect(storage.getItem(second)).toBe('sent')
  expect(context.submissions.currentComposer?.snapshot.phase).toBe('accepted')
  expect(composer.getDraft()).toBe(failure ? '' : original)
  expect(composer.getDraftReferences()).toEqual(empty)
  expect(drafts().readReferences()).toEqual(empty)
  expect(openDrafts().readReferences()).toEqual(empty)
  expect(context.showError).not.toHaveBeenCalled()
  expect(storage.getItem(returned)).toBe(failure === 'sent' ? 'pending' : 'sent')
  expect(storage.getItem(other)).toBe('pending')
})

const nextFile = { path: '/synthetic/next.md', name: 'next.md', directory: false }
const nextSkill = { name: 'review', source: { scope: 'workspace', rootKey: 'new' } }

it.each([
  ['new edit', undefined],
  ['new edit', 'draft'],
  ['/btw private', undefined],
  ['/btw private', 'draft'],
  ['new attachment', undefined],
  ['uploading', undefined],
  ['@next.md', undefined],
  ['@report.md same name', undefined],
  ['expired upload', undefined],
  ['$review', undefined],
  ['disconnect', undefined],
  ['switch', undefined],
] as const)(
  'keeps the right draft references after a refused follow-up alongside %s (storage failure: %s)',
  async (later, failure) => {
    const session = runningSession()
    const expired = later === 'expired upload'
    const refusal = new JsonRpcError(
      rpcError('SEMANTIC_REJECTED', {
        code: expired ? 'VALIDATION_ERROR' : 'SESSION_NOT_RUNNING',
        ...(expired && { reason: 'ATTACHMENT_MISSING' }),
      }),
    )
    const file = { type: 'file', name: 'test.txt', mimeType: 'text/plain', data: 'eA==' } as const
    const upload = {
      type: 'resource_link',
      uri: `agnes-upload://${'a'.repeat(64)}/${'b'.repeat(64)}/1/00000000-0000-4000-8000-000000000000`,
      name: 'expired.txt',
      mimeType: 'text/plain',
    } as const
    const reference = { source: 'session', id: 'prior', label: 'Earlier discussion' }
    const { context, submitComposer, drafts } = submission(
      session,
      original,
      [reference],
      expired ? [file, upload] : [file],
      selected,
    )
    const storage = draftStorage(context, failure)
    const composer = context.composerRuntime
    drafts().setReferences(selected, original)
    session.followUp.mockImplementationOnce(async () => {
      if (later === 'disconnect') context.intentionalClose = true
      if (later === 'switch') context.sessionBinding.begin('other')
      throw refusal
    })
    submitComposer()
    const sending = context.submissions.currentComposer
    composer.setDraft(later)
    const sameName = later === '@report.md same name'
    const next = {
      files: sameName
        ? [{ ...report, path: '/synthetic/other/report.md' }]
        : later === '@next.md'
          ? [nextFile]
          : [],
      skills: later === '$review' ? [nextSkill] : [],
    }
    composer.restoreDraftReferences(next)
    drafts().setReferences(next, later)
    if (later === 'new attachment') composer.restoreAttachmentBlocks([returnedFile(2)])
    if (later === 'uploading') composer.hasPendingImages = () => true
    await vi.waitFor(() => expect(sending?.snapshot).toEqual({ phase: 'refused', error: refusal }))
    expect(session.followUp).toHaveBeenCalledTimes(1)
    if (later === 'disconnect' || later === 'switch') {
      expect(composer.getDraft()).toBe(later)
      expect(composer.getDraftReferences()).toEqual(empty)
      expect(drafts().readReferences()).toEqual(empty)
      expect(openDrafts().readReferences()).toEqual(empty)
      return
    }
    const aside = later === '/btw private'
    const text = aside ? original : `${original}\n${later}`
    const references = {
      files: sameName ? selected.files.slice(0, 1) : [...selected.files, ...next.files],
      skills: later === '$review' ? next.skills : selected.skills,
    }
    expect(composer.getDraft()).toBe(aside ? later : text)
    expect(composer.getDraftReferences()).toEqual(aside ? empty : references)
    expect(composer.getAttachmentBlocks()).toEqual([
      ...(later === 'uploading' || aside ? [] : [file]),
      ...(later === 'new attachment' ? [returnedFile(2)] : []),
      ...(aside ? [] : references.files.map(fileMentionBlock)),
    ])
    expect(drafts().readReferences()).toEqual(references)
    if (!failure) expect(openDrafts().readWithReferences()).toEqual({ text, references })
    expect(context.references.getSnapshot()).toEqual(aside ? [] : [reference])
    expect(context.showError).toHaveBeenCalledWith(refusal)
    if (expired || sameName) {
      await vi.waitFor(() => expect(context.notice.setKind).toHaveBeenLastCalledWith('warning'))
      const message = context.notice.setText.mock.lastCall?.[0] as () => string
      expect(message()).toContain('Select them again')
    }
    expect(storage.getItem(returned)).toBe('pending')
    expect(storage.getItem(other)).toBe('pending')
  },
)

it('sends a reference-only follow-up without duplicating its internal locator as message text', async () => {
  const session = runningSession()
  submission(session, '', [
    { source: 'session', id: 'agent:prior-turn', label: 'Earlier discussion' },
  ]).submitComposer()
  await vi.waitFor(() => expect(session.followUp).toHaveBeenCalledTimes(1))
  expect(session.followUp).toHaveBeenCalledWith([], {
    references: [{ source: 'session', id: 'agent:prior-turn' }],
  })
})

it.each([
  ['available', 'SEMANTIC_REJECTED'],
  ['unavailable', 'SEMANTIC_REJECTED'],
  ['available', 'OUTCOME_UNKNOWN'],
] as const)(
  'keeps the original draft isolated when storage is %s and the late reply is %s',
  async (storage, code) => {
    const session = runningSession()
    const { context, drafts, submitComposer } = submission(session, original, [], [returnedFile(1)], selected)
    draftStorage(context, storage === 'available' ? undefined : 'unavailable')
    const composer = context.composerRuntime
    switchComposerDraft(drafts(), composer, 'profile', session.id, { carry: true, preserve: true })
    let refuse!: () => void
    const response = new Promise<number>((_, reject) => {
      refuse = () => reject(new JsonRpcError(rpcError(code)))
    })
    session.followUp.mockReturnValueOnce(response)
    submitComposer()
    const sending = context.submissions.currentComposer
    await vi.waitFor(() => expect(session.followUp).toHaveBeenCalledTimes(1))
    composer.setDraft('new edit in the origin')
    switchComposerDraft(drafts(), composer, 'profile', 'other')
    context.sessionBinding.begin('other')
    composer.setDraft('other draft')
    composer.restoreDraftReferences({ files: [nextFile], skills: [] })
    refuse()
    await vi.waitFor(() => expect(sending?.snapshot.phase).toBe('refused'))
    expect(composer.getDraft()).toBe('other draft')
    expect(composer.getDraftReferences().files).toEqual([nextFile])
    expect(context.showError).not.toHaveBeenCalled()
    switchComposerDraft(drafts(), composer, 'profile', session.id)
    const recovered = code === 'SEMANTIC_REJECTED'
    expect(composer.getDraft()).toBe(
      recovered ? `${original}\nnew edit in the origin` : 'new edit in the origin',
    )
    expect(composer.getDraftReferences()).toEqual(recovered ? selected : empty)
    expect(composer.getAttachmentBlocks()).toEqual(recovered ? selected.files.map(fileMentionBlock) : [])
  },
)

function commands(session: ReturnType<typeof runningSession>) {
  const sessionBinding = new SessionBindingOwner()
  const context = {
    current: session,
    connected: true,
    configured: true,
    selectedModelAvailable: () => true,
    sessionPending: false,
    stopping: false,
    permissionChangePending: false,
    permissionRefreshPending: false,
    sessionYoloEnabled: false,
    sessionBinding,
    submissions: new SubmissionOwner(sessionBinding),
    projection: { sessionId: session.id, pendingInputs: [{ itemId: 'q1', preview: '主色换成深蓝' }] },
    controlsHistory: new Map(),
    live: { refresh: vi.fn() },
    renderControls: vi.fn(),
    render: vi.fn(),
    showError: vi.fn(),
    notice: {
      setText: vi.fn(),
      setKind: vi.fn(),
      offer: vi.fn<(action: { label: string; run(): void }) => void>(),
    },
    t: enT,
  }
  context.sessionBinding.attach(context.sessionBinding.capture(), { session: session as unknown as Session })
  const controller = createCommandController(
    context as unknown as Parameters<typeof createCommandController>[0],
  )
  return { context, controller }
}

it('promotes a queued follow-up to guidance with its full content, attachments included', async () => {
  const session = runningSession()
  const { context, controller } = commands(session)
  controller.handleQueuedAction('q1', 'promote')
  expect(context.submissions.queueAction).toMatchObject({ kind: 'promote', itemId: 'q1', pending: true })
  await vi.waitFor(() => expect(context.submissions.queueAction?.pending).toBe(false))
  expect(session.promoteQueued).toHaveBeenCalledWith('q1')
  expect(session.removeQueued).not.toHaveBeenCalled()
  expect(session.steer).not.toHaveBeenCalled()
  expect(session.followUp).not.toHaveBeenCalled()
  expect(session.interrupt).not.toHaveBeenCalled()
})

it('leaves a refused promotion to the backend without client compensation', async () => {
  const session = runningSession()
  session.promoteQueued.mockRejectedValueOnce(new Error('steer refused'))
  const { context, controller } = commands(session)
  controller.handleQueuedAction('q1', 'promote')
  await vi.waitFor(() => expect(context.submissions.queueAction?.error).toBe('steer refused'))
  expect(session.removeQueued).not.toHaveBeenCalled()
  expect(session.steer).not.toHaveBeenCalled()
  expect(session.followUp).not.toHaveBeenCalled()
})

it('still interrupts with a queued message', async () => {
  const session = runningSession()
  const { context, controller } = commands(session)
  controller.handleQueuedAction('q1', 'sendNow')
  await vi.waitFor(() => expect(context.submissions.queueAction?.pending).toBe(false))
  expect(session.interrupt).toHaveBeenCalledWith('q1')
  expect(session.removeQueued).not.toHaveBeenCalled()
})

// Real public SDK plus real controllers, with an in-process synthetic server.
async function auditSession(outcome: 'overloaded' | 'uncertain' = 'overloaded') {
  let known = false
  const accepted: Array<{ commandId: string; kind: string; payload: unknown }> = []
  const attempts: unknown[] = []
  let end!: () => void
  const closed = new Promise<void>((resolve) => {
    end = resolve
  })
  const journal = memoryJournal('audit')
  const client = createClient({
    journal,
    transport: {
      kind: 'inproc',
      endpoint: {
        notifications: {
          [Symbol.asyncIterator]() {
            return {
              async next() {
                await closed
                return { done: true as const, value: undefined }
              },
            }
          },
        },
        async close() {
          end()
        },
        async handle(message: JsonRpcMessage) {
          if (!('id' in message) || !('method' in message) || message.id === undefined) return undefined
          const result = (value: unknown) => ({ jsonrpc: '2.0' as const, id: message.id, result: value })
          if (message.method === 'initialize')
            return result({
              protocolVersion: 1,
              agentCapabilities: {},
              _meta: { agnes: { agnesVersion: 'test' } },
            })
          if (message.method === 'session/new') return result({ sessionId: 'session' })
          if (message.method === '_agnes/v1/workspace.add')
            return result({
              workspace: {
                path: '/synthetic',
                name: 'test',
                available: true,
                lastUsedAt: null,
                sessionCount: 0,
              },
            })
          if (message.method === '_agnes/v1/submit.ack') return result({})
          if (message.method === '_agnes/v1/submit') {
            attempts.push(message.params)
            if (!known)
              return outcome === 'uncertain'
                ? result({ replayed: false, status: 'uncertain' })
                : {
                    jsonrpc: '2.0',
                    id: message.id,
                    error: { code: -32001, message: 'OVERLOADED', data: { code: 'OVERLOADED' } },
                  }
            accepted.push(message.params as (typeof accepted)[number])
            return result({ seq: 9, replayed: false })
          }
          throw new Error(`unexpected test method ${message.method}`)
        },
      },
    },
  })
  return {
    client,
    session: await client.session.new({ cwd: '/synthetic' }),
    journal,
    accepted,
    attempts,
    settle: () => {
      known = true
    },
  }
}

it.each(['overloaded', 'uncertain'] as const)(
  'does not restore an SDK-owned %s send and checks its original identity without duplicates',
  async (outcome) => {
    const s = await auditSession(outcome)
    try {
      const controller = submission(
        s.session as unknown as ReturnType<typeof runningSession>,
        original,
        [],
        [],
        selected,
      )
      const storage = draftStorage(controller.context, 'unavailable')
      controller.drafts().setReferences(selected, original)
      controller.submitComposer()
      await vi.waitFor(() => expect(controller.context.submissions.sending).toBe(false))
      const composer = controller.context.composerRuntime
      expect(composer.getDraft()).toBe('')
      expect(composer.getDraftReferences()).toEqual(empty)
      expect(controller.drafts().readReferences()).toEqual(empty)
      expect(openDrafts().readReferences()).toEqual(empty)
      expect(controller.context.showError).not.toHaveBeenCalled()
      expect(storage.getItem(returned)).toBe('pending')
      expect(s.attempts).toHaveLength(1)
      expect(await s.journal.pending('session')).toHaveLength(1)
      expect(controller.context.notice.setText).toHaveBeenCalledWith(
        enT(outcome === 'uncertain' ? 'app.command.unconfirmed' : 'app.command.pending'),
      )
      expect(controller.context.notice.setText.mock.calls.at(-1)?.[0]).not.toMatch(/please check/i)
      // Even explicitly retyping cannot create a second command while the SDK owns the first.
      composer.setDraft(original)
      expect(composer.getAttachmentBlocks()).toEqual([])
      controller.submitComposer()
      await vi.waitFor(() => expect(controller.context.submissions.sending).toBe(false))
      expect(s.attempts).toHaveLength(1)
      s.settle()
      expect(controller.context.notice.offer.mock.calls.length).toBeGreaterThanOrEqual(2)
      const action = controller.context.notice.offer.mock.calls.at(-1)?.[0]
      if (!action) throw new Error('missing check action')
      action.run()
      await vi.waitFor(() => expect(s.accepted).toHaveLength(1))
      expect(s.attempts[1]).toEqual(s.attempts[0])
      expect(await s.journal.pending('session')).toEqual([])
    } finally {
      await s.client.close()
    }
  },
)

it.each(['overloaded', 'uncertain'] as const)(
  'promotes with one SDK command under %s, never a compensating follow-up or steer',
  async (outcome) => {
    const s = await auditSession(outcome)
    try {
      const live = runningSession()
      live.promoteQueued = s.session.promoteQueued.bind(s.session) as typeof live.promoteQueued
      live.pendingCommands = s.session.pendingCommands.bind(s.session) as typeof live.pendingCommands
      live.checkCommand = s.session.checkCommand.bind(s.session) as typeof live.checkCommand
      const { context, controller } = commands(live)
      controller.handleQueuedAction('q1', 'promote')
      await vi.waitFor(() => expect(context.submissions.queueAction?.pending).toBe(false))
      expect(s.accepted).toEqual([])
      expect(await s.journal.pending('session')).toHaveLength(1)
      expect(live.removeQueued).not.toHaveBeenCalled()
      expect(live.steer).not.toHaveBeenCalled()
      expect(live.followUp).not.toHaveBeenCalled()
      controller.handleQueuedAction('q1', 'promote')
      await vi.waitFor(() => expect(context.submissions.queueAction?.pending).toBe(false))
      expect(s.attempts).toHaveLength(1)
      s.settle()
      const [pending] = await s.journal.pending('session')
      if (!pending) throw new Error('missing pending command')
      await s.session.checkCommand(pending.commandId)
      expect(s.accepted).toHaveLength(1)
      expect(s.accepted[0]).toMatchObject({ kind: 'control', payload: { action: 'promote', itemId: 'q1' } })
      expect(s.attempts[1]).toEqual(s.attempts[0])
    } finally {
      await s.client.close()
    }
  },
)

it('reconstructs unconfirmed feedback after journal reopen and keeps it scoped to its session', async () => {
  const key = 'synthetic-command-feedback'
  sessionStorage.removeItem(key)
  const journal = localStorageJournal(sessionStorage, key)
  await journal.markPending('session', {
    commandId: 'unknown',
    method: '_agnes/v1/submit',
    params: {
      clientId: await journal.clientId(),
      commandId: 'unknown',
      kind: 'steer',
      payload: { sessionId: 'session', content: [{ type: 'text', text: 'once' }] },
    },
    state: 'needs-confirmation',
  })
  const reopened = localStorageJournal(sessionStorage, key)
  const session = { ...runningSession(), pendingCommands: () => reopened.pending('session') }
  const { context } = commands(session as ReturnType<typeof runningSession>)
  context.t = zhT
  await showCommandFeedback(
    context as unknown as Parameters<typeof showCommandFeedback>[0],
    session as unknown as Parameters<typeof showCommandFeedback>[1],
  )
  expect(context.notice.setText).toHaveBeenLastCalledWith('消息送达情况未确认，请勿重复发送')
  expect(context.notice.offer).toHaveBeenLastCalledWith(expect.objectContaining({ label: '恢复原提交' }))
  context.current = runningSession()
  context.sessionBinding.begin()
  context.sessionBinding.attach(context.sessionBinding.capture(), {
    session: context.current as unknown as Session,
  })
  context.notice.setText.mockClear()
  await showCommandFeedback(
    context as unknown as Parameters<typeof showCommandFeedback>[0],
    session as unknown as Parameters<typeof showCommandFeedback>[1],
  )
  expect(context.notice.setText).not.toHaveBeenCalled()
  sessionStorage.removeItem(key)
})
