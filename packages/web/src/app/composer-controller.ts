import {
  defaultLoop,
  type SessionMeta,
  storedAttachment,
  userImagePolicy,
  type WorkspaceEntry,
} from '@agnes/protocol'
import { sessionLoopSelection } from '@agnes/web-admin/admin/plugins/session-loop'
import { choiceName } from '@agnes/web-admin/settings/choices'
import { composerCommands, effectiveApplication } from '@agnes/web-client'
import type { ComposerView } from '@agnes/web-conversation/composer'
import {
  composerActionPresentation,
  composerHintPresentation,
  modelSelectAccessibleName,
  modelSelectLabel,
  shouldShowEmptyState,
} from '@agnes/web-conversation/presentation'
import { renderSessionActions } from '@agnes/web-conversation/session-actions'
import type { WorkbenchContext } from '@agnes/web-conversation/workbench'
import { shortcutLabel, shortenHome, trackPageRequest } from '@agnes/web-ui'
import type { AppSessionContext } from '../app.js'
import type { ComposerDrafts } from '../composer-drafts.js'
import { loopIdentity, updateLoopPicker } from '../loop-picker.js'
import { frontendBackendIdentity, selectedRemoteOrigin } from '../remote-frontend.js'
import { defaultPermissionLevel, defaultRecipe, permissionModeOf } from '../session-permission.js'
import { isTimelineBusy } from '../view.js'
import { renderWorkbench, unmountWorkbenchSoon } from '../workbench/dock.js'
import { currentChats } from '../workspace-picker.js'
import type { FusionView } from './fusion-composer.js'
import { FUSION_BUNDLE, FUSION_PRESET } from './fusion-selection.js'
import { onPageHide } from './global-events.js'
import { isolationNoteKey } from './isolation-note.js'
import { createSideQuestions, parseSideQuestion } from './side-question.js'
import type { Submission } from './submission-owner.js'

const FIRST_SEND_HINT_DELAY_MS = 2_000

/** Ends the progress of the session being opened, while one is. */
let endSessionRead: (() => void) | undefined

/** The picker mirrors the commands the open composer can offer. Submission still owns routing. */
export function composerSlashCommands({
  plan,
  sessionId,
  sessions,
  skills,
}: {
  plan: boolean
  sessionId: string | undefined
  sessions: readonly Pick<SessionMeta, 'sessionId' | 'parent'>[]
  skills?: boolean
}): NonNullable<ComposerView['input']['commands']> {
  const commands: NonNullable<ComposerView['input']['commands']>[number][] = []
  if (plan) commands.push('plan')
  if (sessionId && composerCommands.get('goal')) commands.push('goal')
  if (sessions.some((row) => row.sessionId === sessionId && row.parent === undefined)) commands.push('refine')
  if (skills) commands.push('skill invoke')
  if (sessionId) commands.push('btw')
  return commands
}

/** The draft's workspace chip. The managed chats workspace reads as no choice: 「Choose workspace」. */
export function composerWorkspaceView(input: {
  selected: WorkspaceEntry | undefined
  rows: readonly WorkspaceEntry[]
  current: boolean
  drafting: boolean
  disabled: boolean
  t: AppSessionContext['t']
}): ComposerView['workspace'] {
  const { selected, t } = input
  const choices = input.rows.filter((row) => row.kind !== 'chats')
  if (selected?.kind === 'chats')
    return {
      root: selected.path,
      visible: input.drafting,
      disabled: input.disabled,
      label: t('composer.workspace.select'),
      title: t('composer.workspace.select'),
      chats: true,
      choices,
    }
  const fallback = input.current ? 'composer.workspace.current' : 'composer.workspace.select'
  return {
    ...(selected?.path ? { root: selected.path, path: shortenHome(selected.path) } : {}),
    visible: input.drafting,
    disabled: input.disabled,
    label: selected?.name ?? t(fallback),
    title: selected?.path ?? t(input.current ? 'composer.workspace.currentTitle' : fallback),
    choices,
    clearable: input.drafting && !!selected && !!currentChats(input.rows),
  }
}

export function createComposerController(
  context: Pick<
    AppSessionContext,
    | 'submissions'
    | 'beginNewDraft'
    | 'client'
    | 'clientModules'
    | 'composerRuntime'
    | 'configured'
    | 'connected'
    | 'conversationRuntime'
    | 'current'
    | 'dockControlsHost'
    | 'draftBundles'
    | 'draftLoop'
    | 'draftLoopAvailable'
    | 'draftLoopEdited'
    | 'draftPreset'
    | 'draftSessionRequest'
    | 'draftingNew'
    | 'fusion'
    | 'goalHost'
    | 'knownSessionModel'
    | 'loopCatalogError'
    | 'loopCatalogPending'
    | 'modelChangePending'
    | 'modelDefaults'
    | 'newSessionCatalog'
    | 'notice'
    | 'openNewSessionDialog'
    | 'pendingSessionKey'
    | 'permissionChangePending'
    | 'permissionMode'
    | 'permissionRefreshPending'
    | 'projection'
    | 'readOnly'
    | 'recoveryDisabled'
    | 'references'
    | 'renderNewSessionControls'
    | 'run'
    | 'runtimeCatalog'
    | 'runtimeModels'
    | 'selectedModelAvailable'
    | 'selectedWorkspace'
    | 'sessionControls'
    | 'sessionIsolation'
    | 'sessionPending'
    | 'sessionRows'
    | 'sessionBinding'
    | 'sessionYoloEnabled'
    | 'settingsText'
    | 'stopping'
    | 'submitComposer'
    | 'syncDraftPermission'
    | 't'
    | 'topbarRuntime'
    | 'tracePanel'
    | 'updateSidebar'
    | 'workspaceRows'
  >,
  resumeDeferredReturns: () => void,
  drafts: () => Pick<ComposerDrafts, 'readWithReferences'>,
  runtimePlatform?: () => string | undefined,
) {
  const side = createSideQuestions(
    context,
    () => {
      if (parseSideQuestion(context.composerRuntime.getDraft()) === undefined) resumeDeferredReturns()
      renderControls()
    },
    () => {
      const draft = drafts().readWithReferences()
      context.composerRuntime.setDraft(draft.text)
      context.composerRuntime.restoreDraftReferences(draft.references)
    },
  )
  function renderControls(): void {
    renderControlState('all')
  }

  // The same submission moves from the draft to the new session. Keep its original
  // deadline across that handoff, but start a fresh delay even for a retry of identical text.
  let firstSend: Submission | undefined
  let hintTimer: ReturnType<typeof setTimeout> | undefined
  onPageHide(() => clearTimeout(hintTimer))
  function syncFirstSend(): void {
    const next = context.submissions.firstPrompt ? context.submissions.currentComposer : undefined
    if (next === firstSend) return
    clearTimeout(hintTimer)
    firstSend = next
    if (!next) return
    hintTimer = setTimeout(() => {
      if (next !== context.submissions.currentComposer || !context.submissions.firstPrompt) return
      hintTimer = undefined
      renderControlState('draft')
    }, FIRST_SEND_HINT_DELAY_MS)
  }

  function renderControlState(scope: 'all' | 'draft'): void {
    syncFirstSend()
    const openingSession = context.sessionPending && !firstSend
    renderSessionChrome(openingSession)
    const view = readComposerView()
    updateDraftComposition()
    context.composerRuntime.render(view)
    // Draft edits refresh composer affordances without rebuilding sidebar snapshots.
    if (scope === 'all') context.updateSidebar()
    if (openingSession) {
      context.topbarRuntime.setStatus(context.t('topbar.preparing'), 'loading')
    }
    context.conversationRuntime.setEmptyStateVisible(!firstSend && shouldShowEmptyState(context.projection))
    context.renderNewSessionControls()
  }

  function renderSessionChrome(openingSession: boolean): void {
    const remoteOrigin = selectedRemoteOrigin()
    const workbench: WorkbenchContext = {
      terminalBackend: {
        platform: runtimePlatform?.() ?? context.runtimeCatalog?.security?.platform.os,
        remoteOrigin,
        backend: frontendBackendIdentity(),
      },
      session: context.draftingNew || context.sessionPending ? undefined : context.current,
      timeline: context.draftingNew || context.sessionPending ? undefined : context.projection,
      disabled:
        !context.connected || context.sessionPending || context.submissions.sending || context.stopping,
      // A workbench path becomes a file chip at the caret, sent as a link to its absolute path.
      mention: (path, directory = false) => {
        const root = context.selectedWorkspace?.path
        const absolute =
          path.startsWith('/') || /^[A-Za-z]:[\\/]/u.test(path) || !root
            ? path
            : `${root.replace(/[\\/]+$/u, '')}/${path.replace(/^\.?\//u, '')}`
        const name = absolute.split(/[\\/]/u).filter(Boolean).at(-1) ?? absolute
        context.composerRuntime.mention({ path: absolute, name, directory })
        context.composerRuntime.focus()
      },
      command: (command) => {
        context.composerRuntime.setDraft(command)
        context.submitComposer()
      },
    }
    if (context.selectedWorkspace) workbench.workspace = context.selectedWorkspace
    const dockHost = context.dockControlsHost
    if (dockHost) {
      dockHost.hidden = !workbench.session
      if (workbench.session)
        renderWorkbench(dockHost, {
          t: context.t,
          resources: context.clientModules.resources,
          session: context.clientModules.session,
          data: workbench,
          openRecord: (sessionId, callSeq, resultSeq) => {
            if (context.current?.id !== sessionId) return false
            context.tracePanel.setOpen(true)
            const selected = context.tracePanel.selectTool?.(sessionId, callSeq, resultSeq) ?? false
            document.getElementById('view-trace')?.focus()
            return selected
          },
        })
      else unmountWorkbenchSoon(dockHost)
    }
    renderSessionActions(
      context.goalHost,
      context.draftingNew ? undefined : context.projection,
      !context.connected || context.sessionPending || context.submissions.sending || context.stopping,
      (command) => {
        context.composerRuntime.setDraft(command)
        context.submitComposer()
      },
      context.t,
    )
    // The top bar names the Agent bound to the selected session.
    const sessionLoop = workbench.session
      ? (sessionLoopSelection(context.projection) ?? sessionLoopSelection(workbench.session))
      : undefined
    const loopEntry =
      sessionLoop &&
      context.newSessionCatalog?.loops.find((entry) => loopIdentity(entry) === loopIdentity(sessionLoop))
    context.topbarRuntime.setAgent(
      sessionLoop ? choiceName(loopEntry ?? { id: sessionLoop.id }, context.t) : undefined,
    )
    context.topbarRuntime.setSession(workbench.session?.id ?? context.readOnly?.id)
    // Dim only the previous selection, not the new readable preview awaiting execution admission.
    const displayedSession = context.current?.id ?? context.readOnly?.id
    document.body.classList.toggle(
      'session-switching',
      openingSession && (!displayedSession || context.projection?.sessionId !== displayedSession),
    )
    // Opening a session is a page-level read: the top progress bar runs until it is ready.
    if (openingSession && !endSessionRead)
      void trackPageRequest(
        new Promise<void>((resolve) => {
          endSessionRead = resolve
        }),
      )
    else if (!openingSession && endSessionRead) {
      endSessionRead()
      endSessionRead = undefined
    }
  }

  function readComposerView(): ComposerView {
    const busy = isTimelineBusy(context.projection)
    const images = context.composerRuntime.getAttachmentBlocks()
    const hasInput =
      context.composerRuntime.getDraft().trim().length > 0 ||
      images.length > 0 ||
      context.references.getSnapshot().length > 0
    const initialSubmissionPending = context.submissions.sending && context.pendingSessionKey !== undefined
    const action = composerActionPresentation(
      { busy, loading: context.sessionPending && !firstSend, sending: context.submissions.sending },
      context.t,
    )
    context.notice.disableRecovery(context.recoveryDisabled())

    const access = composerAccess(busy, initialSubmissionPending)
    const turn = composerTurnState(busy)
    const input = composerInput(access, turn)
    const fusion = context.fusion.view(context, renderControls)
    const model = composerModel(fusion, access.selectorsDisabled, busy)
    const imageCount = images.filter(
      (block) => block.type === 'image' || (storedAttachment(block) && block.attachment.image),
    ).length
    const imageUnsupported =
      imageCount > 0 && (!model.imagePolicy.supported || imageCount > model.imagePolicy.maxCount)
    const queueAction = context.submissions.queueAction
    const view: ComposerView = {
      ...composerTurnControls(turn, queueAction),
      connected: context.connected,
      configured: context.configured,
      readOnly: !!context.readOnly,
      hasSession: context.current !== undefined || context.draftingNew || context.readOnly !== undefined,
      hint: composerHint(turn, access.permissionUnknown, model, imageUnsupported),
      input,
      loading: context.sessionPending,
      model: model.picker,
      ...(model.settings ? { modelSettings: model.settings } : {}),
      imagePolicy: model.imagePolicy,
      permission: composerPermission(access),
      queue: composerQueue(turn, access.permissionUnknown, queueAction),
      sending: context.submissions.sending,
      send: {
        ...action,
        disabled: turnSendDisabled(access, turn, hasInput, imageUnsupported),
      },
      stopping: context.stopping,
      usage: context.projection?.usage,
      workspace: composerWorkspaceView({
        selected: context.selectedWorkspace,
        rows: context.workspaceRows,
        current: Boolean(context.current),
        drafting: !context.readOnly && (!context.current || context.draftingNew),
        disabled: !context.connected || context.submissions.sending || context.sessionPending,
        t: context.t,
      }),
    }
    applySendMode(view, access)
    return view
  }

  function composerAccess(busy: boolean, initialSubmissionPending: boolean) {
    const hasEditableSession = !!context.current || context.draftingNew
    return {
      canStartDraft:
        context.draftingNew &&
        context.selectedWorkspace?.available === true &&
        context.selectedWorkspace.managedRole !== 'legacy',
      inputDisabled:
        !context.connected ||
        (!hasEditableSession && !(context.sessionPending && context.sessionBinding.targetId)) ||
        context.stopping ||
        (!!context.readOnly && !context.sessionPending) ||
        initialSubmissionPending,
      selectorsDisabled:
        !context.connected ||
        !hasEditableSession ||
        busy ||
        context.sessionPending ||
        initialSubmissionPending,
      permissionUnknown:
        context.current !== undefined &&
        (context.permissionRefreshPending || context.sessionYoloEnabled === undefined),
    }
  }

  function composerTurnState(busy: boolean) {
    const controlsMatch = context.sessionControls?.sessionId === context.current?.id
    return {
      busy,
      controlsMatch,
      controls: controlsMatch ? context.sessionControls?.value : undefined,
      locked: !context.connected || context.sessionPending || context.stopping,
    }
  }

  function composerInput(
    access: ReturnType<typeof composerAccess>,
    turn: ReturnType<typeof composerTurnState>,
  ): ComposerView['input'] {
    const session = context.draftingNew ? undefined : context.current
    const sessionId = session?.id
    const commands =
      access.inputDisabled || context.readOnly || context.sessionPending
        ? []
        : composerSlashCommands({
            plan: sessionId ? !!context.selectedWorkspace?.path : access.canStartDraft,
            sessionId,
            sessions: context.sessionRows,
            skills: Boolean(sessionId || access.canStartDraft),
          })
    const lastTurn = context.projection?.turns.at(-1)
    const hintScope =
      session && !context.readOnly && !context.sessionPending && lastTurn
        ? {
            sessionId: session.id,
            turn: lastTurn.turn,
            completed: !turn.busy && lastTurn.reason === 'completed',
          }
        : undefined
    let placeholder: string
    if (!turn.busy || context.readOnly) {
      placeholder = context.t(
        commands.length ? 'composer.placeholder.idle' : 'composer.placeholder.idleNoCommands',
      )
    } else if (turn.controls?.paused === true) {
      placeholder = context.t('composer.placeholder.paused')
    } else {
      placeholder = context.t('composer.placeholder.busy', { shortcut: shortcutLabel(['mod', 'enter']) })
    }
    return {
      ...(hintScope ? { hintScope } : {}),
      exampleHint: context.draftingNew && !context.readOnly,
      disabled: access.inputDisabled,
      commands,
      placeholder,
    }
  }

  function composerModel(fusion: FusionView | undefined, selectorsDisabled: boolean, busy: boolean) {
    const known = context.knownSessionModel
    const selected = context.fusion.active ? context.fusion.planner : known
    const selectedRecord = context.runtimeModels.find(
      (record) => record.route === selected?.route && record.id === selected?.id,
    )
    const ownRecord = context.fusion.active ? undefined : selectedRecord
    const displayed = known && { ...known, ...(ownRecord?.name ? { name: ownRecord.name } : {}) }
    const picker: ComposerView['model'] & { fusion?: FusionView } = {
      ...(fusion ? { fusion } : {}),
      auxiliaryAvailable: !!context.current,
      accessibleName: modelSelectAccessibleName(displayed, context.t),
      disabled: selectorsDisabled || (!context.runtimeModels.length && !context.fusion.active),
      // A running reply is the one temporary lock worth explaining on the trigger.
      ...(context.connected && busy ? { disabledReason: context.t('settings.modelPicker.busy') } : {}),
      label: modelSelectLabel(displayed, context.t),
      options: context.runtimeModels,
      pending: context.modelChangePending,
      ...(known ? { selected: known } : {}),
    }
    return {
      selected,
      fallback: context.fusion.locked ? undefined : context.runtimeModels[0],
      imagePolicy: userImagePolicy(selectedRecord),
      picker,
      settings:
        known && ownRecord?.contextWindow
          ? {
              settings: known.settings ?? context.modelDefaults(known).settings ?? {},
              contextWindow: ownRecord.contextWindow,
              thinkingLevelMap: ownRecord.thinkingLevelMap,
            }
          : undefined,
    }
  }

  function composerHint(
    turn: ReturnType<typeof composerTurnState>,
    permissionUnknown: boolean,
    model: ReturnType<typeof composerModel>,
    imageUnsupported: boolean,
  ): ComposerView['hint'] {
    if (firstSend && context.connected)
      return { kind: 'state', text: hintTimer === undefined ? context.t('composer.hint.sending') : '' }
    if (context.sessionPending) return { kind: 'state', text: context.t('composer.action.preparing') }
    if (context.readOnly) return { kind: 'state', text: context.t('composer.hint.readOnly') }
    if (turn.busy && !turn.controlsMatch)
      return { kind: 'state', text: context.t('composer.control.syncing') }
    // The queue tray explains when queued messages arrive.
    if (turn.busy && !permissionUnknown) return { kind: 'state', text: '' }
    if (permissionUnknown) {
      return {
        kind: 'state',
        text: context.t(
          context.permissionRefreshPending
            ? 'composer.hint.permissionSyncing'
            : 'composer.hint.permissionRequired',
        ),
      }
    }
    if (
      (model.selected || (context.draftingNew && context.fusion.active && !model.picker.fusion?.loading)) &&
      !context.selectedModelAvailable()
    ) {
      const fallback = model.fallback
      if (!fallback) return { kind: 'state', text: context.t('composer.hint.modelUnavailable') }
      return {
        kind: 'state',
        text: context.t('composer.hint.modelGone'),
        action: {
          label: context.t('composer.hint.useModel', {
            model: fallback.label ? `${fallback.label} · ${fallback.id}` : fallback.id,
          }),
          model: fallback,
        },
      }
    }
    if (imageUnsupported) return { kind: 'state', text: context.t('composer.hint.imageUnsupported') }
    return composerHintPresentation(
      {
        connected: context.connected,
        configured: context.configured,
        hasSession: context.current !== undefined || context.draftingNew,
        busy: turn.busy,
        stopping: context.stopping,
        loading: context.sessionPending,
      },
      context.t,
    )
  }

  function composerPermission(access: ReturnType<typeof composerAccess>): ComposerView['permission'] {
    const isolationNote = isolationNoteKey({
      connected: context.connected,
      os: context.runtimeCatalog?.security?.platform.os,
      draftingNew: context.draftingNew,
      currentId: context.current?.id,
      isolation: context.sessionIsolation,
    })
    return {
      ...(isolationNote ? { isolationNote: context.t(isolationNote) } : {}),
      disabled: access.selectorsDisabled || context.permissionRefreshPending,
      pending: context.permissionChangePending || context.permissionRefreshPending,
      selected: access.permissionUnknown ? null : context.permissionMode,
      // Only a Host that lists permission levels says which one is the default.
      ...(context.runtimeCatalog?.permissions
        ? {
            defaultMode: permissionModeOf(
              defaultPermissionLevel(context.newSessionCatalog?.defaults, context.runtimeCatalog),
            ),
          }
        : {}),
    }
  }

  function composerTurnControls(
    turn: ReturnType<typeof composerTurnState>,
    queueAction: AppSessionContext['submissions']['queueAction'],
  ): Pick<ComposerView, 'cancel' | 'children' | 'childrenDisabled' | 'controls'> {
    const disabled = turn.locked || !turn.busy
    return {
      cancel: {
        disabled: disabled || (queueAction?.kind === 'sendNow' && queueAction.pending),
        hidden: !turn.busy && !context.stopping,
        label: context.t(context.stopping ? 'composer.cancel.stopping' : 'composer.cancel.stop'),
      },
      children: !effectiveApplication()?.workbench ? (turn.controls?.children ?? []) : [],
      childrenDisabled: turn.locked,
      controls: {
        paused: turn.controls?.paused === true,
        pending: context.submissions.controlPending,
        disabled,
        pauseSupported: turn.controls?.controls.pause === true,
        interruptSupported: turn.controls?.controls.interrupt === true,
        reason: context.t(turn.controlsMatch ? 'composer.control.unsupported' : 'composer.control.syncing'),
      },
    }
  }

  function composerQueue(
    turn: ReturnType<typeof composerTurnState>,
    permissionUnknown: boolean,
    action: AppSessionContext['submissions']['queueAction'],
  ): NonNullable<ComposerView['queue']> {
    const queue: NonNullable<ComposerView['queue']> = {
      items: composerQueueItems(turn.busy),
      interruptSupported: turn.controls?.controls.interrupt === true,
      promoteSupported: turn.controls?.controls.steer === true,
      reason: context.t('composer.control.unsupported'),
      removeDisabled: turn.locked || !context.current || action?.pending === true,
      disabled:
        !context.connected ||
        !context.configured ||
        !context.selectedModelAvailable() ||
        !context.current ||
        context.sessionPending ||
        context.stopping ||
        context.permissionChangePending ||
        permissionUnknown ||
        action?.pending === true,
    }
    if (action?.pending) {
      if (action.kind === 'sendNow') queue.sending = action.itemId
      else if (action.kind === 'promote') queue.promoting = action.itemId
      else queue.removing = action.itemId
    }
    if (action?.error) queue.error = action.error
    return queue
  }

  function composerQueueItems(busy: boolean): NonNullable<ComposerView['queue']>['items'] {
    const projection = context.projection
    if (!context.current || projection?.sessionId !== context.current.id) return []
    return (projection.pendingInputs ?? []).flatMap((item, index) => {
      const pending = context.sessionControls?.value.pending.find(
        (candidate) => candidate.itemId === item.itemId,
      )
      // An idle session's prompt reaches the inbox before turn/start and may precede its controls.
      if (context.submissions.sending && !busy && index === 0 && (!pending || pending.kind === 'prompt'))
        return []
      return {
        ...item,
        ...(pending?.kind ? { kind: pending.kind } : {}),
        editText:
          pending?.content
            .filter((block) => block.type === 'text')
            .map((block) => block.text)
            .join('\n') ?? item.preview,
      }
    })
  }

  function turnSendDisabled(
    access: ReturnType<typeof composerAccess>,
    turn: ReturnType<typeof composerTurnState>,
    hasInput: boolean,
    imageUnsupported: boolean,
  ): boolean {
    return (
      !context.connected ||
      !context.configured ||
      !context.selectedModelAvailable() ||
      (!context.current && !access.canStartDraft) ||
      !hasInput ||
      // While the agent runs, Enter queues a message; that needs only this session's controls.
      (turn.busy && !turn.controlsMatch) ||
      context.composerRuntime.hasPendingImages() ||
      imageUnsupported ||
      context.submissions.sending ||
      context.stopping ||
      context.sessionPending ||
      context.permissionChangePending ||
      access.permissionUnknown
    )
  }

  function applySendMode(view: ComposerView, access: ReturnType<typeof composerAccess>): void {
    const sideView = side.read()
    if (sideView) view.side = sideView
    if (parseSideQuestion(context.composerRuntime.getDraft()) !== undefined) {
      const label = context.t('composer.side.send')
      view.send = {
        disabled:
          access.inputDisabled ||
          !context.configured ||
          !context.selectedModelAvailable() ||
          !!sideView?.busy ||
          context.sessionPending ||
          context.permissionChangePending ||
          access.permissionUnknown,
        label,
        title: label,
        mode: view.send.mode,
      }
    }
    if (context.draftingNew) {
      const loopAvailable = context.draftLoopAvailable()
      // A level the deployment refuses, or one an older Host cannot apply to the recipe, is not sent.
      const request = context.draftSessionRequest()
      const catalogPending = context.loopCatalogPending
      const missingBundle = context.draftBundles.some(
        (id) => !context.runtimeCatalog?.bundles?.some((bundle) => bundle.id === id),
      )
      if (!loopAvailable || !request || catalogPending || missingBundle) view.send.disabled = true
    }
  }

  function updateDraftComposition(): void {
    const adminLoop = context.newSessionCatalog && defaultLoop(context.newSessionCatalog.defaults)
    updateLoopPicker({
      visible: context.draftingNew && !context.fusion.active,
      disabled:
        !context.connected ||
        context.submissions.sending ||
        context.sessionPending ||
        context.loopCatalogPending,
      loops: context.newSessionCatalog?.loops ?? [],
      resolvedLoop: adminLoop ?? context.newSessionCatalog?.composition?.loop,
      loopSource: adminLoop
        ? { layer: 'admin', name: 'session-defaults' }
        : context.newSessionCatalog?.composition?.source,
      ...(context.draftLoop ? { selected: context.draftLoop } : {}),
      ...(context.loopCatalogError ? { error: context.t('composer.loop.loadFailed') } : {}),
      label: context.t('composer.loop.select'),
      inherited: context.t('composer.loop.inherited'),
      unavailable: context.t('composer.loop.unavailable'),
      onSelect(loop) {
        if (!context.draftingNew || context.submissions.sending || context.sessionPending) return
        context.draftLoop = loop
        context.draftLoopEdited = true
        renderControls()
      },
      ...(context.runtimeCatalog
        ? { presets: context.runtimeCatalog.presets.filter((entry) => entry.id !== FUSION_PRESET) }
        : {}),
      bundles: context.runtimeCatalog?.bundles?.filter((entry) => entry.id !== FUSION_BUNDLE) ?? [],
      selectedBundles: context.draftBundles,
      bundlesLabel: context.settingsText('sessionBundles'),
      onBundles(bundles) {
        if (!context.draftingNew || context.submissions.sending || context.sessionPending) return
        context.draftBundles = bundles
        renderControls()
      },
      preset: context.draftPreset,
      inheritedPreset: defaultRecipe(context.newSessionCatalog?.defaults, context.runtimeCatalog),
      presetLabel: context.settingsText('presets'),
      onPreset(preset) {
        // The recipe never changes the chosen permission level.
        context.draftPreset = preset
        context.syncDraftPermission()
        renderControls()
      },
    })
  }

  function handleComposerWorkspace(): void {
    context.run(async () => {
      if (!context.draftingNew) await context.beginNewDraft()
      context.openNewSessionDialog()
    })
  }

  function handleComposerDraftChange(value: string): void {
    if (parseSideQuestion(value) === undefined) resumeDeferredReturns()
    renderControlState('draft')
  }

  return {
    renderControls,
    handleComposerWorkspace,
    handleComposerDraftChange,
    submitSideQuestion: side.submit,
    closeSideQuestion: side.close,
  }
}
