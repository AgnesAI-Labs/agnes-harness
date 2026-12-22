import { KNOWN_IMAGE_MODELS, KNOWN_VIDEO_MODELS, MEDIA_IMAGE_WIRE_API } from '@agnes/host-infrastructure'
import type {
  AuxiliaryModelSlots,
  ConfigAccount,
  ConfigModel,
  MediaCandidate,
  MediaCatalogResult,
  MediaKind,
  MediaWire,
} from '@agnes/protocol'

function inferWire(account: ConfigAccount, model: ConfigModel, kind: MediaKind): MediaWire {
  if (model.mediaWire) return model.mediaWire
  if (kind === 'video') return 'openai-videos'
  if (account.providerId === 'openrouter') return 'openrouter-images'
  if (account.providerId === 'openai') return 'openai-images'
  if (account.providerId === MEDIA_IMAGE_WIRE_API) {
    if (/openrouter\.ai/i.test(account.baseUrl)) return 'openrouter-images'
    if (KNOWN_IMAGE_MODELS.has(model.id) && model.id.includes('/')) return 'openrouter-images'
    if (/^gemini-.*image/i.test(model.id)) return 'chat-modalities'
    return 'openai-images'
  }
  if (KNOWN_IMAGE_MODELS.has(model.id) && model.id.includes('/')) return 'openrouter-images'
  if (/^(gpt-image-|dall-e-|agnes-image-|seedream|doubao-seedream)/i.test(model.id)) return 'openai-images'
  return 'chat-modalities'
}

function candidateFor(
  account: ConfigAccount,
  model: ConfigModel,
  kind: MediaKind,
  source: MediaCandidate['source'],
): MediaCandidate {
  const wire = inferWire(account, model, kind)
  return {
    route: account.route,
    model: model.id,
    label: model.name || model.id,
    accountId: account.accountId,
    accountLabel: account.label,
    source,
    mediaKind: kind,
    wire,
    supportsReferenceImage: true,
  }
}

/**
 * Unifies all configured media generation candidates across three layers:
 * 1) Existing accounts whose models match known built-in image/video models (`existing-auto`),
 * 2) Existing accounts with explicit `mediaCapabilities` checkboxes (`existing-manual`),
 * 3) Dedicated payload-only media accounts (`dedicated`, providerId `agnes-media-image`).
 */
export function resolveMediaCandidates(
  accounts: readonly ConfigAccount[],
  knownImageModels: ReadonlySet<string> = KNOWN_IMAGE_MODELS,
  knownVideoModels: ReadonlySet<string> = KNOWN_VIDEO_MODELS,
): MediaCandidate[] {
  const out: MediaCandidate[] = []
  const seen = new Set<string>()
  const push = (candidate: MediaCandidate) => {
    const key = `${candidate.mediaKind}:${candidate.route}:${candidate.model}`
    if (seen.has(key)) return
    seen.add(key)
    out.push(candidate)
  }

  for (const account of accounts) {
    if (!account.enabled || !account.credentialConfigured) continue
    if (account.providerId === MEDIA_IMAGE_WIRE_API) {
      for (const model of account.models) {
        const caps = model.mediaCapabilities?.length
          ? model.mediaCapabilities
          : model.mediaWire === 'openai-videos'
            ? (['video'] as const)
            : (['image'] as const)
        for (const kind of caps) push(candidateFor(account, model, kind, 'dedicated'))
      }
      continue
    }
    for (const model of account.models) {
      if (model.mediaCapabilities && model.mediaCapabilities.length > 0) {
        for (const kind of model.mediaCapabilities) {
          push(candidateFor(account, model, kind, 'existing-manual'))
        }
        continue
      }
      if (knownImageModels.has(model.id)) {
        push(candidateFor(account, model, 'image', 'existing-auto'))
      }
      if (knownVideoModels.has(model.id)) {
        push(candidateFor(account, model, 'video', 'existing-auto'))
      }
    }
  }
  return out
}

export type MediaSelectionOutcome =
  | Readonly<{ ok: true; candidate: MediaCandidate; automatic: boolean }>
  | Readonly<{ ok: false; reason: 'unconfigured' | 'ambiguous' | 'credential-missing' }>

const SOURCE_PRIORITY: Record<MediaCandidate['source'], number> = {
  dedicated: 0,
  'existing-auto': 1,
  'existing-manual': 2,
}

export function selectMediaCandidate(
  candidates: readonly MediaCandidate[],
  kind: MediaKind,
  slots: AuxiliaryModelSlots | undefined,
  override?: Readonly<{ route?: string; model: string }>,
): MediaSelectionOutcome {
  const matching = candidates.filter((c) => c.mediaKind === kind)
  if (override) {
    const found = override.route
      ? matching.find((c) => c.route === override.route && c.model === override.model)
      : [...matching]
          .sort((a, b) => SOURCE_PRIORITY[a.source] - SOURCE_PRIORITY[b.source])
          .find((c) => c.model === override.model)
    if (found) return { ok: true, candidate: found, automatic: false }
    return { ok: false, reason: 'unconfigured' }
  }
  const slotTarget = kind === 'image' ? slots?.image : slots?.video
  if (slotTarget) {
    const found = matching.find((c) => c.route === slotTarget.route && c.model === slotTarget.model)
    if (found) return { ok: true, candidate: found, automatic: false }
    if (matching.length === 0) return { ok: false, reason: 'credential-missing' }
  }
  if (slotTarget === null) return { ok: false, reason: 'unconfigured' }
  if (matching.length === 0) return { ok: false, reason: 'unconfigured' }
  const prioritized = [...matching].sort((a, b) => SOURCE_PRIORITY[a.source] - SOURCE_PRIORITY[b.source])
  return { ok: true, candidate: prioritized[0]!, automatic: true }
}

export function buildMediaCatalog(
  accounts: readonly ConfigAccount[],
  slots: AuxiliaryModelSlots | undefined,
  knownImageModels: ReadonlySet<string> = KNOWN_IMAGE_MODELS,
  knownVideoModels: ReadonlySet<string> = KNOWN_VIDEO_MODELS,
): MediaCatalogResult {
  return selectMediaDefaults(resolveMediaCandidates(accounts, knownImageModels, knownVideoModels), slots)
}

export function selectMediaDefaults(
  candidates: MediaCandidate[],
  slots: AuxiliaryModelSlots | undefined,
): MediaCatalogResult {
  const image = selectMediaCandidate(candidates, 'image', slots)
  const video = selectMediaCandidate(candidates, 'video', slots)
  return {
    candidates,
    ...(image.ok
      ? { image: { route: image.candidate.route, model: image.candidate.model, automatic: image.automatic } }
      : { imageReason: image.reason }),
    ...(video.ok
      ? { video: { route: video.candidate.route, model: video.candidate.model, automatic: video.automatic } }
      : { videoReason: video.reason }),
  }
}
