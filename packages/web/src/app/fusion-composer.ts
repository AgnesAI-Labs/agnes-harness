import type { Session } from '@agnes/sdk/browser'
import type { AppSessionContext } from '../app.js'
import { fusionText } from '../fusion-locale.js'
import { frontendBackendIdentity, selectedRemoteOrigin } from '../remote-frontend.js'
import {
  FUSION_BUNDLE,
  FUSION_PRESET,
  type FusionChoices,
  type FusionModel,
  type FusionPair,
  type FusionPreview,
  plannerModel,
  previewFusion,
  stageFusion,
} from './fusion-selection.js'

export const WEB_FUSION_MEMORY_KEY = 'agnes-web-fusion-selection'

type FusionMemory = { active: boolean; choices: FusionChoices }

function fusionMemoryKey(): string {
  const remote = selectedRemoteOrigin()
  return remote ? `${WEB_FUSION_MEMORY_KEY}:${frontendBackendIdentity()}` : WEB_FUSION_MEMORY_KEY
}

function parseFusionMemory(raw: unknown): FusionMemory | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  if (typeof record.active !== 'boolean') return undefined
  const choices: FusionChoices = {}
  const stored = record.choices
  if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
    const entries = stored as Record<string, unknown>
    if (typeof entries.planner === 'string' && entries.planner.trim()) choices.planner = entries.planner
    if (typeof entries.worker === 'string' && entries.worker.trim()) choices.worker = entries.worker
    if (typeof entries.plannerThinking === 'string' && entries.plannerThinking.trim())
      choices.plannerThinking = entries.plannerThinking
    if (typeof entries.workerThinking === 'string' && entries.workerThinking.trim())
      choices.workerThinking = entries.workerThinking
  }
  return { active: record.active, choices }
}

function hasCustomChoices(choices: FusionChoices): boolean {
  return Boolean(choices.planner || choices.worker || choices.plannerThinking || choices.workerThinking)
}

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
}
type LockedPair = { planner: string; worker: string }
export type FusionView =
  | { kind: 'locked'; pair?: LockedPair; loading: boolean }
  | {
      kind: 'draft'
      active: boolean
      loading: boolean
      insufficientModels?: boolean
      choices: FusionChoices
      models: readonly FusionModel[]
      pair?: FusionPair
      toggle(): void
      choose(role: 'planner' | 'worker', value: string): void
      chooseThinking?(role: 'planner' | 'worker', value: string): void
      retry(): void
    }

function hasExplicitNewDraftUrlParams(): boolean {
  const search = globalThis.location?.search
  if (!search) return false
  const params = new URLSearchParams(search)
  return params.get('new') === '1' && (params.has('loop') || params.has('preset') || params.has('bundle'))
}

function canAutoRestore(context: Context): boolean {
  if (!context.draftingNew) return false
  if (context.draftPreset !== undefined || context.draftBundles.length > 0) return false
  if (context.draftLoopEdited) return false
  if (hasExplicitNewDraftUrlParams()) return false
  const request = context.draftSessionRequest?.()
  if (request && 'agent' in request) return false
  return true
}

/** Per workbench. A preview belongs to one draft and catalog; a confirmed pair belongs to one session. */
export class FusionComposer {
  private readonly persist: boolean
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
  private pendingCreatedKey: string | undefined
  private pendingForkId: string | undefined
  private preview: FusionPreview | undefined
  private model: AppSessionContext['knownSessionModel']
  private models: Context['runtimeModels'] | undefined
  private catalog: Context['runtimeCatalog']
  private request: AbortController | undefined
  private session: { id: string; pair?: LockedPair; loading: boolean } | undefined
  active = false

  constructor(options?: { persist?: boolean }) {
    this.persist = options?.persist === true
  }

  private readMemory(): FusionMemory | undefined {
    if (!this.persist) return undefined
    try {
      const raw = globalThis.localStorage?.getItem(fusionMemoryKey())
      return raw ? parseFusionMemory(JSON.parse(raw) as unknown) : undefined
    } catch {
      return undefined
    }
  }

  private writeMemory(memory: FusionMemory): void {
    if (!this.persist) return
    try {
      globalThis.localStorage?.setItem(fusionMemoryKey(), JSON.stringify(memory))
    } catch {
      // A private browser can refuse storage; keep the preference in memory for this page.
    }
  }

  get locked() {
    return !!this.session
  }

  /** The opening timeline can arrive before the first controls render, or before a new row is listed. */
  isLocked(id: string, rows: Context['sessionRows']) {
    return this.session?.id === id || rows.some((row) => row.sessionId === id && row.preset === FUSION_PRESET)
  }

  get planner() {
    return this.active && !this.request ? this.model : undefined
  }

  dispose() {
    this.request?.abort()
    this.request = undefined
    this.session = undefined
    this.pendingCreatedKey = undefined
    this.pendingForkId = undefined
    this.fallbackThinkingKey = undefined
  }

  async stage(key: string) {
    if (this.key !== key || !this.planner) throw new Error(fusionText().previewFailed)
    return stageFusion(key, this.choices)
  }

  created(id: string, pair: FusionPair) {
    this.pendingForkId = undefined
    this.pendingCreatedKey = this.key
    this.session = {
      id,
      loading: false,
      pair: { planner: pair.planner.selector, worker: pair.worker.selector },
    }
  }

  forked(parentId: string, childId: string, rows: Context['sessionRows']): void {
    if (!this.isLocked(parentId, rows)) return
    if (this.session?.id === parentId && this.session.pair) {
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
    this.writeMemory({ active: false, choices: {} })
    context.syncDraftPermission()
    return true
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
    void session
      .capabilities()
      .catch(() => undefined)
      .then((snapshot) => {
        if (this.session !== locked) return
        const [planner, worker] = snapshot?.childModels ?? []
        if (
          snapshot?.preset === FUSION_PRESET &&
          snapshot.childModels.length === 2 &&
          planner?.enabled &&
          worker?.enabled
        )
          locked.pair = { planner: planner.id, worker: worker.id }
        // The preset still locks the picker on older hosts or when the read was unavailable.
        locked.loading = false
        changed()
      })
  }

  view(context: Context, changed: () => void): FusionView | undefined {
    this.active = context.draftingNew && context.draftPreset === FUSION_PRESET
    if (!context.draftingNew) {
      this.pendingCreatedKey = undefined
      this.request?.abort()
      this.request = undefined
      this.models = undefined
      this.restoreActive = false
      this.choicesFromMemory = false
      return this.lockedView(context, changed)
    }
    const key = context.pendingSessionKey
    if (this.key !== key) {
      this.key = key
      this.pendingCreatedKey = undefined
      this.session = undefined
      this.pendingForkId = undefined
      this.previous = undefined
      const saved = this.readMemory()
      this.choices = saved?.choices ? { ...saved.choices } : {}
      this.choicesFromMemory = hasCustomChoices(this.choices)
      this.fallbackThinkingKey = undefined
      this.restoreActive = Boolean(saved?.active) && canAutoRestore(context)
      this.previewSettled = false
      this.preview = undefined
      this.models = undefined
    }
    if (!context.sessionPending && this.pendingCreatedKey !== key) this.session = undefined
    if (this.session && this.pendingCreatedKey === key) return { kind: 'locked', ...this.session }
    if (this.restoreActive && !canAutoRestore(context)) {
      this.restoreActive = false
    }
    const available = Boolean(
      key &&
        context.connected &&
        context.configured &&
        context.runtimeModels.length > 0 &&
        context.runtimeCatalog?.bundles?.some((bundle) => bundle.id === FUSION_BUNDLE),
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
      context.draftBundles = [FUSION_BUNDLE]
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
      canAutoRestore(context) &&
      editable()
    ) {
      this.restoreActive = false
      enable()
    }
    const insufficientModels = Boolean(
      available &&
        !this.request &&
        this.previewSettled &&
        !this.preview?.selection &&
        ((this.preview?.distinctCanonicalCount !== undefined && this.preview.distinctCanonicalCount < 2) ||
          context.runtimeModels.length < 2),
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
        if (this.active) {
          this.disable(context)
        } else {
          if (!this.preview?.selection || this.request) return
          enable()
          this.writeMemory({ active: true, choices: this.choices })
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
        const ownThinkingKey = role === 'planner' ? 'plannerThinking' : 'workerThinking'
        const otherRole = role === 'planner' ? 'worker' : 'planner'
        const otherThinkingKey = role === 'planner' ? 'workerThinking' : 'plannerThinking'
        const next: FusionChoices = { ...this.choices, [role]: value }
        delete next[ownThinkingKey]
        this.fallbackThinkingKey =
          (!next[otherRole] || next[otherRole] === 'auto') && next[otherThinkingKey]
            ? otherThinkingKey
            : undefined
        this.choices = next
        this.writeMemory({ active: true, choices: this.choices })
        refresh()
        changed()
      },
      chooseThinking: (role, value) => {
        if (!editable() || !available) return
        if (!this.active) {
          if (!this.preview?.selection || this.request) return
          enable()
        }
        const key = role === 'planner' ? 'plannerThinking' : 'workerThinking'
        const trimmed = value.trim()
        const nextValue = !trimmed || trimmed.toLowerCase() === 'auto' ? undefined : trimmed
        if (this.choices[key] === nextValue && !this.restoreActive && !this.choicesFromMemory) return
        this.restoreActive = false
        this.choicesFromMemory = false
        this.fallbackThinkingKey = undefined
        const next: FusionChoices = { ...this.choices }
        if (nextValue === undefined) delete next[key]
        else next[key] = nextValue
        this.choices = next
        this.writeMemory({ active: true, choices: this.choices })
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
      this.writeMemory({ active: this.restoreActive, choices: {} })
      refresh()
      changed()
      return
    }
    if (!result?.selection && this.fallbackThinkingKey && this.choices[this.fallbackThinkingKey]) {
      const next = { ...this.choices }
      delete next[this.fallbackThinkingKey]
      this.fallbackThinkingKey = undefined
      this.choices = next
      this.writeMemory({ active: this.active, choices: this.choices })
      refresh()
      changed()
      return
    }
    this.choicesFromMemory = false
    this.fallbackThinkingKey = undefined
    this.preview = result
    this.model = result?.selection ? plannerModel(result.selection) : undefined
    if (!result?.selection) {
      this.restoreActive = false
    } else if (this.restoreActive && !this.active && canAutoRestore(context) && editable()) {
      this.restoreActive = false
      enable()
    }
    changed()
  }
}
