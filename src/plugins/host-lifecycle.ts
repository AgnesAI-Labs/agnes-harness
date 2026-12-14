/**
 * capability: hostLifecycle
 *
 * 能力名：hostLifecycle（对应源插件 dshmarket@1.88.1 的 ctx.restart）
 *
 * 它做什么：给插件一个受控的宿主生命周期入口——按需重启宿主进程，或把一组插件条目热挂载到
 *   当前组合里。重启前统一做守卫：被 systemd / pm2 等监管进程托管、命令行挂着调试器、请求不是
 *   本机直连、或当前有插件变更在进行中时，一律拒绝并说明原因，而不是让插件自行结束进程。
 *
 * 源码里的调用形态：源插件在「重启生效」与「立即重载」两处调用
 *   ctx.restart()（受控重启宿主进程，重启助手用原入口、参数、环境和工作目录重新启动）
 *   以及热挂载路径上的 hotMount(patch)，并先读取 status.restart / status.supervisor / status.debugger
 *   判断当前宿主是否允许重启。
 *
 * 为什么现有插件面替代不了：AGH 没有让插件受控重启宿主进程的接口，也没有把条目热挂载进当前
 *   组合的接口。插件自己 kill 进程会连带杀掉监管进程的接管者（systemd 下服务起不来），也无法
 *   保留原启动参数与环境；热挂载同样必须由宿主 loader 完成，插件侧无从替代。
 *
 * 摘要（中文）：解决插件无法受控重启宿主、也无法触发宿主热挂载的问题；新增带监管进程、调试器
 *   与进行中变更守卫的重启与热挂载生命周期能力。
 */

export const CAPABILITY = 'hostLifecycle' as const

export const CAPABILITY_SUMMARY_ZH =
  '解决插件无法受控重启宿主、也无法触发宿主热挂载的问题；新增带监管进程、调试器与进行中变更守卫的重启与热挂载生命周期能力。'

export type HostLifecycleBlocker =
  | 'supervised'
  | 'debugger'
  | 'desktop-managed'
  | 'not-loopback'
  | 'mutation-in-flight'
  | 'operator-disabled'
  | 'unsupported'

export interface HostLifecycleStatus {
  readonly supported: boolean
  readonly blocker?: HostLifecycleBlocker | undefined
  /** 宿主检测到的监管进程（systemd、pm2…），没有则为 null。 */
  readonly supervisor?: string | null | undefined
  readonly boot: string | null
  readonly mutationInFlight: boolean
  readonly restartReachable: boolean
}

export interface HostRestartRequest {
  readonly reason?: string | undefined
  readonly requestedBy?: string | undefined
  /** 明确允许在插件变更进行中重启（默认不允许）。 */
  readonly allowWhenBusy?: boolean | undefined
}

export interface HostRestartResult {
  readonly ok: boolean
  readonly scheduled: boolean
  readonly blocker?: HostLifecycleBlocker | undefined
  readonly boot?: string | null | undefined
  readonly error?: string | undefined
}

export interface HotMountEntry {
  readonly name: string
  readonly spec?: string | undefined
  readonly enabled?: boolean | undefined
}

export interface HotMountRequest {
  readonly entries: readonly HotMountEntry[]
  readonly requestedBy?: string | undefined
}

export interface HotMountResult {
  readonly ok: boolean
  readonly mounted: readonly string[]
  readonly changed: readonly string[]
  readonly needsRestart: boolean
  readonly error?: string | undefined
  readonly detail?: string | undefined
}

/** 宿主实现这组端口；重启与热挂载的真实动作都在宿主进程内完成。 */
export interface HostLifecycleBackend {
  status(): HostLifecycleStatus | Promise<HostLifecycleStatus>
  restart(request: HostRestartRequest): Promise<HostRestartResult>
  hotMount(request: HotMountRequest): Promise<HotMountResult>
}

export type HostLifecycleErrorCode = 'unavailable' | 'blocked' | 'invalid-request' | 'failed'

export class HostLifecycleError extends Error {
  readonly code: HostLifecycleErrorCode

  constructor(code: HostLifecycleErrorCode, message: string) {
    super(message)
    this.name = 'HostLifecycleError'
    this.code = code
  }
}

export class HostLifecycle {
  private readonly backend: HostLifecycleBackend
  private readonly listeners = new Set<(status: HostLifecycleStatus) => void>()
  private last: HostLifecycleStatus | null = null

  constructor(backend: HostLifecycleBackend) {
    this.backend = backend
  }

  async status(): Promise<HostLifecycleStatus> {
    const status = await this.backend.status()
    this.last = status
    return status
  }

  current(): HostLifecycleStatus | null {
    return this.last
  }

  onChange(listener: (status: HostLifecycleStatus) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  async canRestart(): Promise<{ readonly ok: boolean; readonly blocker?: HostLifecycleBlocker | undefined }> {
    const status = await this.status()
    if (!status.supported) {
      return { ok: false, blocker: status.blocker ?? 'unsupported' }
    }
    if (status.mutationInFlight) return { ok: false, blocker: 'mutation-in-flight' }
    return { ok: true }
  }

  /** 受控重启：先过守卫，再交给宿主执行；绝不在此处结束进程。 */
  async restart(request: HostRestartRequest = {}): Promise<HostRestartResult> {
    const status = await this.status()
    if (!status.supported || !status.restartReachable) {
      return {
        ok: false,
        scheduled: false,
        blocker: status.blocker ?? 'unsupported',
        boot: status.boot,
      }
    }
    if (status.mutationInFlight && request.allowWhenBusy !== true) {
      return { ok: false, scheduled: false, blocker: 'mutation-in-flight', boot: status.boot }
    }
    try {
      const result = await this.backend.restart({
        reason: request.reason,
        requestedBy: request.requestedBy,
        allowWhenBusy: request.allowWhenBusy === true,
      })
      const merged: HostRestartResult = {
        ok: result.ok,
        scheduled: result.scheduled,
        blocker: result.blocker,
        boot: result.boot ?? status.boot,
        error: result.error,
      }
      this.emit(status)
      return merged
    } catch (error) {
      return {
        ok: false,
        scheduled: false,
        boot: status.boot,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  /** 把一组条目热挂载进当前组合；宿主决定是否需要重启。 */
  async hotMount(request: HotMountRequest): Promise<HotMountResult> {
    if (!Array.isArray(request.entries) || request.entries.length === 0) {
      throw new HostLifecycleError('invalid-request', 'hot mount requires at least one entry')
    }
    const entries: HotMountEntry[] = []
    for (const entry of request.entries) {
      const name = typeof entry.name === 'string' ? entry.name.trim() : ''
      if (name === '') {
        throw new HostLifecycleError('invalid-request', 'every hot mount entry needs a name')
      }
      entries.push({ name, spec: entry.spec, enabled: entry.enabled !== false })
    }
    try {
      return await this.backend.hotMount({ entries, requestedBy: request.requestedBy })
    } catch (error) {
      return {
        ok: false,
        mounted: [],
        changed: [],
        needsRestart: true,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  private emit(status: HostLifecycleStatus): void {
    this.last = status
    for (const listener of [...this.listeners]) listener(status)
  }
}

export function createHostLifecycle(backend: HostLifecycleBackend): HostLifecycle {
  return new HostLifecycle(backend)
}
