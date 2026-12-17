import type { ModelSettings } from '@agnes/protocol'
import type { Session } from '@agnes/sdk/browser'
import { reportSuccess } from '@agnes/web-ui'
import type { AppSessionContext } from '../app.js'
import { rememberWebComposer } from '../composer-memory.js'
import { fusionText } from '../fusion-locale.js'
import type { ModelPickerOption } from '../model-picker/types.js'
import {
  activateFusionOnLiveSession,
  applyRoleChoice,
  applyThinkingChoice,
  canAutoRestoreDraft,
  canSwitchLiveSession,
  ensureRuntimeCatalog,
  FUSION_PRESET,
  type FusionChoices,
  type FusionModel,
  type FusionPair,
  type FusionPreview,
  fallbackSingleModel,
  fusionAvailableInCatalog,
  hasCustomChoices,
  isInsufficientFusionModels,
  isTurnBusy,
  leaveFusionOnLiveSession,
  liveRollbackChoices,
  type PendingForkStage,
  pairRollbackChoices,
  plannerModel,
  previewFusion,
  readFusionMemory,
  readLiveFusionHydration,
  readLockedFusionPair,
  resolveDefaultBasePreset,
  settleForkedFusionStage,
  stageForkedFusion,
  stageFusion,
  updateFusionOnLiveSession,
  updateSessionRowPreset,
  WEB_FUSION_MEMORY_KEY,
  withConfirmedPair,
  writeFusionMemory,
} from './fusion-selection.js'

export { ensureRuntimeCatalog, WEB_FUSION_MEMORY_KEY }

type Context = Pick<
  AppSessionContext,
  | 'connected'
  | 'configured'
  | 'current'
  | 'draftBundles'
  | 'draftPreset'
  | 'draftingNew'
  | 'pendingSessionKey'
  | 'runtimeCatalog'
  | 'runtimeModels'
  | 'sessionRows'
  | 'sessionPending'
  | 'sessionBinding'
  | 'submissions'
  | 'syncDraftPermission'
> & {
  draftLoop?: AppSessionContext['draftLoop']
  draftLoopEdited?: boolean
  draftSessionRequest?: AppSessionContext['draftSessionRequest']
  initialModelPending?: AppSessionContext['initialModelPending']
  knownSessionModel?: AppSessionContext['knownSessionModel']
  live?: AppSessionContext['live']
  modelChangePending?: boolean
  modelDefaults?: AppSessionContext['modelDefaults']
  modelSelectionSeq?: number
  newSessionCatalog?: AppSessionContext['newSessionCatalog']
  projection?: AppSessionContext['projection']
  readOnly?: AppSessionContext['readOnly']
  showError?: AppSessionContext['showError']
  t?: AppSessionContext['t']
}
type LockedPair = { planner: string; worker: string }
type LiveSessionState = {
  id: string
  preset?: string | undefined
  pair?: FusionPair | undefined
  loading: boolean
}
export type FusionView =
  | { kind: 'locked'; pair?: LockedPair; loading: boolean }
  | {
      kind: 'draft'
      live?: boolean
      active: boolean
      loading: boolean
      insufficientModels?: boolean
      choices: FusionChoices
      models: readonly FusionModel[]
      pair?: FusionPair
      toggle(): void | Promise<boolean>
      choose(role: 'planner' | 'worker', value: string): void | Promise<boolean>
      chooseThinking?(role: 'planner' | 'worker', value: string): void | Promise<boolean>
      retry(): void
    }

/** Per workbench. A preview belongs to one draft and catalog; a confirmed pair belongs to one session. */
export class FusionComposer {
  private readonly persist: boolean
  private readonly basePresetBySession = new Map<string, string>()
  private key: string | undefined
  private previous:
    | {
        preset: string | undefined
        bundles: string[]
        loop?: AppSessionContext['draftLoop']
        loopEdited?: boolean
      }
    | undefined
  private choices: FusionChoices = {}
  private choicesFromMemory = false
  private fallbackThinkingKey: 'plannerThinking' | 'workerThinking' | undefined
  private restoreActive = false
  private previewSettled = false
  private pendingForkId: string | undefined
  private pendingForkStage: PendingForkStage | undefined
  private preview: FusionPreview | undefined
  private model: AppSessionContext['knownSessionModel']
  private models: Context['runtimeModels'] | undefined
  private catalog: Context['runtimeCatalog']
  private request: AbortController | undefined
  private session: { id: string; pair?: LockedPair; loading: boolean } | undefined
  private liveSession: LiveSessionState | undefined
  private liveMutationSeq = 0
  private livePendingToken = 0
  active = false

  constructor(options?: { persist?: boolean }) {
    this.persist = options?.persist === true
  }

  get locked() {
    return !!this.session
  }

  /** The opening timeline can arrive before the first controls render, or before a new row is listed. */
  isLocked(id: string, rows: Context['sessionRows']) {
    return (
      this.session?.id === id ||
      (this.liveSession?.id === id && this.liveSession.preset === FUSION_PRESET) ||
      rows.some((row) => row.sessionId === id && row.preset === FUSION_PRESET)
    )
  }

  get planner() {
    return this.active && !this.request ? this.model : undefined
  }

  dispose() {
    this.request?.abort()
    this.request = undefined
    this.session = undefined
    this.liveSession = undefined
    this.livePendingToken = 0
    this.pendingForkId = undefined
    this.pendingForkStage = undefined
    this.fallbackThinkingKey = undefined
    this.basePresetBySession.clear()
  }

  async stage(key: string) {
    if (this.key !== key || !this.planner) throw new Error(fusionText().previewFailed)
    return stageFusion(key, this.choices)
  }

  created(id: string, pair: FusionPair) {
    this.pendingForkId = undefined
    this.pendingForkStage = undefined
    this.liveSession = { id, preset: FUSION_PRESET, pair, loading: false }
    this.model = plannerModel(pair)
    this.preview = withConfirmedPair(this.preview, pair)
    this.session = {
      id,
      loading: false,
      pair: { planner: pair.planner.selector, worker: pair.worker.selector },
    }
  }

  forked(parentId: string, childId: string, rows: Context['sessionRows']): void {
    const basePreset = this.basePresetBySession.get(parentId)
    if (basePreset) this.basePresetBySession.set(childId, basePreset)
    if (!this.isLocked(parentId, rows)) return
    if (this.liveSession?.id === parentId && this.liveSession.pair) {
      const { pair } = this.liveSession
      this.pendingForkStage = stageForkedFusion(childId, pair, this.choices)
      this.liveSession = { id: childId, preset: FUSION_PRESET, pair, loading: false }
      this.session = {
        id: childId,
        loading: false,
        pair: { planner: pair.planner.selector, worker: pair.worker.selector },
      }
      this.pendingForkId = undefined
    } else if (this.session?.id === parentId && this.session.pair) {
      this.session = { id: childId, loading: false, pair: this.session.pair }
      this.pendingForkId = undefined
    } else {
      this.session = { id: childId, loading: true }
      this.pendingForkId = childId
    }
  }

  disable(
    context: Pick<
      Context,
      'draftingNew' | 'draftPreset' | 'draftBundles' | 'draftLoop' | 'draftLoopEdited' | 'syncDraftPermission'
    > &
      Partial<Pick<Context, 'sessionPending' | 'submissions'>>,
  ): boolean {
    if (!this.active || !context.draftingNew || context.sessionPending || context.submissions?.sending)
      return false
    this.restoreActive = false
    this.choicesFromMemory = false
    this.fallbackThinkingKey = undefined
    this.active = false
    context.draftPreset = this.previous?.preset
    context.draftBundles = this.previous?.bundles ?? []
    if (this.previous?.loopEdited) {
      context.draftLoop = this.previous.loop
      context.draftLoopEdited = true
    }
    if (hasCustomChoices(this.choices) || !this.preview?.selection) {
      this.choices = {}
      this.models = undefined
    }
    writeFusionMemory(this.persist, { active: false, choices: {} })
    context.syncDraftPermission()
    return true
  }

  private async runLiveMutation(
    context: Context,
    session: Session,
    changed: () => void,
    work: (stillCurrent: () => boolean) => Promise<boolean>,
  ): Promise<boolean> {
    if (
      context.draftingNew ||
      context.sessionPending ||
      context.submissions.sending ||
      context.modelChangePending ||
      this.livePendingToken !== 0 ||
      isTurnBusy(context) ||
      !canSwitchLiveSession(context, session)
    )
      return false
    const epoch = context.sessionBinding.capture()
    const stillCurrent = () => context.sessionBinding.isCurrent(epoch, session) && !context.sessionPending
    const token = ++this.liveMutationSeq
    this.livePendingToken = token
    context.modelChangePending = true
    changed()
    try {
      return await work(stillCurrent)
    } catch (error) {
      if (stillCurrent()) context.showError?.(error)
      return false
    } finally {
      const ownsPending = this.livePendingToken === token
      if (ownsPending) this.livePendingToken = 0
      if (stillCurrent()) context.modelChangePending = false
      if (ownsPending || stillCurrent()) changed()
    }
  }

  async exitForModel(
    context: Context,
    option: ModelPickerOption,
    settings: ModelSettings | undefined,
    changed: () => void,
  ): Promise<'continue' | 'handled' | 'refused'> {
    if (this.locked) return 'refused'
    if (!this.active) return 'continue'
    if (settings !== undefined) return 'refused'
    if (context.draftingNew && !context.current) return this.disable(context) ? 'continue' : 'refused'
    if (!context.current) return 'refused'
    const switched = await this.leaveLive(context, option, changed)
    if (switched) {
      if (context.knownSessionModel) rememberWebComposer({ model: context.knownSessionModel })
      if (context.t) reportSuccess('session-primary-model', context.t('app.notice.modelSaved'))
    }
    return switched ? 'handled' : 'refused'
  }

  async leaveLive(
    context: Context,
    option: Pick<ModelPickerOption, 'route' | 'id'>,
    changed: () => void,
  ): Promise<boolean> {
    const session = context.current
    if (!session) return false
    const targetPreset =
      this.basePresetBySession.get(session.id) ??
      resolveDefaultBasePreset(context.runtimeCatalog, context.newSessionCatalog?.defaults?.preset)
    const rollback = pairRollbackChoices(
      this.liveSession?.id === session.id ? this.liveSession.pair : undefined,
      this.choices,
    )
    return this.runLiveMutation(context, session, changed, async (stillCurrent) => {
      const result = await leaveFusionOnLiveSession(
        session,
        targetPreset,
        option,
        rollback,
        stillCurrent,
        () => this.commitLiveSingleModel(context, session.id, targetPreset),
      )
      if (!result) return false
      this.commitLiveSingleModel(context, session.id, targetPreset, option, result.effectiveFromSeq)
      return true
    })
  }

  private enableLive(
    context: Context,
    session: Session,
    choices: FusionChoices,
    changed: () => void,
  ): Promise<boolean> {
    const row = context.sessionRows.find((entry) => entry.sessionId === session.id)
    const currentPreset = row?.preset ?? this.liveSession?.preset
    if (currentPreset && currentPreset !== FUSION_PRESET)
      this.basePresetBySession.set(session.id, currentPreset)
    return this.runLiveMutation(context, session, changed, async (stillCurrent) => {
      const result = await activateFusionOnLiveSession(session, choices, stillCurrent, (pair) =>
        this.commitLiveFusion(context, session.id, pair, choices),
      )
      if (!result) return false
      this.commitLiveFusion(context, session.id, result.pair, choices, result.effectiveFromSeq)
      return true
    })
  }

  private updateLivePair(
    context: Context,
    session: Session,
    nextChoices: FusionChoices,
    fallbackKey: 'plannerThinking' | 'workerThinking' | undefined,
    changed: () => void,
  ): Promise<boolean> {
    const rollback = liveRollbackChoices(
      this.liveSession?.id === session.id ? this.liveSession.pair : undefined,
      this.choices,
    )
    return this.runLiveMutation(context, session, changed, async (stillCurrent) => {
      const result = await updateFusionOnLiveSession(
        session,
        nextChoices,
        fallbackKey,
        rollback,
        stillCurrent,
      )
      if (!result) return false
      this.commitLiveFusion(context, session.id, result.pair, result.choices, result.effectiveFromSeq)
      return true
    })
  }

  private commitLiveSingleModel(
    context: Context,
    sessionId: string,
    targetPreset: string,
    option?: Pick<ModelPickerOption, 'route' | 'id'>,
    effectiveFromSeq?: number,
  ): void {
    updateSessionRowPreset(context, sessionId, targetPreset)
    this.session = undefined
    this.liveSession = { id: sessionId, preset: targetPreset, loading: false }
    this.active = false
    this.model = undefined
    if (option) {
      context.knownSessionModel = context.modelDefaults
        ? context.modelDefaults(option)
        : { route: option.route, id: option.id, settings: {} }
      context.initialModelPending = undefined
    }
    if (effectiveFromSeq !== undefined) context.modelSelectionSeq = effectiveFromSeq
    context.live?.refresh()
  }

  private commitLiveFusion(
    context: Context,
    sessionId: string,
    pair: FusionPair,
    choices: FusionChoices,
    effectiveFromSeq?: number,
  ): void {
    updateSessionRowPreset(context, sessionId, FUSION_PRESET)
    this.session = undefined
    this.liveSession = { id: sessionId, preset: FUSION_PRESET, pair, loading: false }
    this.choices = choices
    this.active = true
    this.model = plannerModel(pair)
    this.preview = withConfirmedPair(this.preview, pair)
    context.knownSessionModel = this.model
    if (effectiveFromSeq !== undefined) context.modelSelectionSeq = effectiveFromSeq
    context.initialModelPending = undefined
    context.live?.refresh()
  }

  private lockedView(context: Context, changed: () => void): FusionView | undefined {
    const id = context.current?.id ?? context.sessionBinding.targetId
    if (this.session?.id !== id) {
      this.session = undefined
      this.pendingForkId = undefined
    }
    if (
      context.current &&
      ((!this.session && this.isLocked(context.current.id, context.sessionRows)) ||
        this.pendingForkId === context.current.id)
    ) {
      this.pendingForkId = undefined
      this.restore(context.current, changed)
    }
    return this.session ? { kind: 'locked', ...this.session } : undefined
  }

  private restore(session: Session, changed: () => void) {
    const locked: NonNullable<typeof this.session> = { id: session.id, loading: true }
    this.session = locked
    // Fusion pins the child allowlist in Planner, Worker order. Never recompute a past Auto choice.
    void readLockedFusionPair(session).then((pair) => {
      if (this.session !== locked) return
      if (pair) locked.pair = pair
      // The preset still locks the picker on older hosts or when the read was unavailable.
      locked.loading = false
      changed()
    })
  }

  private hydrateLiveFusion(context: Context, session: Session, changed: () => void): void {
    const live: LiveSessionState = { id: session.id, preset: FUSION_PRESET, loading: true }
    this.liveSession = live
    this.models = context.runtimeModels
    this.catalog = context.runtimeCatalog
    this.request?.abort()
    const request = new AbortController()
    this.request = request
    void readLiveFusionHydration(session, context.knownSessionModel?.settings?.thinking, request.signal).then(
      ({ choices, fallbackPair, preview }) => {
        if (request !== this.request || this.liveSession !== live) return
        this.request = undefined
        this.previewSettled = true
        if (choices) this.choices = choices
        if (preview) this.preview = preview
        const resolved = preview?.selection ?? fallbackPair
        if (resolved) {
          live.pair = resolved
          this.model = plannerModel(resolved)
        }
        live.loading = false
        changed()
      },
    )
  }

  private refreshLivePreview(context: Context, sessionId: string, changed: () => void): void {
    this.request?.abort()
    this.models = context.runtimeModels
    this.catalog = context.runtimeCatalog
    const request = new AbortController()
    this.request = request
    void previewFusion(this.choices, request.signal).then(
      (result) => this.completeLivePreview(request, result, sessionId, context, changed),
      () => this.completeLivePreview(request, undefined, sessionId, context, changed),
    )
  }

  private completeLivePreview(
    request: AbortController,
    result: FusionPreview | undefined,
    sessionId: string,
    context: Context,
    changed: () => void,
  ): void {
    if (request !== this.request || this.liveSession?.id !== sessionId) return
    this.request = undefined
    this.previewSettled = true
    if (!result?.selection && this.choicesFromMemory && hasCustomChoices(this.choices)) {
      this.choicesFromMemory = false
      this.choices = {}
      this.refreshLivePreview(context, sessionId, changed)
      changed()
      return
    }
    this.choicesFromMemory = false
    this.preview = result
    if (this.liveSession?.preset === FUSION_PRESET && result?.selection) {
      this.liveSession.pair = result.selection
      this.model = plannerModel(result.selection)
    }
    changed()
  }

  private syncLiveSession(context: Context, session: Session, isFusion: boolean, changed: () => void): void {
    if (isFusion && this.pendingForkStage?.id === session.id) {
      const pending = this.pendingForkStage
      this.pendingForkStage = undefined
      settleForkedFusionStage(
        session,
        pending,
        () => this.liveSession?.id === session.id && context.current === session,
        (pair, choices, seq) => {
          this.commitLiveFusion(context, session.id, pair, choices, seq)
          changed()
        },
        () => this.hydrateLiveFusion(context, session, changed),
      )
    }
    const row = context.sessionRows.find((entry) => entry.sessionId === session.id)
    if (this.liveSession?.id !== session.id) {
      this.pendingForkStage = undefined
      this.livePendingToken = 0
      this.request?.abort()
      this.request = undefined
      this.previewSettled = false
      this.fallbackThinkingKey = undefined
      if (isFusion) {
        this.pendingForkId = undefined
        this.choices = {}
        this.choicesFromMemory = false
        this.preview = undefined
        this.model = undefined
        this.hydrateLiveFusion(context, session, changed)
      } else {
        const saved = readFusionMemory(this.persist)
        this.choices = saved?.choices ? { ...saved.choices } : {}
        this.choicesFromMemory = hasCustomChoices(this.choices)
        this.preview = undefined
        this.model = undefined
        this.liveSession = { id: session.id, preset: row?.preset ?? undefined, loading: false }
        this.refreshLivePreview(context, session.id, changed)
      }
      return
    }
    if (this.models !== context.runtimeModels || this.catalog !== context.runtimeCatalog) {
      if (isFusion && !this.liveSession.pair) this.hydrateLiveFusion(context, session, changed)
      else this.refreshLivePreview(context, session.id, changed)
      return
    }
    if (isFusion && this.liveSession.preset !== FUSION_PRESET) {
      this.hydrateLiveFusion(context, session, changed)
    } else if (!isFusion && this.liveSession.preset === FUSION_PRESET) {
      this.liveSession = { id: session.id, preset: row?.preset ?? undefined, loading: false }
      this.model = undefined
      this.refreshLivePreview(context, session.id, changed)
    }
  }

  private liveView(context: Context, changed: () => void): FusionView | undefined {
    const session = context.current
    if (!session || !canSwitchLiveSession(context, session)) {
      this.request?.abort()
      this.request = undefined
      if (!(!session && context.sessionPending && this.liveSession?.id === context.sessionBinding.targetId)) {
        this.models = undefined
        this.liveSession = undefined
      }
      this.active = false
      return this.lockedView(context, changed)
    }
    if (this.session?.id !== session.id) this.session = undefined
    const row = context.sessionRows.find((entry) => entry.sessionId === session.id)
    if (row && row.preset !== FUSION_PRESET && this.liveSession?.id !== session.id) this.session = undefined
    const isFusion =
      row?.preset === FUSION_PRESET ||
      (this.liveSession?.id === session.id && this.liveSession.preset === FUSION_PRESET) ||
      this.session?.id === session.id ||
      this.pendingForkId === session.id
    this.active = isFusion
    this.syncLiveSession(context, session, isFusion, changed)
    if (row?.preset === FUSION_PRESET || this.liveSession?.id === session.id) this.session = undefined

    const activePair = isFusion
      ? (this.liveSession?.pair ?? this.preview?.selection)
      : this.preview?.selection
    if (isFusion && activePair) this.model = plannerModel(activePair)
    const loading = Boolean(this.request || this.livePendingToken !== 0 || this.liveSession?.loading)
    const insufficientModels =
      !isFusion &&
      isInsufficientFusionModels(this.preview, context.runtimeModels.length, this.previewSettled, loading)
    if (!isFusion && !activePair && !insufficientModels) return
    return {
      kind: 'draft',
      live: true,
      active: isFusion,
      loading,
      ...(insufficientModels ? { insufficientModels: true } : {}),
      choices: this.choices,
      models: this.preview?.models ?? (activePair ? [activePair.planner, activePair.worker] : []),
      ...(!loading && activePair ? { pair: activePair } : {}),
      toggle: () => {
        if (isFusion) {
          const target = fallbackSingleModel(activePair, context.knownSessionModel, context.runtimeModels)
          return target ? this.leaveLive(context, target, changed) : Promise.resolve(false)
        }
        return !this.preview?.selection || loading
          ? Promise.resolve(false)
          : this.enableLive(context, session, this.choices, changed)
      },
      choose: (role, value) => {
        if (loading) return Promise.resolve(false)
        const { next, fallbackThinkingKey } = applyRoleChoice(this.choices, role, value)
        if (!isFusion) {
          return this.preview?.selection
            ? this.enableLive(context, session, next, changed)
            : Promise.resolve(false)
        }
        return this.updateLivePair(context, session, next, fallbackThinkingKey, changed)
      },
      chooseThinking: (role, value) => {
        if (loading) return Promise.resolve(false)
        const { next, same } = applyThinkingChoice(this.choices, role, value)
        if (same) return Promise.resolve(true)
        if (!isFusion) {
          return this.preview?.selection
            ? this.enableLive(context, session, next, changed)
            : Promise.resolve(false)
        }
        return this.updateLivePair(context, session, next, undefined, changed)
      },
      retry: () => {
        if (loading) return
        if (isFusion) this.hydrateLiveFusion(context, session, changed)
        else this.refreshLivePreview(context, session.id, changed)
        changed()
      },
    }
  }

  view(context: Context, changed: () => void): FusionView | undefined {
    this.active = context.draftingNew && context.draftPreset === FUSION_PRESET
    if (!context.draftingNew) {
      this.restoreActive = false
      return this.liveView(context, changed)
    }
    this.liveSession = undefined
    this.livePendingToken = 0
    if (!context.sessionPending) this.session = undefined
    const key = context.pendingSessionKey
    if (this.key !== key) {
      this.key = key
      this.session = undefined
      this.pendingForkId = undefined
      this.pendingForkStage = undefined
      this.previous = undefined
      const saved = readFusionMemory(this.persist)
      this.choices = saved?.choices ? { ...saved.choices } : {}
      this.choicesFromMemory = hasCustomChoices(this.choices)
      this.fallbackThinkingKey = undefined
      this.restoreActive = Boolean(saved?.active) && canAutoRestoreDraft(context)
      this.previewSettled = false
      this.preview = undefined
      this.models = undefined
    }
    if (this.restoreActive && !canAutoRestoreDraft(context)) this.restoreActive = false
    const available = Boolean(
      key &&
        context.connected &&
        context.configured &&
        context.runtimeModels.length > 0 &&
        fusionAvailableInCatalog(context.runtimeCatalog),
    )
    const editable = () =>
      context.draftingNew &&
      context.pendingSessionKey === key &&
      !context.sessionPending &&
      !context.submissions.sending
    const enable = () => {
      this.previous = {
        preset: context.draftPreset,
        bundles: context.draftBundles,
        loop: context.draftLoop,
        loopEdited: context.draftLoopEdited === true,
      }
      context.draftPreset = FUSION_PRESET
      context.draftBundles = []
      if (context.draftLoopEdited) {
        context.draftLoop = undefined
        context.draftLoopEdited = false
      }
      context.syncDraftPermission()
      this.active = true
    }
    const refresh = () => {
      this.request?.abort()
      this.models = context.runtimeModels
      this.catalog = context.runtimeCatalog
      const request = new AbortController()
      this.request = request
      void previewFusion(this.choices, request.signal).then(
        (preview) => this.complete(request, preview, context, editable, enable, refresh, changed),
        () => this.complete(request, undefined, context, editable, enable, refresh, changed),
      )
    }
    if (!available) {
      this.request?.abort()
      this.request = undefined
      this.models = undefined
      this.previewSettled = false
      this.preview = undefined
      this.model = undefined
    } else if (this.models !== context.runtimeModels || this.catalog !== context.runtimeCatalog) refresh()
    else if (
      this.restoreActive &&
      !this.active &&
      !this.request &&
      this.preview?.selection &&
      canAutoRestoreDraft(context) &&
      editable()
    ) {
      this.restoreActive = false
      enable()
    }
    const insufficientModels =
      available &&
      isInsufficientFusionModels(
        this.preview,
        context.runtimeModels.length,
        this.previewSettled,
        !!this.request,
      )
    if (!this.active && !this.preview?.selection && !insufficientModels) return
    return {
      kind: 'draft',
      active: this.active,
      loading: !!this.request,
      ...(insufficientModels ? { insufficientModels: true } : {}),
      choices: this.choices,
      models: this.preview?.models ?? [],
      ...(!this.request && this.preview?.selection ? { pair: this.preview.selection } : {}),
      toggle: () => {
        if (!editable()) return
        this.restoreActive = false
        this.choicesFromMemory = false
        this.fallbackThinkingKey = undefined
        if (this.active) this.disable(context)
        else {
          if (!this.preview?.selection || this.request) return
          enable()
          writeFusionMemory(this.persist, { active: true, choices: this.choices })
        }
        changed()
      },
      choose: (role, value) => {
        if (!editable() || !available || this.request) return
        this.restoreActive = false
        this.choicesFromMemory = false
        if (!this.active) {
          if (!this.preview?.selection) return
          enable()
        }
        const { next, fallbackThinkingKey } = applyRoleChoice(this.choices, role, value)
        this.fallbackThinkingKey = fallbackThinkingKey
        this.choices = next
        writeFusionMemory(this.persist, { active: true, choices: this.choices })
        refresh()
        changed()
      },
      chooseThinking: (role, value) => {
        if (!editable() || !available) return
        if (!this.active) {
          if (!this.preview?.selection || this.request) return
          enable()
        }
        const { next, same } = applyThinkingChoice(this.choices, role, value)
        if (same && !this.restoreActive && !this.choicesFromMemory) return
        this.restoreActive = false
        this.choicesFromMemory = false
        this.fallbackThinkingKey = undefined
        this.choices = next
        writeFusionMemory(this.persist, { active: true, choices: this.choices })
        refresh()
        changed()
      },
      retry: () => {
        if (!editable() || !available || this.request) return
        refresh()
        changed()
      },
    }
  }

  private complete(
    request: AbortController,
    result: FusionPreview | undefined,
    context: Context,
    editable: () => boolean,
    enable: () => void,
    refresh: () => void,
    changed: () => void,
  ) {
    if (request !== this.request) return
    this.request = undefined
    this.previewSettled = true
    if (!result?.selection && this.choicesFromMemory && hasCustomChoices(this.choices)) {
      this.choicesFromMemory = false
      this.fallbackThinkingKey = undefined
      this.choices = {}
      writeFusionMemory(this.persist, { active: this.restoreActive, choices: {} })
      refresh()
      changed()
      return
    }
    if (!result?.selection && this.fallbackThinkingKey && this.choices[this.fallbackThinkingKey]) {
      const next = { ...this.choices }
      delete next[this.fallbackThinkingKey]
      this.fallbackThinkingKey = undefined
      this.choices = next
      writeFusionMemory(this.persist, { active: this.active, choices: this.choices })
      refresh()
      changed()
      return
    }
    this.choicesFromMemory = false
    this.fallbackThinkingKey = undefined
    this.preview = result
    this.model = result?.selection ? plannerModel(result.selection) : undefined
    if (!result?.selection) this.restoreActive = false
    else if (this.restoreActive && !this.active && canAutoRestoreDraft(context) && editable()) {
      this.restoreActive = false
      enable()
    }
    changed()
  }
}
