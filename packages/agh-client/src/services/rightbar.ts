/**
 * capability: tool:rightbar
 *
 * 能力名：tool:rightbar —— 右侧栏宿主服务（rightbar）。
 *
 * 它做什么：让插件在会话右侧栏打开、复用、切换、关闭一个由插件自己渲染的资源面板，
 * 并把标签页注册进右侧栏的常驻入口列表。面板与标签页都是持久状态，用户在对话继续时
 * 仍可交互；宿主只负责布局、激活态与生命周期，渲染内容由插件提供。
 *
 * 源码里的调用形态（DSH 侧 source/src/client/index.tsx，迁移后换成 rightbar）：
 *   export const inject = ['slots', 'locale', 'remote', 'remote.workspaceFiles',
 *                          'remote.commands', 'sidebarRight', 'sidebarRightTabs']
 *   ctx.sidebarRight.openResource(studioAddress(sessionId, project))
 *   ctx.effect(() => ctx.sidebarRightTabs.register({ id, title, component }))
 *   迁移后：
 *   export const inject = ['slots', 'locale', 'remote', 'remote.workspaceFiles',
 *                          'remote.commands', 'rightbar']
 *   ctx.rightbar.openResource({ url: studioAddress(sessionId, project), sessionId, project })
 *   ctx.effect(() => ctx.rightbar.registerTab({ id, title, render }))
 *
 * 为什么现有插件面替代不了：AGH 现有的 ctx.tools.register 只能把一个能力登记成 agent 调用，
 * 调用结果是回合内的一次性输出；对话内的 slot 渲染同样随那条消息的生命周期结束。二者都无法
 * 提供「与某次会话绑定、在右侧栏常驻、由插件渲染并可持续更新」的界面，也不能注册常驻标签页
 * 入口。右侧栏因此必须作为宿主服务出现，而不是被塞进工具结果或某一次 slot 输出。
 */

export const RIGHTBAR_SERVICE = 'rightbar'

/** Cordis 插件声明：使用本模块的插件把 rightbar 写进 inject 即可拿到服务。 */
export const provide = ['rightbar']

export const name = 'tool-rightbar'

/** 宿主插件上下文里本能力用到的最小面（Cordis 风格，全部可选以兼容不同宿主版本）。 */
export interface RightbarHostContext {
  provide?: (name: string, value?: unknown) => unknown
  set?: (name: string, value: unknown) => unknown
  effect?: (fn: () => void | (() => void)) => unknown
  readonly [key: string]: unknown
}

export interface RightbarTabRenderProps {
  /** 当前会话 id；面板绑定的是哪一个会话由插件在 render 里自行决定用法。 */
  sessionId?: string
  width: number
  height: number
  active: boolean
}

export interface RightbarTabInput {
  /** 标签页唯一 id，同一实例内重复注册会抛错，便于插件早期发现命名冲突。 */
  id: string
  title: string
  icon?: string
  /** 排序权重，越小越靠前；缺省按注册顺序追加。 */
  order?: number
  /** 客户端渲染器调到这个函数来画出标签页内容。 */
  render?: (props: RightbarTabRenderProps) => unknown
  /** 首次激活时才执行的懒加载。 */
  load?: () => unknown
}

export interface RightbarTab {
  readonly id: string
  readonly title: string
  readonly icon?: string
  readonly order: number
  readonly render?: (props: RightbarTabRenderProps) => unknown
  readonly load?: () => unknown
  update(patch: Partial<Omit<RightbarTabInput, 'id'>>): void
  dispose(): void
}

export interface RightbarResourceInput {
  /** 面板要加载的资源地址，等价于 ctx.sidebarRight.openResource(url)。 */
  url: string
  title?: string
  /** 去重键，缺省用 url；同一 key 再次打开时复用已有面板并激活。 */
  key?: string
  sessionId?: string
  project?: string
}

export interface RightbarPanel {
  readonly key: string
  readonly url: string
  readonly title?: string
  readonly sessionId?: string
  readonly project?: string
  update(patch: Partial<Omit<RightbarResourceInput, 'key'>>): void
  close(): void
}

export interface RightbarPanelSnapshot {
  key: string
  url: string
  title?: string
  sessionId?: string
  project?: string
}

export interface RightbarTabSnapshot {
  id: string
  title: string
  icon?: string
  order: number
}

export interface RightbarSnapshot {
  /** 当前激活面板的 key，没有面板时为 null。 */
  active: string | null
  panels: RightbarPanelSnapshot[]
  tabs: RightbarTabSnapshot[]
}

export type RightbarListener = (snapshot: RightbarSnapshot) => void

interface PanelState {
  readonly key: string
  url: string
  title: string | undefined
  sessionId: string | undefined
  project: string | undefined
  disposed: boolean
  handle: RightbarPanel | null
}

interface TabState {
  readonly id: string
  title: string
  icon: string | undefined
  order: number
  render: ((props: RightbarTabRenderProps) => unknown) | undefined
  load: (() => unknown) | undefined
  disposed: boolean
  handle: RightbarTab | null
}

export class RightbarService {
  static readonly serviceName = RIGHTBAR_SERVICE

  readonly name = RIGHTBAR_SERVICE

  private readonly panelStates = new Map<string, PanelState>()
  private readonly tabStates = new Map<string, TabState>()
  private readonly listeners = new Set<RightbarListener>()
  private activeKey: string | null = null
  private closed = false

  /** 当前激活面板的 key。 */
  get active(): string | null {
    return this.activeKey
  }

  get panels(): RightbarPanel[] {
    return [...this.panelStates.values()].flatMap((state) => (state.handle ? [state.handle] : []))
  }

  get tabs(): RightbarTab[] {
    return [...this.tabStates.values()].flatMap((state) => (state.handle ? [state.handle] : []))
  }

  /**
   * 打开右侧栏资源面板，等价于 DSH 的 ctx.sidebarRight.openResource(url)。
   * 同一 key 重复调用不会堆叠面板，而是更新并重新激活。
   */
  openResource(input: RightbarResourceInput): RightbarPanel {
    this.assertOpen()
    const key = input.key ?? input.url
    const existing = this.panelStates.get(key)
    if (existing && existing.handle) {
      existing.handle.update(input)
      this.activate(key)
      return existing.handle
    }

    const state: PanelState = {
      key,
      url: input.url,
      title: input.title,
      sessionId: input.sessionId,
      project: input.project,
      disposed: false,
      handle: null,
    }

    const panel: RightbarPanel = {
      get key() {
        return state.key
      },
      get url() {
        return state.url
      },
      get title() {
        return state.title
      },
      get sessionId() {
        return state.sessionId
      },
      get project() {
        return state.project
      },
      update: (patch) => {
        if (state.disposed) return
        if (patch.url !== undefined) state.url = patch.url
        if (patch.title !== undefined) state.title = patch.title
        if (patch.sessionId !== undefined) state.sessionId = patch.sessionId
        if (patch.project !== undefined) state.project = patch.project
        this.notify()
      },
      close: () => {
        if (state.disposed) return
        state.disposed = true
        this.closeResource(key)
      },
    }

    state.handle = panel
    this.panelStates.set(key, state)
    this.activeKey = key
    this.notify()
    return panel
  }

  /** 关闭一个资源面板；关掉的是激活面板时，激活态回落到最后一个仍打开的面板。 */
  closeResource(key: string): boolean {
    const state = this.panelStates.get(key)
    if (!state) return false
    state.disposed = true
    this.panelStates.delete(key)
    if (this.activeKey === key) {
      const remaining = [...this.panelStates.keys()]
      this.activeKey = remaining.length > 0 ? remaining[remaining.length - 1] : null
    }
    this.notify()
    return true
  }

  /** 切换激活面板；返回是否真的发生了变化。 */
  activate(key: string): boolean {
    const state = this.panelStates.get(key)
    if (!state || state.disposed) return false
    if (this.activeKey === key) return false
    this.activeKey = key
    this.notify()
    return true
  }

  /**
   * 注册右侧栏常驻标签页，等价于 DSH 的 ctx.sidebarRightTabs.register({ id, title, component })。
   * 返回句柄，插件在卸载时 dispose() 掉即可。
   */
  registerTab(input: RightbarTabInput): RightbarTab {
    this.assertOpen()
    if (this.tabStates.has(input.id)) {
      throw new Error('[rightbar] 标签页 id 已注册：' + input.id)
    }

    const state: TabState = {
      id: input.id,
      title: input.title,
      icon: input.icon,
      order: input.order ?? this.nextTabOrder(),
      render: input.render,
      load: input.load,
      disposed: false,
      handle: null,
    }

    const tab: RightbarTab = {
      get id() {
        return state.id
      },
      get title() {
        return state.title
      },
      get icon() {
        return state.icon
      },
      get order() {
        return state.order
      },
      get render() {
        return state.render
      },
      get load() {
        return state.load
      },
      update: (patch) => {
        if (state.disposed) return
        if (patch.title !== undefined) state.title = patch.title
        if (patch.icon !== undefined) state.icon = patch.icon
        if (patch.order !== undefined) state.order = patch.order
        if (patch.render !== undefined) state.render = patch.render
        if (patch.load !== undefined) state.load = patch.load
        this.notify()
      },
      dispose: () => {
        if (state.disposed) return
        state.disposed = true
        this.unregisterTab(state.id)
      },
    }

    state.handle = tab
    this.tabStates.set(input.id, state)
    this.notify()
    return tab
  }

  /** 按 id 注销标签页；返回是否真的删掉了。 */
  unregisterTab(id: string): boolean {
    const state = this.tabStates.get(id)
    if (!state) return false
    state.disposed = true
    this.tabStates.delete(id)
    this.notify()
    return true
  }

  /** 右侧栏渲染器订阅状态变化，返回取消订阅函数。 */
  subscribe(listener: RightbarListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** 供客户端渲染器一次性取当前视图状态。 */
  snapshot(): RightbarSnapshot {
    return {
      active: this.activeKey,
      panels: [...this.panelStates.values()].map((state) => ({
        key: state.key,
        url: state.url,
        title: state.title,
        sessionId: state.sessionId,
        project: state.project,
      })),
      tabs: [...this.tabStates.values()]
        .map((state) => ({
          id: state.id,
          title: state.title,
          icon: state.icon,
          order: state.order,
        }))
        .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id)),
    }
  }

  /** 插件卸载或宿主关闭时清空一切，已发出的句柄全部失效。 */
  dispose(): void {
    if (this.closed) return
    this.closed = true
    for (const state of this.panelStates.values()) state.disposed = true
    for (const state of this.tabStates.values()) state.disposed = true
    this.panelStates.clear()
    this.tabStates.clear()
    this.activeKey = null
    this.notify()
    this.listeners.clear()
  }

  private nextTabOrder(): number {
    let max = -1
    for (const state of this.tabStates.values()) {
      if (state.order > max) max = state.order
    }
    return max + 1
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('[rightbar] 服务已释放，不能再打开面板或注册标签页')
  }

  private notify(): void {
    if (this.listeners.size === 0) return
    const snapshot = this.snapshot()
    for (const listener of [...this.listeners]) {
      try {
        listener(snapshot)
      } catch {
        // 单个订阅者出错不影响其它订阅者与宿主布局
      }
    }
  }
}

export function createRightbarService(): RightbarService {
  return new RightbarService()
}

/**
 * 把 rightbar 服务挂到宿主插件上下文，之后插件只要 inject 里写 'rightbar'
 * 就能拿到 ctx.rightbar。兼容 Cordis 的 provide/set/属性赋值三种挂载方式。
 */
export function installRightbar(
  ctx: RightbarHostContext,
  service: RightbarService = createRightbarService(),
): RightbarService {
  if (typeof ctx.provide === 'function') {
    try {
      ctx.provide(RIGHTBAR_SERVICE, service)
    } catch {
      try {
        ctx.provide(RIGHTBAR_SERVICE)
      } catch {
        // 宿主未实现 provide，下面的属性赋值兜底
      }
    }
  }

  if (typeof ctx.set === 'function') {
    try {
      ctx.set(RIGHTBAR_SERVICE, service)
    } catch {
      // 忽略：不同宿主版本的 set 语义不同，属性赋值兜底
    }
  }

  try {
    ;(ctx as unknown as Record<string, unknown>)[RIGHTBAR_SERVICE] = service
  } catch {
    // 上下文是只读代理时只能依赖 provide/set
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => service.dispose())
  }

  return service
}

/** Cordis 插件入口：宿主加载本模块即获得 rightbar 服务。 */
export function apply(ctx: RightbarHostContext): RightbarService {
  return installRightbar(ctx)
}

export default RightbarService
