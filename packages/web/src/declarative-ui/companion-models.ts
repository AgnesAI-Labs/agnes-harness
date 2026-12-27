// Shared by the same-origin web client and its CLI relay. The two wire shapes are disjoint:
// settings reads contain presence flags, writes can contain replacements, neither accepts storage references.
export type CompanionModel = { route: string; id: string; name: string; thinkingLevels: string[] }
export type ManualOffTarget = { baseUrls: string[]; models: string[] }
export type LiveProvider = 'aliyun' | 'gemini' | 'volcengine' | 'openai'
export const liveEndpoints = {
  gemini: 'wss://generativelanguage.googleapis.com',
  volcengine: 'wss://openspeech.bytedance.com/api/v3/realtime',
  openai: 'wss://api.openai.com/v1/realtime',
}
export const openAiLiveModels: readonly string[] = ['gpt-realtime', 'gpt-realtime-mini']
export const openAiLiveVoices: readonly string[] = [
  'alloy',
  'ash',
  'ballad',
  'coral',
  'echo',
  'sage',
  'shimmer',
  'verse',
  'marin',
  'cedar',
]
type Settings<Key> = {
  revision: number
  mode: 'reuse' | 'manual'
  live: { provider?: LiveProvider; wsUrl: string; model: string; voice: string; vadMs: number } & Key
  reuse: { route: string; model: string; thinking: string }
  manual: {
    provider: 'openai' | 'aliyun' | 'gemini'
    baseUrl: string
    model: string
    reasoningEffort: 'low' | 'medium' | 'high' | 'off'
  } & Key
}
type SavedSettings = Settings<{ hasKey: boolean }>
export type CompanionConfig = SavedSettings & {
  profiles?: { live: SavedSettings['live'][]; manual: SavedSettings['manual'][] }
  manualOffTargets?: ManualOffTarget[]
}
export type CompanionSave = Settings<{ apiKey?: string }>

function fields(value: unknown, allowed: string[]): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).every((key) => allowed.includes(key))
  )
}
const text = (value: unknown, limit: number): value is string =>
  typeof value === 'string' && value.length <= limit

export function isCompanionCatalog(value: unknown): value is { models: CompanionModel[] } {
  return (
    fields(value, ['models']) &&
    Array.isArray(value.models) &&
    value.models.every(
      (model) =>
        fields(model, ['route', 'id', 'name', 'thinkingLevels']) &&
        text(model.route, 128) &&
        text(model.id, 256) &&
        text(model.name, 512) &&
        Array.isArray(model.thinkingLevels) &&
        model.thinkingLevels.every((level) => text(level, 64)),
    )
  )
}

function settings(value: unknown, write: boolean) {
  if (!fields(value, ['revision', 'mode', 'live', 'reuse', 'manual'])) return false
  const { revision, mode, live, reuse, manual } = value
  const key = write ? 'apiKey' : 'hasKey'
  const validKey = (value: unknown) =>
    write ? value === undefined || text(value, 4096) : typeof value === 'boolean'
  return (
    typeof revision === 'number' &&
    Number.isSafeInteger(revision) &&
    revision >= 0 &&
    (mode === 'reuse' || mode === 'manual') &&
    fields(live, ['provider', 'wsUrl', 'model', 'voice', 'vadMs', key]) &&
    (live.provider === undefined ||
      live.provider === 'aliyun' ||
      live.provider === 'gemini' ||
      live.provider === 'volcengine' ||
      live.provider === 'openai') &&
    validKey(live[key]) &&
    text(live.wsUrl, 2048) &&
    text(live.model, 256) &&
    text(live.voice, 128) &&
    typeof live.vadMs === 'number' &&
    Number.isInteger(live.vadMs) &&
    live.vadMs >= 200 &&
    live.vadMs <= 5000 &&
    fields(reuse, ['route', 'model', 'thinking']) &&
    text(reuse.route, 128) &&
    text(reuse.model, 256) &&
    text(reuse.thinking, 64) &&
    fields(manual, ['provider', 'baseUrl', 'model', 'reasoningEffort', key]) &&
    validKey(manual[key]) &&
    (manual.provider === 'openai' || manual.provider === 'gemini' || manual.provider === 'aliyun') &&
    text(manual.baseUrl, 2048) &&
    text(manual.model, 256) &&
    (manual.reasoningEffort === 'low' ||
      manual.reasoningEffort === 'medium' ||
      manual.reasoningEffort === 'high' ||
      (manual.provider === 'openai' && manual.reasoningEffort === 'off'))
  )
}

function validManualOffTargets(value: unknown): value is ManualOffTarget[] | undefined {
  return (
    value === undefined ||
    (Array.isArray(value) &&
      value.every(
        (item) =>
          fields(item, ['baseUrls', 'models']) &&
          Array.isArray(item.baseUrls) &&
          item.baseUrls.every((url) => text(url, 2048)) &&
          Array.isArray(item.models) &&
          item.models.every((model) => text(model, 256)),
      ))
  )
}

export function isCompanionConfig(value: unknown): value is CompanionConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const { profiles, manualOffTargets, ...current } = value as CompanionConfig
  if (!validManualOffTargets(manualOffTargets)) return false
  if (!settings(current, false) || !validLive(current.live, current.live.hasKey)) return false
  if (!validManual(current.manual, current.manual.hasKey)) return false
  if (profiles === undefined) return true
  if (!fields(profiles, ['live', 'manual'])) return false
  for (const purpose of ['live', 'manual'] as const) {
    const entries = profiles[purpose]
    if (!Array.isArray(entries)) return false
    const providers = new Set<string>([current[purpose].provider ?? 'aliyun'])
    for (const entry of entries) {
      if (
        !settings({ ...current, [purpose]: entry }, false) ||
        !entry.provider ||
        providers.has(entry.provider)
      )
        return false
      providers.add(entry.provider)
      if ('wsUrl' in entry ? !validLive(entry, entry.hasKey) : !validManual(entry, entry.hasKey)) return false
    }
  }
  return true
}

export function isCompanionLiveModel(model: string, provider?: LiveProvider): boolean {
  if (provider === 'gemini') return model === 'gemini-live-1'
  if (provider === 'volcengine') return model === '1.3.0.0'
  if (provider === 'openai') return openAiLiveModels.includes(model)
  return /^qwen[a-z0-9.-]*-omni[a-z0-9.-]*-realtime(?:-[a-z0-9.-]+)?$/.test(model)
}

function validLive(live: Settings<unknown>['live'], hasKey: boolean): boolean {
  const { provider, model, wsUrl } = live
  const voice = live.voice.trim()
  if (!isCompanionLiveModel(model, provider) || !voice) return false
  if (provider && provider !== 'aliyun')
    return wsUrl === liveEndpoints[provider] && (provider !== 'openai' || openAiLiveVoices.includes(voice))
  if (!wsUrl) return !hasKey
  const workspace =
    /^wss:\/\/[a-z0-9-]+\.(cn-beijing|ap-southeast-1)\.maas\.aliyuncs\.com\/api-ws\/v1\/realtime$/
  const legacy = /^wss:\/\/dashscope(-intl)?\.aliyuncs\.com\/api-ws\/v1\/realtime$/
  return workspace.test(wsUrl) || (!model.startsWith('qwen3.8') && legacy.test(wsUrl))
}

function validManual(manual: Settings<unknown>['manual'], hasKey: boolean): boolean {
  if (hasKey && !manual.model.trim()) return false
  if (!manual.baseUrl) return !hasKey
  if (!/^https:\/\/[^\s?#\\/@]+(?:\/[^\s?#\\]*)?$/.test(manual.baseUrl) || !URL.canParse(manual.baseUrl))
    return false
  const target = new URL(manual.baseUrl)
  return (
    !target.username &&
    !target.password &&
    (manual.provider !== 'gemini' || manual.baseUrl === 'https://generativelanguage.googleapis.com')
  )
}

export function isCompanionSave(value: unknown): value is CompanionSave {
  if (!settings(value, true)) return false
  const { live, manual } = value as CompanionSave
  return validLive(live, !!live.apiKey) && validManual(manual, !!manual.apiKey)
}
