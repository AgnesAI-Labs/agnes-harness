/**
 * capability: client_api:dshUpdate
 *
 * 能力名：dshUpdate
 * 它做什么：检查并应用宿主运行时（DSH）的版本更新，按停服 → 全局安装 → 重启 → 刷新页面推进，失败自动回滚到上一个可用版本。
 * 源码里的调用形态：dsh-update.js 负责版本目标解析、staged 安装与回滚，main.js 把状态经 IPC 暴露给控制台；
 *   控制台出现“发现新版本”提示，点击后一次完成 stopService / installGlobal / startService / reloadPages，
 *   任一环节抛错时用 lastGood 版本重装并重启（phase: rolling-back → failed）。
 * 为什么现有插件面替代不了：更新要停掉并重启承载插件的宿主进程本身、改写它所在的全局 npm 前缀；
 *   ctx.tools 是会话内服务端工具，进程一停就无从执行；cordis.patch 只影响插件装配，换不掉宿主包目录。
 *
 * 中文 summary：让客户端能停服、换版本、重启并刷新页面地更新宿主运行时，失败自动回滚，解决更新期间进程被停、插件无从执行的问题。
 */

export const name = 'client-api-dsh-update'

export const inject = { optional: ['clientApi'] }

export type DshChannel = 'latest' | 'alpha'

export interface DshUpdateTarget {
  version: string
  channel: DshChannel
}

export type DshUpdatePhase =
  | 'idle'
  | 'checking'
  | 'available'
  | 'stopping'
  | 'installing'
  | 'restarting'
  | 'reloading'
  | 'rolling-back'
  | 'done'
  | 'failed'

export interface DshUpdateState {
  phase: DshUpdatePhase
  current: string | null
  target: string | null
  channel: DshChannel
  at: number
  error?: string
}

export interface DshUpdateHost {
  readCurrentVersion(): Promise<string | null>
  readLastGoodVersion(): Promise<string | null>
  readChannel(): DshChannel
  fetchTargetVersion(channel: DshChannel): Promise<string | null>
  stopService(): Promise<void>
  installGlobal(version: string): Promise<void>
  startService(): Promise<void>
  reloadPages(): Promise<void>
  now(): number
}

export interface DshUpdateApi {
  readonly name: 'dshUpdate'
  state(): DshUpdateState
  subscribe(listener: (state: DshUpdateState) => void): () => void
  check(): Promise<DshUpdateTarget | null>
  apply(target?: DshUpdateTarget): Promise<DshUpdateState>
  rollback(): Promise<DshUpdateState>
}

export interface ClientApiRegistry {
  register(api: { name: string }): void
}

export interface ClientApiContext {
  clientApi?: ClientApiRegistry
  on?(event: 'dispose', handler: () => void): void
}

export function createDshUpdateApi(host: DshUpdateHost): DshUpdateApi {
  const listeners = new Set<(state: DshUpdateState) => void>()
  let state: DshUpdateState = {
    phase: 'idle',
    current: null,
    target: null,
    channel: host.readChannel(),
    at: host.now(),
  }
  let inflight: Promise<DshUpdateState> | null = null

  const emit = (patch: Partial<DshUpdateState>): DshUpdateState => {
    state = { ...state, ...patch, at: host.now() }
    for (const listener of listeners) listener(state)
    return state
  }

  const recover = async (cause: unknown): Promise<DshUpdateState> => {
    const message = cause instanceof Error ? cause.message : String(cause)
    emit({ phase: 'rolling-back', error: message })
    const lastGood = await host.readLastGoodVersion()
    if (!lastGood) return emit({ phase: 'failed', error: message })
    try {
      await host.stopService()
      await host.installGlobal(lastGood)
      await host.startService()
      await host.reloadPages()
      return emit({ phase: 'failed', current: lastGood, error: message })
    } catch (rollbackError) {
      const text = rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
      return emit({ phase: 'failed', error: message + ' / rollback: ' + text })
    }
  }

  const run = async (target: DshUpdateTarget): Promise<DshUpdateState> => {
    emit({ phase: 'stopping', target: target.version, channel: target.channel, error: undefined })
    try {
      await host.stopService()
      emit({ phase: 'installing' })
      await host.installGlobal(target.version)
      emit({ phase: 'restarting' })
      await host.startService()
      emit({ phase: 'reloading', current: target.version })
      await host.reloadPages()
      return emit({ phase: 'done', error: undefined })
    } catch (error) {
      return recover(error)
    }
  }

  const check = async (): Promise<DshUpdateTarget | null> => {
    const channel = host.readChannel()
    emit({ phase: 'checking', channel, error: undefined })
    const current = await host.readCurrentVersion()
    const target = await host.fetchTargetVersion(channel)
    if (!target || target === current) {
      emit({ phase: 'idle', current, target: null })
      return null
    }
    emit({ phase: 'available', current, target })
    return { version: target, channel }
  }

  const apply = (target?: DshUpdateTarget): Promise<DshUpdateState> => {
    if (inflight) return inflight
    const task = (async () => {
      const resolved =
        target ??
        (state.target ? { version: state.target, channel: state.channel } : await check())
      if (!resolved) return emit({ phase: 'idle' })
      return run(resolved)
    })()
    inflight = task
    return task.finally(() => {
      inflight = null
    })
  }

  const rollback = async (): Promise<DshUpdateState> => {
    const lastGood = await host.readLastGoodVersion()
    if (!lastGood) return emit({ phase: 'failed', error: 'no-last-good-version' })
    return recover(new Error('manual-rollback'))
  }

  return {
    name: 'dshUpdate',
    state: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    check,
    apply,
    rollback,
  }
}

export function apply(ctx: ClientApiContext, host: DshUpdateHost): DshUpdateApi {
  const api = createDshUpdateApi(host)
  if (ctx.clientApi) ctx.clientApi.register(api)
  return api
}
