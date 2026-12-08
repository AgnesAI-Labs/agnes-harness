/**
 * capability: tool:config.get
 *
 * 1. 能力名：tool:config.get
 * 2. 它做什么：给插件一条按命名空间读取宿主侧配置的通道——插件先声明自己命名空间的密钥键与缺省值，读取时把缺省值与落盘值合并，并按调用方视角决定是否脱敏：host 视角拿明文，client 视角里密钥键恒定变成 { configured: boolean }。同时提供写回与变更订阅，保证插件设置页与宿主磁盘状态一致。
 * 3. 源码里的调用形态：dsh-xiaomi-tts 的 API Key、openApiToken 与模型/音色选择都由宿主保存，浏览器只读状态——src/client/settings/api-key-status-store.ts 从 TTS_API_KEY_STATUS_ROUTE 拉到的只是 missing/recognized/unrecognized，src/client/settings/api-key-state.ts 只据此拼视图；宿主侧则用 ctx.config.get('dsh-xiaomi-tts') 取秘密与配置（录音棚产物落在 ~/.dsh-xiaomi-tts/studio/）。
 * 4. 为什么现有插件面替代不了：ctx.tools.register 产出的是模型工具，插件读不到自己的持久化配置；clientModules.callService 需要插件自己再实现一套服务与鉴权，且没有声明式密钥脱敏，密钥一旦过桥就进了浏览器；插件清单与静态资源完全不承载配置。缺这一层，插件只能把密钥塞在前端或干脆无法读取配置，装上即不可用。
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { Service, type Context } from '@deepseek-ai/cordis'

export const name = 'agh-config-get'

export type ConfigScope = 'host' | 'client'

export interface ConfigDeclaration {
  /** 密钥类键：client 视角恒为 { configured: boolean }，明文只在 host 视角出现 */
  secrets?: readonly string[]
  defaults?: Readonly<Record<string, unknown>>
}

export interface ConfigGetOptions {
  scope?: ConfigScope
}

export interface ConfigSnapshot {
  namespace: string
  revision: number
  values: Readonly<Record<string, unknown>>
}

export interface ConfigStorage {
  read(namespace: string): Promise<string | null>
  write(namespace: string, contents: string): Promise<void>
}

export interface ConfigApplyOptions {
  /** 配置文件目录，默认 <AGH 主目录>/config */
  dir?: string
  storage?: ConfigStorage
}

interface Entry {
  values: Record<string, unknown>
  revision: number
  declaration: ConfigDeclaration
  loading: Promise<void> | undefined
}

export class ConfigService extends Service {
  private readonly entries = new Map<string, Entry>()
  private readonly listeners = new Map<string, Set<() => void>>()
  private readonly storage: ConfigStorage

  constructor(ctx: Context, options: ConfigApplyOptions = {}) {
    super(ctx, 'config')
    this.storage = options.storage ?? createFileConfigStorage(options.dir ?? join(homedir(), '.agh', 'config'))
  }

  /** 插件声明自己命名空间的密钥键与缺省值；重复声明按并集合并。 */
  declare(namespace: string, declaration: ConfigDeclaration = {}): void {
    const entry = this.entry(namespace)
    const secrets = new Set([...(entry.declaration.secrets ?? []), ...(declaration.secrets ?? [])])
    entry.declaration = {
      secrets: [...secrets],
      defaults: { ...(entry.declaration.defaults ?? {}), ...(declaration.defaults ?? {}) },
    }
  }

  async get(namespace: string, options: ConfigGetOptions = {}): Promise<ConfigSnapshot> {
    const entry = this.entry(namespace)
    await this.load(namespace, entry)
    const values = options.scope === 'client'
      ? redact(entry.values, entry.declaration.secrets ?? [])
      : { ...entry.values }
    return { namespace, revision: entry.revision, values }
  }

  /** 合并写回：写盘成功后再广播，避免界面先于磁盘状态跳变。 */
  async update(namespace: string, patch: Readonly<Record<string, unknown>>): Promise<ConfigSnapshot> {
    const entry = this.entry(namespace)
    await this.load(namespace, entry)
    entry.values = { ...entry.values, ...patch }
    entry.revision += 1
    await this.storage.write(namespace, JSON.stringify(entry.values, null, 2))
    this.notify(namespace)
    return { namespace, revision: entry.revision, values: { ...entry.values } }
  }

  watch(namespace: string, listener: () => void): () => void {
    let set = this.listeners.get(namespace)
    if (set === undefined) {
      set = new Set()
      this.listeners.set(namespace, set)
    }
    const listeners = set
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
      if (listeners.size === 0) this.listeners.delete(namespace)
    }
  }

  private entry(namespace: string): Entry {
    let entry = this.entries.get(namespace)
    if (entry === undefined) {
      entry = { values: {}, revision: 0, declaration: {}, loading: undefined }
      this.entries.set(namespace, entry)
    }
    return entry
  }

  private load(namespace: string, entry: Entry): Promise<void> {
    if (entry.loading === undefined) {
      entry.loading = (async () => {
        const raw = await this.storage.read(namespace)
        const stored = raw === null ? {} : parseObject(raw)
        entry.values = { ...(entry.declaration.defaults ?? {}), ...stored }
        entry.revision = raw === null ? 0 : 1
      })()
    }
    return entry.loading
  }

  private notify(namespace: string): void {
    const set = this.listeners.get(namespace)
    if (set === undefined) return
    for (const listener of [...set]) listener()
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    config: ConfigService
  }
}

export function apply(ctx: Context, options: ConfigApplyOptions = {}): void {
  ctx.plugin(ConfigService, options)
}

/** 落盘实现：每个命名空间一个 JSON 文件，写入走临时文件 + rename，避免半截文件。 */
export function createFileConfigStorage(dir: string): ConfigStorage {
  const fileOf = (namespace: string): string => join(dir, `${namespace.replace(/[^a-z0-9._-]/gi, '_')}.json`)
  return {
    async read(namespace) {
      try {
        return await readFile(fileOf(namespace), 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw error
      }
    },
    async write(namespace, contents) {
      await mkdir(dir, { recursive: true })
      const target = fileOf(namespace)
      const temporary = `${target}.${process.pid}.tmp`
      await writeFile(temporary, contents, 'utf8')
      await rename(temporary, target)
    },
  }
}

function redact(values: Record<string, unknown>, secrets: readonly string[]): Record<string, unknown> {
  const copy = { ...values }
  for (const key of secrets) {
    if (key in copy) copy[key] = { configured: copy[key] !== undefined && copy[key] !== null && copy[key] !== '' }
  }
  return copy
}

function parseObject(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}
