/**
 * Capability: tool:settings.general.item
 *
 * 能力名：tool:settings.general.item
 * 做什么：允许插件向“设置 → 通用”页面注入一行设置项，行内可携带标题、说明和自定义组件，
 *         并按 order 与宿主已有设置行一起排序；Baton 用它把总开关镜像到通用设置页。
 * 源码里的调用形态：
 *   window.__ModuleLoader__.load({
 *     id: '@vfvrpq/dsh-baton',
 *     factory(require) {
 *       return {
 *         slots: {
 *           'settings.general.item': {
 *             id: 'baton',
 *             order: 31,
 *             title: t('settingsTitle'),
 *             description: t('settingsDescription'),
 *             component: SettingsRow,
 *           },
 *         },
 *       }
 *     },
 *   })
 * 为什么现有插件面替代不了：现有 Plugin Manager 设置页只支持插件级配置表单或整页设置，
 *   没有行级 API 把单个开关插入通用设置列表，也无法与宿主通用设置行共享排序和刷新语义；
 *   必须新增 settings.general.item 槽位并允许插件贡献一行。
 */

export const CAPABILITY = 'tool:settings.general.item'
export const SETTINGS_GENERAL_ITEM_SLOT = 'settings.general.item'
export const SETTINGS_GENERAL_ITEM_DEFAULT_ORDER = 31

export const settingsGeneralItemCapability = Object.freeze({
  name: CAPABILITY,
  slot: SETTINGS_GENERAL_ITEM_SLOT,
  defaultOrder: SETTINGS_GENERAL_ITEM_DEFAULT_ORDER,
})

/**
 * @typedef {object} SettingsGeneralItemProps
 * @property {Function} t
 * @property {object} [config]
 * @property {Function} [setConfig]
 */

/**
 * @typedef {object} SettingsGeneralItemEntry
 * @property {string} id
 * @property {number} [order]
 * @property {string} title
 * @property {string} description
 * @property {((props: SettingsGeneralItemProps) => unknown)} [component]
 */

/**
 * Normalize a settings row before it is mounted in the General tab.
 *
 * @param {SettingsGeneralItemEntry} entry
 * @returns {SettingsGeneralItemEntry}
 */
export function normalizeSettingsGeneralItemEntry(entry) {
  if (entry === null || typeof entry !== 'object') {
    throw new TypeError('settings.general.item entry must be an object')
  }
  if (typeof entry.id !== 'string' || entry.id.trim() === '') {
    throw new TypeError('settings.general.item entry.id must be a non-empty string')
  }
  if (typeof entry.title !== 'string' || entry.title.trim() === '') {
    throw new TypeError('settings.general.item entry.title must be a non-empty string')
  }
  if (typeof entry.description !== 'string') {
    throw new TypeError('settings.general.item entry.description must be a string')
  }
  if (entry.component !== undefined && typeof entry.component !== 'function') {
    throw new TypeError('settings.general.item entry.component must be a React component when present')
  }
  const order = Number.isFinite(entry.order) ? entry.order : SETTINGS_GENERAL_ITEM_DEFAULT_ORDER
  return {
    ...entry,
    id: entry.id.trim(),
    order,
    title: entry.title,
    description: entry.description,
  }
}

/**
 * Register one General settings row contribution.
 *
 * @param {{ registerSlot: (slot: string, entry: SettingsGeneralItemEntry) => void }} registry
 * @param {SettingsGeneralItemEntry} entry
 * @returns {SettingsGeneralItemEntry}
 */
export function registerSettingsGeneralItem(registry, entry) {
  if (registry === null || typeof registry !== 'object' || typeof registry.registerSlot !== 'function') {
    throw new TypeError('settings.general.item requires a slot registry with registerSlot()')
  }
  const normalized = normalizeSettingsGeneralItemEntry(entry)
  registry.registerSlot(SETTINGS_GENERAL_ITEM_SLOT, normalized)
  return normalized
}
