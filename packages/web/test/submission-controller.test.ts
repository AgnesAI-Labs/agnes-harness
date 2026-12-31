/** @vitest-environment happy-dom */
import {
  AGNES_ERRORS,
  attachmentLink,
  type ContentBlock,
  type ReferenceCandidate,
  USER_MESSAGE_ATTACHMENT_LIMITS,
} from '@agnes/protocol'
import { JsonRpcError, type Session } from '@agnes/sdk/browser'
import { homeNavigation } from '@agnes/web-client'
import { attachmentErrorMessage } from '@agnes/web-units'
import { describe, expect, it, vi } from 'vitest'
import { SessionBindingOwner } from '../src/app/session-owner.js'
import { createSubmissionController } from '../src/app/submission-controller.js'
import { Submission, SubmissionOwner } from '../src/app/submission-owner.js'
import { appErrorMessage } from '../src/app-notices.js'
import {
  type ComposerDraft,
  type ComposerDraftReferences,
  ComposerDrafts,
  switchComposerDraft,
} from '../src/composer-drafts.js'
import { type DraftPermissionInput, newSessionRequest } from '../src/session-permission.js'
import { enT, zhT } from './helpers/locale.js'

const mockDrafts = () => ({
  key: 'synthetic-draft',
  readWithReferences: () => ({ text: '', references: { files: [], skills: [] } }),
  save: vi.fn(),
  clear: vi.fn(),
  setReferences: vi.fn(),
})

describe('composer submission validation', () => {
  it.each([
    [enT, 'A message can hold at most 50 attachments.'],
    [zhT, '一条消息最多添加 50 个附件。'],
  ] as const)(
    'keeps the draft and reports a real validator refusal in the interface language',
    (t, message) => {
      const attachments: ContentBlock[] = Array.from(
        { length: USER_MESSAGE_ATTACHMENT_LIMITS.maxCount + 1 },
        () => ({ type: 'file', name: 'fixture.txt', mimeType: 'text/plain', data: 'eA==' }),
      )
      let draft = 'keep this draft'
      let sent = false
      let refusal: string | undefined
      const context = {
        current: {
          id: 'fixture-session',
          prompt: async () => {
            sent = true
          },
        },
        composerRuntime: {
          getDraft: () => draft,
          setDraft: (value: string) => {
            draft = value
          },
          getAttachmentBlocks: () => attachments,
          hasPendingImages: () => false,
          clearImageBlocks: () => {
            attachments.length = 0
          },
        },
        references: { getSnapshot: () => [] },
        configured: true,
        connected: true,
        submissions: new SubmissionOwner(new SessionBindingOwner()),
        stopping: false,
        sessionPending: false,
        sessionYoloEnabled: false,
        selectedModelAvailable: () => true,
        runtimeModels: [],
        t,
        showError: (error: unknown) => {
          refusal = attachmentErrorMessage(error, t)
        },
      } as unknown as Parameters<typeof createSubmissionController>[0]
      createSubmissionController(context, mockDrafts).submitComposer()
      expect(sent).toBe(false)
      expect(draft).toBe('keep this draft')
      expect(attachments).toHaveLength(USER_MESSAGE_ATTACHMENT_LIMITS.maxCount + 1)
      expect(refusal).toBe(message)
    },
  )

  // 40 × 40, valid for a message; each model below refuses it for another reason.
  const picture =
    'iVBORw0KGgoAAAANSUhEUgAAACgAAAAoCAAAAACpleexAAAAFUlEQVR42mNgGAWjYBSMglEwCmgHAAZoAAFIOgNnAAAAAElFTkSuQmCC'
  const model = (images: object, input = ['text', 'image']) => ({
    route: 'fixture',
    id: 'vision',
    input,
    inputLimits: { images },
  })
  it.each([
    [
      'dimensions',
      model({ resize: { maxWidth: 20, maxHeight: 20 } }),
      'The processed image exceeds this model’s size or dimension limits. Use a smaller image.',
      '处理后的图片仍超过当前模型的大小或尺寸限制，请使用更小的图片。',
    ],
    [
      'encoded size',
      model({ resize: { maxBytes: 40 } }),
      'The processed image exceeds this model’s size or dimension limits. Use a smaller image.',
      '处理后的图片仍超过当前模型的大小或尺寸限制，请使用更小的图片。',
    ],
    [
      'count',
      model({ maxPerMessage: 1 }),
      'A message can hold at most 1 images.',
      '一条消息最多添加 1 张图片。',
    ],
    [
      'no image input',
      model({}, ['text']),
      'The selected model does not accept images. Switch to a model with image input, or remove the images',
      '当前模型不支持图片输入，请切换到支持图片的模型，或移除图片',
    ],
  ] as const)(
    'refuses images over the model limits in the interface language: %s',
    (_name, record, en, zh) => {
      for (const [t, message] of [
        [zhT, zh],
        [enT, en],
      ] as const) {
        const block: ContentBlock = { type: 'image', mimeType: 'image/png', data: picture }
        const prompt = vi.fn()
        const setDraft = vi.fn()
        const showError = vi.fn()
        const context = {
          current: { id: 'fixture-session', prompt },
          composerRuntime: {
            getDraft: () => 'keep this draft',
            setDraft,
            getAttachmentBlocks: () => [block, block],
            hasPendingImages: () => false,
          },
          references: { getSnapshot: () => [] },
          configured: true,
          connected: true,
          submissions: new SubmissionOwner(new SessionBindingOwner()),
          stopping: false,
          sessionPending: false,
          sessionYoloEnabled: false,
          selectedModelAvailable: () => true,
          knownSessionModel: { route: 'fixture', id: 'vision' },
          runtimeModels: [record],
          t,
          showError,
        } as unknown as Parameters<typeof createSubmissionController>[0]
        createSubmissionController(context, mockDrafts).submitComposer()
        expect(prompt).not.toHaveBeenCalled()
        expect(setDraft).not.toHaveBeenCalled()
        expect(showError).toHaveBeenCalledTimes(1)
        expect(appErrorMessage(showError.mock.calls[0]?.[0], t, 'en')).toBe(message)
      }
    },
  )
})

describe('new session request', () => {
  const runtime: DraftPermissionInput['runtime'] = {
    providers: [],
    presets: ['standard', 'minimal', 'ptc'].map((id) => ({ id, isDefault: id === 'standard' })),
    permissions: [
      { id: 'read-only', isDefault: false },
      { id: 'workspace-write', isDefault: true },
    ],
    localPluginFolders: { home: '/synthetic/plugins', workspace: '/synthetic/workspace/plugins' },
  }
  it.each([
    ['a chosen level', { explicit: 'view' }, { preset: 'standard', permission: 'read-only' }],
    ['a recipe alone', { preset: 'ptc' }, { preset: 'ptc', permission: 'default' }],
    [
      'both',
      { preset: 'minimal', explicit: 'workspace' },
      { preset: 'minimal', permission: 'workspace-write' },
    ],
    ['nothing chosen', {}, { preset: 'standard', permission: 'default' }],
    [
      'a chosen recipe over the application agent',
      { agent: 'devboard.coordinator', preset: 'ptc' },
      { preset: 'ptc', permission: 'default' },
    ],
  ] as const)('sends %s from every creation path', async (_case, choice, expected) => {
    const binding = new SessionBindingOwner()
    const loop = { id: 'synthetic-loop', version: '1' }
    const created = vi.fn(async () => {
      throw new Error('stop after the request')
    })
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
      draftLoop: loop,
      runtimeCatalog: runtime,
      draftSessionRequest: () =>
        newSessionRequest({
          remembered: undefined,
          defaults: undefined,
          runtime,
          explicit: undefined,
          preset: undefined,
          ...(choice as Partial<DraftPermissionInput>),
        }),
      client: { session: { new: created } },
      t: (key: string) => key,
      settingsText: (key: string) => key,
    } as unknown as Parameters<typeof createSubmissionController>[0]
    const controller = createSubmissionController(context, mockDrafts)
    await expect(controller.prepareComposerSession()).rejects.toThrow('stop after the request')
    await expect(controller.prepareAttachmentSession()).rejects.toThrow('stop after the request')
    for (const [request] of created.mock.calls as unknown as [Record<string, unknown>][])
      expect(request).toEqual({
        cwd: '/synthetic/work',
        sessionKey: expect.any(String),
        loop,
        ...expected,
      })
    expect(created).toHaveBeenCalledTimes(2)
  })

  it('carries an explicit Full access pick into the launch of the application agent', () => {
    const levels = {
      ...runtime,
      permissions: [...(runtime?.permissions ?? []), { id: 'full-access', isDefault: false }],
    } as never
    const context = {
      current: undefined,
      draftingNew: true,
      sessionPending: false,
      sessionBinding: new SessionBindingOwner(),
      submissions: new SubmissionOwner(new SessionBindingOwner()),
      renderControls() {},
      selectedWorkspace: { path: '/synthetic/work', available: true },
      draftLoopAvailable: () => true,
      loopCatalogPending: false,
      draftBundles: [],
      runtimeCatalog: levels,
      client: { session: { new: vi.fn() } },
      draftSessionRequest: () =>
        newSessionRequest({
          agent: 'devboard.coordinator',
          remembered: undefined,
          defaults: undefined,
          runtime: levels,
          explicit: 'full',
          preset: undefined,
        }),
      composerRuntime: {
        getDraft: () => 'hello',
        getAttachmentBlocks: () => [],
        hasPendingImages: () => false,
        clearImageBlocks() {},
      },
      references: { getSnapshot: () => [], clear() {} },
      configured: true,
      connected: true,
      stopping: false,
      permissionChangePending: false,
      permissionRefreshPending: false,
      selectedModelAvailable: () => true,
      runtimeModels: [],
      notice: { setText() {}, setKind() {} },
      t: (key: string) => key,
      settingsText: (key: string) => key,
    } as unknown as Parameters<typeof createSubmissionController>[0]
    createSubmissionController(context, mockDrafts).submitComposer()
    expect(
      (homeNavigation.getSnapshot()?.selection as { composerLaunch?: unknown } | undefined)?.composerLaunch,
    ).toEqual({
      agent: 'devboard.coordinator',
      prompt: 'hello',
      send: true,
      yolo: true,
      workspace: '/synthetic/work',
    })
    homeNavigation.close()
  })

  it('hands the application default agent to the launch review and never to session.new', async () => {
    const created = vi.fn()
    let draft = '  hello agent  '
    const submitted = vi.fn()
    const context = {
      current: undefined,
      draftingNew: true,
      selectedWorkspace: { path: '/synthetic/work', available: true },
      sessionPending: false,
      sessionBinding: new SessionBindingOwner(),
      submissions: new SubmissionOwner(new SessionBindingOwner()),
      renderControls() {},
      draftLoopAvailable: () => true,
      loopCatalogPending: false,
      draftBundles: [],
      runtimeCatalog: runtime,
      draftSessionRequest: () =>
        newSessionRequest({
          agent: 'devboard.coordinator',
          remembered: undefined,
          defaults: undefined,
          runtime,
          explicit: undefined,
          preset: undefined,
        }),
      composerRuntime: {
        getDraft: () => draft,
        setDraft: (value: string) => {
          draft = value
        },
        getAttachmentBlocks: () => [],
        hasPendingImages: () => false,
        clearImageBlocks: submitted,
      },
      references: { getSnapshot: () => [], clear: submitted },
      configured: true,
      connected: true,
      stopping: false,
      permissionChangePending: false,
      permissionRefreshPending: false,
      selectedModelAvailable: () => true,
      runtimeModels: [],
      notice: { setText() {}, setKind() {} },
      client: { session: { new: created } },
      t: (key: string) => key,
      settingsText: (key: string) => key,
    } as unknown as Parameters<typeof createSubmissionController>[0]
    const controller = createSubmissionController(context, mockDrafts)
    const launch = () => homeNavigation.getSnapshot()?.selection as { composerLaunch?: unknown } | undefined
    controller.submitComposer()
    expect(launch()?.composerLaunch).toEqual({
      agent: 'devboard.coordinator',
      prompt: 'hello agent',
      send: true,
      workspace: '/synthetic/work',
    })
    expect(draft).toBe('  hello agent  ')
    expect(submitted).not.toHaveBeenCalled()
    homeNavigation.close()
    await expect(controller.prepareAttachmentSession()).rejects.toThrow('app.session.agentLaunch')
    expect(launch()?.composerLaunch).toEqual({
      agent: 'devboard.coordinator',
      prompt: 'hello agent',
      send: false,
      workspace: '/synthetic/work',
    })
    homeNavigation.close()
    await expect(controller.prepareComposerSession()).rejects.toThrow('app.session.agentLaunch')
    expect(created).not.toHaveBeenCalled()
    homeNavigation.close()
  })

  it.each(['prepareComposerSession', 'prepareAttachmentSession'] as const)(
    'keeps a skill prompt and edits made during %s creation',
    async (method) => {
      const binding = new SessionBindingOwner()
      const drafts = new ComposerDrafts(sessionStorage, location.origin)
      let text = drafts.select('fixture', undefined, '')
      text = 'Use $fixture-skill to review the attachment'
      let created!: (session: Session) => void
      const session = { id: 'upload-session' } as Session
      const context = {
        current: undefined as Session | undefined,
        draftingNew: true,
        selectedWorkspace: { path: '/synthetic/work', available: true },
        sessionPending: false,
        sessionBinding: binding,
        renderControls() {},
        draftLoopAvailable: () => true,
        loopCatalogPending: false,
        draftBundles: [],
        draftSessionRequest: () => ({ preset: 'standard', permission: 'default' }),
        client: {
          session: {
            new: () =>
              new Promise<Session>((resolve) => {
                created = resolve
              }),
          },
        },
        // The session controller selects the new session's draft as it opens it.
        open: async (id: string, options: { preserveSending?: boolean; carryDraft?: boolean }) => {
          text = drafts.select('fixture', id, text, {
            ...(options.preserveSending ? { preserve: true } : {}),
            ...(options.carryDraft ? { carry: true } : {}),
          })
          const { binding: next } = binding.begin(id)
          binding.attach(next, { session })
          context.current = session
        },
        t: (key: string) => key,
        settingsText: (key: string) => key,
      }
      const controller = createSubmissionController(
        context as unknown as Parameters<typeof createSubmissionController>[0],
        () => drafts,
      )
      const opening = controller[method]()
      text += '\nKeep my latest edit too.'
      const visible = text
      created(session)
      await opening
      expect(text).toBe(visible)
      expect(context.current?.id).toBe('upload-session')
      sessionStorage.clear()
    },
  )

  it('creates nothing when the deployment refuses the chosen level', async () => {
    const created = vi.fn()
    const context = {
      current: undefined,
      draftingNew: true,
      selectedWorkspace: { path: '/synthetic/work', available: true },
      sessionPending: false,
      sessionBinding: new SessionBindingOwner(),
      renderControls() {},
      draftLoopAvailable: () => true,
      loopCatalogPending: false,
      draftBundles: [],
      draftSessionRequest: () =>
        newSessionRequest({
          explicit: 'full',
          remembered: undefined,
          preset: undefined,
          defaults: undefined,
          runtime,
        }),
      client: { session: { new: created } },
      t: (key: string) => key,
      settingsText: (key: string) => key,
    } as unknown as Parameters<typeof createSubmissionController>[0]
    await expect(createSubmissionController(context, mockDrafts).prepareComposerSession()).rejects.toThrow(
      'notAllowed',
    )
    expect(created).not.toHaveBeenCalled()
  })
})

describe('submission owners', () => {
  it('owns draft, submitting and accepted transitions and dispatches a single intent once', async () => {
    const binding = new SessionBindingOwner()
    const submission = new Submission(binding.capture())
    expect(submission.snapshot.phase).toBe('draft')
    const sent: string[] = []
    let accept!: () => void
    const receipt = new Promise<void>((resolve) => {
      accept = resolve
    })
    const work = submission.run(async () => {
      sent.push('original command')
      await receipt
    })
    const duplicate = submission.run(async () => {
      sent.push('duplicate command')
    })
    expect(submission.snapshot.phase).toBe('submitting')
    expect(duplicate).toBe(work)
    await Promise.resolve()
    expect(sent).toEqual(['original command'])
    accept()
    await work
    expect(submission.snapshot.phase).toBe('accepted')
    expect(submission.pending).toBe(false)
  })

  it.each(['failed', 'refused', 'needs-confirmation'] as const)('retains the %s outcome', async (phase) => {
    const binding = new SessionBindingOwner()
    const owner = new SubmissionOwner(binding)
    const submission = owner.beginComposer(true, 'first message')
    if (!submission) throw new Error('missing submission')
    expect(owner.firstPrompt).toBe('first message')
    const error = Object.assign(
      new Error('fixture refusal'),
      phase === 'refused'
        ? { data: { code: 'LOOP_CONTROL_UNSUPPORTED' } }
        : phase === 'needs-confirmation'
          ? { submission: { sessionId: 'session', commandId: 'original', state: 'needs-confirmation' } }
          : {},
    )
    await expect(
      submission.run(async () => {
        throw error
      }),
    ).rejects.toBe(error)
    expect(submission.snapshot.phase).toBe(phase)
    expect(owner.firstPrompt).toBeUndefined()
    if (phase === 'needs-confirmation') expect(submission.snapshot.command?.commandId).toBe('original')
  })

  it('scopes pending composer and queue work to the binding and preserves only an explicit draft handoff', () => {
    const binding = new SessionBindingOwner()
    const owner = new SubmissionOwner(binding)
    const composer = owner.beginComposer(true, 'first message')
    const queue = owner.beginQueue({ itemId: 'q', kind: 'promote' })
    if (!composer || !queue) throw new Error('missing submission')
    expect(owner.beginComposer(true)).toBeUndefined()
    expect(owner.beginQueue({ itemId: 'q', kind: 'promote' })).toBeUndefined()
    const next = binding.begin()
    expect(owner.sending).toBe(false)
    expect(owner.firstPrompt).toBeUndefined()
    expect(owner.queueAction).toBeUndefined()
    composer.adopt(next.binding)
    expect(owner.sending).toBe(true)
    expect(owner.firstPrompt).toBe('first message')
    owner.promptStarted()
    expect(owner.firstPrompt).toBeUndefined()
    expect(composer.snapshot.phase).toBe('accepted')
    expect(owner.sending).toBe(false)
    expect(owner.isCurrent(queue)).toBe(false)
  })
})

it('recovers journaled identity after reload and shares concurrent checks of the original command', async () => {
  const binding = new SessionBindingOwner()
  let commands: import('@agnes/sdk/browser').PendingCommand[] = [
    { commandId: 'original', method: '_agnes/v1/submit', params: {}, state: 'needs-confirmation' },
  ]
  const checked: string[] = []
  let release!: () => void
  const receipt = new Promise<void>((resolve) => {
    release = resolve
  })
  const session = {
    id: 'session',
    pendingCommands: async () => commands,
    checkCommand: async (id: string) => {
      checked.push(id)
      await receipt
      commands = []
    },
  } as unknown as import('@agnes/sdk/browser').Session
  binding.attach(binding.capture(), { session })
  const reopened = new SubmissionOwner(binding)
  const [submission] = (await reopened.recover(session)) ?? []
  if (!submission) throw new Error('missing recovered submission')
  expect(submission.snapshot).toMatchObject({
    phase: 'needs-confirmation',
    command: { commandId: 'original' },
  })
  const duplicate: string[] = []
  await expect(
    submission.run(async () => {
      duplicate.push('fresh send')
    }),
  ).rejects.toThrow('requires confirmation')
  expect(duplicate).toEqual([])
  const first = submission.check(session)
  const second = submission.check(session)
  expect(first).toBe(second)
  release()
  await first
  expect(checked).toEqual(['original'])
  expect(submission.snapshot.phase).toBe('accepted')
  expect(await reopened.recover(session)).toEqual([])
})

it('rejects a late recovery read after reloading the same SDK session', async () => {
  const binding = new SessionBindingOwner()
  let finish!: (commands: import('@agnes/sdk/browser').PendingCommand[]) => void
  const pending = new Promise<import('@agnes/sdk/browser').PendingCommand[]>((resolve) => {
    finish = resolve
  })
  const session = {
    id: 'session',
    pendingCommands: () => pending,
  } as unknown as import('@agnes/sdk/browser').Session
  binding.attach(binding.capture(), { session })
  const owner = new SubmissionOwner(binding)
  const work = owner.recover(session)
  binding.begin()
  binding.attach(binding.capture(), { session })
  finish([{ commandId: 'old', method: '_agnes/v1/submit', params: {}, state: 'needs-confirmation' }])
  expect(await work).toBeUndefined()
})

it('records a definitive refusal when checking clears the SDK journal', async () => {
  const binding = new SessionBindingOwner()
  const submission = new Submission(binding.capture())
  submission.restore('session', {
    commandId: 'original',
    method: '_agnes/v1/submit',
    params: {},
    state: 'needs-confirmation',
  })
  const refusal = Object.assign(new Error('not running'), { data: { code: 'SESSION_NOT_RUNNING' } })
  const session = {
    id: 'session',
    checkCommand: async () => {
      throw refusal
    },
    pendingCommands: async () => [],
  } as unknown as import('@agnes/sdk/browser').Session
  await submission.check(session)
  expect(submission.snapshot).toEqual({ phase: 'refused', error: refusal })
})

it.each([
  ['returned', '', 'refused'],
  ['returned', 'New edit @next.md', 'refused'],
  ['returned', '/btw private', 'refused'],
  ['other session', 'New edit @next.md', 'refused'],
  ['loading return', '', 'refused'],
  ['loading return', 'New edit @next.md', 'refused'],
  ['unattached without loading', 'New edit @next.md', 'refused'],
  ['switching away with old key', 'New edit @next.md', 'refused'],
  ['loading return after reconnect', 'New edit @next.md', 'refused'],
  ['offline', 'New edit @next.md', 'refused'],
  ['blank draft', 'New edit @next.md', 'refused'],
  ['other profile', 'New edit @next.md', 'refused'],
  ['returned', 'New edit @next.md', 'unknown'],
  ['returned', 'New edit @next.md', 'tracked'],
  ['returned', 'New edit @next.md', 'closed'],
] as const)('recovers late sends in the correct draft (%s, %j, %s)', async (target, edit, outcome) => {
  const binding = new SessionBindingOwner()
  const submissions = new SubmissionOwner(binding)
  const drafts = new ComposerDrafts(new Storage(), location.origin)
  const empty = { files: [], skills: [] }
  const original: ComposerDraft = {
    text: '  Original @first.md $review  ',
    references: {
      files: [{ path: '/synthetic/first.md', name: 'first.md', directory: false }],
      skills: [{ name: 'review' }],
    },
  }
  const editedLocators: ComposerDraftReferences = {
    files: [{ path: '/synthetic/next.md', name: 'next.md', directory: false }],
    skills: [],
  }
  let visible: ComposerDraft = { text: '', references: empty }
  let attachments: ContentBlock[] = []
  let serverReferences: readonly ReferenceCandidate[] = []
  const runtime = {
    getDraft: () => visible.text,
    getDraftReferences: () => visible.references,
    setDraft: (text: string) => {
      visible = { ...visible, text }
    },
    restoreDraftReferences: (references: ComposerDraftReferences) => {
      visible = { ...visible, references }
    },
    getAttachmentBlocks: () => attachments,
    clearImageBlocks: () => {
      attachments = []
    },
    restoreAttachmentBlocks: (blocks: ContentBlock[]) => {
      attachments = blocks
    },
    hasPendingImages: () => false,
  }
  const references = {
    getSnapshot: () => serverReferences,
    clear: () => {
      serverReferences = []
    },
    restore: (value: ReferenceCandidate[]) => {
      serverReferences = value
    },
  }
  let rejectResponse!: (error: Error) => void
  const response = new Promise<never>((_, reject) => {
    rejectResponse = reject
  })
  const prompt = vi.fn(() => response)
  const context = {
    get composerDraftKey() {
      return drafts.key
    },
    get current() {
      return binding.session
    },
    sessionBinding: binding,
    submissions,
    composerRuntime: runtime,
    references,
    projection: { opState: null },
    configured: true,
    connected: true,
    intentionalClose: false,
    draftingNew: false,
    selectedModelAvailable: () => true,
    sessionYoloEnabled: false as boolean | undefined,
    sessionPending: false,
    permissionConnectionEpoch: 0,
    runtimeModels: [],
    recoveredReturns: new Set<string>(),
    notice: { setText: vi.fn(), setKind: vi.fn() },
    renderer: { pinToBottom: vi.fn() },
    renderControls: vi.fn(),
    showError: vi.fn(),
    clientModules: { locale: { getSnapshot: () => 'en' } },
  }
  const attach = (id: string, selected: ReturnType<SessionBindingOwner['capture']>) =>
    binding.attach(selected, {
      session: { id, prompt, pendingCommands: async () => [] } as unknown as Session,
    })
  const open = (id: string, profile = 'fixture') => {
    switchComposerDraft(drafts, runtime, profile, id)
    attach(id, binding.begin(id).binding)
  }
  const { submitComposer } = createSubmissionController(
    context as unknown as Parameters<typeof createSubmissionController>[0],
    () => drafts,
  )
  open('a')
  const originalKey = drafts.key
  const originalBinding = binding.capture()
  visible = original
  attachments = [
    attachmentLink({ sha256: 'a'.repeat(64), size: 1, mime: 'text/plain' }, 'fixture.txt', {
      receiptId: '00000000-0000-4000-8000-000000000000',
    }),
  ]
  serverReferences = [{ source: 'session', id: 'prior', label: 'Earlier discussion' }]
  drafts.save(original)
  submitComposer()
  const sending = submissions.currentComposer
  await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(1))
  expect(visible.text).toBe('')
  expect(drafts.read()).toBe('')
  const loadingReturn = target === 'loading return' || target === 'loading return after reconnect'
  const switchingAway = target === 'switching away with old key'
  if (switchingAway) {
    context.sessionPending = true
    binding.begin('b')
  } else open('b')
  if (target === 'returned' || target === 'offline') open('a')
  if (target === 'offline') context.connected = false
  if (loadingReturn || target === 'unattached without loading') {
    switchComposerDraft(drafts, runtime, 'fixture', 'a')
    context.sessionPending = loadingReturn
    binding.begin('a')
    expect(binding.targetId).toBe('a')
    expect(context.current).toBeUndefined()
  }
  if (loadingReturn) context.sessionYoloEnabled = undefined
  if (target === 'loading return after reconnect') context.permissionConnectionEpoch++
  const selected = binding.capture()
  if (target === 'blank draft') {
    switchComposerDraft(drafts, runtime, 'fixture', undefined)
    binding.begin()
    context.draftingNew = true
  }
  if (target === 'other profile') open('a', 'another-profile')
  const sameKey =
    target === 'returned' ||
    target === 'unattached without loading' ||
    target === 'offline' ||
    loadingReturn ||
    switchingAway
  expect(binding.isCurrent(originalBinding)).toBe(false)
  expect(drafts.key === originalKey).toBe(sameKey)

  const aside = edit.startsWith('/btw')
  const later = { text: edit, references: edit && !aside ? editedLocators : empty }
  const sideMain = { text: 'Kept while asking', references: empty }
  if (aside) drafts.save(sideMain)
  if (!sameKey) drafts.save(later)
  visible = later
  const latest =
    binding.session && context.connected && edit && !aside
      ? submissions.beginComposer(true, 'new submission')
      : undefined
  const newAttachments: ContentBlock[] = latest
    ? [{ type: 'file', name: 'next.txt', mimeType: 'text/plain', data: 'eA==' }]
    : []
  const newServerReferences: ReferenceCandidate[] = latest
    ? [{ source: 'session', id: 'new', label: 'New reference' }]
    : []
  attachments = newAttachments
  serverReferences = newServerReferences
  context.intentionalClose = outcome === 'closed'
  const error = new JsonRpcError({
    code: outcome === 'unknown' ? AGNES_ERRORS.OUTCOME_UNKNOWN : AGNES_ERRORS.SEMANTIC_REJECTED,
    message: 'synthetic failure',
    data: { code: outcome === 'unknown' ? 'OUTCOME_UNKNOWN' : 'SESSION_NOT_RUNNING' },
  })
  if (outcome === 'tracked')
    Object.assign(error, {
      submission: { sessionId: 'a', commandId: 'tracked', state: 'needs-confirmation' },
    })
  rejectResponse(error)
  await vi.waitFor(() =>
    expect(sending?.snapshot.phase).toBe(outcome === 'tracked' ? 'needs-confirmation' : 'refused'),
  )

  const showRecoveredMain = target === 'returned' || target === 'loading return'
  const restored = outcome === 'refused' && (!sameKey || showRecoveredMain)
  const append = showRecoveredMain && edit && !aside
  const recovered = {
    text: [original.text, aside ? sideMain.text : append ? edit : ''].filter(Boolean).join('\n'),
    references: {
      files: [...original.references.files, ...(append ? editedLocators.files : [])],
      skills: original.references.skills,
    },
  }
  const expectedVisible = restored && showRecoveredMain && !aside ? recovered : later
  expect(visible).toEqual(expectedVisible)
  expect(drafts.readWithReferences(originalKey)).toEqual(
    restored ? recovered : { text: '', references: empty },
  )
  if (loadingReturn) {
    expect(context.sessionYoloEnabled).toBeUndefined()
    expect(attach('a', selected)).toBe(true)
    context.sessionPending = false
    expect(visible).toEqual(expectedVisible)
  }
  if (!sameKey) expect(drafts.readWithReferences()).toEqual(later)
  expect(attachments).toEqual(newAttachments)
  expect(serverReferences).toEqual(newServerReferences)
  expect(context.showError).not.toHaveBeenCalled()
  expect(submissions.currentComposer).toBe(latest)
  expect(submissions.sending).toBe(Boolean(latest))
  expect(prompt).toHaveBeenCalledTimes(1)
})

describe('retry of a failed turn', () => {
  const userContent: ContentBlock[] = [{ type: 'text', text: 'hello again' }]
  const failedTurn = {
    id: 'turn:9',
    turn: 9,
    startSeq: 1,
    endSeq: 2,
    startedAt: '2026-10-21T00:00:00.000Z',
    endedAt: '2026-10-21T00:00:01.000Z',
    status: 'failed',
    reason: 'error',
    error: { code: 'TRANSPORT', message: 'status=500' },
    nodeIds: ['user:1', 'assistant:1'],
    inherited: false,
    forkable: false,
    usage: {
      totals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
      reasoningComplete: false,
      billingComplete: false,
      calls: [],
    },
  } as import('@agnes/protocol').UITurn

  function retryContext(options: { connected?: boolean } = {}) {
    const prompt = vi.fn(async () => ({ reason: 'completed' }))
    const shown: unknown[] = []
    const binding = new SessionBindingOwner()
    let draft = 'returned draft'
    const session = { id: 'fixture-session', prompt, pendingCommands: async () => [] }
    binding.attach(binding.capture(), {
      session: session as unknown as import('@agnes/sdk/browser').Session,
    })
    const context = {
      current: session,
      sessionBinding: binding,
      projection: {
        nodes: [
          { kind: 'user', id: 'user:1', seq: 1, content: userContent },
          { kind: 'assistant', id: 'assistant:1', seq: 2, text: 'partial' },
        ],
        opState: null,
      },
      configured: true,
      connected: options.connected ?? true,
      stopping: false,
      sessionPending: false,
      sessionYoloEnabled: false,
      permissionChangePending: false,
      permissionRefreshPending: false,
      permissionConnectionEpoch: 0,
      sessionControls: undefined,
      sessionTitles: new Map<string, string>(),
      titleRefresh: { start: vi.fn() },
      submissions: new SubmissionOwner(binding),
      notice: { setText: vi.fn(), setKind: vi.fn() },
      recoveredReturns: new Set<string>(),
      renderer: { pinToBottom: vi.fn() },
      renderControls: vi.fn(),
      render: vi.fn(),
      live: undefined,
      intentionalClose: false,
      composerRuntime: {
        getDraft: () => draft,
        setDraft(value: string) {
          draft = value
        },
        getAttachmentBlocks: () => [],
        hasPendingImages: () => false,
      },
      references: { getSnapshot: () => [], restore: vi.fn() },
      clientModules: { locale: { getSnapshot: () => 'en' } },
      selectedModelAvailable: () => true,
      t: (key: string) => key,
      showError: (error: unknown) => shown.push(error),
    } as unknown as Parameters<typeof createSubmissionController>[0]
    return { controller: createSubmissionController(context, mockDrafts), context, prompt, shown }
  }

  it.each(['retryTurn', 'submitImageEdit'] as const)(
    'sends only the requested content through %s and leaves returned drafts pending',
    async (method) => {
      const { controller, context, prompt, shown } = retryContext()
      const keys = ['agnes-return:fixture-session:1', 'agnes-return:other:2']
      vi.stubGlobal('sessionStorage', new Storage())
      try {
        for (const key of keys) {
          context.recoveredReturns.add(key)
          sessionStorage.setItem(key, 'pending')
        }
        if (method === 'retryTurn') await controller.retryTurn(failedTurn)
        else {
          expect(controller.submitImageEdit({ prompt: 'edit image' })).toBe(true)
          await vi.waitFor(() => expect(context.submissions.sending).toBe(false))
        }
        expect(shown).toEqual([])
        expect(prompt).toHaveBeenCalledTimes(1)
        expect(prompt).toHaveBeenCalledWith(
          method === 'retryTurn' ? userContent : [{ type: 'text', text: 'edit image' }],
          { references: [], titleLocale: 'en' },
        )
        expect(context.composerRuntime.getDraft()).toBe('returned draft')
        for (const key of keys) expect(sessionStorage.getItem(key)).toBe('pending')
      } finally {
        vi.unstubAllGlobals()
      }
    },
  )

  it('refuses while the connection is down', async () => {
    const { controller, prompt } = retryContext({ connected: false })
    await controller.retryTurn(failedTurn)
    expect(prompt).not.toHaveBeenCalled()
  })

  it('refuses when the failed turn has no principal user node in the window', async () => {
    const { controller, prompt } = retryContext()
    await controller.retryTurn({ ...failedTurn, nodeIds: ['assistant:1'], startSeq: 0, endSeq: 0 })
    expect(prompt).not.toHaveBeenCalled()
  })
})

it.each(['prepareComposerSession', 'prepareAttachmentSession'] as const)(
  'refuses legacy draft creation through %s before calling session.new',
  async (method) => {
    const create = vi.fn()
    const context = {
      draftingNew: true,
      selectedWorkspace: { path: '/old/chats', available: true, kind: 'chats', managedRole: 'legacy' },
      client: { session: { new: create } },
      t: (key: string) => key,
    } as unknown as Parameters<typeof createSubmissionController>[0]
    await expect(createSubmissionController(context, mockDrafts)[method]()).rejects.toThrow(
      'app.session.createFailed',
    )
    expect(create).not.toHaveBeenCalled()
  },
)
