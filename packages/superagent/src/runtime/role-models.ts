// Adapted from dsh-superagent (MIT)
/**
 * Each role's model: Superagent's settings name a provider, model and reasoning effort; on AGH they are a configured
 * route, its model and a thinking level. A role's model is selected when its session is created and again when the
 * setting changes; AGH's own default stays as it is.
 */
import type { Store } from '../app/store.js'
import type { RoleModel } from '../policy.js'
import type { SessionClient, SessionHandle, SessionRegistry, Sessions } from './sessions.js'

const THINKING = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
type Thinking = (typeof THINKING)[number]
export interface AghModel {
  slot: 'primary'
  route: string
  model: string
  thinking?: Thinking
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

/** The models AGH has configured, by route, in the shape the panel and `orchestrator_read models` show. */
export async function modelCatalog(client: Pick<SessionClient, 'config'>) {
  const accounts = ((await client.config.get()).accounts ?? []).filter((account) => account.enabled)
  const first = accounts[0]
  return {
    default: first ? { route: first.route, model: first.model } : null,
    groups: accounts.map((account) => ({
      id: account.route,
      name: account.label,
      models: account.models.map((item) => ({ id: item.id, name: item.name })),
    })),
    failures: [] as string[],
  }
}

interface Selection {
  role: Role
  handle: Promise<SessionHandle>
  wanted: string
  done: Promise<void>
}

/** Selects role models on Superagent's sessions and keeps them in step with the settings. */
export class RoleModels {
  private readonly applied = new WeakMap<Promise<SessionHandle>, string>()
  private readonly pending = new Map<string, Selection>()
  private readonly writes = new Map<string, Promise<unknown>>()
  private sessions?: Pick<Sessions, 'handle' | 'currentHandle' | 'opening'>
  private registry?: Pick<SessionRegistry, 'ids' | 'role'>
  private stopped = false
  constructor(
    private readonly deps: {
      client: Pick<SessionClient, 'config'>
      store: Pick<Store, 'settings'>
      lifetime: AbortSignal
    },
  ) {}
  bind(
    sessions: Pick<Sessions, 'handle' | 'currentHandle' | 'opening'>,
    registry: Pick<SessionRegistry, 'ids' | 'role'>,
  ) {
    this.sessions = sessions
    this.registry = registry
  }
  stop() {
    this.stopped = true
    this.pending.clear()
    this.writes.clear()
  }
  private current(id: string, handle: Promise<SessionHandle>) {
    return !this.stopped && !this.deps.lifetime.aborted && this.sessions?.currentHandle(id) === handle
  }
  private configured(role: Role): RoleModel | null {
    const settings = this.deps.store.settings()
    return role === 'orchestrator' ? settings.eval.model : settings.executor.model
  }
  async apply(role: Role, session: SessionHandle): Promise<void> {
    const handle = this.sessions?.currentHandle(session.id)
    if (!handle || !this.current(session.id, handle)) return
    const model = this.configured(role)
    if (model) await this.select(session.id, role, handle, model)
    let latest = this.pending.get(session.id)
    while (latest?.handle === handle) {
      await latest.done
      latest = this.pending.get(session.id)
    }
  }
  private select(id: string, role: Role, handle: Promise<SessionHandle>, model: RoleModel): Promise<void> {
    const wanted = JSON.stringify(model)
    const previous = this.pending.get(id)
    if (previous?.handle === handle && previous.wanted === wanted) return previous.done
    const latest = (): boolean => this.current(id, handle) && this.pending.get(id)?.done === done
    const done = handle
      .then(async (session) => {
        // Only a dispatched write must finish; a newer selection can bypass a slow route lookup.
        const writing = this.writes.get(id)
        if (writing) await writing.catch(() => {})
        if (!latest() || this.applied.get(handle) === wanted) return
        const resolved = await resolveRoleModel(this.deps.client, model)
        if (!latest()) return
        const write = session.setModel(resolved)
        this.writes.set(id, write)
        try {
          await write
          if (this.current(id, handle)) this.applied.set(handle, wanted)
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
    if (!sessions || !registry || this.stopped || this.deps.lifetime.aborted) return
    const ids: Record<Role, string[]> = { orchestrator: [], worker: [] }
    for (const id of new Set([...sessions.opening.keys(), ...registry.ids()])) {
      const role = sessions.opening.get(id) ?? registry.role(id)
      if (role && (!only || role.kind === only)) ids[role.kind].push(id)
    }
    const failures: unknown[] = []
    const syncRole = async (role: Role) => {
      if (!ids[role].length) return
      if (!this.configured(role)) {
        for (const [id, selection] of this.pending) if (selection.role === role) this.pending.delete(id)
        return
      }
      const queue = ids[role].values()
      const run = async () => {
        for (const id of queue) {
          if (this.stopped || this.deps.lifetime.aborted) return
          const model = this.configured(role)
          if (!model) return
          try {
            await this.select(id, role, sessions.handle(id), model)
          } catch (error) {
            failures.push(error)
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(4, ids[role].length) }, run))
    }
    await Promise.all([syncRole('orchestrator'), syncRole('worker')])
    if (failures.length) throw new AggregateError(failures, 'Selecting role models failed')
  }
}
