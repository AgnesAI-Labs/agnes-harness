/**
 * capability: ctx.settings
 *
 * 能力名: ctx.settings
 *
 * 做什么:
 *   让插件在运行时为自己声明一个配置命名空间（含默认值与校验），读取当前值、
 *   局部写入并持久化到当前 Profile 的配置文件，且把变更广播给订阅者，
 *   使「快照备份」「自动清理」这类开关改动立即生效、无需重启。
 *
 * 源码里的调用形态:
 *   const ns = ctx.settings.define({
 *     namespace: 'dsh-rewind',
 *     defaults: { snapshot: true, autoCleanupDays: 0 },
 *     validate: value => value,
 *   })
 *   ns.get()
 *   await ns.set({ snapshot: false })
 *   ns.watch(next => { ... })   // 返回 dispose
 *
 * 为什么现有插件面替代不了:
 *   现有插件面把配置固定在 manifest 里一次性只读解析：插件拿不到写回通道，也收不到
 *   变更事件，配置卡片只能显示不能生效；靠热重启或让用户手改 YAML 会打断会话，
 *   且多插件共用文件时无法按命名空间隔离与校验。
 */

export const capability = 'ctx.settings' as const

export const summary =
  '解决插件配置只能静态声明、无法运行时注册与订阅的问题，增加按命名空间的配置声明、读取、写入与变更订阅的能力。'

export interface SettingsDefinition<T extends Record<string, unknown>> {
  readonly namespace: string
  readonly defaults: T
  /** 返回规范化后的值；不合法时抛错，写入被拒绝。 */
  validate?(value: T): T
}

export interface SettingsHandle<T extends Record<string, unknown>> {
  readonly namespace: string
  get(): T
  set(patch: Partial<T>): Promise<T>
  watch(listener: (value: T) => void): () => void
  dispose(): void
}

export interface SettingsBackend {
  read(namespace: string): Promise<Record<string, unknown> | undefined>
  write(namespace: string, value: Record<string, unknown>): Promise<void>
}

export interface SettingsService {
  define<T extends Record<string, unknown>>(definition: SettingsDefinition<T>): SettingsHandle<T>
  namespaces(): readonly string[]
}

export class SettingsNamespaceConflictError extends Error {
  constructor(readonly namespace: string) {
    super(`ctx.settings: namespace already defined: ${namespace}`)
    this.name = 'SettingsNamespaceConflictError'
  }
}

export function createSettingsService(backend: SettingsBackend): SettingsService {
  const registered = new Map<string, SettingsHandle<Record<string, unknown>>>()

  return {
    define(definition) {
      if (registered.has(definition.namespace)) {
        throw new SettingsNamespaceConflictError(definition.namespace)
      }

      let value: Record<string, unknown> = { ...definition.defaults }
      const listeners = new Set<(value: Record<string, unknown>) => void>()

      const normalize = (next: Record<string, unknown>): Record<string, unknown> =>
        definition.validate ? definition.validate(next) : next

      const publish = (next: Record<string, unknown>): void => {
        for (const listener of [...listeners]) {
          try {
            listener(next)
          } catch {
            // 单个订阅者失败不阻断配置写入。
          }
        }
      }

      const handle: SettingsHandle<Record<string, unknown>> = {
        namespace: definition.namespace,
        get: () => ({ ...value }),
        async set(patch) {
          const next = normalize({ ...value, ...patch })
          await backend.write(definition.namespace, next)
          value = next
          publish(next)
          return { ...next }
        },
        watch(listener) {
          listeners.add(listener)
          return () => {
            listeners.delete(listener)
          }
        },
        dispose() {
          listeners.clear()
          registered.delete(definition.namespace)
        },
      }

      registered.set(definition.namespace, handle)

      void backend.read(definition.namespace).then(stored => {
        if (!stored) return
        value = normalize({ ...value, ...stored })
        publish(value)
      })

      return handle as unknown as SettingsHandle<never> extends never ? never : SettingsHandle<any>
    },

    namespaces() {
      return [...registered.keys()]
    },
  }
}
