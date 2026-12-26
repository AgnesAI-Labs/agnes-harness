import { defaultLoop, defaultModelAdapter } from '@agnes/protocol'
import type { SessionControlStateResult } from '@agnes/protocol/gen/agnes-v1'
import { PluginAdminApi } from '@agnes/web-admin/admin/plugins/api'
import type { StartedSession } from '@agnes/web-admin/agents'
import { createFirstRunController, needsFirstRun } from '@agnes/web-admin/first-run'
import { factChainLinks, reserveOwnerOnly } from '@agnes/web-client'
import {
  bindDialogSheets,
  createCatalogTranslator,
  createExternalStore,
  preserveRouteParams,
  reportSuccess,
  searchParamRoute,
} from '@agnes/web-ui'
import { settingsRoute, sortSessionsByRecency, untitledSessionLabel } from '@agnes/web-units/shell'
import { createAppearanceController } from './app/appearance-controller.js'
import { createBackendConnection, tabStorage } from './app/backend-connection.js'
import { createBrowserClientRoster } from './app/client-roster.js'
import { type ApplySessionControls, createCommandController } from './app/command-controller.js'
import { createComposerController } from './app/composer-controller.js'
import { bindConnectionEvents } from './app/connection-events.js'
import { FusionComposer } from './app/fusion-composer.js'
import {
  broadcast,
  onBroadcast,
  onHistoryNavigation,
  onPageHide,
  onPageVisible,
  onSurfaceEvent,
  onWindowFocus,
  pageVisible,
} from './app/global-events.js'
import { createReadOnlyController } from './app/read-only-controller.js'
import { SessionActivityView } from './app/session-activity.js'
import { createSessionController, type OpenSessionOptions } from './app/session-controller.js'
import { SessionBindingOwner } from './app/session-owner.js'
import {
  beginStartupSession,
  linkedStartupSessionId,
  startupSidebarSelection,
} from './app/startup-session.js'
import { createSubmissionController } from './app/submission-controller.js'
import { SubmissionOwner } from './app/submission-owner.js'
import { bindTerminalNavigation } from './app/terminal-navigation.js'
import { createTurnController } from './app/turn-controller.js'
import { openApplicationHome, requestNewSession } from './application.js'
import { installCloudConnectionSettings } from './backends/cloud-connection-settings.js'
import { backendFrameStartup, installBackendFrameBridge } from './backends/frame-bridge.js'
import { backendFrame, requestDiagnosticBackend } from './backends/frame-context.js'
import {
  dispatchWorkbenchSelect,
  localLocationUrl,
  localStartupSearchParams,
} from './backends/local-workbench-bus.js'
import { ComposerDrafts, switchComposerDraft } from './composer-drafts.js'
import { measurePreparation, readPreparationLists } from './preparation-timing.js'
import { frontendBackendIdentity } from './remote-frontend.js'
import '@agnes/web-admin/settings/registry'
import type {
  ConfigSnapshot,
  ModelSettings,
  PageSessionMeta,
  SessionActivity,
  UITimeline,
  UITurn,
  WorkspaceEntry,
} from '@agnes/protocol'
import type { PermissionOutcome, PermissionRequest, Session } from '@agnes/sdk/browser'
import { type PermissionMode, permissionLabel, yoloEnabled } from '@agnes/web-admin/permission-picker'
import { loadAuxiliaryModelDefaults, loadRuntimeCatalog } from '@agnes/web-admin/settings/api'
import { getDesktopUpdaterBridge } from '@agnes/web-admin/settings/desktop-updater-types'
import { settingsCatalog } from '@agnes/web-admin/settings/locales'
import { mountStatusCheck } from '@agnes/web-admin/settings/status-check'
import {
  type ClientModuleSessionChange,
  composerCommands,
  effectiveApplication,
  homeEntries,
  homeNavigation,
  settingsSections,
} from '@agnes/web-client'
import type { LiveProjection } from '@agnes/web-conversation/live-projection'
import { errorNotice, type KnownSessionModel, type Translate } from '@agnes/web-conversation/presentation'
import { workbenchLocaleCatalog } from '@agnes/web-conversation/workbench'
import { installBrowserLogCapture } from '@agnes/web-foundation/browser-log'
import { setLocaleTranslator } from '@agnes/web-foundation/locale-bridge'
import { safeThemeStorage } from '@agnes/web-foundation/theme'
import { createWorkspaceController } from './app/workspace-controller.js'
import { appErrorMessage, appNotice, setConnectionNotice, setReconnectNotice } from './app-notices.js'
import { mountAppShell } from './app-shell.js'
import { createLocalManagementSettings as createSettingsController } from './backends/local-management.js'
import { channelBindingsStore } from './channels/draft-channel-state.js'
import { startClientModules } from './client-modules/boot.js'
import { startPluginHotReload } from './client-modules/hot-reload.js'
import { bindJobsClient } from './client-modules/jobs.js'
import { clientSessionServices } from './client-modules/session-services.js'
import { readWebComposerMemory, rememberWebComposer, selectionFromMemory } from './composer-memory.js'
import { composerReferences, composerSkills } from './composer-references.js'
import { bindPluginUiConfiguration } from './declarative-ui/configuration.js'
import { bindPluginUiConnection, watchPluginUiSidebar } from './declarative-ui/connection.js'
import { pluginUiEntries } from './declarative-ui/entries.js'
import { createDiagnosticsDialog } from './diagnostics-dialog.js'
import {
  type LoopSelection,
  loadNewSessionCatalog,
  loadNewSessionComposition,
  loopIdentity,
  type NewSessionCatalog,
} from './loop-picker.js'
import { contributedModelCatalog } from './model-picker/catalog-source.js'
import { namedModels } from './model-picker/state.js'
import type { ModelPickerOption } from './model-picker.js'
import { businessAgentSuggestions } from './pages/business-agents.js'
import { callChannel } from './pages/channel-api.js'
import { channelsChanged } from './pages/channel-model.js'
import { registerBuiltinHomeEntries } from './pages/entries.js'
import { activeHomeEntry, bindHomeRouting, mountHomePages, watchActiveHomeEntry } from './pages/host.js'
import { openPlugins } from './pages/plugins/route.js'
import { createReconnectController, type ReconnectPhase } from './reconnect.js'
import { coalesceBurst, createRefreshCoordinator } from './refresh-coordinator.js'
import { SESSION_SEARCH_EVENT } from './regions/session-tools.js'
import { sessionViewCommands } from './regions/session-views.js'
import { createSessionActions } from './session-actions.js'
import { bindSessionInventory, sessionInventory } from './session-inventory.js'
import { lookupSession } from './session-lookup.js'
import {
  allowedPermissionLevels,
  draftPermissionMode,
  isPermissionLevel,
  newSessionRequest,
  openSessionMode,
  permissionLevel,
  permissionModeOf,
  sessionPermissionLevel,
} from './session-permission.js'
import { mountSessionSearch } from './session-search.js'
import { createTitleRefresh } from './session-title.js'
import {
  applySettingsSectionRoute,
  clearSettingsLink,
  consumeSettingsLink,
  isDeferredCloudSettings,
  movedSettingsTarget,
  needsModelNotice,
  needsSettingsSectionRoute,
  openMovedSettings,
  openMovedSettingsLink,
  resolveRestoredSettingsLink,
  rewriteMovedSettingsLink,
  settingsLinkTarget,
} from './settings-redirects.js'
import { createSidebarPagination } from './sidebar-pagination.js'
import { openStartupAnchors } from './startup-anchors.js'
import { readTraceFactChain } from './trace-facts.js'
import type { RunReceipt, WebView } from './view.js'
import { unmountWorkbench } from './workbench/dock.js'
import { registerImageEditorPanel } from './workbench/image-editor-panel.js'
import { requestWorkspacePicker } from './workspace-picker.js'
import { createWorkspaceSync } from './workspace-sync.js'

installBrowserLogCapture()
const { hosts, config: shellConfig, dispose: unmountAppShell } = mountAppShell()

const unbindDialogSheets = bindDialogSheets(document)
// An old link to a page that left settings opens that page's new home.
rewriteMovedSettingsLink()

/** Controllers consume the selected binding through its owner. */
export interface AppSessionContext {
  SESSION_WATCH_STOP_TIMEOUT_MS: typeof SESSION_WATCH_STOP_TIMEOUT_MS
  TRACE_THROTTLE_MS: typeof TRACE_THROTTLE_MS
  approvalBusy: typeof approvalBusy
  approvalRuntime: typeof approvalRuntime
  approvalSearch: typeof approvalSearch
  approvalSearchTicket: typeof approvalSearchTicket
  beginNewDraft: typeof beginNewDraft
  clearSessionRecovery: typeof clearSessionRecovery
  client: typeof client
  clientModules: typeof clientModules
  composerDraftKey: string
  selectComposerDraft: typeof selectComposerDraft
  invalidateSessionRuntime(id: string): void
  composerRuntime: typeof composerRuntime
  configured: typeof configured
  connected: typeof connected
  controlsHistory: typeof controlsHistory
  conversationRuntime: typeof conversationRuntime
  readonly submissions: SubmissionOwner
  readonly fusion: FusionComposer
  readonly sessionActivity: SessionActivityView
  readonly sessionBinding: Pick<SessionBindingOwner, 'capture' | 'isCurrent' | 'targetId'>
  readonly current: Session | undefined
  dockControlsHost: typeof dockControlsHost
  draftBundles: typeof draftBundles
  draftLoop: typeof draftLoop
  draftLoopAvailable: typeof draftLoopAvailable
  draftLoopEdited: typeof draftLoopEdited
  draftPreset: typeof draftPreset
  draftingNew: typeof draftingNew
  goalHost: typeof goalHost
  initialModelPending: typeof initialModelPending
  initialPermissionPending: typeof initialPermissionPending
  intentionalClose: typeof intentionalClose
  knownSessionModel: typeof knownSessionModel
  list: typeof list
  readonly live: LiveProjection | undefined
  liveApproval: typeof liveApproval
  loopCatalogError: typeof loopCatalogError
  loopCatalogPending: typeof loopCatalogPending
  modelChangePending: typeof modelChangePending
  modelDefaults: typeof modelDefaults
  modelSelectionSeq: typeof modelSelectionSeq
  moduleSessionId: typeof moduleSessionId
  newSessionCatalog: typeof newSessionCatalog
  notice: typeof notice
  open: typeof open
  openNewSessionDialog(transitioning?: boolean): void
  pendingSessionKey: typeof pendingSessionKey
  permissionChangePending: typeof permissionChangePending
  permissionConnectionEpoch: typeof permissionConnectionEpoch
  permissionMode: typeof permissionMode
  permissionRefreshPending: typeof permissionRefreshPending
  permissionSelectionSeq: typeof permissionSelectionSeq
  projection: typeof projection
  receipts: typeof receipts
  recoveredReturns: typeof recoveredReturns
  recoveryDisabled: typeof recoveryDisabled
  references: typeof references
  refreshSessionControls: typeof refreshSessionControls
  readSessionControls: typeof readSessionControls
  render: typeof render
  renderControls: typeof renderControls
  renderNewSessionControls(): void
  renderer: typeof renderer
  run: typeof run
  sessionIsolation: typeof sessionIsolation
  runtimeCatalog: typeof runtimeCatalog
  runtimeModels: typeof runtimeModels
  draftSessionRequest: typeof draftSessionRequest
  selectedModelAvailable: () => boolean
  selectedWorkspace: typeof selectedWorkspace
  sessionControls: typeof sessionControls
  sessionPending: typeof sessionPending
  sessionRows: typeof sessionRows
  sessionTitles: typeof sessionTitles
  sessionYoloEnabled: typeof sessionYoloEnabled
  settingsText: typeof settingsText
  showError: typeof showError
  showSessionRecovery: typeof showSessionRecovery
  stopAfterSeq: typeof stopAfterSeq
  stopping: typeof stopping
  streamFrame: typeof streamFrame
  submitComposer: typeof submitComposer
  syncDraftPermission: typeof syncDraftPermission
  t: typeof t
  titleRefresh: typeof titleRefresh
  topbarRuntime: typeof topbarRuntime
  tracePaintedAt: typeof tracePaintedAt
  tracePanel: typeof tracePanel
  tracePending: typeof tracePending
  traceTrailing: typeof traceTrailing
  transcriptMeta: typeof transcriptMeta
  updateSidebar: typeof updateSidebar
  updateTitle: typeof updateTitle
  windowAtStart: typeof windowAtStart
  workspaceRows: typeof workspaceRows
  readOnly: typeof readOnly
  readOnlyController: typeof readOnlyController
}
const sessionBinding = new SessionBindingOwner()
const submissions = new SubmissionOwner(sessionBinding)
const pendingPrompt = createExternalStore<string | undefined>(undefined)
const sessionActivity = new SessionActivityView()
const fusion = new FusionComposer({ persist: true })
let runtimePlatform: string | undefined
const appSessionContext: AppSessionContext = {
  sessionActivity,
  fusion,
  invalidateSessionRuntime: (id) => sessionActions.invalidateRuntime(id),
  sessionBinding,
  submissions,
  get SESSION_WATCH_STOP_TIMEOUT_MS() {
    return SESSION_WATCH_STOP_TIMEOUT_MS
  },
  get TRACE_THROTTLE_MS() {
    return TRACE_THROTTLE_MS
  },
  get approvalBusy() {
    return approvalBusy
  },
  set approvalBusy(value: typeof approvalBusy) {
    approvalBusy = value
  },
  get approvalRuntime() {
    return approvalRuntime
  },
  get approvalSearch() {
    return approvalSearch
  },
  set approvalSearch(value: typeof approvalSearch) {
    approvalSearch = value
  },
  get approvalSearchTicket() {
    return approvalSearchTicket
  },
  set approvalSearchTicket(value: typeof approvalSearchTicket) {
    approvalSearchTicket = value
  },
  get beginNewDraft() {
    return beginExplicitNewDraft
  },
  get clearSessionRecovery() {
    return clearSessionRecovery
  },
  get client() {
    return client
  },
  get clientModules() {
    return clientModules
  },
  get composerDraftKey() {
    return composerDrafts.key
  },
  selectComposerDraft,
  get composerRuntime() {
    return composerRuntime
  },
  get configured() {
    return configured
  },
  set configured(value: typeof configured) {
    configured = value
  },
  get connected() {
    return connected
  },
  set connected(value: typeof connected) {
    connected = value
  },
  get controlsHistory() {
    return controlsHistory
  },
  get conversationRuntime() {
    return conversationRuntime
  },
  get current() {
    return sessionBinding.session
  },
  get dockControlsHost() {
    return dockControlsHost
  },
  get draftBundles() {
    return draftBundles
  },
  set draftBundles(value: typeof draftBundles) {
    draftBundles = value
  },
  get draftLoop() {
    return draftLoop
  },
  set draftLoop(value: typeof draftLoop) {
    draftLoop = value
  },
  draftLoopAvailable,
  get draftLoopEdited() {
    return draftLoopEdited
  },
  set draftLoopEdited(value: typeof draftLoopEdited) {
    draftLoopEdited = value
  },
  get draftPreset() {
    return draftPreset
  },
  set draftPreset(value: typeof draftPreset) {
    draftPreset = value
  },
  get draftingNew() {
    return draftingNew
  },
  set draftingNew(value: typeof draftingNew) {
    draftingNew = value
  },
  get goalHost() {
    return goalHost
  },
  get initialModelPending() {
    return initialModelPending
  },
  set initialModelPending(value: typeof initialModelPending) {
    initialModelPending = value
  },
  get initialPermissionPending() {
    return initialPermissionPending
  },
  set initialPermissionPending(value: typeof initialPermissionPending) {
    initialPermissionPending = value
  },
  get intentionalClose() {
    return intentionalClose
  },
  set intentionalClose(value: typeof intentionalClose) {
    intentionalClose = value
  },
  get knownSessionModel() {
    return knownSessionModel
  },
  set knownSessionModel(value: typeof knownSessionModel) {
    knownSessionModel = value
  },
  get list() {
    return list
  },
  get live() {
    return sessionBinding.live
  },
  get liveApproval() {
    return liveApproval
  },
  set liveApproval(value: typeof liveApproval) {
    liveApproval = value
  },
  get loopCatalogError() {
    return loopCatalogError
  },
  set loopCatalogError(value: typeof loopCatalogError) {
    loopCatalogError = value
  },
  get loopCatalogPending() {
    return loopCatalogPending
  },
  set loopCatalogPending(value: typeof loopCatalogPending) {
    loopCatalogPending = value
  },
  get modelChangePending() {
    return modelChangePending
  },
  set modelChangePending(value: typeof modelChangePending) {
    modelChangePending = value
  },
  get modelDefaults() {
    return modelDefaults
  },
  get modelSelectionSeq() {
    return modelSelectionSeq
  },
  set modelSelectionSeq(value: typeof modelSelectionSeq) {
    modelSelectionSeq = value
  },
  get moduleSessionId() {
    return moduleSessionId
  },
  set moduleSessionId(value: typeof moduleSessionId) {
    moduleSessionId = value
  },
  get newSessionCatalog() {
    return newSessionCatalog
  },
  set newSessionCatalog(value: typeof newSessionCatalog) {
    newSessionCatalog = value
  },
  get notice() {
    return notice
  },
  get open() {
    return open
  },
  get openNewSessionDialog() {
    return workspaceController.open
  },
  get pendingSessionKey() {
    return pendingSessionKey
  },
  set pendingSessionKey(value: typeof pendingSessionKey) {
    pendingSessionKey = value
  },
  get permissionChangePending() {
    return permissionChangePending
  },
  set permissionChangePending(value: typeof permissionChangePending) {
    permissionChangePending = value
  },
  get permissionConnectionEpoch() {
    return permissionConnectionEpoch
  },
  set permissionConnectionEpoch(value: typeof permissionConnectionEpoch) {
    permissionConnectionEpoch = value
  },
  get permissionMode() {
    return permissionMode
  },
  set permissionMode(value: typeof permissionMode) {
    permissionMode = value
  },
  get permissionRefreshPending() {
    return permissionRefreshPending
  },
  set permissionRefreshPending(value: typeof permissionRefreshPending) {
    permissionRefreshPending = value
  },
  get permissionSelectionSeq() {
    return permissionSelectionSeq
  },
  set permissionSelectionSeq(value: typeof permissionSelectionSeq) {
    permissionSelectionSeq = value
  },
  get projection() {
    return projection
  },
  set projection(value: typeof projection) {
    projection = value
  },
  get receipts() {
    return receipts
  },
  get recoveredReturns() {
    return recoveredReturns
  },
  get recoveryDisabled() {
    return recoveryDisabled
  },
  get references() {
    return references
  },
  get refreshSessionControls() {
    return refreshSessionControls
  },
  get readSessionControls() {
    return readSessionControls
  },
  render,
  renderControls,
  get renderNewSessionControls() {
    return workspaceController.renderControls
  },
  get renderer() {
    return renderer
  },
  get run() {
    return run
  },
  get sessionIsolation() {
    return sessionIsolation
  },
  set sessionIsolation(value: typeof sessionIsolation) {
    sessionIsolation = value
  },
  get runtimeCatalog() {
    return runtimeCatalog
  },
  set runtimeCatalog(value: typeof runtimeCatalog) {
    runtimeCatalog = value
  },
  get runtimeModels() {
    return runtimeModels
  },
  set runtimeModels(value: typeof runtimeModels) {
    runtimeModels = value
  },
  draftSessionRequest,
  selectedModelAvailable: () =>
    draftingNew && fusion.active
      ? !!fusion.planner
      : modelCatalogSource.available(runtimeModels, knownSessionModel),
  get selectedWorkspace() {
    return selectedWorkspace
  },
  set selectedWorkspace(value: typeof selectedWorkspace) {
    selectedWorkspace = value
  },
  get sessionControls() {
    return sessionControls
  },
  set sessionControls(value: typeof sessionControls) {
    sessionControls = value
  },
  get sessionPending() {
    return sessionPending || sessionBinding.preparing
  },
  set sessionPending(value: typeof sessionPending) {
    sessionPending = value
  },
  get sessionRows() {
    return sessionRows
  },
  set sessionRows(value: typeof sessionRows) {
    sessionRows = value
  },
  get sessionTitles() {
    return sessionTitles
  },
  get sessionYoloEnabled() {
    return sessionYoloEnabled
  },
  set sessionYoloEnabled(value: typeof sessionYoloEnabled) {
    sessionYoloEnabled = value
  },
  get settingsText() {
    return settingsText
  },
  get showError() {
    return showError
  },
  get showSessionRecovery() {
    return showSessionRecovery
  },
  get stopAfterSeq() {
    return stopAfterSeq
  },
  set stopAfterSeq(value: typeof stopAfterSeq) {
    stopAfterSeq = value
  },
  get stopping() {
    return stopping
  },
  set stopping(value: typeof stopping) {
    stopping = value
  },
  get streamFrame() {
    return streamFrame
  },
  set streamFrame(value: typeof streamFrame) {
    streamFrame = value
  },
  get submitComposer() {
    return submitComposer
  },
  get syncDraftPermission() {
    return syncDraftPermission
  },
  get t() {
    return t
  },
  get titleRefresh() {
    return titleRefresh
  },
  get topbarRuntime() {
    return topbarRuntime
  },
  get tracePaintedAt() {
    return tracePaintedAt
  },
  set tracePaintedAt(value: typeof tracePaintedAt) {
    tracePaintedAt = value
  },
  get tracePanel() {
    return tracePanel
  },
  get tracePending() {
    return tracePending
  },
  set tracePending(value: typeof tracePending) {
    tracePending = value
  },
  get traceTrailing() {
    return traceTrailing
  },
  set traceTrailing(value: typeof traceTrailing) {
    traceTrailing = value
  },
  get transcriptMeta() {
    return transcriptMeta
  },
  get updateSidebar() {
    return updateSidebar
  },
  get updateTitle() {
    return updateTitle
  },
  get readOnly() {
    return readOnly
  },
  set readOnly(value: typeof readOnly) {
    readOnly = value
  },
  get readOnlyController() {
    return readOnlyController
  },
  get windowAtStart() {
    return windowAtStart
  },
  set windowAtStart(value: typeof windowAtStart) {
    windowAtStart = value
  },
  get workspaceRows() {
    return workspaceRows
  },
  set workspaceRows(value: typeof workspaceRows) {
    workspaceRows = value
  },
}
const commandController = createCommandController(appSessionContext)
const composerController = createComposerController(
  appSessionContext,
  commandController.resumeDeferredReturns,
  () => composerDrafts,
  () => runtimePlatform,
)
const submissionController = createSubmissionController(appSessionContext, () => composerDrafts)
const sessionController = createSessionController(appSessionContext, sessionBinding)
const turnController = createTurnController(appSessionContext)
const readOnlyController = createReadOnlyController(appSessionContext, {
  open: (id) => open(id),
  beginNewDraft: () => beginExplicitNewDraft(),
})

const composerDrafts = new ComposerDrafts(tabStorage, frontendBackendIdentity())
// Restore references only when the saved draft has nonblank text.
const savedComposerDraft = composerDrafts.readWithReferences()
const notice = appNotice
const conversation = hosts.conversation
const goalHost = hosts.goal
const { client, wsUrl, probe: backendProbe } = createBackendConnection(shellConfig.wsUrl)
onPageHide(
  installBackendFrameBridge(
    client,
    (id) => sessionLabels.get(id),
    (action, id, title, trigger) => void sessionActions.act(action, id, title, trigger),
    (section) => void openSettingsSection(section, true).catch(showError),
  ),
)
// Before plugins load, retain develop's owner-only method reservation.
const ownerCall = reserveOwnerOnly(client)

onPageHide(
  bindJobsClient({
    client,
    current: () => sessionBinding.session?.id,
    untitled: (id, createdAt) =>
      sessionLabels.get(id) ||
      untitledSessionLabel(t('nav.sessionFallback'), createdAt, clientModules.locale.getSnapshot()),
  }),
)
let intentionalClose = false
// Recovery state lives beside the notice, not in it: later errors rewrite the notice, and the
// retry control must survive them.
const reconnect = createReconnectController({
  probe: backendProbe,
  reload: () => location.reload(),
  onPhase: renderReconnect,
})
function renderReconnect(phase: ReconnectPhase): void {
  setReconnectNotice(phase, () => reconnect.retry())
  if (phase !== 'idle') setConnection(phase === 'stalled' ? 'closed' : 'reconnecting')
}
let profileName = ''
const pluginUiConnection = bindPluginUiConnection(client, () => connected)
let skinConnectionChanged: ((connected: boolean) => void) | undefined
let moduleSessionId: string | undefined
const clientRoster = createBrowserClientRoster(client, () => ({
  profile: profileName,
  sessionId: moduleSessionId,
  generation: moduleSessionId ? sessionBinding.generation : 0,
}))
const references = composerReferences(prepareComposerSession, renderControls)
// Reserve host entries before installed modules can register their reviewed declarations.
const removeHomeEntries = registerBuiltinHomeEntries(ownerCall)
homeEntries.subscribe(openApplicationHome)
const pendingModuleSessionChanges: ClientModuleSessionChange[] = []
let moduleSessionChanged: ((change: ClientModuleSessionChange) => Promise<void>) | undefined
const clientModules = await startClientModules({
  agnes: client,
  sessionChanged: (change) => {
    if (moduleSessionChanged) return moduleSessionChanged(change)
    pendingModuleSessionChanges.push(change)
  },
  presentation: {
    revealConversation: () => tracePanel.setOpen(false),
    focusApproval: () => {
      searchApproval()
      approvalRuntime.focus()
    },
    ...clientRoster.presentation,
  },
  claim: clientRoster.claim,
  clientProfileCaller: async (module, service, input, options, signal) => {
    const response = await fetch('/api/client-modules/profile', {
      method: 'POST',
      credentials: 'same-origin',
      ...(signal ? { signal } : {}),
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        rowId: module.rowId ?? module.packageId,
        ...(module.additiveUi ? { bindingDigest: module.additiveUi.bindingDigest } : {}),
        service,
        ...(input === undefined ? {} : { input }),
        ...options,
      }),
    })
    if (!response.ok) throw new Error(t('app.plugin.serviceUnavailable'))
    return response.json()
  },
  ...clientSessionServices((key) => t(key)),
  authorizeCommand: ({ owner, command }) =>
    window.confirm(
      t('app.plugin.authorize', {
        owner,
        command: command.title ?? command.id,
        service: command.effectService
          ? t('app.plugin.authorizeService', { service: command.effectService })
          : '',
      }),
    ),
  panelContainer: hosts.panels,
  sidebarContainer: hosts.sidebar,
  sidebar: {
    actions: {
      newSession: (workspace) => {
        requestNewSession()
        run(() => beginNewDraft(workspace === undefined, workspace))
      },
      addWorkspace: () =>
        run(async () => {
          requestNewSession()
          if (!draftingNew) await beginNewDraft()
          workspaceController.open()
        }),
      openSettings: () => {
        settingsRegion.open('model')
        run(() => settings.open())
      },
      openSession: openWorkbenchSession,
      workspaceAction: async (action, workspace) => {
        if (action === 'reveal') {
          await client.call(
            '_agnes/v1/workspace.reveal',
            workspace.workspaceId ? { workspaceId: workspace.workspaceId } : { path: workspace.path },
          )
          return
        }
        await workspaceController.remove(workspace)
      },
      sessionAction: (action, id, title, trigger) => {
        // Restoring is the inventory's own channel: it owns the request, the row and the notice.
        if (action === 'unarchive') {
          void sessionInventory.restore(id)
          return
        }
        void sessionActions.act(action, id, title, trigger)
      },
      loadMore: () =>
        run(async () => {
          await list()
        }),
      groupAction: (id, action) => {
        void sidebarPages.action(id, action)
      },
      refreshGroups: () => {
        void list(undefined, true).catch(showError)
      },
    },
  },
  transcript: {
    pendingPrompt,
    onFork: forkTurn,
    turnErrorActions: { onRetry: retryTurn, onOpenSettings: openErrorSettings },
  },
  conversationContainer: conversation,
  topbarContainer: hosts.topbar,
  approvalContainer: hosts.approval,
  composerContainer: hosts.composer,
  composer: {
    references,
    skills: composerSkills(() => selectedWorkspace?.workspaceId),
    initialDraft: savedComposerDraft.text,
    initialDraftReferences: savedComposerDraft.references,
    onAttachmentsChange: renderControls,
    prepareUploadSession: submissionController.prepareAttachmentSession,
    draftUploads: { current: null },
    onCancel: handleComposerCancel,
    onChildControl: commandController.handleChildControl,
    onPauseResume: commandController.handlePauseResume,
    onEditQueued: commandController.handleEditQueued,
    onDraftChange: handleComposerDraftChange,
    onError: showError,
    onModelSelect: selectModel,
    onModelCatalogChange: (models) => modelCatalogSource.set(models),
    onAuxiliaryRead: readAuxiliaryModels,
    onAuxiliarySelect: selectAuxiliaryModel,
    onModelSettingsChange: selectModelSettings,
    onPermissionSelect: selectPermission,
    onSubmit: submitComposer,
    onSideQuestionClose: composerController.closeSideQuestion,
    onSendNow: (itemId) => handleQueuedAction(itemId, 'sendNow'),
    onPromoteQueued: (itemId) => handleQueuedAction(itemId, 'promote'),
    onRemoveQueued: (itemId) => handleQueuedAction(itemId, 'removeQueued'),
    onWorkspace: composerController.handleComposerWorkspace,
    onWorkspaceSelect: (workspace) => workspaceController.select(workspace),
    onWorkspaceRemove: (workspace) => run(() => workspaceController.remove(workspace)),
  },
  traceContainer: hosts.trace,
  trace: {
    toggle: hosts.viewTrace,
    chatToggle: hosts.viewChat,
    conversation,
    clearModelRequest: async (params) => {
      if (!sessionBinding.session || sessionBinding.session.id !== params.sessionId)
        throw new Error(t('app.trace.sessionSwitched'))
      return client.requestTrace.clear(params)
    },
    readFactChain: (params, signal) =>
      readTraceFactChain(
        sessionBinding.session,
        params,
        () => new Error(t('app.trace.sessionSwitched')),
        signal,
      ),
    loadArtifact: (input) => clientModules.resources.files.load(input),
    readModelRequest: async (params, signal) => {
      if (!sessionBinding.session || sessionBinding.session.id !== params.sessionId)
        throw new Error(t('app.trace.sessionSwitched'))
      if (signal?.aborted) throw new Error(t('app.trace.sessionSwitched'))
      return client.requestTrace.get(params)
    },
    readToolDetail: async (sessionId, callSeq, resultSeq, signal) => {
      const session = sessionBinding.session
      if (!session) throw new Error(t('app.trace.noSession'))
      if (session.id !== sessionId) throw new Error(t('app.trace.sessionSwitched'))
      return session.readToolDetail(callSeq, resultSeq, signal ? { signal } : undefined)
    },
  },
  rightbarContainer: hosts.rightbar,
  settingsPaneContainer: hosts.settings,
  settings: {
    sections: settingsSections,
    // A page that left settings was asked for by name: close the dialog and open its new home.
    onMoved: (target) => {
      settings.close()
      openMovedSettings(target, {
        openPage: (page, tab) => homeNavigation.open(page, tab ? { tab } : undefined),
        searchSessions: () => sessionSearch.open(),
        showArchived: () => sessionInventory.setMode('archived'),
      })
    },
    onChange: ({ pane }) => {
      if (pane === 'model') void settings.open()
      else {
        appearance.sync()
        void skinGroup.refresh()
      }
    },
  },
  rosterSource: clientRoster.source,
})
// The session list shows every session the daemon reports running or waiting for its owner, and
// marks a turn that ended while another session was on screen.
sessionActivity.subscribe(() => {
  clientModules.sidebar?.setRunning(sessionActivity.running())
  clientModules.sidebar?.setMarks(sessionActivity.marks())
})
const readSessionActivity = () =>
  client.session
    .activity()
    .then((result) => sessionActivity.reset(result.items))
    .catch(() => undefined)
void readSessionActivity()
const tracePanel = clientModules.trace as NonNullable<typeof clientModules.trace>
if (!tracePanel) throw new Error('missing trace region')
// Every «View in trace» link (requests, tools, changes, deliverables, feedback) opens the trace.
factChainLinks.register((target) => tracePanel.focusFact?.(target) ?? false)
const stopTerminalNavigation = bindTerminalNavigation(() => settings.close())
const statusCheck = mountStatusCheck({
  details: () => run(() => openSettingsSection('diagnostics')),
})
const settingsRegion = clientModules.settings as NonNullable<typeof clientModules.settings>
if (!settingsRegion) throw new Error('missing settings region')
onPageHide(installCloudConnectionSettings(clientModules.locale, client))
const openSettingsSection = async (section: string, fromWorkbench = false) => {
  if (!fromWorkbench && requestDiagnosticBackend(section)) return
  const routeNeeded = needsSettingsSectionRoute(settingsRegion.form(), section)
  if (!settings.isOpen() && section !== 'model') settingsRegion.open('model')
  const loading = settings.open(section)
  if (settings.isOpen() && routeNeeded) settingsRegion.route(applySettingsSectionRoute(section))
  await loading
}
const openLocalDesktopSettings = (section: string) => {
  dispatchWorkbenchSelect('local')
  run(() => openSettingsSection(section, true))
}
// The sidebar's application switch asks for the settings page in place; its href stays the fallback.
const stopSurfaceSettings = onSurfaceEvent('agnes:open-settings', (event) => {
  const detail = (event as CustomEvent<{ section?: string; localOnly?: boolean }>).detail
  const section = detail?.section
  if (!section) return
  event.preventDefault()
  if (detail.localOnly) {
    openLocalDesktopSettings(section)
    return
  }
  run(() => openSettingsSection(section))
})
const stopDesktopNavigateDiagnostics =
  getDesktopUpdaterBridge()?.onNavigateDiagnostics(() => {
    openLocalDesktopSettings('diagnostics')
  }) ?? (() => {})
// Home entries open full pages in the main area; the built-in three register like any plugin's.
const skillsWorkspace = createExternalStore<string | undefined | null | false>(null)
const initialSkillsBinding = sessionBinding.capture()
let startupSkillsScope: 'loading' | 'ready' | 'unavailable' = 'loading'
let startupWorkspacePending = false
const homePages = mountHomePages(hosts.homePage, {
  locale: clientModules.locale,
  channelAuthScope: () => JSON.stringify([frontendBackendIdentity(), profileName]),
  openChannelConversation: openWorkbenchSession,
  data: {
    call: (method, params) => client.call(method, params),
    sessionId: () => sessionBinding.session?.id,
    requestProfileApproval: clientModules.requestProfileApproval,
    channelCall: callChannel,
    selectedWorkspace: () => (selectedWorkspace?.available ? selectedWorkspace.path : undefined),
    openSettings: (section) => run(() => openSettingsSection(section)),
    startDraft: (prompt) =>
      run(async () => {
        requestNewSession()
        if (!draftingNew) await beginNewDraft(false)
        if (prompt) composerRuntime.setDraft(prompt)
        composerRuntime.focus()
      }),
    plugins: {
      actualSlots: clientModules.actualSlots,
      runtime: clientModules.reconciler,
      skillsWorkspace,
    },
  },
})
const stopHomeRouting = bindHomeRouting()
const topbarRuntime = clientModules.topbar as NonNullable<typeof clientModules.topbar>
if (!topbarRuntime) throw new Error('missing topbar region')
topbarRuntime.setStopAction(handleComposerCancel)
const approvalRuntime = clientModules.approval as NonNullable<typeof clientModules.approval>
if (!approvalRuntime) throw new Error('missing approval region')
const composerRuntime = clientModules.composer as NonNullable<typeof clientModules.composer>
if (!composerRuntime) throw new Error('missing composer region')
const conversationRuntime = clientModules.conversation as NonNullable<typeof clientModules.conversation>
if (!conversationRuntime) throw new Error('missing conversation region')
const renderer = clientModules.transcript as NonNullable<typeof clientModules.transcript>
if (!renderer) throw new Error('missing transcript region')

// Translate at render/assembly time only; locale subscriptions rerun rendering and rebuild imperative regions.
const t: Translate = (key, vars) => clientModules.locale.t(key, vars)
const workspaceController = createWorkspaceController(appSessionContext, hosts.newSession)
setLocaleTranslator(t)
clientModules.locale.register('@agnes/web-workbench', workbenchLocaleCatalog)

// Notices are invalidation hints; only the daemon's fresh roster can start client code.
function scheduleClientRosterRead(initial = false): Promise<void> {
  return (initial ? clientModules.reconciler.reconcileNow() : clientModules.reconciler.invalidate()).catch(
    (error) => console.warn('[client-modules] 名册重读失败', error),
  )
}

scheduleClientRosterRead(true)
// A separate same-origin SSE stream carries immutable snapshot rebuild hints. It is intentionally
// independent of the daemon WebSocket, and failures only affect that package's next retry.
const stopPluginHotReload = startPluginHotReload({
  reconciler: clientModules.reconciler,
  onError: (error) => console.warn('[client-modules] SSE 热替换失败', error),
})
onPageHide(() => stopPluginHotReload())
let connected = false
let configured = false
let sessionControls: { sessionId: string; value: SessionControlStateResult } | undefined
const recoveredReturns = new Set<string>()
const controlsHistory = new Map<
  string,
  { through: number; facts: NonNullable<SessionControlStateResult['facts']> }
>()
onPageHide(
  commandController.startChildControlPolling({
    isVisible: pageVisible,
    onVisible: onPageVisible,
    onFocus: onWindowFocus,
  }),
)
let projection: UITimeline | undefined
let listGeneration = 0
// The window's first node is the session's first, so its first user message titles the task.
let windowAtStart = true
// A session that cannot continue on this build, shown from its record alone.
let readOnly: { id: string; maxNodes: number; hasEarlier: boolean } | undefined
let approvalSearch: 'idle' | 'searching' | 'not-found' = 'idle'
let approvalSearchTicket: string | undefined
let streamFrame: number | undefined
let stopping = false
let sessionPending = localStartupSearchParams().get('new') === '1'
let stopAfterSeq = 0
let approvalBusy = false
let runtimeModels: ModelPickerOption[] = []
const modelCatalogSource = contributedModelCatalog(
  () => void refreshModels().catch(showError),
  () => JSON.stringify([frontendBackendIdentity(), profileName]),
)
let configuredAccounts: ConfigSnapshot['accounts'] = []
let accountProvider: { route?: string; id?: string; model?: string } | null = null
let knownSessionModel: KnownSessionModel | undefined
let initialModelPending: KnownSessionModel | undefined
let modelChangePending = false
let auxiliaryModelPending = false
let modelSelectionSeq = 0
let draftModelSettingsEdited = false
let draftModelExplicit = false
let draftLoop: LoopSelection | undefined
let draftLoopEdited = false
let draftPreset: string | undefined
// The level chosen in this draft's permission control; the recipe in `draftPreset` is independent.
let draftPermission: PermissionMode | undefined
let draftBundles: string[] = []
let sessionIsolation: import('./app/isolation-note.js').SessionIsolation | undefined
let runtimeCatalog: import('@agnes/protocol').RuntimeAdminSnapshot | undefined
const startupRequest = localStartupSearchParams()
// Settings and nested pages keep their address across reload and history traversal.
const startupSettingsLink = consumeSettingsLink()
let startupSettingsDismissed = false
const requestedLoop = startupRequest.get('loop') ?? undefined
const requestedPreset = startupRequest.get('preset') ?? undefined
const requestedBundles = startupRequest.getAll('bundle')
const requestedPrompt = startupRequest.get('prompt') ?? undefined
const settingsText = (key: string): string =>
  createCatalogTranslator(
    settingsCatalog,
    clientModules.locale.getSnapshot() === 'zh-CN' ? 'zh-CN' : 'en',
  )(key)
let newSessionCatalog: NewSessionCatalog | undefined
let loopCatalogError = false
let loopCatalogPending = false
let sessionCatalogGeneration = 0
/** The workbench's default agent, unless the draft already picked a recipe, bundles or a loop. */
function draftApplicationAgent(): string | undefined {
  const app = effectiveApplication()
  const agent = app?.defaultAgent
  if (!agent || draftBundles.length || draftLoopEdited || (app.agents && !app.agents.includes(agent)))
    return undefined
  return agent
}
function draftPermissionInput() {
  return {
    agent: draftApplicationAgent(),
    explicit: draftPermission,
    remembered: readWebComposerMemory()?.permission,
    preset: draftPreset,
    defaults: newSessionCatalog?.defaults,
    runtime: runtimeCatalog,
  }
}
function draftSessionRequest() {
  return newSessionRequest(draftPermissionInput())
}
function syncDraftPermission(): void {
  permissionMode = draftPermissionMode(draftPermissionInput())
}
async function refreshSessionCatalog(): Promise<void> {
  // Only the new-session composer consumes these admin catalogs.
  if (!draftingNew || firstRun.active || homeNavigation.getSnapshot() || !pageVisible()) return
  const generation = ++sessionCatalogGeneration
  loopCatalogPending = !newSessionCatalog
  renderControls()
  try {
    const [catalog, runtime] = await measurePreparation('session_catalog', () =>
      Promise.all([loadNewSessionCatalog(fetch, false), loadRuntimeCatalog().catch(() => undefined)]),
    )
    if (generation !== sessionCatalogGeneration) return
    newSessionCatalog = catalog
    runtimeCatalog = runtime
    loopCatalogError = false
    if (draftingNew && !draftLoopEdited) draftLoop = defaultLoop(newSessionCatalog.defaults)
    if (draftingNew) syncDraftPermission()
    void loadNewSessionComposition()
      .then((composition) => {
        if (generation !== sessionCatalogGeneration || !newSessionCatalog) return
        newSessionCatalog = { ...newSessionCatalog, ...(composition ? { composition } : {}) }
        renderControls()
      })
      .catch(() => undefined)
  } catch {
    if (generation === sessionCatalogGeneration) loopCatalogError = true
  } finally {
    if (generation === sessionCatalogGeneration) {
      loopCatalogPending = false
      renderControls()
    }
  }
}
function draftLoopAvailable(): boolean {
  return (
    !draftLoop ||
    !!newSessionCatalog?.loops.some(
      (entry) => loopIdentity(entry) === loopIdentity(draftLoop as LoopSelection),
    )
  )
}
let permissionMode: PermissionMode = 'workspace'
let initialPermissionPending: PermissionMode | undefined
let permissionChangePending = false
let permissionRefreshPending = false
let permissionConnectionEpoch = 0
let sessionYoloEnabled: boolean | undefined
let permissionSelectionSeq = 0
// The daemon-reported profile, known after config.get(); pass it back for both skins and client module rosters.
const receipts = new Map<string, RunReceipt>()
const sessionLabels = new Map<string, string>()
const sessionTitles = new Map<string, string>()
const titleRefresh = createTitleRefresh(async (id) => {
  const version = listGeneration
  const current = () => version === listGeneration && !intentionalClose
  const row = await lookupSession(client, id, current)
  if (!current() || !row?.title) return false
  sessionTitles.set(id, row.title)
  const index = sessionRows.findIndex((item) => item.sessionId === id)
  if (index >= 0) sessionRows[index] = row
  sidebarPages.patch(row)
  sessionInventory.patch(row)
  updateTitle(id, row.title)
  return true
})
function updateTitle(id: string, title: string): void {
  sessionLabels.set(id, title)
  if (sessionBinding.session?.id === id) topbarRuntime.setTaskTitle(title)
  updateSidebar()
}
let sessionRows: PageSessionMeta['items'] = []
let workspaceRows: WorkspaceEntry[] = []
// The search panel's footer total follows the sidebar snapshot; the panel itself never reads pages.
let refreshSearchTotal: (() => void) | undefined
// A group can name a workspace another client registered after this page read the list.
const workspaceSync = createWorkspaceSync({
  known: () => (workspaceController.loaded ? workspaceRows : undefined),
  read: () => client.workspace.list(),
  apply: (page) => workspaceController.apply(page),
})
const sidebarPages = createSidebarPagination(
  client.session,
  () => {
    const selected = sessionRows.find((row) => row.sessionId === (sessionBinding.session?.id ?? readOnly?.id))
    sessionRows = sidebarPages.rows()
    if (selected && !sessionRows.some((row) => row.sessionId === selected.sessionId))
      sessionRows.push(selected)
    updateSidebar()
    refreshSearchTotal?.()
    void workspaceSync.reconcile(sidebarPages.snapshot().groups)
  },
  (error) => {
    const failure = error as { code?: number; data?: { code?: string }; message?: string }
    if (failure.message === 'SESSION_SIDEBAR_PAGE_INVALID') return t('session.error.rpc.other')
    return failure.code === -32601 ||
      failure.data?.code === 'SESSION_SIDEBAR_UNAVAILABLE' ||
      failure.message === 'SESSION_SIDEBAR_UNAVAILABLE'
      ? t('nav.upgrade')
      : errorNotice(
          error instanceof Error ? error.message : String(error),
          undefined,
          undefined,
          undefined,
          undefined,
          t,
        )
  },
  // 置顶与临时会话各自是一个分区，不参与「首个工作区自动展开」。
  (group) =>
    group.workspaceId !== undefined &&
    workspaceRows.find((row) => row.workspaceId === group.workspaceId)?.kind === 'chats',
)
let selectedWorkspace: WorkspaceEntry | undefined
let draftingNew = false
let pendingSessionKey: string | undefined
let liveApproval:
  | { request: PermissionRequest; afterSeq: number; finish(value: PermissionOutcome): void }
  | undefined

function updateSidebar(): void {
  const homeSelected = activeHomeEntry() || pluginUiEntries.getSnapshot().sidebar
  const currentSession = homeSelected ? undefined : (sessionBinding.session ?? readOnly)
  clientModules.sidebar?.update({
    sessions: sidebarPages.rows(),
    paging: sidebarPages.snapshot(),
    ...(runtimePlatform ? { runtimePlatform } : {}),
    workspaces: workspaceRows,
    labels: sessionLabels,
    locale: clientModules.locale.getSnapshot(),
    // While a home page shows, the page's entry is the selected item, not the session behind it.
    ...(currentSession ? { currentId: currentSession.id } : {}),
    sessionPending,
    newDisabled: !connected || submissions.sending || sessionPending || workspaceController.creating,
  })
}

// Opening or leaving a home page, or losing its entry, moves the sidebar's selection.
const stopHomeSelection = [
  watchActiveHomeEntry(updateSidebar),
  homeEntries.subscribe(updateSidebar),
  watchPluginUiSidebar(updateSidebar),
]

const SESSION_WATCH_STOP_TIMEOUT_MS: number = 3000
function stopWithTimeout(stop: (() => Promise<void>) | undefined): Promise<boolean> {
  return sessionController.stopWithTimeout(stop)
}
const settings = createSettingsController({
  client,
  onSaved: savedConfiguration,
  onError: showError,
  onOpen: () => {
    const address = searchParamRoute('settings')
    const section = settingsRegion.form()?.dataset.settingsSection ?? 'model'
    if (!address.read().length) history.pushState(history.state, '', address.href([section]))
  },
  onClose: () => {
    pluginUiEntries.close('settings')
    if (isDeferredCloudSettings()) return
    startupSettingsDismissed = true
    clearSettingsLink()
  },
})
const stopPluginUiConfiguration = bindPluginUiConfiguration(() => {
  if (settings.isOpen()) settings.close()
  pluginUiEntries.close('sidebar')
  openPlugins('plugins')
})
const restoreSettingsLocation = () => {
  if (isDeferredCloudSettings()) return
  // A history traversal takes over settings restoration even during startup.
  startupSettingsDismissed = true
  const resolved = resolveRestoredSettingsLink(
    () => settings.close(),
    (page, tab) => homeNavigation.open(page, tab ? { tab } : undefined),
  )
  if (!resolved) return
  if (movedSettingsTarget(resolved.id)) {
    openMovedSettingsLink(resolved.id, {
      searchSessions: () => sessionSearch.open(),
      showArchived: () => sessionInventory.setMode('archived'),
    })
    return
  }
  if (!settings.isOpen()) {
    settingsRegion.open('model')
    run(async () => {
      const loading = settings.open(resolved.id)
      if (settings.isOpen()) settingsRegion.route(resolved.target)
      await loading
    })
    return
  }
  settingsRegion.route(resolved.target)
}
const stopSettingsRouting = onHistoryNavigation(restoreSettingsLocation)
clientModules.locale.subscribe(() => settings.refreshLocale())
const firstRun = createFirstRunController({
  host: hosts.firstRun,
  modelCatalog: modelCatalogSource,
  banner: hosts.doctorNotice,
  client,
  storage: safeThemeStorage(),
  attachAccount: (host, onState) => settings.attachInline(host, onState),
  connectAccount: () => settings.submitInline(),
  selectDemo: async () => {
    await modelRefresh.request()
    const demo = runtimeModels.find((model) => model.route === 'demo' && model.id === 'demo-model')
    if (!demo) throw new Error(t('composer.hint.modelUnavailable'))
    rememberWebComposer({ model: demo })
  },
  chooseWorkspace: async (path, signal) => {
    if (!path) {
      const result = await requestWorkspacePicker(fetch, signal)
      if (result.status === 'cancelled') return undefined
      if (result.status === 'unavailable') throw new Error(t('app.newSession.pickerFailed'))
      path = result.path
    }
    await workspaceController.register(path.trim())
    return selectedWorkspace?.name
  },
  closeSettings: () => settings.close(),
  examples: async () => {
    settings.close()
    homeNavigation.open('agents')
  },
  // A run notice opens the status check on its own; the full page is one step further.
  details: async () => statusCheck.open(),
  start: async () => {
    settings.close()
    requestNewSession()
    await beginNewDraft(true)
  },
  saved: savedConfiguration,
})
clientModules.locale.subscribe(() => firstRun.refreshLocale())
const sessionActions = createSessionActions({
  client,
  loopLabel: (id) => newSessionCatalog?.loops.find((loop) => loop.id === id)?.label,
  permissionOf: (id) => sessionRows.find((row) => row.sessionId === id)?.permission,
  isChannelSession: channelBindingsStore.hasBinding,
  // Pin/unpin move a row between groups; the full-list views read their own cache, so mark it
  // stale as well, otherwise a pin only shows up after a page reload.
  changed: () => {
    sessionInventory.invalidate()
    channelsChanged()
    return list()
  },
  renamed: (id, title) => {
    const row = sessionRows.find((item) => item.sessionId === id)
    if (row) sidebarPages.patch({ ...row, title, titleSource: 'user' })
    sessionInventory.rename(id, title)
    updateTitle(id, title)
  },
  fork: (id, title) => {
    // The fork adds a row to whichever list is showing.
    sessionInventory.invalidate()
    return forkSidebar(id, title)
  },
  error: (error) => {
    clientModules.sidebar?.dismiss()
    showError(error)
  },
  archived: (id) => {
    // The cached full list still holds the row; a visible view reads again on invalidation.
    sessionInventory.invalidate()
    notice.setText(() => t('home.archived.notice'))
    const undo = {
      label: t('home.archived.undo'),
      run: () => {
        notice.setText('')
        void sessionInventory.restore(id)
      },
    }
    // While the row is hidden, the notice also offers the filter that shows it again.
    if (sessionInventory.getSnapshot().mode === 'active')
      notice.offerMany([
        undo,
        {
          label: t('home.archived.noticeAction'),
          run: () => {
            notice.setText('')
            sessionInventory.setMode('archived')
          },
        },
      ])
    else notice.offer(undo)
  },
  translate: t,
})
const stopSessionInventory = bindSessionInventory(client, {
  restore: async (id) => {
    await client.session.archive(id, false)
    channelBindingsStore.forgetSession(id)
  },
  changed: () => {
    channelsChanged()
    return list()
  },
  error: showError,
})
/**
 * The sidebar's paged total, summed the same way its own empty state counts. The daemon lists a
 * pinned session only under its pinned group, so summing the groups never counts it twice.
 */
function sidebarSessionTotal(): number | undefined {
  const paging = sidebarPages.snapshot()
  if (!paging.ready || paging.error) return undefined
  return paging.groups.reduce((sum, group) => sum + group.total, 0)
}
// Search finds a session by what was said in it; opening one leaves any home page.
const sessionSearch = mountSessionSearch({
  translate: t,
  recent: async () =>
    sortSessionsByRecency(
      (await client.session.list({ limit: 100 })).items.filter((row) => !row.archived),
    ).map((row) => ({
      sessionId: row.sessionId,
      title: row.title || sessionLabels.get(row.sessionId) || '',
      workspace: row.cwd ?? '',
    })),
  total: sidebarSessionTotal,
  titleOf: (id) => sessionRows.find((row) => row.sessionId === id)?.title || sessionLabels.get(id),
  open: (id) =>
    run(async () => {
      pluginUiEntries.close('sidebar')
      homeNavigation.close()
      // A live session opened from search has to be visible in the list behind it.
      const row = sessionRows.find((item) => item.sessionId === id)
      if (row && !row.archived && sessionInventory.getSnapshot().mode === 'archived')
        sessionInventory.setMode('active')
      if (shouldOpenSession(id)) await open(id)
    }),
})
refreshSearchTotal = sessionSearch.refresh
onSurfaceEvent(SESSION_SEARCH_EVENT, (event) =>
  sessionSearch.open(event.target instanceof HTMLElement ? event.target : undefined),
)
clientModules.locale.subscribe(() => sessionSearch.refreshLocale())
// Top bar entries for the selected session: its title renames it, the info button shows its runtime.
for (const action of ['rename', 'runtime'] as const)
  onSurfaceEvent(`agnes:${action}-current-session`, (event) => {
    if (!sessionBinding.session || draftingNew || sessionPending) return
    const trigger = event.target
    if (!(trigger instanceof HTMLElement)) return
    if (action === 'rename') {
      const title = trigger.textContent ?? ''
      topbarRuntime.editTitle({
        sessionId: sessionBinding.session.id,
        title,
        save: sessionActions.renameInline(sessionBinding.session.id, title),
      })
    } else void sessionActions.act(action, sessionBinding.session.id, trigger.textContent ?? '', trigger)
  })
onSurfaceEvent('agnes:compose-suggestion', (event) => {
  if ((sessionBinding.session && !draftingNew) || sessionPending || !(event instanceof CustomEvent)) return
  if (typeof event.detail !== 'string') return
  composerRuntime.setDraft(event.detail)
  composerRuntime.focus()
})
let sessionRecovery: { id: string; error: unknown } | undefined
function errorMessage(error: unknown): string {
  return appErrorMessage(error, t, clientModules.locale.getSnapshot())
}
function showError(error: unknown): void {
  const message = () => errorMessage(error)
  const persistent =
    error &&
    typeof error === 'object' &&
    'data' in error &&
    (error.data as { code?: unknown } | undefined)?.code === 'CONFIG_CREDENTIAL_REJECTED'
  if (sessionRecovery) {
    renderSessionRecovery(message)
    notice.setKind('error')
  } else if (persistent) {
    notice.setText(message)
    notice.setKind('error')
  } else notice.error(message)
  if (workspaceController.dialog.open) workspaceController.dialog.update({ error: message() })
  const data =
    error && typeof error === 'object' && 'data' in error
      ? (error.data as { code?: unknown; modelRoute?: unknown })
      : undefined
  if (data?.code === 'CONFIG_CREDENTIAL_REJECTED') {
    notice.repair(() => {
      settingsRegion.open('model')
      run(() => settings.openAccount(typeof data.modelRoute === 'string' ? data.modelRoute : undefined))
    })
  }
}
function run(op: () => Promise<void>): void {
  workspaceController.dialog.update({ error: '' })
  if (sessionRecovery) renderSessionRecovery()
  else {
    notice.setText('')
    notice.setKind('')
  }
  void op().catch(showError)
}
function showSessionRecovery(error: unknown, id: string): void {
  sessionRecovery = { id, error }
  renderSessionRecovery()
}
function sessionRecoveryMessage(error: unknown): string {
  const data = error && typeof error === 'object' && 'data' in error ? error.data : undefined
  return data && typeof data === 'object' && 'code' in data && data.code === 'SESSION_PROFILE_MISSING'
    ? t('app.recovery.profileMissing')
    : data && typeof data === 'object' && 'reason' in data && data.reason === 'legacy-ledger-format'
      ? errorMessage(error)
      : t('app.recovery.openFailed', { detail: errorMessage(error) })
}
function recoveryDisabled(): boolean {
  return !connected || submissions.sending || sessionPending || workspaceController.creating
}
function renderSessionRecovery(message: string | (() => string) = ''): void {
  if (!sessionRecovery) return
  notice.recover({
    message: () => (sessionRecovery ? sessionRecoveryMessage(sessionRecovery.error) : ''),
    error: message,
    disabled: recoveryDisabled(),
    retry() {
      if (recoveryDisabled() || !sessionRecovery) return
      const id = sessionRecovery.id
      run(() => open(id))
    },
    create() {
      if (!recoveryDisabled()) run(() => beginExplicitNewDraft())
    },
  })
}
function clearSessionRecovery(nextSessionId?: string): void {
  if (!sessionRecovery || sessionRecovery.id === nextSessionId) return
  sessionRecovery = undefined
  notice.setText('')
  notice.setKind('')
}
function setConnection(value: 'connecting' | 'connected' | 'reconnecting' | 'closed'): void {
  connected = value === 'connected'
  if (!connected) pluginUiConnection.disconnect()
  skinConnectionChanged?.(connected)
  // Revalidate UI authority on recovery even if model or session catalog refreshes fail.
  if (clientRoster.setOnline(connected)) {
    if (!connected) clientModules.reconciler.suspendAdditive()
    scheduleClientRosterRead()
  }
  const currentSessionId = clientModules.session.sessionId
  if (currentSessionId && clientModules.session.readiness.getSnapshot().status !== 'history-only')
    clientModules.session.setReadiness(
      connected
        ? sessionPending || !sessionBinding.session?.attached
          ? 'connecting'
          : 'ready'
        : value === 'closed'
          ? 'failed'
          : 'connecting',
      currentSessionId,
    )
  if (!connected) {
    sidebarPages.reset()
    permissionConnectionEpoch++
    if (sessionBinding.session) {
      permissionRefreshPending = true
      sessionYoloEnabled = undefined
      // An interrupted first submission must not replay its permission choice after reconnecting.
      initialPermissionPending = undefined
    }
  }
  topbarRuntime.setConnectionState(value)
  setConnectionNotice(value)
  settings.setConnected(connected)
  renderControls()
}
const dockControlsHost = hosts.dockControls
function renderControls(): void {
  pendingPrompt.set(submissions.firstPrompt)
  updateSkillsWorkspace()
  composerController.renderControls()
}
function updateSkillsWorkspace(): void {
  // The first scope comes from startup or an explicit selection that supersedes it.
  if (sessionBinding.isCurrent(initialSkillsBinding) && startupSkillsScope !== 'ready') {
    skillsWorkspace.set(startupSkillsScope === 'loading' ? null : false)
    return
  }
  const cwd = sessionBinding.session?.cwd
  const id =
    selectedWorkspace?.workspaceId ?? (cwd && workspaceRows.find((row) => row.path === cwd)?.workspaceId)
  const workspace = id && /^[a-f0-9]{64}$/.test(id) ? id : undefined
  const pending = sessionPending || (startupWorkspacePending && !workspaceController.loaded)
  skillsWorkspace.set(pending ? null : (workspace ?? (workspaceController.loaded ? undefined : false)))
}
// During streaming every event makes the trace panel walk all nodes, costing more than the timeline in long sessions.
// While busy, throttle panel updates to 500ms with a trailing update using the latest view; terminal and idle paths
// flush immediately so final state is timely. Throttle at the app call site; region mounting remains synchronous.
const TRACE_THROTTLE_MS: number = 500
let tracePaintedAt = 0
let traceTrailing: ReturnType<typeof setTimeout> | undefined
let tracePending:
  | {
      sessionId: string
      view: WebView
      turns: readonly UITurn[] | undefined
      meta: ReturnType<typeof transcriptMeta>
    }
  | undefined
function render(): void {
  turnController.render()
}
function transcriptMeta(): ReturnType<typeof turnController.transcriptMeta> {
  return turnController.transcriptMeta()
}
/** Loads earlier pages, `limit` at most, until the parked approval's node is loaded. */
function searchApproval(limit?: number): void {
  turnController.searchApproval(limit)
}
async function list(change?: ClientModuleSessionChange, metadata: boolean | 'reconnect' = false) {
  const epoch = ++listGeneration
  if (change) sidebarPages.invalidateSession(change.sessionId, change.cwd, workspaceRows, change.workspaceId)
  // Metadata can reveal sessions started elsewhere. The connection binding reloads inventory on reconnect.
  if (change?.created || metadata === true) sessionInventory.invalidate()
  if (change?.created) {
    const groupId =
      change.workspaceId ?? workspaceRows.find((row) => row.path === change.cwd)?.workspaceId ?? 'unassigned'
    await sidebarPages.created(groupId)
  } else await sidebarPages.refresh(!!metadata)
  if (epoch !== listGeneration) return
  const rows = new Map(sidebarPages.rows().map((row) => [row.sessionId, row]))
  const selected = sessionBinding.session
  if (selected) {
    const binding = sessionBinding.capture()
    const current = () => epoch === listGeneration && sessionBinding.isCurrent(binding, selected)
    const match = await lookupSession(client, selected.id, current)
    if (!current()) return
    if (match) {
      if (match.title) sessionTitles.set(match.sessionId, match.title)
      rows.set(match.sessionId, match)
    }
  }
  sessionRows = [...rows.values()]
  if (sessionBinding.session && projection) render()
  updateSidebar()
  const selectedRow = sessionRows.find((row) => row.sessionId === sessionBinding.session?.id)
  if (selectedRow?.title || (selectedRow && !projection?.nodes.some((node) => node.kind === 'user')))
    topbarRuntime.setTaskTitle(selectedRow.title ?? t('app.status.newTask'))
}
function open(id: string, options: OpenSessionOptions = {}): Promise<void> {
  pluginUiEntries.close('sidebar')
  return sessionController.open(id, options)
}
function shouldOpenSession(id: string): boolean {
  if (sessionPending && sessionBinding.targetId === id) return false
  return draftingNew || sessionBinding.session?.id !== id
}
function openWorkbenchSession(id: string): void {
  run(async () => {
    pluginUiEntries.close('sidebar')
    homeNavigation.close()
    // The session already showing behind a page needs no second open.
    if (shouldOpenSession(id)) await open(id)
    clientModules.sidebar?.close()
  })
}
function forkSidebar(id: string, title: string): Promise<void> {
  pluginUiEntries.close('sidebar')
  homeNavigation.close()
  return sessionController.forkSidebar(id, title)
}

function forkTurn(turn: UITurn): Promise<void> {
  return sessionController.forkTurn(turn)
}
/** A failed turn's retry enters the same submission path as the composer. */
function retryTurn(turn: UITurn): Promise<void> | undefined {
  return submissionController.retryTurn(turn)
}
/** A failure that needs configuration opens the settings page that fixes it. */
function openErrorSettings(target: 'account' | 'model'): void {
  settingsRegion.open('model')
  if (target === 'model') run(() => settings.open())
  else run(() => settings.openAccount())
}
function beginExplicitNewDraft(showWorkspacePicker = true, workspace?: WorkspaceEntry): Promise<void> {
  requestNewSession()
  return beginNewDraft(showWorkspacePicker, workspace)
}
async function beginNewDraft(
  showWorkspacePicker = true,
  workspace?: WorkspaceEntry,
  supersedeSessionLoad = false,
  initialPrompt?: string,
): Promise<void> {
  if (submissions.sending || (sessionPending && !(supersedeSessionLoad && sessionBinding.targetId))) return
  pluginUiEntries.close('sidebar')
  // A new draft the current filter would hide reads as a lost session: show the live list first.
  if (sessionInventory.getSnapshot().mode === 'archived') sessionInventory.setMode('active')
  sessionInventory.invalidate()
  void businessAgentSuggestions.refresh()
  selectComposerDraft()
  sessionPending = true
  workspaceController.resolveDraft(workspace)
  readOnlyController.clear()
  clearSessionRecovery()
  const { binding: epoch, previous } = sessionBinding.begin()
  if (previous.session && knownSessionModel && !fusion.isLocked(previous.session.id, sessionRows))
    rememberWebComposer({ model: knownSessionModel })
  references.clear()
  const stop = previous.stop
  moduleSessionId = undefined
  clientModules.session.setSession(undefined)
  projection = undefined
  draftingNew = true
  draftModelSettingsEdited = false
  draftModelExplicit = false
  draftLoopEdited = false
  draftLoop = newSessionCatalog && defaultLoop(newSessionCatalog.defaults)
  draftPreset = undefined
  draftPermission = undefined
  draftBundles = []
  pendingSessionKey = crypto.randomUUID()
  broadcast('agnes:draft-started')
  knownSessionModel = defaultDraftModel()
  syncDraftPermission()
  permissionRefreshPending = false
  initialPermissionPending = undefined
  initialModelPending = undefined
  modelChangePending = false
  liveApproval?.finish({ unanswered: 'detached' })
  liveApproval = undefined
  renderer.reset()
  const url = localLocationUrl()
  url.searchParams.delete('session')
  const settingsHash =
    url.searchParams.has('settings') && url.hash.startsWith('#settings-subsection-') ? url.hash : ''
  url.hash = settingsHash
  history.replaceState(history.state, '', preserveRouteParams(url))
  topbarRuntime.setTaskTitle(t('app.newSession.defaultTitle'))
  if (initialPrompt) composerRuntime.setDraft(initialPrompt)
  render()
  if (!selectedWorkspace?.available && showWorkspacePicker) workspaceController.open(true)
  else composerRuntime.focus()
  sessionPending = true
  renderControls()
  let cleanupError: unknown
  // Catalog reads do not depend on detaching the old view. Start them together, but
  // keep submission disabled until both the catalog and client roster are ready.
  const catalogReady = (async () => {
    await refreshSessionCatalog()
    if (sessionBinding.isCurrent(epoch) && draftingNew && !draftModelExplicit && !draftModelSettingsEdited) {
      knownSessionModel = defaultDraftModel()
    }
  })().catch((error: unknown) => {
    cleanupError = error
  })
  // The binding and module identity already belong to the draft. Its roster can share
  // in-flight catalog checks while the old subscription is being closed.
  const rosterReady = clientModules.reconciler.reconcileNow().catch((error: unknown) => {
    cleanupError ??= error
  })
  try {
    const stopped = await stopWithTimeout(stop)
    if (!stopped) {
      notice.setText(() => t('app.notice.oldSessionClosing'))
      notice.setKind('warning')
    }
  } catch (error) {
    cleanupError = error
  }
  try {
    await previous.session?.detach()
  } catch (error) {
    cleanupError ??= error
  } finally {
    await Promise.all([catalogReady, rosterReady])
    if (sessionBinding.isCurrent(epoch)) {
      sessionPending = false
      render()
    }
  }
  if (cleanupError) throw cleanupError
}
function selectComposerDraft(id?: string, options: { preserve?: boolean; carry?: boolean } = {}): void {
  switchComposerDraft(composerDrafts, composerRuntime, profileName, id, options)
}
let modelReadGeneration = 0
let modelAppliedGeneration = 0
/** All draft entry points use the same permitted defaults; an existing session keeps its own model. */
function defaultDraftModel(): KnownSessionModel | undefined {
  const models = runtimeModels.filter((model) => modelCatalogSource.available(runtimeModels, model))
  const remembered = selectionFromMemory(models, accountProvider).model
  const admin = newSessionCatalog && defaultModelAdapter(newSessionCatalog.defaults)
  const preferred =
    admin &&
    models.find(
      (model) =>
        model.id === admin.model &&
        newSessionCatalog?.modelAdapters.some(
          (adapter) =>
            adapter.id === admin.id &&
            adapter.version === admin.version &&
            adapter.models.some((entry) => entry.id === model.id && entry.route === model.route),
        ),
    )
  const chosen = preferred ?? remembered ?? (modelCatalogSource.active() ? models[0] : undefined)
  return chosen ? modelDefaults(chosen) : undefined
}
async function refreshModels(catalogReady?: Promise<void>): Promise<ModelPickerOption[]> {
  const generation = ++modelReadGeneration
  const apis = await measurePreparation('models', () => client.apis())
  // Start the model read immediately; defaults and labels must settle before selection is applied.
  await catalogReady
  if (generation <= modelAppliedGeneration) return runtimeModels
  const models = modelCatalogSource.visible(
    namedModels(apis.profile.models ?? [], configuredAccounts ?? []).map((m) => ({
      ...m,
      authority: 'backend' as const,
    })),
  )
  modelAppliedGeneration = generation
  runtimeModels = models
  configured = runtimeModels.length > 0
  if (
    draftingNew &&
    !draftModelExplicit &&
    !draftModelSettingsEdited &&
    !modelChangePending &&
    !permissionChangePending
  ) {
    knownSessionModel = defaultDraftModel()
    syncDraftPermission()
  }
  renderControls()
  return models
}
async function selectPermission(mode: PermissionMode): Promise<boolean> {
  if (!connected || sessionPending || permissionChangePending || permissionRefreshPending) return false
  if (!sessionBinding.session && draftingNew) {
    if (!allowedPermissionLevels(runtimeCatalog).includes(permissionLevel(mode)))
      throw new Error(settingsText('notAllowed'))
    draftPermission = mode
    syncDraftPermission()
    rememberWebComposer({ permission: mode })
    reportSuccess('session-permission', t('app.permission.draftNotice', { mode: permissionLabel(mode) }))
    renderControls()
    return true
  }
  if (!sessionBinding.session) return false
  const session = sessionBinding.session
  const epoch = sessionBinding.capture()
  const connectionEpoch = permissionConnectionEpoch
  // An open session keeps the level it was created with; only the approval (yolo) switch changes.
  const level =
    sessionPermissionLevel(
      sessionRows.find((row) => row.sessionId === session.id),
      runtimeCatalog,
    ) ?? (permissionMode === 'view' ? 'read-only' : 'workspace-write')
  // Skipping approvals never widens a read-only session.
  const requestedYolo = yoloEnabled(mode) && level !== 'read-only'
  const current = () =>
    sessionBinding.isCurrent(epoch, session) &&
    !sessionPending &&
    connectionEpoch === permissionConnectionEpoch
  permissionChangePending = true
  renderControls()
  try {
    const applied = await session.setYolo(requestedYolo)
    if (!current()) return false
    // The switch is durable even if reading back the new permission fails.
    permissionSelectionSeq = applied.effectiveFromSeq
    initialPermissionPending = undefined
    sessionYoloEnabled = undefined
    const actual = await session.projectUI(undefined, { surface: 'web' })
    if (!current() || (actual.yolo !== undefined && actual.upto < permissionSelectionSeq)) return false
    sessionYoloEnabled = actual.yolo ?? (requestedYolo || level === 'full-access')
    permissionMode = openSessionMode(level, sessionYoloEnabled, permissionMode)
    if (permissionMode !== mode) {
      // A different level needs a new session. Say so, and offer the path that works.
      const label = permissionLabel(mode)
      notice.setText(() =>
        t('app.permission.newSessionsOnly', { mode: label, current: permissionLabel(permissionMode) }),
      )
      notice.setKind('')
      notice.offer({
        label: t('app.permission.useInNew', { mode: label }),
        run: () =>
          run(async () => {
            await beginExplicitNewDraft(false)
            await selectPermission(mode)
          }),
      })
      return false
    }
    rememberWebComposer({ permission: mode })
    reportSuccess(
      'session-permission',
      mode === 'full'
        ? t('app.permission.notice.full')
        : t('app.permission.notice.mode', { mode: permissionLabel(mode) }),
    )
    return true
  } catch (error) {
    if (sessionBinding.isCurrent(epoch, session) && !sessionPending) showError(error)
    return false
  } finally {
    if (sessionBinding.isCurrent(epoch, session) && !sessionPending) {
      permissionChangePending = false
      render()
    }
  }
}
function modelDefaults(option: ModelPickerOption): KnownSessionModel {
  const record = runtimeModels.find((m) => m.route === option.route && m.id === option.id)
  return {
    route: option.route,
    id: option.id,
    settings: {
      ...record?.defaultSettings,
    },
  }
}
async function readAuxiliaryModels(): Promise<import('@agnes/web-ui').SessionAuxiliarySnapshot> {
  const session = sessionBinding.session
  if (!session) throw new Error('Session unavailable')
  const binding = sessionBinding.capture()
  const [capabilities, defaults] = await Promise.all([session.capabilities(), loadAuxiliaryModelDefaults()])
  if (!sessionBinding.isCurrent(binding, session) || !capabilities?.modelRoutes.value)
    throw new Error('Session unavailable')
  const routes = capabilities.modelRoutes.value
  return { fast: routes.fast ?? null, verifier: routes.verifier ?? null, defaults }
}
async function selectAuxiliaryModel(slot: 'fast' | 'verifier', option: ModelPickerOption): Promise<boolean> {
  const session = sessionBinding.session
  const epoch = sessionBinding.capture()
  if (
    !session ||
    !connected ||
    submissions.sending ||
    sessionPending ||
    modelChangePending ||
    auxiliaryModelPending
  )
    return false
  auxiliaryModelPending = true
  try {
    await session.setModel({ slot, route: option.route, model: option.id })
    if (!sessionBinding.isCurrent(epoch, session) || sessionPending) return false
    return true
  } catch (error) {
    if (sessionBinding.isCurrent(epoch, session)) showError(error)
    return false
  } finally {
    auxiliaryModelPending = false
  }
}
async function selectModelSettings(settings: ModelSettings): Promise<boolean> {
  if (!knownSessionModel) return false
  return selectModel(knownSessionModel, settings)
}
async function selectModel(option: ModelPickerOption, settings?: ModelSettings): Promise<boolean> {
  if (sessionPending || modelChangePending || auxiliaryModelPending) return false
  if (fusion.locked || (fusion.active && (settings !== undefined || !fusion.disable(appSessionContext))))
    return false
  const sameModel = knownSessionModel?.route === option.route && knownSessionModel.id === option.id
  const selected: KnownSessionModel =
    settings === undefined
      ? sameModel && knownSessionModel
        ? knownSessionModel
        : modelDefaults(option)
      : {
          route: option.route,
          id: option.id,
          settings: { ...settings },
        }
  const session = sessionBinding.session
  if (!session && draftingNew) {
    draftModelExplicit = true
    if (settings !== undefined) draftModelSettingsEdited = true
    else if (!sameModel) draftModelSettingsEdited = false
    knownSessionModel = selected
    rememberWebComposer({ model: knownSessionModel })
    reportSuccess('session-primary-model', t('app.notice.newSessionModel'))
    renderControls()
    return true
  }
  if (!session) return false
  const epoch = sessionBinding.capture()
  modelChangePending = true
  renderControls()
  try {
    const applied = await session.setModel({
      slot: 'primary',
      route: option.route,
      model: option.id,
      thinking: selected.settings?.thinking ?? null,
      contextWindow: selected.settings?.contextWindow ?? null,
    })
    if (!sessionBinding.isCurrent(epoch, session) || sessionPending) return false
    modelSelectionSeq = applied.effectiveFromSeq
    knownSessionModel = selected
    rememberWebComposer({ model: knownSessionModel })
    initialModelPending = undefined
    reportSuccess('session-primary-model', t('app.notice.modelSaved'))
    sessionBinding.live?.refresh()
    return true
  } catch (error) {
    if (sessionBinding.isCurrent(epoch, session) && !sessionPending) showError(error)
    return false
  } finally {
    if (sessionBinding.isCurrent(epoch, session) && !sessionPending) {
      modelChangePending = false
      renderControls()
    }
  }
}
async function savedConfiguration(saved: ConfigSnapshot): Promise<void> {
  clientModules.voice?.refresh()
  firstRun.updated(saved)
  notice.setKind('')
  accountProvider = saved.provider
  configuredAccounts = saved.accounts
  await modelRefresh.request()
  const savedModels = runtimeModels
  const published = savedModels.some(
    (entry) =>
      entry.route === (saved.provider?.route ?? saved.provider?.id) && entry.id === saved.provider?.model,
  )
  if (!saved.configured && !savedModels.length) {
    notice.setText(() => t('app.model.noAccounts'))
    return
  }
  if (saved.effect === 'restart-required' || !published) {
    // The account owner reports the authoritative restart consequence.
    if (!published && saved.effect !== 'restart-required')
      notice.setText(() => t('app.model.savedNotEffective'))
    return
  }
}
onWindowFocus(() => {
  if (connected)
    run(async () => {
      await list(undefined, true)
    })
})
const { appearance, skins: skinGroup } = createAppearanceController({
  locale: clientModules.locale,
  profile: () => (connected ? profileName : ''),
  backendIdentity: frontendBackendIdentity,
  listSkins: (profile) => client.skins.list(profile),
  async selectSkin(profile, revision, choice, isCurrent) {
    const context = await PluginAdminApi.context()
    if (!isCurrent() || context.profile !== profile) throw new Error('Skin selection scope changed')
    await new PluginAdminApi(context).selectSkin(revision, choice)
  },
})
skinConnectionChanged = (ready) => {
  if (!ready) skinGroup.invalidate()
  else if (profileName) void skinGroup.refresh()
}
clientModules.locale.subscribe(() => {
  renderControls()
  updateSidebar()
  appearance.sync()
  skinGroup.sync()
})
onPageHide(
  registerImageEditorPanel({
    onSubmit: (payload, targetSessionId) => submissionController.submitImageEdit(payload, targetSessionId),
    isBusy: () => submissions.sending || stopping || !connected || sessionPending,
  }),
)
onPageHide(composerCommands.subscribe(() => queueMicrotask(renderControls)))

function handleComposerCancel(): void {
  commandController.handleComposerCancel()
}
function handleQueuedAction(itemId: string, kind: 'sendNow' | 'removeQueued' | 'promote'): void {
  commandController.handleQueuedAction(itemId, kind)
}

function refreshSessionControls(session: Session): Promise<void> {
  return commandController.refreshSessionControls(session)
}
function readSessionControls(session: Session): Promise<ApplySessionControls> {
  return commandController.readSessionControls(session)
}
function handleComposerDraftChange(value: string): void {
  composerDrafts.save({ text: value, references: composerRuntime.getDraftReferences() })
  composerController.handleComposerDraftChange(value)
}
function prepareComposerSession(options?: { carryDraft?: boolean }): Promise<Session> {
  return submissionController.prepareComposerSession(options)
}

function submitComposer(options?: { steer?: boolean }): void {
  if (!composerController.submitSideQuestion()) submissionController.submitComposer(options)
}
const diagnostics = createDiagnosticsDialog({
  call: (method, params) => client.call(method, params),
  context: () => ({
    sessionId: sessionBinding.session?.id ?? null,
    sessionTitle: sessionTitles.get(sessionBinding.session?.id ?? '') ?? null,
    projection,
    projectionHasEarlier: sessionBinding.live?.hasEarlier() ?? false,
  }),
})
sessionViewCommands.reportProblem = (trigger) => diagnostics.open(trigger)
const stopConnectionEvents = bindConnectionEvents(appSessionContext, {
  reconnect,
  setConnection,
  async refresh() {
    // Notices sent while the connection was down are lost; the daemon's current state replaces them.
    void readSessionActivity()
    await modelRefresh.request()
    await list(undefined, 'reconnect')
  },
  recover(message) {
    if (!sessionRecovery) return false
    renderSessionRecovery(message)
    return true
  },
})
/** Gap and generation notices name their session; another session's are not this view's concern. */
const forCurrent = (payload: unknown): boolean =>
  sessionBinding.session !== undefined &&
  (payload as { sessionId?: unknown } | undefined)?.sessionId === sessionBinding.session.id
client.on('gap', (payload) => {
  if (!forCurrent(payload)) return
  const message = () => t('app.gap.partial')
  if (sessionRecovery) renderSessionRecovery(message)
  else notice.setText(message)
  void sessionBinding.live?.resync().catch(showError)
})
client.on('generationChanged', (payload) => {
  if (!forCurrent(payload)) return
  void sessionBinding.live?.resync().catch(showError)
})
// A cold daemon reports its tree and packages in quick succession; notices that close share one read.
const packageNotices = coalesceBurst(() => {
  scheduleClientRosterRead()
  broadcast('agnes:plugins-invalidated')
  void modelRefresh.request().catch(showError)
}, 100)
// Roster invalidation push: packages_changed is only a hint; reread the roster on receipt.
client.on('notice', (payload) => {
  const incoming = payload as { kind?: unknown; detail?: unknown }
  if (incoming.kind === 'session_activity') {
    const detail = incoming.detail as SessionActivity | undefined
    if (detail?.sessionId && detail.state) sessionActivity.apply(detail)
    if (detail?.state === 'running' && !sessionRows.some((row) => row.sessionId === detail.sessionId))
      void list({ sessionId: detail.sessionId }, true).catch(showError)
    return
  }
  if (incoming.kind === 'automation_attention') {
    notice.setKind('warning')
    notice.setText(() => t('app.automation.needsAttention'))
    return
  }
  if (incoming.kind !== 'packages_changed' && incoming.kind !== 'tree_changed') return
  const detail =
    typeof incoming.detail === 'object' && incoming.detail !== null
      ? (incoming.detail as { profile?: unknown; packageId?: unknown; reason?: unknown })
      : undefined
  if (incoming.kind === 'packages_changed') pluginUiConnection.packagesChanged(detail)
  if (profileName && detail?.profile === profileName) {
    clientModules.reconciler.retirePending()
    skinGroup.invalidate()
    packageNotices.request()
  }
})
onPageVisible(() => {
  reconnect.resume()
  void list(undefined, true).catch(showError)
  void modelRefresh.request().catch(showError)
  scheduleClientRosterRead()
})
onHistoryNavigation(() => {
  const params = new URL(location.href).searchParams
  if (!backendFrame() && params.has('remote')) return
  const id = params.get('session')
  if (!id && params.has('settings') && !params.has('new')) return
  run(async () => {
    if (id) {
      if (shouldOpenSession(id)) await open(id)
      return
    }
    const workspace =
      params.get('new') === '1'
        ? workspaceRows.find((row) => row.available && row.workspaceId === params.get('workspaceId'))
        : undefined
    if (sessionBinding.session || !draftingNew)
      await beginNewDraft(!homeNavigation.getSnapshot() && !params.has('settings'), workspace, true)
    else if (workspace && workspace !== selectedWorkspace) {
      workspaceController.resolveDraft(workspace)
      renderControls()
    }
  })
})
async function refreshModelConfiguration(): Promise<void> {
  const snapshot = await measurePreparation('profile', () => pluginUiConnection.readProfile())
  accountProvider = snapshot.provider
  configuredAccounts = snapshot.accounts
  const catalogReady = refreshSessionCatalog()
  await Promise.all([catalogReady, refreshModels(catalogReady)])
}
const modelRefresh = createRefreshCoordinator({
  refresh: refreshModelConfiguration,
  canRefresh: () => connected && pageVisible(),
})
const sessionConfigurationChanged = () => void modelRefresh.request().catch(showError)
const stopSessionConfiguration = onBroadcast(
  'agnes:session-configuration-changed',
  sessionConfigurationChanged,
)
// A started agent or quick action hands its session over here instead of reloading the page.
const stopOpenSession = onBroadcast('agnes:open-session', (event) => {
  const detail = (event instanceof CustomEvent ? event.detail : {}) as Partial<StartedSession>
  const { sessionId, prompt, send, yolo } = detail
  if (typeof sessionId !== 'string') return
  run(async () => {
    // The page behind stays up until the conversation is ready, so no empty frame shows between.
    try {
      await open(sessionId)
      // Fail closed: selectPermission reports its own error; without Full access the draft is kept unsent.
      const unsafe = yolo && !(await selectPermission('full'))
      if (prompt) composerRuntime.setDraft(prompt)
      if (prompt && send && !unsafe) submitComposer()
    } finally {
      homeNavigation.close()
    }
  })
})
onPageHide(() => {
  stopOpenSession()
  fusion.dispose()
  notice.clearErrors()
  readOnlyController.clear()
  sidebarPages.reset()
  intentionalClose = true
  stopSessionInventory()
  stopConnectionEvents()
  stopTerminalNavigation()
  stopSurfaceSettings()
  stopDesktopNavigateDiagnostics()
  stopSettingsRouting()
  statusCheck.dispose()
  stopHomeRouting()
  for (const stop of stopHomeSelection) stop()
  sessionSearch.dispose()
  homePages.dispose()
  removeHomeEntries()
  workspaceController.dialog.dispose()
  unbindDialogSheets()
  firstRun.dispose()
  const dockHost = dockControlsHost
  if (dockHost) unmountWorkbench(dockHost)
  unmountAppShell()
  modelRefresh.stop()
  packageNotices.stop()
  pluginUiConnection.close()
  stopPluginUiConfiguration()
  stopSessionConfiguration()
  reconnect.cancel()
  titleRefresh.close()
  const { previous } = sessionBinding.begin()
  void (previous.stop?.() ?? Promise.resolve()).finally(() => client.close())
})

const startup = backendFrameStartup(async () => {
  const startupSelection = sessionBinding.capture()
  setConnection('connecting')
  if (!wsUrl) throw new Error(t('app.ws.unavailable'))
  // A first connection that fails never reports `closed`; the page may hold a stale daemon address.
  try {
    runtimePlatform = (await measurePreparation('connection', () => client.initialize())).platform
  } catch (error) {
    if (!intentionalClose) reconnect.start()
    throw error
  }
  setConnection('connected')
  reconnect.reset()
  void workspaceController.refreshPicker()
  const snapshot = await measurePreparation('profile', () => pluginUiConnection.readProfile())
  accountProvider = snapshot.provider
  profileName = snapshot.profile
  void skinGroup.refresh()
  // A session selection reads its own roster. Defer the profile-only read until we know there
  // is no session to open, so startup never verifies and imports the same modules twice.
  configuredAccounts = snapshot.accounts
  // Existing conversations do not need a model catalog to open. Keep its read in flight while
  // the session and workspace lists resolve; only new-draft defaults depend on its result.
  const models = refreshModels().then(
    () => ({ status: 'fulfilled' as const }),
    (reason: unknown) => ({ status: 'rejected' as const, reason }),
  )
  const linkedId = () => linkedStartupSessionId(localStartupSearchParams(), !!homeNavigation.getSnapshot())
  const startLinked = (id: string) =>
    beginStartupSession({
      owner: sessionBinding,
      requested: () => linkedId() === id,
      lookup: async (current) =>
        sessionRows.find((row) => row.sessionId === id) ?? lookupSession(client, id, current),
      open: (row) => open(id, { prefetchedRow: row }),
      restorePrompt: () => {
        if (requestedPrompt && sessionBinding.session?.id === id) composerRuntime.setDraft(requestedPrompt)
      },
    })
  const id = linkedId()
  const linked = id && sessionBinding.isCurrent(startupSelection) ? startLinked(id) : undefined
  const startupCurrent = () => linked?.current() ?? sessionBinding.isCurrent(startupSelection)
  startupWorkspacePending = !!linked
  // The session has its own authorized metadata read. The first sidebar refresh only loads pages.
  const [workspaces, sessions] = await readPreparationLists(client.workspace, () =>
    linked ? sidebarPages.refresh() : list(),
  )
  if (intentionalClose) return
  startupWorkspacePending = false
  if (workspaces.status === 'fulfilled' && !workspaceController.loaded) {
    const cwd = sessionBinding.session?.cwd
    if (!selectedWorkspace && (cwd || startupCurrent())) {
      selectedWorkspace = workspaces.value.items.find((row) =>
        cwd ? row.path === cwd : row.workspaceId === startupRequest.get('workspaceId'),
      )
    }
    workspaceController.apply(workspaces.value)
  } else if (workspaces.status === 'rejected' && startupCurrent() && !sessionRecovery)
    showError(new Error(t('app.workspaceList.unreadable'), { cause: workspaces.reason }))
  moduleSessionChanged = async (change) => {
    if (change.created) workspaceController.apply(await client.workspace.list())
    await list(change, !change.created)
  }
  for (const change of pendingModuleSessionChanges.splice(0))
    void moduleSessionChanged(change).catch(showError)
  // A user choice also owns whether the account setup dialog may open.
  if (!startupCurrent()) return updateSkillsWorkspace()
  if (sessions.status === 'rejected') throw sessions.reason
  const { empty, first } = startupSidebarSelection(sidebarPages.snapshot())
  // Accounts without a usable model get a notice that leads to settings; a load never opens the dialog.
  let modelNotice = false
  let modelsHandled = false
  const awaitModels = async () => {
    const result = await models
    if (modelsHandled) return
    modelsHandled = true
    if (result.status === 'rejected') showError(result.reason)
    modelNotice = needsModelNotice({
      modelsRead: result.status === 'fulfilled',
      models: runtimeModels.length,
      accounts: snapshot.accounts?.length ?? 0,
    })
    if (modelNotice) renderControls()
  }
  let missingSession = false
  const showModelNotice = () => {
    // A link to a session that is gone keeps its own notice.
    if (!modelNotice || configured || missingSession) return
    notice.setText(() => t('app.model.noneUsable'))
    notice.offer({
      label: t('app.model.openSettings'),
      run: () =>
        run(async () => {
          settingsRegion.open('model')
          await settings.open()
        }),
    })
  }
  const currentAddress = localStartupSearchParams()
  const selected = linked ? id : currentAddress.get('session')
  const homeOpen = !!homeNavigation.getSnapshot()
  const workbenchLanding = !currentAddress.has('settings') && !homeOpen
  const guided = empty && !currentAddress.get('settings') && !homeOpen && !selected && needsFirstRun(snapshot)
  // A link can restore a draft underneath a home page or the settings dialog.
  const startNew = currentAddress.get('new') === '1'
  // The workbench canonicalizes the address before the startup lists finish loading.
  const desktopDraft = startupRequest.get('desktop') === '1' && workbenchLanding
  if (startNew && workbenchLanding) {
    requestNewSession()
    sessionPending = false
    const draftReady = beginNewDraft(configured, undefined, false, requestedPrompt || undefined)
    const draftSelection = sessionBinding.capture()
    const finishPreparation = sessionBinding.holdPreparation()
    await Promise.all([draftReady, awaitModels()])
    if (!sessionBinding.isCurrent(draftSelection) || !draftingNew) return
    if (requestedLoop) {
      const match = newSessionCatalog?.loops.find((entry) => `${entry.id}@${entry.version}` === requestedLoop)
      if (!match) throw new Error(settingsText('notAllowed'))
      draftLoop = { id: match.id, version: match.version }
      draftLoopEdited = true
    }
    if (requestedPreset) {
      // A legacy link names a permission level as its preset; a Host that lists levels takes it as one.
      const level =
        runtimeCatalog?.permissions && isPermissionLevel(requestedPreset) ? requestedPreset : undefined
      if (
        level
          ? !allowedPermissionLevels(runtimeCatalog).includes(level)
          : !runtimeCatalog?.presets.some((entry) => entry.id === requestedPreset)
      )
        throw new Error(settingsText('notAllowed'))
      if (level) draftPermission = permissionModeOf(level)
      else draftPreset = requestedPreset
      syncDraftPermission()
    }
    if (requestedBundles.length) {
      if (
        new Set(requestedBundles).size !== requestedBundles.length ||
        requestedBundles.length > 64 ||
        requestedBundles.some((id) => !runtimeCatalog?.bundles?.some((bundle) => bundle.id === id))
      )
        throw new Error(settingsText('bundleUnavailable'))
      draftBundles = requestedBundles
    }
    finishPreparation()
    renderControls()
    await firstRun.initialize(snapshot, true)
    showModelNotice()
    return
  }
  const startupSettings = startupSettingsLink.id
  // A link to the old history or archive page opens the sidebar's search or archived list instead.
  const startupTerminal = settingsRoute(startupSettings).terminal === true
  const startupMoved = movedSettingsTarget(startupSettings)
  const startupSection = startupMoved ? undefined : settingsSections.get(settingsRoute(startupSettings).id)
  if (selected) {
    const opening = linked ?? startLinked(selected)
    const result = await opening.result
    if (result === 'superseded' || !opening.current()) return
    if (typeof result === 'object') throw result.error
    if (result === 'missing') {
      missingSession = true
      scheduleClientRosterRead(true)
      notice.setText(() => t('app.session.notFound'))
      renderControls()
    }
  } else if (first && !startNew && !desktopDraft) await open(first.sessionId, { prefetchedRow: first })
  else if (empty || startNew || desktopDraft || (backendFrame() && workbenchLanding)) {
    // Finishing or skipping the guide already starts a draft. Its Host catalogs must not
    // delay account setup; that draft still waits for the same catalogs before submission.
    if (!guided) {
      if ((desktopDraft || backendFrame()) && !startNew) requestNewSession()
      if (startNew || (backendFrame() && !sessionBinding.targetId)) sessionPending = false
      await beginNewDraft(
        configured && !startupSection && !startupTerminal && !startupMoved && !homeNavigation.getSnapshot(),
      )
    }
  } else {
    scheduleClientRosterRead(true)
    sessionPending = false
    renderControls()
  }
  startupSkillsScope = 'ready'
  updateSkillsWorkspace()
  const modelSelection = sessionBinding.capture()
  await awaitModels()
  if (!sessionBinding.isCurrent(modelSelection)) return
  if (sessionBinding.session?.id === selected) openStartupAnchors(startupRequest, selected, ownerCall)
  const shown = await firstRun.initialize(
    snapshot,
    !empty || Boolean(startupSection || startupTerminal || startupMoved || homeNavigation.getSnapshot()),
  )
  if (
    guided &&
    sessionBinding.isCurrent(startupSelection) &&
    !homeNavigation.getSnapshot() &&
    !settings.isOpen()
  ) {
    // The visible guide still needs the profile roster for the shell beneath it.
    if (shown) scheduleClientRosterRead(true)
    else await beginNewDraft(true)
  }
  if (startupMoved && !isDeferredCloudSettings())
    openMovedSettingsLink(startupSettings, {
      searchSessions: () => sessionSearch.open(),
      showArchived: () => sessionInventory.setMode('archived'),
    })
  showModelNotice()
  const settingsSelection = sessionBinding.capture()
  if ((startupSection || startupTerminal) && !startupSettingsDismissed && !isDeferredCloudSettings()) {
    if (!backendFrame()) settingsRegion.open('model')
    await settings.open(startupRequest.get('settings') ?? startupSettings)
    if (!sessionBinding.isCurrent(settingsSelection) || !settings.isOpen()) return
    settingsRegion.route(settingsLinkTarget(startupSettingsLink))
  }
})
run(async () => {
  try {
    await startup()
  } catch (error) {
    if (startupSkillsScope === 'loading') {
      startupSkillsScope = 'unavailable'
      updateSkillsWorkspace()
    }
    throw error
  }
})
