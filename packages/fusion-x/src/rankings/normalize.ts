import snapshotJson from './benchmark-snapshot.json' with { type: 'json' }

export interface BenchmarkScoreEvidence {
  readonly status: 'measured' | 'estimated'
  readonly sourceId?: string
  readonly sourceLabel?: string
  readonly derivedFrom?: string
}

export interface BenchmarkSnapshotModel {
  readonly canonicalId: string
  readonly family: string
  readonly tierHint: 'flagship' | 'workhorse' | 'fast'
  readonly measurementStatus: 'measured' | 'partially-estimated' | 'estimated'
  readonly compositeScore: number
  readonly scores: {
    readonly aaIntelligenceIndex: number
  }
  readonly scoreEvidence: {
    readonly aaIntelligenceIndex: BenchmarkScoreEvidence
  }
}

export interface BenchmarkSnapshot {
  readonly schemaVersion: 1
  readonly snapshotId: string
  readonly aliases: Readonly<Record<string, string>>
  readonly models: readonly BenchmarkSnapshotModel[]
}

const snapshot = snapshotJson as unknown as BenchmarkSnapshot

const VARIANT_SUFFIX = /:(?:thinking|xhigh|high|medium|low|off|max|free|exacto|preview|beta)$/i
const BEDROCK_PREFIX =
  /^(?:(?:us|eu|ap|global|apac|ca|sa|me|il|af|gov)\.)?(?:anthropic|openai|meta|mistral|amazon|cohere|ai21|deepseek|google|qwen|minimax|moonshot|kimi|zai|zhipu|xai)\./i
const BEDROCK_COLON_SUFFIX = /(?:-v\d+)?:\d+$/i
const BEDROCK_VERSION_SUFFIX = /-v\d+$/i
const DATE_OR_CHANNEL_SUFFIX = [
  /@\d+k$/i,
  /-\d+k$/i,
  /-\d{8}$/,
  /-\d{6}$/,
  /-\d{4}-\d{2}-\d{2}$/,
  /-(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/,
  /-(?:preview|latest|exp|beta|rc\d*|free)(?:-[\w\d]+)?$/i,
]
const TIER_WORD =
  /(?:^|-)(?:mini|nano|lite|flash|haiku|small|fast|spark|chat|pro|max|plus|ultra|codex|cyber|luna|terra|sol|astra|hydrogen|argon|carbon|neon|lightning|healthcare)(?:-|$)/i

function stripReleaseSuffixes(value: string): string {
  let current = value
  for (;;) {
    const next = DATE_OR_CHANNEL_SUFFIX.reduce(
      (candidate, pattern) => candidate.replace(pattern, ''),
      current,
    )
    if (next === current) return current
    current = next
  }
}

function prefixMatch(normalized: string): string | undefined {
  let best: string | undefined
  for (const model of snapshot.models) {
    const canonical = model.canonicalId
    if (!normalized.startsWith(canonical) || canonical.length <= (best?.length ?? -1)) continue
    const remainder = normalized.slice(canonical.length)
    if (remainder.length > 0 && !remainder.startsWith('-')) continue
    if (/^-\d/.test(remainder)) continue
    if (TIER_WORD.test(remainder)) continue
    best = canonical
  }
  return best
}

/**
 * Canonicalizes provider model IDs for offline benchmark lookup.
 * Unknown IDs remain normalized but unranked; matching is deliberately conservative
 * around tier words so a small model is never promoted to its flagship family root.
 */
export function normalizeModelId(rawId: string): string {
  let normalized = rawId.trim().toLowerCase()
  if (normalized.includes('/')) normalized = normalized.slice(normalized.lastIndexOf('/') + 1)
  normalized = normalized.replace(/^~+/, '')
  normalized = normalized.replace(VARIANT_SUFFIX, '')
  const hadBedrockPrefix = BEDROCK_PREFIX.test(normalized)
  if (hadBedrockPrefix) normalized = normalized.replace(BEDROCK_PREFIX, '')
  normalized = normalized.replace(BEDROCK_COLON_SUFFIX, '')
  if (hadBedrockPrefix) normalized = normalized.replace(BEDROCK_VERSION_SUFFIX, '')
  normalized = normalized.replace(/(\d)\.(\d)/g, '$1-$2')
  normalized = stripReleaseSuffixes(normalized)

  const alias = snapshot.aliases[normalized]
  if (alias) return alias
  if (snapshot.models.some((model) => model.canonicalId === normalized)) return normalized
  return prefixMatch(normalized) ?? normalized
}
