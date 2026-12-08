/**
 * capability: client_api:launcherAutoUpdate
 *
 * 能力名：launcherAutoUpdate
 * 它做什么：后台检查并静默下载启动器自身的新版本，退出时安装；更新渠道可切 latest / alpha，
 *   更新源可在 GitHub 与国内加速之间自动回退，并用上次成功的源优先。
 * 源码里的调用形态：updater.js 基于 electron-updater，读取 config 的 launcherChannel、
 *   launcherUpdateSource（auto / github / domestic / mirror）与 launcherUpdateMirror；
 *   update-available / download-progress / update-downloaded / error 事件驱动控制台提示，退出时 quitAndInstall()。
 * 为什么现有插件面替代不了：被更新的是承载插件的宿主二进制本身，插件进程无法替换正在运行的 app 目录，
 *   也改不到安装器读取的 feed 配置；ctx.tools 与 cordis.patch 都停留在会话与插件装配层。
 *
 * 中文 summary：让客户端能在后台检查并静默下载启动器自身新版、退出时安装并支持渠道与更新源回退，解决插件无法替换正在承载自己的宿主程序的问题。
 */

export const name = 'client-api-launcher-auto-update'

export const inject = { optional: ['clientApi'] }

export type LauncherChannel = 'latest' | 'alpha'
export type LauncherUpdateSource = 'auto' | 'github' | 'domestic' | 'mirror'
export type LauncherUpdatePhase = 'idle' | 'checking' | 'available' | 'downloading' | 'ready' | 'installing' | 'error'

export interface LauncherUpdateState {
  phase: LauncherUpdatePhase
  currentVersion: string
  availableVersion: string | null
  channel: LauncherChannel
  source: LauncherUpdateSource
  progress: number | null
  error?: string
  at: number
}

export interface LauncherUpdateHost {
  currentVersion(): string
  readChannel(): LauncherChannel
  writeChannel(channel: LauncherChannel): void
  readSource(): LauncherUpdateSource
  writeSource(source: LauncherUpdateSource): void
  readMirror(): string | null
  check(channel: LauncherChannel, source: LauncherUpdateSource): Promise<string | null>
  download(version: string, onProgress: (percent: number) => void): Promise<void>
  quitAndInstall(): void
  now(): number
}

export interface LauncherUpdateApi {
  readonly name: 'launcherAutoUpdate'
  state(): LauncherUpdateState
  subscribe(listener: (state: LauncherUpdateState) => void): () => void
  check(): Promise<LauncherUpdateState>
  download(): Promise<LauncherUpdateState>
  installOnQuit(): void
  setChannel(channel: LauncherChannel): LauncherUpdateState
  setSource(source: LauncherUpdateSource): LauncherUpdateState
}

export interface ClientApiRegistry {
  register(api: { name: string }): void
}

export interface ClientApiContext {
  clientApi?: ClientApiRegistry
  on?(event: 'dispose', handler: () => void): void
}

export function sourceCandidates(source: LauncherUpdateSource, mirror: string | null): LauncherUpdateSource[] {
  if (source === 'auto') return mirror ? ['mirror', 'github', 'domestic'] : ['github', 'domestic']
  if (source === 'mirror' && !mirror) return ['github']
  return [source]
}

export function createLauncherUpdateApi(host: LauncherUpdateHost): LauncherUpdateApi {
  const listeners = new Set<(state: LauncherUpdateState) => void>()
  let state: LauncherUpdateState = {
    phase: 'idle',
    currentVersion: host.currentVersion(),
    availableVersion: null,
    channel: host.readChannel(),
    source: host.readSource(),
    progress: null,
    at: host.now(),
  }
  let inflight: Promise<LauncherUpdateState> | null = null

  const emit = (patch: Partial<LauncherUpdateState>): LauncherUpdateState => {
    state = { ...state, ...patch, at: host.now() }
    for (const listener of listeners) listener(state)
    return state
  }

  const check = async (): Promise<LauncherUpdateState> => {
    const channel = host.readChannel()
    const requested = host.readSource()
    emit({ phase: 'checking', channel, source: requested, error: undefined })
    const mirror = host.readMirror()
    const candidates = sourceCandidates(requested, mirror)
    for (const candidate of candidates) {
      try {
        const available = await host.check(channel, candidate)
        host.writeSource(candidate)
        if (!available || available === state.currentVersion) {
          return emit({ phase: 'idle', source: candidate, availableVersion: null, progress: null })
        }
        return emit({ phase: 'available', source: candidate, availableVersion: available, progress: null })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (candidate === candidates[candidates.length - 1]) {
          return emit({ phase: 'error', source: candidate, error: message })
        }
      }
    }
    return emit({ phase: 'error', error: 'no-update-source' })
  }

  const download = (): Promise<LauncherUpdateState> => {
    if (inflight) return inflight
    const task = (async () => {
      if (!state.availableVersion) await check()
      if (!state.availableVersion) return state
      emit({ phase: 'downloading', progress: 0 })
      try {
        await host.download(state.availableVersion, (percent) => {
          emit({ phase: 'downloading', progress: Math.max(0, Math.min(100, percent)) })
        })
        return emit({ phase: 'ready', progress: 100, error: undefined })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return emit({ phase: 'error', error: message })
      }
    })()
    inflight = task
    return task.finally(() => {
      inflight = null
    })
  }

  return {
    name: 'launcherAutoUpdate',
    state: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    check,
    download,
    installOnQuit() {
      if (state.phase !== 'ready') return
      emit({ phase: 'installing' })
      host.quitAndInstall()
    },
    setChannel(channel) {
      host.writeChannel(channel)
      return emit({ channel, availableVersion: null, progress: null, phase: 'idle' })
    },
    setSource(source) {
      host.writeSource(source)
      return emit({ source, availableVersion: null, progress: null, phase: 'idle' })
    },
  }
}

export function apply(ctx: ClientApiContext, host: LauncherUpdateHost): LauncherUpdateApi {
  const api = createLauncherUpdateApi(host)
  if (ctx.clientApi) ctx.clientApi.register(api)
  return api
}
