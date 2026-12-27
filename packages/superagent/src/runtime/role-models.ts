// Adapted from dsh-superagent (MIT)
import type { ConfigSnapshot, ModelSwitchRef } from '@agnes/protocol'
import type { Store } from '../app/store.js'
import { family } from '../kv.js'
import type { RoleModel } from '../policy.js'
import type { Log } from './app.js'
import { until } from './executor.js'
import { ROLE_MODEL_RECOVERY_FILE, type RoleModelRecovery } from './role-model-recovery.js'
import type { SessionClient, SessionHandle, SessionRegistry, Sessions } from './sessions.js'

const THINKING = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
type Thinking = (typeof THINKING)[number]
export interface AghModel {
  slot: 'primary'
  route: string
  model: string
  thinking?: Thinking | null
  contextWindow?: number | null
}
type Role = 'orchestrator' | 'worker'

/**
 * Resolves a role model against the routes AGH has configured: the route must exist and be enabled; its model list is no
 * restriction, as a provider may serve more models than it lists.
 */
export async function resolveRoleModel(
  client: Pick<SessionClient, 'config'>,
  model: RoleModel,
): Promise<AghModel> {
  const accounts = (await client.config.get()).accounts ?? []
  if (!accounts.some((account) => account.route === model.provider && account.enabled))
    throw new Error(`AGH has no enabled model route ${model.provider}`)
  const effort = model.reasoningEffort
  if (effort !== undefined && !(THINKING as readonly string[]).includes(effort))
    throw new Error(`The reasoning effort ${effort} is not one of ${THINKING.join(', ')}`)
  return {
    slot: 'primary',
    route: model.provider,
    model: model.model,
    ...(effort !== undefined ? { thinking: effort as Thinking } : {}),
  }
}

function defaultModel({ configured, provider, accounts, defaultAccountId }: ConfigSnapshot): AghModel | null {
  if (!configured || !provider?.route || !provider.model || !provider.credentialConfigured) return null
  const account = accounts?.find((row) => row.accountId === defaultAccountId)
  if (
    defaultAccountId &&
    (!account?.enabled || !account.credentialConfigured || account.route !== provider.route)
  )
    return null
  const settings = account?.models.find((item) => item.id === provider.model)?.defaultSettings
  return {
    slot: 'primary',
    route: provider.route,
    model: provider.model,
    thinking: settings?.thinking ?? null,
    contextWindow: settings?.contextWindow ?? null,
  }
}

/** The models AGH has configured, by route, in the shape the panel and `orchestrator_read models` show. */
export async function modelCatalog(client: Pick<SessionClient, 'config'>) {
  const config = await client.config.get()
  const accounts = (config.accounts ?? []).filter((account) => account.enabled)
  const selected = defaultModel(config)
  return {
    default: selected ? { route: selected.route, model: selected.model } : null,
    groups: accounts.map((account) => ({
      id: account.route,
      name: account.label,
      models: account.models.map((item) => ({ id: item.id, name: item.name })),
    })),
    failures: [] as string[],
  }
}

type ModelState = { reviewedRecovery?: ModelSwitchRef } & (
  | { role: Role; mode: 'external' }
  | { role: Role; mode: 'override' | 'inherit'; modelSwitch: ModelSwitchRef; selection: AghModel }
)
const MODEL = family<ModelState, [session: string]>('superagent-role-model:')

interface Selection {
  role: Role
  handle: Promise<SessionHandle>
  wanted: string
  done: Promise<void>
}

/** Selects role models on Superagent's sessions and keeps them in step with the settings. */
export class RoleModels {
  private readonly pending = new Map<string, Selection>()
  private readonly writes = new Map<string, Promise<void>>()
  private readonly unsaved = new Map<string, ModelState>()
  private sessions?: Pick<Sessions, 'handle' | 'currentHandle' | 'opening'>
  private registry?: Pick<SessionRegistry, 'ids' | 'role'>
  private readonly stopped = new AbortController()
  readonly lifetime: AbortSignal
  constructor(
    private readonly deps: {
      client: Pick<SessionClient, 'config'>
      store: Pick<Store, 'settings' | 'get' | 'set' | 'delete'>
      lifetime: AbortSignal
      log?: Log
    },
    private recovery?: RoleModelRecovery,
  ) {
    this.lifetime = AbortSignal.any([deps.lifetime, this.stopped.signal])
  }
  bind(
    sessions: Pick<Sessions, 'handle' | 'currentHandle' | 'opening'>,
    registry: Pick<SessionRegistry, 'ids' | 'role'>,
  ) {
    this.sessions = sessions
    this.registry = registry
  }
  stop() {
    this.stopped.abort()
    this.pending.clear()
    this.writes.clear()
    this.unsaved.clear()
  }
  private current(id: string, handle: Promise<SessionHandle>) {
    return !this.lifetime.aborted && this.sessions?.currentHandle(id) === handle
  }
  private configured(role: Role): RoleModel | null {
    const settings = this.deps.store.settings()
    return role === 'orchestrator' ? settings.eval.model : settings.executor.model
  }
  modelWrite(id: string): Promise<void> | undefined {
    this.lifetime.throwIfAborted()
    const writing = this.writes.get(id)
    if (writing)
      return until(
        writing.catch(() => {}),
        this.lifetime,
      ).then(() => this.lifetime.throwIfAborted())
  }
  async apply(role: Role, session: SessionHandle, created: boolean): Promise<void> {
    const id = session.id
    const handle = this.sessions?.currentHandle(id)
    this.lifetime.throwIfAborted()
    if (!handle) throw new Error(`Session ${id} changed while opening`)
    if (created) {
      this.deps.store.delete(MODEL(id))
      this.unsaved.delete(id)
      if (this.recovery?.sessionId === id) this.recovery = undefined
    }
    await this.refresh(id, role, handle)
  }
  async beforeDelivery(id: string, handle: Promise<SessionHandle>) {
    this.checkCurrent(id, handle)
    const role = this.registry?.role(id)
    if (role) await this.refresh(id, role.kind, handle)
  }
  checkCurrent(id: string, handle: Promise<SessionHandle>) {
    this.lifetime.throwIfAborted()
    if (!this.current(id, handle)) throw new Error(`Session ${id} changed during model selection`)
  }
  private async refresh(id: string, role: Role, handle: Promise<SessionHandle>) {
    let work = this.select(id, role, this.configured(role), this.sessions?.opening.has(id) ?? false)
    for (;;) {
      await until(work, this.lifetime)
      this.checkCurrent(id, handle)
      const latest = this.pending.get(id)
      if (latest?.handle !== handle) return
      work = latest.done
    }
  }
  private remember(id: string, state: ModelState) {
    // Keep the actual switch reference for retry if SQLite fails after the daemon committed.
    this.unsaved.set(id, state)
    this.deps.store.set(MODEL(id), state)
    this.unsaved.delete(id)
  }
  private state(id: string) {
    const retry = this.unsaved.get(id)
    if (retry) this.remember(id, retry)
    return retry ?? this.deps.store.get(MODEL(id))
  }
  private recoveryFor(id: string, role: Role, state: ModelState | undefined) {
    const request = this.recovery
    if (request?.sessionId !== id || request.role !== role || this.registry?.role(id)?.kind !== role) return
    const reviewed = state?.reviewedRecovery
    if (reviewed?.seq === request.modelSwitch.seq && reviewed.id === request.modelSwitch.id) return
    return request
  }
  private async write(
    handle: Promise<SessionHandle>,
    session: SessionHandle,
    target: { role: Role; mode: 'override' | 'inherit'; selection: AghModel },
    state: ModelState | undefined,
    recovery: RoleModelRecovery | undefined,
  ) {
    const { id } = session
    const { role, selection } = target
    let result: Awaited<ReturnType<SessionHandle['setModel']>>
    const owned = state && state.mode !== 'external' ? state.modelSwitch : null
    const reviewedRecovery = recovery?.modelSwitch ?? state?.reviewedRecovery
    const reviewed = reviewedRecovery ? { reviewedRecovery } : {}
    try {
      result = await session.setModel({ ...selection, ifModelSwitch: recovery?.modelSwitch ?? owned })
    } catch (error) {
      const rpc = error as { code?: unknown; data?: { code?: unknown } } | undefined
      if (rpc?.code !== -32011 || rpc.data?.code !== 'MODEL_SWITCH_CONFLICT') throw error
      if (!this.current(id, handle)) return
      if (recovery) {
        this.recovery = undefined
        this.deps.log?.warn(
          `Ignoring ${ROLE_MODEL_RECOVERY_FILE} because the model switch receipt is stale or mismatched`,
        )
      } else if (!owned) {
        this.deps.log?.warn(
          `Keeping the existing ${role} model selection. To resume following the role, review the session and provide ${ROLE_MODEL_RECOVERY_FILE}.`,
        )
      }
      const retained = recovery && owned && state ? state : { role, mode: 'external' as const }
      this.remember(id, { ...retained, ...reviewed })
      return
    }
    if (!this.current(id, handle)) return
    const { modelSwitch } = result
    if (!modelSwitch?.id || modelSwitch.seq !== result.effectiveFromSeq)
      throw new Error('Missing or mismatched model switch reference')
    // A superseding selection must use this receipt even if this request is no longer the latest.
    this.remember(id, { ...target, modelSwitch, ...reviewed })
    if (recovery) this.recovery = undefined
  }
  private async select(id: string, role: Role, model: RoleModel | null, allowFirst: boolean): Promise<void> {
    const sessions = this.sessions
    if (!sessions || this.lifetime.aborted) return
    const previous = this.pending.get(id)
    const saved = this.state(id)
    if (saved && saved.role !== role) return
    const recovering = this.recoveryFor(id, role, saved)
    if (saved?.mode === 'external' && !recovering) return
    if (!saved && !recovering && !this.writes.has(id)) {
      if (!model) {
        if (previous?.role === role) this.pending.delete(id)
        return
      }
      if (!allowFirst) return
    }
    const handle = sessions.handle(id)
    const wanted = JSON.stringify(model)
    // Two clears may refer to different AGH defaults, even with the same saved settings.
    if (model && previous?.role === role && previous.handle === handle && previous.wanted === wanted)
      return previous.done
    const latest = (): boolean => this.current(id, handle) && this.pending.get(id)?.done === done
    const done = handle
      .then(async (session) => {
        const writing = this.writes.get(id)
        if (writing) await writing.catch(() => {})
        if (!latest()) return
        const state = this.state(id)
        if (state && state.role !== role) return
        const recovery = this.recoveryFor(id, role, state)
        const followed = state?.mode !== 'external' ? state : undefined
        if (!recovery && (state ? !followed?.modelSwitch?.id : !model)) return
        const applied = followed?.selection
        if (
          !recovery &&
          model &&
          followed?.mode === 'override' &&
          applied?.route === model.provider &&
          applied.model === model.model &&
          applied.thinking === model.reasoningEffort
        )
          return
        const selection = model
          ? await resolveRoleModel(this.deps.client, model)
          : defaultModel(await this.deps.client.config.get())
        if (!latest()) return
        if (recovery && this.recoveryFor(id, role, state) !== recovery) return
        if (!selection) throw new Error('AGH has no usable default model')
        if (
          !recovery &&
          !model &&
          followed?.mode === 'inherit' &&
          JSON.stringify(applied) === JSON.stringify(selection)
        )
          return
        const write = this.write(
          handle,
          session,
          { role, mode: model ? 'override' : 'inherit', selection },
          state,
          recovery,
        )
        this.writes.set(id, write)
        try {
          await write
        } finally {
          this.writes.delete(id)
        }
      })
      .finally(() => {
        if (this.pending.get(id)?.done === done) this.pending.delete(id)
      })
    this.pending.set(id, { role, handle, wanted, done })
    return done
  }
  async sync(only?: Role): Promise<void> {
    const sessions = this.sessions
    const registry = this.registry
    if (!sessions || !registry || this.lifetime.aborted) return
    const ids: Record<Role, string[]> = { orchestrator: [], worker: [] }
    for (const id of new Set([...sessions.opening.keys(), ...registry.ids()])) {
      const role = sessions.opening.get(id) ?? registry.role(id)
      if (role && (!only || role.kind === only)) ids[role.kind].push(id)
    }
    const failures: unknown[] = []
    const syncRole = async (role: Role) => {
      const queue = ids[role].values()
      const run = async () => {
        for (const id of queue) {
          if (this.lifetime.aborted) return
          try {
            await this.select(id, role, this.configured(role), true)
          } catch (error) {
            failures.push(error)
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(4, ids[role].length) }, run))
    }
    await Promise.all([syncRole('orchestrator'), syncRole('worker')])
    if (failures.length)
      throw new AggregateError(failures, `Selecting role models failed: ${String(failures[0])}`)
  }
}
