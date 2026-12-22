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
import { loopIdentity, updateLoopPicker } from '../loop-picker.js'
import { frontendBackendIdentity, selectedRemoteOrigin } from '../remote-frontend.js'
import { defaultPermissionLevel, defaultRecipe, permissionModeOf } from '../session-permission.js'
import { webView } from '../view.js'
import { renderWorkbench, unmountWorkbenchSoon } from '../workbench/dock.js'
import { currentChats } from '../workspace-picker.js'
import { FUSION_BUNDLE, FUSION_PRESET } from './fusion-selection.js'
import { isolationNoteKey } from './isolation-note.js'
import { createSideQuestions, parseSideQuestion } from './side-question.js'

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
    | 'composerDraftKey'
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
  runtimePlatform?: () => string | undefined,
) {
  const side = createSideQuestions(context, () => {
    if (!context.composerRuntime.getDraft()) resumeDeferredReturns()
    renderControls()
  })
  function renderControls(): void {
    renderControlState('all')
  }

  function renderControlState(scope: 'all' | 'draft'): void {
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
      context.sessionPending && (!displayedSession || context.projection?.sessionId !== displayedSession),
    )
    // Opening a session is a page-level read: the top progress bar runs until it is ready.
    if (context.sessionPending && !endSessionRead)
      void trackPageRequest(
        new Promise<void>((resolve) => {
          endSessionRead = resolve
        }),
      )
    else if (!context.sessionPending && endSessionRead) {
      endSessionRead()
      endSessionRead = undefined
    }
    const available = context.connected
    const lastTurn = context.projection?.turns.at(-1)
    const busy = context.projection ? webView(context.projection, undefined, context.t).busy : false
    const images = context.composerRuntime.getAttachmentBlocks()
    const hasInput =
      context.composerRuntime.getDraft().trim().length > 0 ||
      images.length > 0 ||
      context.references.getSnapshot().length > 0
    const initialSubmissionPending = context.submissions.sending && context.pendingSessionKey !== undefined
    const action = composerActionPresentation(
      { busy, loading: context.sessionPending, sending: context.submissions.sending },
      context.t,
    )
    context.notice.disableRecovery(context.recoveryDisabled())
    const canStartDraft =
      context.draftingNew &&
      context.selectedWorkspace?.available === true &&
      context.selectedWorkspace.managedRole !== 'legacy'
    const inputDisabled =
      !available ||
      (!context.current &&
        !context.draftingNew &&
        !(context.sessionPending && context.sessionBinding.targetId)) ||
      context.stopping ||
      (!!context.readOnly && !context.sessionPending) ||
      initialSubmissionPending
    const sessionId = !context.draftingNew ? context.current?.id : undefined
    const commands =
      inputDisabled || context.readOnly || context.sessionPending
        ? []
        : composerSlashCommands({
            plan: sessionId ? !!context.selectedWorkspace?.path : canStartDraft,
            sessionId,
            sessions: context.sessionRows,
            skills: Boolean(sessionId || canStartDraft),
          })
    const permissionUnknown =
      context.current !== undefined &&
      (context.permissionRefreshPending || context.sessionYoloEnabled === undefined)
    // When the session's model is gone, the first model the configured accounts offer is the way on.
    const fusion = context.fusion.view(context, renderControls)
    const selected = context.fusion.active ? context.fusion.planner : context.knownSessionModel
    const fallbackModel = context.fusion.locked ? undefined : context.runtimeModels[0]
    const isolationNote = isolationNoteKey({
      connected: context.connected,
      os: context.runtimeCatalog?.security?.platform.os,
      draftingNew: context.draftingNew,
      currentId: context.current?.id,
      isolation: context.sessionIsolation,
    })
    const selectedRecord = context.runtimeModels.find(
      (m) => m.route === selected?.route && m.id === selected?.id,
    )
    const ownRecord = context.fusion.active ? undefined : selectedRecord
    const displayedModel = context.knownSessionModel && {
      ...context.knownSessionModel,
      ...(ownRecord?.name ? { name: ownRecord.name } : {}),
    }
    const count = images.filter(
      (b) => b.type === 'image' || (storedAttachment(b) && b.attachment.image),
    ).length
    const policy = userImagePolicy(selectedRecord)
    const imageUnsupported = count > 0 && (!policy.supported || count > policy.maxCount)
    const queueAction = context.submissions.queueAction
    const composerView: ComposerView = {
      imagePolicy: userImagePolicy(selectedRecord),
      cancel: {
        disabled:
          !context.connected ||
          !busy ||
          context.stopping ||
          context.sessionPending ||
          (queueAction?.kind === 'sendNow' && queueAction.pending),
        hidden: !busy && !context.stopping,
        label: context.stopping ? context.t('composer.cancel.stopping') : context.t('composer.cancel.stop'),
      },
      children:
        !effectiveApplication()?.workbench && context.sessionControls?.sessionId === context.current?.id
          ? (context.sessionControls?.value.children ?? [])
          : [],
      childrenDisabled: !context.connected || context.sessionPending || context.stopping,
      controls: {
        paused:
          context.sessionControls?.sessionId === context.current?.id &&
          context.sessionControls?.value.paused === true,
        pending: context.submissions.controlPending,
        disabled: !context.connected || !busy || context.sessionPending || context.stopping,
        pauseSupported:
          context.sessionControls?.sessionId === context.current?.id &&
          context.sessionControls?.value.controls.pause === true,
        interruptSupported:
          context.sessionControls?.sessionId === context.current?.id &&
          context.sessionControls?.value.controls.interrupt === true,
        reason: context.t(
          context.sessionControls?.sessionId === context.current?.id
            ? 'composer.control.unsupported'
            : 'composer.control.syncing',
        ),
      },
      connected: context.connected,
      configured: context.configured,
      readOnly: !!context.readOnly,
      hasSession: context.current !== undefined || context.draftingNew || context.readOnly !== undefined,
      hint: context.sessionPending
        ? { kind: 'state', text: context.t('composer.action.preparing') }
        : context.readOnly
          ? {
              kind: 'state',
              text: context.t('composer.hint.readOnly'),
            }
          : busy && context.sessionControls?.sessionId !== context.current?.id
            ? { kind: 'state', text: context.t('composer.control.syncing') }
            : busy && !permissionUnknown
              ? // When queued messages arrive is said by the queue tray, not by a line under the input.
                { kind: 'state', text: '' }
              : permissionUnknown
                ? {
                    kind: 'state',
                    text: context.permissionRefreshPending
                      ? context.t('composer.hint.permissionSyncing')
                      : context.t('composer.hint.permissionRequired'),
                  }
                : (selected || (context.draftingNew && context.fusion.active && !fusion?.loading)) &&
                    !context.selectedModelAvailable()
                  ? fallbackModel
                    ? {
                        kind: 'state',
                        text: context.t('composer.hint.modelGone'),
                        action: {
                          label: context.t('composer.hint.useModel', {
                            model: fallbackModel.label
                              ? `${fallbackModel.label} · ${fallbackModel.id}`
                              : fallbackModel.id,
                          }),
                          model: fallbackModel,
                        },
                      }
                    : { kind: 'state', text: context.t('composer.hint.modelUnavailable') }
                  : imageUnsupported
                    ? { kind: 'state', text: context.t('composer.hint.imageUnsupported') }
                    : composerHintPresentation(
                        {
                          connected: context.connected,
                          configured: context.configured,
                          hasSession: context.current !== undefined || context.draftingNew,
                          busy,
                          stopping: context.stopping,
                          loading: context.sessionPending,
                        },
                        context.t,
                      ),
      input: {
        ...(!context.draftingNew &&
        !context.readOnly &&
        !context.sessionPending &&
        context.current &&
        lastTurn
          ? {
              hintScope: {
                sessionId: context.current.id,
                turn: lastTurn.turn,
                completed: !busy && lastTurn.reason === 'completed',
              },
            }
          : {}),
        exampleHint: context.draftingNew && !context.readOnly,
        disabled: inputDisabled,
        commands,
        placeholder:
          busy && !context.readOnly
            ? context.sessionControls?.sessionId === context.current?.id &&
              context.sessionControls?.value.paused === true
              ? context.t('composer.placeholder.paused')
              : context.t('composer.placeholder.busy', { shortcut: shortcutLabel(['mod', 'enter']) })
            : context.t(
                commands.length ? 'composer.placeholder.idle' : 'composer.placeholder.idleNoCommands',
              ),
      },
      loading: context.sessionPending,
      model: {
        ...(fusion ? { fusion } : {}),
        auxiliaryAvailable: !!context.current,
        accessibleName: modelSelectAccessibleName(displayedModel, context.t),
        disabled:
          !available ||
          (!context.current && !context.draftingNew) ||
          busy ||
          context.sessionPending ||
          initialSubmissionPending ||
          (!context.runtimeModels.length && !context.fusion.active),
        // A running reply is the one temporary lock worth explaining on the trigger.
        ...(available && busy ? { disabledReason: context.t('settings.modelPicker.busy') } : {}),
        label: modelSelectLabel(displayedModel, context.t),
        options: context.runtimeModels,
        pending: context.modelChangePending,
        ...(context.knownSessionModel ? { selected: context.knownSessionModel } : {}),
      },
      ...(context.knownSessionModel && ownRecord?.contextWindow
        ? {
            modelSettings: {
              settings:
                context.knownSessionModel.settings ??
                context.modelDefaults(context.knownSessionModel).settings ??
                {},
              contextWindow: ownRecord.contextWindow,
              thinkingLevelMap: ownRecord.thinkingLevelMap,
            },
          }
        : {}),
      permission: {
        ...(isolationNote ? { isolationNote: context.t(isolationNote) } : {}),
        disabled:
          !available ||
          (!context.current && !context.draftingNew) ||
          busy ||
          context.sessionPending ||
          initialSubmissionPending ||
          context.permissionRefreshPending,
        pending: context.permissionChangePending || context.permissionRefreshPending,
        selected: permissionUnknown ? null : context.permissionMode,
        // Only a Host that lists permission levels says which one is the default.
        ...(context.runtimeCatalog?.permissions
          ? {
              defaultMode: permissionModeOf(
                defaultPermissionLevel(context.newSessionCatalog?.defaults, context.runtimeCatalog),
              ),
            }
          : {}),
      },
      queue: {
        items:
          context.current && context.projection?.sessionId === context.current.id
            ? (context.projection.pendingInputs ?? []).flatMap((item, index) => {
                const pending = context.sessionControls?.value.pending.find(
                  (candidate) => candidate.itemId === item.itemId,
                )
                // An idle session's prompt reaches the inbox before turn/start and may precede its controls.
                if (
                  context.submissions.sending &&
                  !busy &&
                  index === 0 &&
                  (!pending || pending.kind === 'prompt')
                )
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
            : [],
        interruptSupported:
          context.sessionControls?.sessionId === context.current?.id &&
          context.sessionControls?.value.controls.interrupt === true,
        promoteSupported:
          context.sessionControls?.sessionId === context.current?.id &&
          context.sessionControls?.value.controls.steer === true,
        reason: context.t('composer.control.unsupported'),
        removeDisabled:
          !available ||
          !context.current ||
          context.sessionPending ||
          context.stopping ||
          queueAction?.pending === true,
        disabled:
          !available ||
          !context.configured ||
          !context.selectedModelAvailable() ||
          !context.current ||
          context.sessionPending ||
          context.stopping ||
          context.permissionChangePending ||
          permissionUnknown ||
          queueAction?.pending === true,
        ...(queueAction
          ? {
              ...(queueAction.pending
                ? queueAction.kind === 'sendNow'
                  ? { sending: queueAction.itemId }
                  : queueAction.kind === 'promote'
                    ? { promoting: queueAction.itemId }
                    : { removing: queueAction.itemId }
                : {}),
              ...(queueAction.error ? { error: queueAction.error } : {}),
            }
          : {}),
      },
      sending: context.submissions.sending,
      send: {
        disabled:
          !available ||
          !context.configured ||
          !context.selectedModelAvailable() ||
          (!context.current && !canStartDraft) ||
          !hasInput ||
          // While the agent runs, Enter queues a message; that needs only this session's controls.
          (busy && context.sessionControls?.sessionId !== context.current?.id) ||
          context.composerRuntime.hasPendingImages() ||
          Boolean(imageUnsupported) ||
          context.submissions.sending ||
          context.stopping ||
          context.sessionPending ||
          context.permissionChangePending ||
          permissionUnknown,
        label: action.label,
        mode: action.mode,
        title: action.title,
      },
      stopping: context.stopping,
      usage: context.projection?.usage,
      workspace: composerWorkspaceView({
        selected: context.selectedWorkspace,
        rows: context.workspaceRows,
        current: Boolean(context.current),
        drafting: !context.readOnly && (!context.current || context.draftingNew),
        disabled: !available || context.submissions.sending || context.sessionPending,
        t: context.t,
      }),
    }
    const sideView = side.read()
    if (sideView) composerView.side = sideView
    if (parseSideQuestion(context.composerRuntime.getDraft()) !== undefined) {
      const label = context.t('composer.side.send')
      composerView.send = {
        disabled:
          inputDisabled ||
          !context.configured ||
          !context.selectedModelAvailable() ||
          !!sideView?.busy ||
          context.sessionPending ||
          context.permissionChangePending ||
          permissionUnknown,
        label,
        title: label,
        mode: action.mode,
      }
    }
    if (context.draftingNew && !context.draftLoopAvailable()) composerView.send.disabled = true
    // A level the deployment refuses, or one an older Host cannot apply to the recipe, is not sent.
    if (context.draftingNew && !context.draftSessionRequest()) composerView.send.disabled = true
    if (context.draftingNew && context.loopCatalogPending) composerView.send.disabled = true
    if (
      context.draftingNew &&
      context.draftBundles.some((id) => !context.runtimeCatalog?.bundles?.some((bundle) => bundle.id === id))
    )
      composerView.send.disabled = true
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
    context.composerRuntime.render(composerView)
    if (scope === 'all') context.updateSidebar()
    if (context.sessionPending) {
      context.topbarRuntime.setStatus(context.t('topbar.preparing'), 'loading')
    }
    context.conversationRuntime.setEmptyStateVisible(shouldShowEmptyState(context.projection))
    context.renderNewSessionControls()
  }

  function handleComposerWorkspace(): void {
    context.run(async () => {
      if (!context.draftingNew) await context.beginNewDraft()
      context.openNewSessionDialog()
    })
  }

  function handleComposerDraftChange(value: string): void {
    const mainDraft = parseSideQuestion(value) === undefined
    try {
      if (mainDraft) sessionStorage.setItem(context.composerDraftKey, value)
      else sessionStorage.removeItem(context.composerDraftKey)
    } catch {
      // The current draft stays in the composer and is retained in memory on a switch.
    }
    if (mainDraft) resumeDeferredReturns()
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
