import {
  AGNES_ERRORS,
  attachmentErrorCode,
  type ContentBlock,
  decodeSafeImages,
  MAX_FRAME_BYTES,
  modelImageInputError,
  type ReferenceCandidate,
  type ReferenceSelection,
  storedAttachment,
  toAcpPrompt,
  type UINode,
  type UITurn,
  USER_MESSAGE_IMAGE_LIMITS,
  userImagePolicy,
  validateUserAttachments,
} from '@agnes/protocol'
import { JsonRpcError, type Session, unresolvedSubmission } from '@agnes/sdk/browser'
import { yoloEnabled } from '@agnes/web-admin/permission-picker'
import {
  applicationWorkDraft,
  composerCommands,
  encodeApplicationWork,
  openComposerLaunch,
} from '@agnes/web-client'
import { PlanModeRequestError, submitPlanCommand } from '@agnes/web-conversation/plan-mode'
import { canSubmitComposer } from '@agnes/web-conversation/presentation'
import { fileMentionOf } from '@agnes/web-ui'
import type { AppSessionContext } from '../app.js'
import type { ComposerDraft, ComposerDraftReferences, ComposerDrafts } from '../composer-drafts.js'
import { showCommandFeedback } from './command-feedback.js'
import { FUSION_BUNDLE, FUSION_PRESET, plannerModel } from './fusion-selection.js'
import { isRefineCommand, runRefineCommand } from './refine-command.js'
import { parseSideQuestion } from './side-question.js'

function markReturnedDraftSent(key: string): void {
  try {
    sessionStorage.setItem(key, 'sent')
  } catch {
    // Local draft bookkeeping must not change the SDK submission outcome.
  }
}

function mergeFileReferences(
  original: ComposerDraftReferences['files'],
  newer: ComposerDraftReferences['files'],
) {
  const labelOf = (file: ComposerDraftReferences['files'][number]) => file.label ?? file.name
  const byLabel = new Map(newer.map((file) => [labelOf(file), file]))
  const conflicts = new Set<string>()
  const recovered = original.filter((file) => {
    const label = labelOf(file)
    const next = byLabel.get(label)
    if (next && next.path !== file.path) conflicts.add(label)
    return !next
  })
  return {
    files: [...recovered, ...newer.filter((file) => !conflicts.has(labelOf(file)))],
    reselect: conflicts.size > 0,
  }
}

function recoverComposerDraft(original: ComposerDraft, later: ComposerDraft, uncertain: boolean) {
  const text = [original.text, later.text].filter(Boolean).join('\n')
  if (uncertain) {
    return {
      text,
      references: later.references,
      reselect: original.references.files.length > 0 || original.references.skills.length > 0,
    }
  }
  const { files, reselect } = mergeFileReferences(original.references.files, later.references.files)
  const skills = [
    ...original.references.skills.filter(
      (skill) => !later.references.skills.some((next) => next.name === skill.name),
    ),
    ...later.references.skills,
  ]
  return { text, references: { files, skills }, reselect }
}

function canRecoverSelectedDraft(
  context: Pick<
    AppSessionContext,
    | 'connected'
    | 'current'
    | 'draftingNew'
    | 'permissionConnectionEpoch'
    | 'sessionBinding'
    | 'sessionPending'
  >,
  sessionId: string | undefined,
  connectionEpoch: number,
): boolean {
  if (!context.connected || context.draftingNew || sessionId === undefined) return false
  const { current, sessionBinding: owner } = context
  if (owner.targetId !== sessionId) return false
  if (!current) return context.sessionPending && connectionEpoch === context.permissionConnectionEpoch
  return current.id === sessionId && owner.isCurrent(owner.capture(), current)
}

function saveRecoveredDraft(
  drafts: Pick<ComposerDrafts, 'key' | 'readWithReferences' | 'save'>,
  runtime: AppSessionContext['composerRuntime'],
  key: string,
  original: ComposerDraft,
  uncertain: boolean,
) {
  const text = key === drafts.key ? runtime.getDraft() : undefined
  const showMain = text !== undefined && parseSideQuestion(text) === undefined
  const later = showMain ? { text, references: runtime.getDraftReferences() } : drafts.readWithReferences(key)
  const recovered = recoverComposerDraft(original, later, uncertain)
  drafts.save(recovered, key)
  return { recovered, showMain }
}

/** Keep the user's attachments in the draft, without resubmitting or reviving a rejected receipt. */
function restoreDraftAttachments(
  runtime: AppSessionContext['composerRuntime'],
  submitted: ReturnType<typeof runtime.getAttachmentBlocks>,
  error: unknown,
): boolean {
  const original = submitted.filter((block) => !fileMentionOf(block))
  if (!original.length) return true
  if (runtime.hasPendingImages()) return false
  const code = attachmentErrorCode(error)
  const rejected =
    code === 'ATTACHMENT_MISSING' ||
    code === 'ATTACHMENT_NOT_AUTHORIZED' ||
    code === 'ATTACHMENT_HASH_MISMATCH'
  const reusable = rejected ? original.filter((block) => block.type !== 'resource_link') : original
  if (!reusable.length) return false
  const combined = [...reusable, ...runtime.getAttachmentBlocks().filter((block) => !fileMentionOf(block))]
  try {
    validateUserAttachments(combined)
    runtime.restoreAttachmentBlocks(combined)
    return reusable.length === original.length
  } catch {
    return false
  }
}

export function createSubmissionController(
  context: Pick<
    AppSessionContext,
    | 'submissions'
    | 'client'
    | 'clientModules'
    | 'composerDraftKey'
    | 'composerRuntime'
    | 'configured'
    | 'connected'
    | 'current'
    | 'draftBundles'
    | 'draftLoop'
    | 'draftLoopAvailable'
    | 'draftSessionRequest'
    | 'draftingNew'
    | 'fusion'
    | 'initialModelPending'
    | 'initialPermissionPending'
    | 'intentionalClose'
    | 'knownSessionModel'
    | 'live'
    | 'loopCatalogPending'
    | 'modelSelectionSeq'
    | 'notice'
    | 'open'
    | 'pendingSessionKey'
    | 'permissionChangePending'
    | 'permissionConnectionEpoch'
    | 'permissionMode'
    | 'permissionRefreshPending'
    | 'permissionSelectionSeq'
    | 'projection'
    | 'recoveredReturns'
    | 'references'
    | 'render'
    | 'renderControls'
    | 'renderer'
    | 'runtimeCatalog'
    | 'runtimeModels'
    | 'selectedModelAvailable'
    | 'selectedWorkspace'
    | 'sessionBinding'
    | 'sessionControls'
    | 'sessionPending'
    | 'sessionTitles'
    | 'sessionYoloEnabled'
    | 'settingsText'
    | 'showError'
    | 'stopping'
    | 't'
    | 'titleRefresh'
  >,
  drafts: () => Pick<ComposerDrafts, 'clear' | 'key' | 'readWithReferences' | 'save' | 'setReferences'>,
) {
  let openingSession:
    | {
        promise: Promise<Session>
        isCurrent(): boolean
        requestCarryDraft(): void
      }
    | undefined

  function imageSubmissionFrameBytes(
    sessionId: string,
    content: readonly ContentBlock[],
    steer: boolean,
    references: readonly ReferenceSelection[] = [],
  ): number {
    const params = steer
      ? {
          clientId: 'c'.repeat(128),
          commandId: 'c'.repeat(128),
          kind: 'steer',
          payload: { sessionId, content, ...(references.length ? { references } : {}) },
        }
      : {
          sessionId,
          prompt: toAcpPrompt(content),
          ...(references.length ? { _meta: { 'ai.agnes.harness': { references } } } : {}),
        }
    return new TextEncoder().encode(
      JSON.stringify({
        jsonrpc: '2.0',
        id: Number.MAX_SAFE_INTEGER,
        method: steer ? '_agnes/v1/submit' : 'session/prompt',
        params,
      }),
    ).byteLength
  }

  function isPlanCommand(input: string): boolean {
    return /^\/plan(?:\s|$)/.test(input)
  }

  /** The draft's preset and permission level, as `session.new` takes them. */
  function draftRequest() {
    const request = context.draftSessionRequest()
    if (!request) throw new Error(context.settingsText('notAllowed'))
    return request
  }

  /**
   * The application's default agent never starts straight from `session.new`: its launch passes the
   * consent review the work action chips use. A session needed before the first send (an upload, a
   * reference, a plan) hands the draft to that launch and stops; the user retries once it is open.
   */
  function newSessionOptions() {
    const request = draftRequest()
    if ('agent' in request) {
      openComposerLaunch({
        agent: request.agent,
        prompt: context.composerRuntime.getDraft().trim(),
        send: false,
        ...(request.yolo ? { yolo: true } : {}),
        ...(context.selectedWorkspace ? { workspace: context.selectedWorkspace.path } : {}),
      })
      throw new Error(context.t('app.session.agentLaunch'))
    }
    return {
      ...(context.draftLoop ? { loop: context.draftLoop } : {}),
      ...request,
      ...(context.draftBundles.length ? { bundles: context.draftBundles } : {}),
    }
  }

  async function prepareComposerSession(options?: {
    carryDraft?: boolean
    beforeOpen?(): void
  }): Promise<Session> {
    if (context.current) return context.current
    if (openingSession?.isCurrent()) {
      if (options?.carryDraft) openingSession.requestCarryDraft()
      return openingSession.promise
    }
    if (
      !context.draftingNew ||
      !context.selectedWorkspace?.available ||
      context.selectedWorkspace.managedRole === 'legacy' ||
      context.sessionPending
    )
      throw new Error(context.t('app.session.createFailed'))
    const epoch = context.sessionBinding.capture()
    let openedBinding: ReturnType<typeof context.sessionBinding.capture> | undefined
    let carryDraft = options?.carryDraft
    context.sessionPending = true
    context.renderControls()
    const promise = (async () => {
      const key = context.pendingSessionKey ?? crypto.randomUUID()
      const workspace = context.selectedWorkspace
      context.pendingSessionKey = key
      if (!context.draftLoopAvailable() || context.loopCatalogPending)
        throw new Error(context.t('composer.loop.unavailable'))
      if (
        context.draftBundles.some(
          (id) => !context.runtimeCatalog?.bundles?.some((bundle) => bundle.id === id),
        )
      )
        throw new Error(context.settingsText('bundleUnavailable'))
      const request = newSessionOptions()
      const fusion = request.preset === FUSION_PRESET
      if (
        fusion !== context.draftBundles.includes(FUSION_BUNDLE) ||
        (fusion && context.draftBundles.length !== 1)
      )
        throw new Error(context.settingsText('bundleUnavailable'))
      const connection = context.permissionConnectionEpoch
      const pair = fusion ? await context.fusion.stage(key) : undefined
      if (
        pair &&
        (!context.sessionBinding.isCurrent(epoch) ||
          !context.draftingNew ||
          context.pendingSessionKey !== key ||
          !context.connected ||
          connection !== context.permissionConnectionEpoch)
      )
        throw new Error(context.t('app.session.selectionChanged'))
      const draftModel = pair ? plannerModel(pair) : context.knownSessionModel
      const created = await context.client.session.new({
        cwd: workspace?.path ?? '',
        sessionKey: key,
        ...request,
      })
      if (!context.sessionBinding.isCurrent(epoch) || !context.draftingNew)
        throw new Error(context.t('app.session.selectionChanged'))
      options?.beforeOpen?.()
      if (pair) context.fusion.created(created.id, pair)
      const opening = context.open(created.id, {
        created,
        preserveSending: true,
        ...(carryDraft ? { carryDraft } : {}),
        ...(workspace ? { workspace } : {}),
        ...(draftModel ? { initialModel: draftModel } : {}),
      })
      openedBinding = context.sessionBinding.capture()
      await opening
      if (!context.sessionBinding.isCurrent(openedBinding, created))
        throw new Error(context.t('app.session.selectionChanged'))
      return context.current ?? created
    })()
    const entry = {
      promise,
      isCurrent: () =>
        openedBinding
          ? context.sessionBinding.isCurrent(openedBinding)
          : context.sessionBinding.isCurrent(epoch),
      requestCarryDraft: () => {
        carryDraft = true
      },
    }
    openingSession = entry
    try {
      return await promise
    } finally {
      if (openingSession === entry) openingSession = undefined
      if (context.sessionBinding.isCurrent(epoch)) {
        context.sessionPending = false
        context.renderControls()
      }
    }
  }

  /**
   * While the agent runs, a message queues as a follow-up: it is sent as the next message once the
   * turn ends. `steer` (⌘/Ctrl+Enter) sends it as guidance instead, joining when the current step ends.
   */
  function submitComposer(options: { steer?: boolean } = {}): void {
    if (context.sessionPending || !context.connected) return
    const originalDraft = context.composerRuntime.getDraft()
    const selectedReferences = context.references.getSnapshot()
    const referenceSelections = selectedReferences.map(({ source, id }) => ({ source, id }))
    const input = originalDraft.trim()
    if (!selectedReferences.length && context.composerRuntime.getAttachmentBlocks().length === 0) {
      for (const command of composerCommands.entries()) {
        const route = command.route({
          text: input,
          ...(context.current ? { sessionId: context.current.id } : {}),
          busy: !!context.projection?.opState,
        })
        if (!route) continue
        context.composerRuntime.setDraft('')
        drafts().clear()
        if (route === 'steer' && context.current) void context.current.steer(input).catch(context.showError)
        return
      }
    }
    if (
      !selectedReferences.length &&
      context.composerRuntime.getAttachmentBlocks().length === 0 &&
      isRefineCommand(input)
    ) {
      context.composerRuntime.setDraft('')
      drafts().clear()
      void runRefineCommand(context, input)
      return
    }
    if (!selectedReferences.length && isPlanCommand(input)) {
      const cwd = context.selectedWorkspace?.path
      if (!cwd) {
        context.showError(new Error(context.t('app.plan.noWorkspace')))
        return
      }
      const clearPlan = () => {
        if (context.composerRuntime.getDraft() !== originalDraft) return
        context.composerRuntime.setDraft('')
        drafts().clear()
      }
      const defer = !context.current && context.fusion?.active
      if (!defer) clearPlan()
      void prepareComposerSession(defer ? { beforeOpen: clearPlan } : undefined)
        .then((session) => submitPlanCommand(cwd, input, fetch, session.id))
        .then((result) => {
          context.notice.setText(result.text)
          context.notice.setKind('')
        })
        .catch((error: unknown) => {
          context.showError(
            error instanceof PlanModeRequestError ? new Error(context.t('app.plan.failed')) : error,
          )
        })
      return
    }
    const attachments = context.composerRuntime.getAttachmentBlocks()
    const images = attachments.filter((block) => block.type === 'image')
    const session = context.current
    if (
      (!input && attachments.length === 0 && selectedReferences.length === 0) ||
      context.composerRuntime.hasPendingImages() ||
      !context.configured ||
      !context.selectedModelAvailable() ||
      context.permissionChangePending ||
      context.permissionRefreshPending ||
      (session && context.sessionYoloEnabled === undefined) ||
      (!session &&
        (!context.draftingNew ||
          !context.selectedWorkspace?.available ||
          context.selectedWorkspace.managedRole === 'legacy')) ||
      (!session && !context.draftSessionRequest()) ||
      !canSubmitComposer({
        connected: context.connected,
        hasSession: true,
        sending: context.submissions.sending,
        stopping: context.stopping,
        loading: context.sessionPending,
      })
    )
      return
    const selected = context.fusion?.active ? context.fusion.planner : context.knownSessionModel
    const selectedRecord = context.runtimeModels.find(
      (model) => model.route === selected?.route && model.id === selected?.id,
    )
    try {
      validateUserAttachments(attachments)
      decodeSafeImages(images, USER_MESSAGE_IMAGE_LIMITS)
    } catch (error) {
      context.showError(error)
      return
    }
    const count = attachments.filter(
      (b) => b.type === 'image' || (storedAttachment(b) && b.attachment.image),
    ).length
    const policy = userImagePolicy(selectedRecord)
    const imageError = !count
      ? undefined
      : !policy.supported
        ? context.t('composer.hint.imageUnsupported')
        : count > policy.maxCount
          ? context.t('composer.image.tooMany', { count: policy.maxCount })
          : modelImageInputError(selectedRecord, [{ content: images }]) &&
            context.t('composer.image.modelLimit')
    if (imageError) {
      context.showError(new Error(imageError))
      return
    }
    const request =
      session || attachments.length || selectedReferences.length ? undefined : context.draftSessionRequest()
    if (request && 'agent' in request) {
      openComposerLaunch({
        agent: request.agent,
        prompt: input,
        send: true,
        ...(request.yolo ? { yolo: true } : {}),
        ...(context.selectedWorkspace ? { workspace: context.selectedWorkspace.path } : {}),
      })
      return
    }
    // References travel in their own structured field.  Do not manufacture a visible
    // `@source id` body when the composer contains only references: the daemon records
    // the resolved reference block as well, so doing both makes the transcript show it twice.
    const text = input
    const sentText = encodeApplicationWork(text, applicationWorkDraft.read(session?.id))
    const content: ContentBlock[] = [
      ...(sentText ? [{ type: 'text' as const, text: sentText }] : []),
      ...attachments,
    ]
    submitBlocks(content, referenceSelections, {
      ...(options.steer ? { steer: true } : {}),
      composer: {
        draft: originalDraft,
        inline: context.composerRuntime.getDraftReferences(),
        attachments,
        references: selectedReferences,
      },
    })
  }

  /** Submits an image-editor instruction (and optional visual guide image) through the same guarded send path. */
  function submitImageEdit(
    payload: {
      prompt: string
      guideImageBase64?: string
      guideImageMime?: 'image/png'
    },
    expectedSessionId?: string,
  ): boolean {
    const text = payload.prompt.trim()
    const session = context.current
    if (!text) return false
    if (!session || (expectedSessionId !== undefined && session.id !== expectedSessionId)) {
      context.showError(new Error(context.t('app.error.sessionChanged')))
      return false
    }
    if (
      !context.configured ||
      !context.selectedModelAvailable() ||
      context.permissionChangePending ||
      context.permissionRefreshPending ||
      context.sessionYoloEnabled === undefined ||
      !canSubmitComposer({
        connected: context.connected,
        hasSession: true,
        sending: context.submissions.sending,
        stopping: context.stopping,
        loading: context.sessionPending,
      })
    ) {
      if (!context.connected) context.showError(new Error(context.t('app.error.connectionChanged')))
      return false
    }
    const busy = context.projection?.opState !== null && context.projection?.opState !== undefined
    if (busy && context.sessionControls?.sessionId !== session.id) return false
    const content: ContentBlock[] = [{ type: 'text', text }]
    if (payload.guideImageBase64) {
      const imageBlock: ContentBlock = {
        type: 'image',
        data: payload.guideImageBase64,
        mimeType: payload.guideImageMime ?? 'image/png',
      }
      const selectedRecord = context.runtimeModels.find(
        (model) =>
          model.route === context.knownSessionModel?.route && model.id === context.knownSessionModel?.id,
      )
      if (!modelImageInputError(selectedRecord, [{ content: [imageBlock] }])) {
        try {
          decodeSafeImages([imageBlock], USER_MESSAGE_IMAGE_LIMITS)
          if (imageSubmissionFrameBytes(session.id, [...content, imageBlock], busy) <= MAX_FRAME_BYTES) {
            content.push(imageBlock)
          }
        } catch {
          // Fall back cleanly to text-only coordinates and artifact:// reference.
        }
      }
    }
    return submitBlocks(content, []) !== undefined
  }

  /**
   * The one send path. The composer and a retry of a failed turn enter here after their own
   * admission checks; everything from the content onward is shared, so a retry cannot take a
   * shortcut past the connection, permission or session guards.
   */
  function submitBlocks(
    content: ContentBlock[],
    referenceSelections: readonly ReferenceSelection[],
    options: {
      steer?: boolean
      /** Composer sends own the draft and attachments; a retry leaves them alone. */
      composer?: {
        draft: string
        inline: ComposerDraftReferences
        attachments: ReturnType<typeof context.composerRuntime.getAttachmentBlocks>
        references: readonly ReferenceCandidate[]
      }
    } = {},
  ): Promise<void> | undefined {
    const composer = options.composer
    // Composer sends pass the attachment blocks they already validated; a retry derives them from
    // the stored content so the same frame-size guard applies to both paths.
    const attachments = composer?.attachments ?? content.filter((block) => block.type !== 'text')
    const busy = context.projection?.opState !== null && context.projection?.opState !== undefined
    let session = context.current
    if (
      attachments.length > 0 &&
      imageSubmissionFrameBytes(session?.id ?? 's'.repeat(512), content, busy, referenceSelections) >
        MAX_FRAME_BYTES
    ) {
      context.showError(new Error(context.t('app.error.messageTooLarge')))
      return
    }
    const steer = busy && options.steer === true
    if (
      busy &&
      (context.sessionControls?.sessionId !== session?.id ||
        (steer && !context.sessionControls?.value.controls.steer))
    )
      return
    context.notice.setText('')
    context.notice.setKind('')
    const returnPrefix = composer && session ? `agnes-return:${session.id}:` : undefined
    const submittedReturns = returnPrefix
      ? [...context.recoveredReturns].filter((key) => key.startsWith(returnPrefix))
      : []
    const deferClear = composer && !session && context.fusion?.active
    const preview = !session && !deferClear ? composer?.draft.trim() : undefined
    const submission = context.submissions.beginComposer(!busy, preview)
    if (!submission) return
    const connectionEpoch = context.permissionConnectionEpoch
    const runtime = context.composerRuntime
    let draftKey = context.composerDraftKey
    let cleared = false
    let sendAttempted = false
    const clearComposer = () => {
      cleared = true
      const empty = { files: [], skills: [] }
      runtime.setDraft('')
      runtime.clearImageBlocks()
      runtime.restoreDraftReferences(empty)
      drafts().setReferences(empty)
      context.references.clear()
      drafts().clear()
    }
    if (composer && !deferClear) clearComposer()
    context.renderer.pinToBottom()
    context.renderControls()
    // A prompt can remain pending for the entire run. Controls follow daemon state, not this promise.
    const work = submission.run(async () => {
      session ??= await prepareComposerSession(deferClear ? { beforeOpen: clearComposer } : undefined)
      if (!context.submissions.isCurrent(submission, session))
        throw new Error(context.t('app.error.sessionChanged'))
      draftKey = context.composerDraftKey
      if (context.initialModelPending) {
        const selectedModel = context.initialModelPending
        const applied = await session.setModel({
          slot: 'primary',
          route: selectedModel.route,
          model: selectedModel.id,
          thinking: selectedModel.settings?.thinking ?? null,
          contextWindow: selectedModel.settings?.contextWindow ?? null,
        })
        if (!context.submissions.isCurrent(submission, session))
          throw new Error(context.t('app.error.sessionChanged'))
        context.modelSelectionSeq = applied.effectiveFromSeq
        context.knownSessionModel = selectedModel
        context.initialModelPending = undefined
        context.renderControls()
      }
      if (
        !context.connected ||
        connectionEpoch !== context.permissionConnectionEpoch ||
        context.permissionRefreshPending
      )
        throw new Error(context.t('app.error.connectionChanged'))
      if (context.initialPermissionPending !== undefined) {
        const selectedPermission = context.initialPermissionPending
        const enabled = yoloEnabled(selectedPermission)
        const applied = await session.setYolo(enabled)
        if (!context.submissions.isCurrent(submission, session))
          throw new Error(context.t('app.error.sessionChanged'))
        if (connectionEpoch !== context.permissionConnectionEpoch)
          throw new Error(context.t('app.error.connectionChanged'))
        context.permissionSelectionSeq = applied.effectiveFromSeq
        context.sessionYoloEnabled = enabled
        context.permissionMode = selectedPermission
        context.initialPermissionPending = undefined
      }
      if (
        !context.connected ||
        connectionEpoch !== context.permissionConnectionEpoch ||
        context.permissionRefreshPending
      )
        throw new Error(context.t('app.error.connectionChanged'))
      if (!context.submissions.isCurrent(submission, session))
        throw new Error(context.t('app.error.sessionChanged'))
      if (context.sessionYoloEnabled === undefined) throw new Error(context.t('app.error.permissionRequired'))
      if ((await session.pendingCommands()).length) {
        throw new Error(context.t('app.command.unconfirmed'))
      }
      if (!context.submissions.isCurrent(submission, session))
        throw new Error(context.t('app.error.sessionChanged'))
      sendAttempted = true
      const result = await (busy
        ? steer
          ? session.steer(content, { references: referenceSelections })
          : session.followUp(content, { references: referenceSelections })
        : session.prompt(content, {
            references: referenceSelections,
            titleLocale: context.clientModules.locale.getSnapshot() === 'zh-CN' ? 'zh-CN' : 'en',
          }))
      const submittedId = session.id
      if (
        typeof result === 'object' &&
        result.reason === 'completed' &&
        !context.sessionTitles.has(submittedId)
      )
        context.titleRefresh.start(submittedId)
      for (const key of submittedReturns) markReturnedDraftSent(key)
      if (context.submissions.isCurrent(submission)) {
        context.pendingSessionKey = undefined
        if (busy) context.live?.refresh()
      }
    })
    return work
      .catch(async (error: unknown) => {
        const tracked = unresolvedSubmission(error)
        const rpcCode = error instanceof JsonRpcError ? error.code : undefined
        const errorCode = (error as { data?: { code?: unknown } } | null)?.data?.code
        const uncertain =
          sendAttempted &&
          (rpcCode === AGNES_ERRORS.REQUEST_TIMEOUT ||
            rpcCode === AGNES_ERRORS.OUTCOME_UNKNOWN ||
            errorCode === 'UNCERTAIN' ||
            errorCode === 'OUTCOME_UNKNOWN' ||
            errorCode === 'REQUEST_TIMEOUT' ||
            (rpcCode === undefined && submission.snapshot.phase !== 'refused'))
        const recoverDraft = composer && cleared && !context.intentionalClose && !tracked
        const original = composer && { text: composer.draft, references: composer.inline }
        if (!context.submissions.isCurrent(submission)) {
          // An expired binding may only recover local text and locators after a known failure.
          if (recoverDraft && original?.text && !uncertain) {
            const store = drafts()
            // The editor can still have the old key while a new binding is being opened.
            const selected = draftKey === store.key
            if (selected && !canRecoverSelectedDraft(context, session?.id, connectionEpoch)) return
            const { recovered, showMain } = saveRecoveredDraft(store, runtime, draftKey, original, false)
            if (showMain) {
              runtime.setDraft(recovered.text)
              runtime.restoreDraftReferences(recovered.references)
            }
          }
          return
        }
        if (connectionEpoch !== context.permissionConnectionEpoch) {
          context.initialPermissionPending = undefined
          context.sessionYoloEnabled = undefined
          context.render()
        }
        let reselect = false
        if (recoverDraft && original) {
          const store = drafts()
          const { recovered, showMain } = saveRecoveredDraft(store, runtime, store.key, original, uncertain)
          reselect = recovered.reselect
          if (!showMain) {
            reselect ||=
              composer.attachments.some((block) => !fileMentionOf(block)) || composer.references.length > 0
          } else {
            if (composer.draft) runtime.setDraft(recovered.text)
            reselect = !restoreDraftAttachments(runtime, composer.attachments, error) || reselect
            if (!uncertain) {
              runtime.restoreDraftReferences(recovered.references)
              context.references.restore([...composer.references, ...context.references.getSnapshot()])
            } else reselect ||= composer.references.length > 0
          }
        }
        if (!tracked) context.showError(error)
        const feedback = session && (await showCommandFeedback(context, session).catch(context.showError))
        if (recoverDraft && !feedback && context.submissions.isCurrent(submission)) {
          const key = uncertain
            ? reselect
              ? 'app.command.unknownDraftReferences'
              : 'app.command.unknownDraft'
            : reselect
              ? 'app.command.reselectDraftReferences'
              : undefined
          if (key) {
            context.notice.setText(() => (context.submissions.isCurrent(submission) ? context.t(key) : ''))
            context.notice.setKind('warning')
          }
        }
      })
      .finally(() => {
        if (context.submissions.isCurrent(submission)) {
          context.renderControls()
          context.live?.refresh()
        }
      })
  }

  /**
   * Send a failed turn again with the input that started it. The content is that turn's last
   * principal user node, so the retry carries the same text and attachments as the original send.
   */
  function retryTurn(turn: UITurn): Promise<void> | undefined {
    if (!context.current || context.sessionPending || !context.connected) return
    if (
      !context.configured ||
      !context.selectedModelAvailable() ||
      context.permissionChangePending ||
      context.permissionRefreshPending ||
      context.sessionYoloEnabled === undefined ||
      !canSubmitComposer({
        connected: context.connected,
        hasSession: true,
        sending: context.submissions.sending,
        stopping: context.stopping,
        loading: context.sessionPending,
      })
    )
      return
    const content = retryContent(turn)
    if (!content) return
    return submitBlocks(content, [], {})
  }

  function retryContent(turn: UITurn): ContentBlock[] | undefined {
    const nodes = context.projection?.nodes ?? []
    const principal = (node: UINode): node is Extract<UINode, { kind: 'user' }> =>
      node.kind === 'user' && node.origin !== 'system'
    const own = nodes.filter((node) => turn.nodeIds.includes(node.id)).filter(principal)
    const node =
      own.at(-1) ??
      nodes
        .filter((candidate) => (candidate.seq ?? 0) <= (turn.endSeq ?? turn.startSeq))
        .filter(principal)
        .at(-1)
    return node?.content.length ? node.content : undefined
  }

  async function prepareAttachmentSession(): Promise<string> {
    if (context.current) return context.current.id
    // Opening a session for an upload clears the composer; carry the text the user already
    // typed into the new draft session instead of dropping it.
    const session = await prepareComposerSession({ carryDraft: true })
    return session.id
  }

  return {
    imageSubmissionFrameBytes,
    isPlanCommand,
    prepareComposerSession,
    retryTurn,
    submitComposer,
    submitImageEdit,
    prepareAttachmentSession,
  }
}
