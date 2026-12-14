/**
 * capability: pluginChanges
 *
 * 能力名：pluginChanges（对应源插件 dshmarket@1.88.1 使用的 ctx.pluginChanges）
 *
 * 它做什么：把宿主插件页正在进行的安装、更新、卸载、启停、回滚等操作暴露成可订阅的观察对象。
 *   按包名取一个 observable：getSnapshot() 返回此刻是否有操作在进行，subscribe() 在状态翻转时
 *   回调；同时提供一份全局操作快照，供界面显示「宿主正在处理」并禁用重复按钮。
 *
 * 源码里的调用形态：源插件在客户端通过宿主服务订阅——
 *   const observable = ctx.pluginChanges.bundle(packageName)
 *   observable.getSnapshot()
 *   observable.subscribe(() => { ... })
 *   并在一项操作从 true 回到 false 时刷新已安装列表。
 *
 * 为什么现有插件面替代不了：AGH 没有暴露宿主插件操作的进行中状态。插件只能自己记本地状态，
 *   用户在宿主插件页点了安装/卸载时插件一无所知，于是重复点击、锁冲突、列表读到半写状态
 *   都无法避免——这类状态只有宿主知道，插件侧无法推断。
 *
 * 摘要（中文）：解决插件无法感知宿主插件页正在进行的安装、更新、卸载的问题；新增按包名订阅
 *   进行中状态与全局操作快照的观察能力。
 */

export const CAPABILITY = 'pluginChanges' as const

export const CAPABILITY_SUMMARY_ZH =
  '解决插件无法感知宿主插件页正在进行的安装、更新、卸载的问题；新增按包名订阅进行中状态与全局操作快照的观察能力。'

export type PluginChangeKind = 'install' | 'update' | 'uninstall' | 'toggle' | 'rollback' | 'verify'

export interface PluginChangeOperation {
  readonly packageName: string
  readonly kind: PluginChangeKind
  readonly operationId: string
  readonly startedAt: number
  readonly label?: string | undefined
  readonly requestedBy?: string | undefined
}

export interface PluginChangeObservable {
  getSnapshot(): boolean
  subscribe(listener: () => void): () => void
}

export interface PluginChangeHandle {
  readonly operationId: string
  readonly packageName: string
  finish(outcome?: 'done' | 'failed' | 'cancelled'): void
}

export interface PluginChanges {
  bundle(packageName: string): PluginChangeObservable
  operation(packageName: string): PluginChangeOperation | null
  operations(): readonly PluginChangeOperation[]
  subscribe(listener: () => void): () => void
  getSnapshot(): readonly PluginChangeOperation[]
}

export interface PluginChangesReporter {
  begin(
    packageName: string,
    kind: PluginChangeKind,
    options?: { readonly label?: string | undefined; readonly requestedBy?: string | undefined },
  ): PluginChangeHandle
  isBusy(packageName: string): boolean
  clear(): void
}

export type PluginChangesErrorCode = 'invalid-name'

export class PluginChangesError extends Error {
  readonly code: PluginChangesErrorCode

  constructor(code: PluginChangesErrorCode, message: string) {
    super(message)
    this.name = 'PluginChangesError'
    this.code = code
  }
}

export function normalizePackageName(value: string): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

class BundleObservable implements PluginChangeObservable {
  private readonly read: () => boolean
  private readonly listen: (listener: () => void) => () => void

  constructor(read: () => boolean, listen: (listener: () => void) => () => void) {
    this.read = read
    this.listen = listen
  }

  getSnapshot(): boolean {
    return this.read()
  }

  subscribe(listener: () => void): () => void {
    return this.listen(listener)
  }
}

/** 宿主用它标记操作开始/结束；插件用它订阅进行中状态。 */
export class PluginChangesService implements PluginChanges, PluginChangesReporter {
  private readonly active = new Map<string, PluginChangeOperation>()
  private readonly namedListeners = new Map<string, Set<() => void>>()
  private readonly observables = new Map<string, PluginChangeObservable>()
  private readonly listeners = new Set<() => void>()
  private snapshot: readonly PluginChangeOperation[] = []
  private sequence = 0

  bundle(packageName: string): PluginChangeObservable {
    const name = normalizePackageName(packageName)
    const cached = this.observables.get(name)
    if (cached !== undefined) return cached
    const observable = new BundleObservable(
      () => this.active.has(name),
      (listener) => this.listenNamed(name, listener),
    )
    this.observables.set(name, observable)
    return observable
  }

  operation(packageName: string): PluginChangeOperation | null {
    return this.active.get(normalizePackageName(packageName)) ?? null
  }

  operations(): readonly PluginChangeOperation[] {
    return this.snapshot
  }

  getSnapshot(): readonly PluginChangeOperation[] {
    return this.snapshot
  }

  isBusy(packageName: string): boolean {
    return this.active.has(normalizePackageName(packageName))
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  begin(
    packageName: string,
    kind: PluginChangeKind,
    options: { readonly label?: string | undefined; readonly requestedBy?: string | undefined } = {},
  ): PluginChangeHandle {
    const name = normalizePackageName(packageName)
    if (name === '') {
      throw new PluginChangesError('invalid-name', 'a plugin package name is required')
    }
    const existing = this.active.get(name)
    if (existing !== undefined) return this.handleFor(existing)
    this.sequence += 1
    const operation: PluginChangeOperation = {
      packageName: name,
      kind,
      operationId: 'plg-' + String(this.sequence) + '-' + String(Date.now()),
      startedAt: Date.now(),
      label: options.label,
      requestedBy: options.requestedBy,
    }
    this.active.set(name, operation)
    this.publish(name)
    return this.handleFor(operation)
  }

  clear(): void {
    if (this.active.size === 0) return
    const names = [...this.active.keys()]
    this.active.clear()
    this.publish(...names)
  }

  private handleFor(operation: PluginChangeOperation): PluginChangeHandle {
    let settled = false
    const settle = (): void => {
      if (settled) return
      settled = true
      const current = this.active.get(operation.packageName)
      if (current === undefined || current.operationId !== operation.operationId) return
      this.active.delete(operation.packageName)
      this.publish(operation.packageName)
    }
    return {
      operationId: operation.operationId,
      packageName: operation.packageName,
      finish: (): void => settle(),
    }
  }

  private listenNamed(name: string, listener: () => void): () => void {
    let set = this.namedListeners.get(name)
    if (set === undefined) {
      set = new Set<() => void>()
      this.namedListeners.set(name, set)
    }
    set.add(listener)
    const bucket = set
    return () => {
      bucket.delete(listener)
    }
  }

  private publish(...names: string[]): void {
    for (const name of names) {
      const set = this.namedListeners.get(name)
      if (set === undefined) continue
      for (const listener of [...set]) listener()
    }
    this.snapshot = Object.freeze(
      [...this.active.values()].sort((left, right) => left.startedAt - right.startedAt),
    )
    for (const listener of [...this.listeners]) listener()
  }
}

export function createPluginChanges(): PluginChangesService {
  return new PluginChangesService()
}
