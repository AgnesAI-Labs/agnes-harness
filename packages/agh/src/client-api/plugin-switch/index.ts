/**
 * capability: client_api:pluginSwitch
 *
 * 能力名：pluginSwitch
 * 它做什么：不卸载就启停已安装插件 —— 往 profile 的 cordis.patch.yml 写 insert / disabled 行，
 *   对被依赖的 carrier 插件写反向覆盖并在重新启用时还原，同时记录“改了但还没重启生效”。
 * 源码里的调用形态：plugin-switch.js 读插件条目（id、包名、bundle 里是否带 disabled: true 行），
 *   停用时写 disabled: true 覆盖并对其条目给出 insert 行，启用时写 insert: <包名> 行并恢复 carrier 行；
 *   变更记入配置 pluginPendingRestart，控制台顶部据此提示“重启后生效”。
 * 为什么现有插件面替代不了：ctx.tools 是会话内工具，改不了装配层的 patch 文件；
 *   cordis.patch 是构建产物，运行中的插件既无法改写自己所在 profile 的装配，也拿不到重启语义。
 *
 * 中文 summary：让客户端不卸载就启停已安装插件并记录待重启变更，解决插件无法改写自身所在 profile 装配产物的问题。
 */

export const name = 'client-api-plugin-switch'

export const inject = { optional: ['clientApi'] }

export interface PatchLine {
  kind: 'insert' | 'disabled'
  target: string
  raw: string
}

export interface PluginEntry {
  id: string
  packageName: string
  enabled: boolean
  carriers: string[]
}

export interface PluginSwitchHost {
  readEntries(profile: string): Promise<PluginEntry[]>
  readPatch(profile: string, pluginId: string): Promise<PatchLine[]>
  writePatch(profile: string, pluginId: string, lines: PatchLine[]): Promise<void>
  markPendingRestart(pluginId: string): Promise<void>
  clearPendingRestart(pluginId: string): Promise<void>
}

export interface PluginSwitchApi {
  readonly name: 'pluginSwitch'
  list(profile: string): Promise<PluginEntry[]>
  setEnabled(profile: string, pluginId: string, enabled: boolean): Promise<PluginEntry>
  pending(profile: string): Promise<string[]>
  commitPending(profile: string): Promise<string[]>
}

export interface ClientApiRegistry {
  register(api: { name: string }): void
}

export interface ClientApiContext {
  clientApi?: ClientApiRegistry
  on?(event: 'dispose', handler: () => void): void
}

export function planPatchLines(entry: PluginEntry, enabled: boolean): PatchLine[] {
  const lines: PatchLine[] = []
  if (enabled) {
    lines.push({ kind: 'insert', target: entry.packageName, raw: 'insert: ' + entry.packageName })
    for (const carrier of entry.carriers) {
      lines.push({ kind: 'disabled', target: carrier, raw: 'disabled: true' })
    }
    return lines
  }
  lines.push({ kind: 'disabled', target: entry.packageName, raw: 'disabled: true' })
  for (const carrier of entry.carriers) {
    lines.push({ kind: 'insert', target: carrier, raw: 'insert: ' + carrier })
  }
  return lines
}

export function createPluginSwitchApi(host: PluginSwitchHost): PluginSwitchApi {
  const pending = new Map<string, Set<string>>()

  const pendingFor = (profile: string): Set<string> => {
    const existing = pending.get(profile)
    if (existing) return existing
    const created = new Set<string>()
    pending.set(profile, created)
    return created
  }

  const findEntry = async (profile: string, pluginId: string): Promise<PluginEntry> => {
    const entries = await host.readEntries(profile)
    const entry = entries.find((item) => item.id === pluginId)
    if (!entry) throw new Error('plugin-not-found: ' + pluginId)
    return entry
  }

  return {
    name: 'pluginSwitch',
    list: (profile) => host.readEntries(profile),
    async setEnabled(profile, pluginId, enabled) {
      const entry = await findEntry(profile, pluginId)
      const previous = await host.readPatch(profile, pluginId)
      const lines = planPatchLines(entry, enabled)
      // 保留与管理项无关的既有行，避免覆盖用户手写的 patch
      const kept = previous.filter((line) => line.target !== entry.packageName && !entry.carriers.includes(line.target))
      await host.writePatch(profile, pluginId, kept.concat(lines))
      const updated: PluginEntry = { ...entry, enabled }
      pendingFor(profile).add(pluginId)
      await host.markPendingRestart(pluginId)
      return updated
    },
    async pending(profile) {
      return Array.from(pendingFor(profile))
    },
    async commitPending(profile) {
      const ids = Array.from(pendingFor(profile))
      for (const id of ids) await host.clearPendingRestart(id)
      pendingFor(profile).clear()
      return ids
    },
  }
}

export function apply(ctx: ClientApiContext, host: PluginSwitchHost): PluginSwitchApi {
  const api = createPluginSwitchApi(host)
  if (ctx.clientApi) ctx.clientApi.register(api)
  return api
}
