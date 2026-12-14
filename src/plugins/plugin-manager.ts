/**
 * capability: pluginManager
 *
 * 能力名：pluginManager（对应源插件 dshmarket@1.88.1 视为已有的 ctx.pluginManager）
 *
 * 它做什么：给插件一个宿主办级别的插件包管理器——列出当前 profile 的插件包、安装/更新/回滚/卸载
 *   一个包，并在变更后同步 profile 清单（dsh.profile.bundles），使「装上了」与「会被加载」是同一件事。
 *   所有变更串行执行，避免两个插件同时改 profile 造成锁冲突或半写状态。
 *
 * 源码里的调用形态：源插件在官方桌面端分支里直接调用宿主的
 *   ctx.pluginManager.installBundle({ name, spec })
 *   ctx.pluginManager.updateBundle({ name, spec })
 *   ctx.pluginManager.listBundles()
 *   并在普通 web profile 下自己跑 pnpm、再改写 profile 的 dsh.profile.bundles。
 *
 * 为什么现有插件面替代不了：AGH 没有宿主级的插件包安装器。插件既拿不到宿主的包管理通道，
 *   也无法修改当前 profile 的包清单；在插件里自己执行 pnpm 只能改到一个碰巧相同的目录，
 *   无法保证宿主真正加载它、也无法在失败时回滚，安全性（允许构建脚本、来源校验）也无处复用。
 *
 * 摘要（中文）：解决插件无法安装、更新、回滚、卸载宿主插件包也无法同步 profile 清单的问题；
 *   新增宿主办级别的插件包管理与 dsh.profile.bundles 同步能力。
 */

export const CAPABILITY = 'pluginManager' as const

export const CAPABILITY_SUMMARY_ZH =
  '解决插件无法安装、更新、回滚、卸载宿主插件包也无法同步 profile 清单的问题；新增宿主办级别的插件包管理与 dsh.profile.bundles 同步能力。'

export type BundleSourceKind = 'npm' | 'git' | 'file' | 'link' | 'registry' | 'unknown'

export interface InstalledBundle {
  readonly name: string
  readonly spec: string
  readonly version: string | null
  readonly kind: BundleSourceKind
  /** 是否已经在 profile 的 dsh.profile.bundles 里（决定下次启动会不会加载）。 */
  readonly inProfileBundles: boolean
}

export interface BundleMutationRequest {
  /** 省略时由 spec 推断（npm 包名）；推断不出则必须显式给出。 */
  readonly name?: string | undefined
  readonly spec: string
  readonly version?: string | undefined
  /** pnpm 默认拦下的构建脚本，需明确放行的包名清单。 */
  readonly allowBuilds?: readonly string[] | undefined
  readonly force?: boolean | undefined
  readonly requestedBy?: string | undefined
}

export interface UninstallBundleRequest {
  readonly name: string
  readonly spec?: string | undefined
  readonly purge?: boolean | undefined
  readonly requestedBy?: string | undefined
}

export interface RollbackBundleRequest {
  readonly name?: string | undefined
  readonly rollbackId?: string | undefined
  readonly requestedBy?: string | undefined
}

export interface BundleMutationResult {
  readonly ok: boolean
  readonly name: string
  readonly kind: BundleSourceKind
  readonly spec: string | null
  readonly previousVersion: string | null
  readonly version: string | null
  readonly changed: boolean
  readonly hotMounted: boolean
  readonly needsRestart: boolean
  /** 变更后被写进 dsh.profile.bundles 的包名。 */
  readonly bundlesSynced: readonly string[]
  /** 变更后从 dsh.profile.bundles 里掉出去的包名（必须提示用户）。 */
  readonly droppedBundles: readonly string[]
  readonly rollbackId?: string | undefined
  readonly error?: string | undefined
  readonly detail?: string | undefined
}

export interface PluginManagerOperation {
  readonly kind: 'install' | 'update' | 'uninstall' | 'rollback'
  readonly name: string
  readonly startedAt: number
}

/** 宿主实现这组端口；插件只看到上面的守卫式外观。 */
export interface PluginManagerBackend {
  listBundles(): Promise<readonly InstalledBundle[]>
  installBundle(request: BundleMutationRequest): Promise<BundleMutationResult>
  updateBundle(request: BundleMutationRequest): Promise<BundleMutationResult>
  uninstallBundle(request: UninstallBundleRequest): Promise<BundleMutationResult>
  rollbackBundle(request: RollbackBundleRequest): Promise<BundleMutationResult>
  readProfileBundles?: (() => Promise<readonly string[]>) | undefined
  writeProfileBundles?: ((names: readonly string[]) => Promise<void>) | undefined
}

export type PluginManagerErrorCode = 'busy' | 'invalid-spec' | 'unsupported' | 'failed'

export class PluginManagerError extends Error {
  readonly code: PluginManagerErrorCode

  constructor(code: PluginManagerErrorCode, message: string) {
    super(message)
    this.name = 'PluginManagerError'
    this.code = code
  }
}

/** 从安装 spec 推断包名；git / 文件 / 链接来源无法推断时返回 null。 */
export function bundleNameFromSpec(spec: string): string | null {
  const value = typeof spec === 'string' ? spec.trim() : ''
  if (value === '') return null
  const remote =
    value.startsWith('github:') ||
    value.startsWith('gitlab:') ||
    value.startsWith('bitbucket:') ||
    value.startsWith('git+') ||
    value.startsWith('http://') ||
    value.startsWith('https://') ||
    value.startsWith('file:') ||
    value.startsWith('link:')
  if (remote) return null
  const at = value.lastIndexOf('@')
  if (at > 0) return value.slice(0, at)
  return value
}

function requireName(request: { name?: string | undefined; spec: string }): string {
  const explicit = typeof request.name === 'string' ? request.name.trim() : ''
  if (explicit !== '') return explicit
  const derived = bundleNameFromSpec(request.spec)
  if (derived === null || derived === '') {
    throw new PluginManagerError('invalid-spec', 'a plugin name is required for spec: ' + request.spec)
  }
  return derived
}

/** 串行、可观察的宿主插件包管理外观。 */
export class PluginManager {
  private readonly backend: PluginManagerBackend
  private readonly listeners = new Set<(operation: PluginManagerOperation | null) => void>()
  private tail: Promise<unknown> = Promise.resolve()
  private current: PluginManagerOperation | null = null

  constructor(backend: PluginManagerBackend) {
    this.backend = backend
  }

  isBusy(): boolean {
    return this.current !== null
  }

  currentOperation(): PluginManagerOperation | null {
    return this.current
  }

  onChange(listener: (operation: PluginManagerOperation | null) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  async listBundles(): Promise<readonly InstalledBundle[]> {
    try {
      return await this.backend.listBundles()
    } catch (error) {
      throw new PluginManagerError('failed', error instanceof Error ? error.message : String(error))
    }
  }

  installBundle(request: BundleMutationRequest): Promise<BundleMutationResult> {
    const name = requireName(request)
    return this.run('install', name, () => this.backend.installBundle({ ...request, name }))
  }

  updateBundle(request: BundleMutationRequest): Promise<BundleMutationResult> {
    const name = requireName(request)
    return this.run('update', name, () => this.backend.updateBundle({ ...request, name }))
  }

  uninstallBundle(request: UninstallBundleRequest): Promise<BundleMutationResult> {
    const name = typeof request.name === 'string' ? request.name.trim() : ''
    if (name === '') throw new PluginManagerError('invalid-spec', 'a plugin name is required')
    return this.run('uninstall', name, () => this.backend.uninstallBundle({ ...request, name }))
  }

  rollbackBundle(request: RollbackBundleRequest): Promise<BundleMutationResult> {
    const name = typeof request.name === 'string' ? request.name.trim() : ''
    const rollbackId = typeof request.rollbackId === 'string' ? request.rollbackId.trim() : ''
    if (name === '' && rollbackId === '') {
      throw new PluginManagerError('invalid-spec', 'rollback needs a plugin name or a rollback id')
    }
    return this.run('rollback', name === '' ? rollbackId : name, () => this.backend.rollbackBundle(request))
  }

  async profileBundles(): Promise<readonly string[]> {
    if (this.backend.readProfileBundles === undefined) {
      throw new PluginManagerError('unsupported', 'this host does not expose the profile bundle list')
    }
    return await this.backend.readProfileBundles()
  }

  async syncProfileBundles(names: readonly string[]): Promise<void> {
    if (this.backend.writeProfileBundles === undefined) {
      throw new PluginManagerError('unsupported', 'this host does not allow writing the profile bundle list')
    }
    await this.backend.writeProfileBundles([...new Set(names)])
  }

  private run(
    kind: PluginManagerOperation['kind'],
    name: string,
    task: () => Promise<BundleMutationResult>,
  ): Promise<BundleMutationResult> {
    const execute = async (): Promise<BundleMutationResult> => {
      this.current = { kind, name, startedAt: Date.now() }
      this.emit()
      try {
        return await task()
      } catch (error) {
        return {
          ok: false,
          name,
          kind: 'unknown',
          spec: null,
          previousVersion: null,
          version: null,
          changed: false,
          hotMounted: false,
          needsRestart: false,
          bundlesSynced: [],
          droppedBundles: [],
          error: error instanceof Error ? error.message : String(error),
        }
      } finally {
        this.current = null
        this.emit()
      }
    }
    const next = this.tail.then(execute, execute)
    this.tail = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  private emit(): void {
    for (const listener of [...this.listeners]) listener(this.current)
  }
}

export function createPluginManager(backend: PluginManagerBackend): PluginManager {
  return new PluginManager(backend)
}
