import {
  type PackagePreview,
  type PackageProvenance,
  type PackageSource,
  type PluginCapabilities,
  pluginFailureHelp,
} from '@agnes/protocol'
import {
  ADMIN_LOCALE_NAMESPACE,
  adminLocaleCatalog,
  CapabilityList,
  CopyableValue,
  digestAlgorithm,
  FactList,
  type FactRow,
  Icon,
  sourceLabel,
  useDocumentLanguage,
  useUiText,
} from '@agnes/web-ui'
import { PLUGIN_ADMIN_LOCALE_NAMESPACE, pluginAdminLocaleCatalog } from './locales/admin.js'

type Text = (key: string, vars?: Readonly<Record<string, string | number>>) => string
export type PluginTrustOrigin = 'builtin' | 'official' | 'authored' | 'local' | 'community' | 'unknown'

const LOCAL_SOURCE_TYPES = new Set(['file', 'local', 'workspace', 'path'])

function normalizeSourceRef(value: string): string {
  return value.trim().replace(/^(?:file|path|local):/i, '')
}

export function samePackageSource(a: PackageSource | undefined, b: PackageSource | undefined): boolean {
  if (!a || !b) return false
  return a.type === b.type && normalizeSourceRef(a.ref) === normalizeSourceRef(b.ref)
}

function formatDigestLabel(t: Text, baseKey: string, value: string | undefined): string {
  const alg = digestAlgorithm(value)
  if (!alg) return t(baseKey)
  const raw = t(`${baseKey}-with-alg`, { alg })
  return raw.includes('{alg}') ? raw.replaceAll('{alg}', alg) : raw
}

export function isLocalSource(source: PackageSource | undefined): boolean {
  return LOCAL_SOURCE_TYPES.has(source?.type ?? '')
}

export function isLocalProvenance(value: PackageProvenance | undefined): boolean {
  return (
    ['local-folder', 'local-file', 'workspace'].includes(value?.sourceKind ?? '') ||
    isLocalSource(value?.source)
  )
}

/**
 * Classifies trust copy strictly from the target package's own Host evidence:
 * Host-verified `bundledOrigin` -> `builtin`, verified `official-ed25519` -> `official`,
 * agent/local authoring -> `authored`, local path/file source -> `local`,
 * remote source -> `community`, missing source -> `unknown`.
 */
export function resolveTrustOrigin({
  bundled = false,
  provenance,
  source,
}: {
  bundled?: boolean
  provenance?: PackageProvenance | undefined
  source?: PackageSource | undefined
}): PluginTrustOrigin {
  if (bundled) return 'builtin'
  if (provenance?.signatureVerified && provenance.verification === 'official-ed25519') return 'official'
  if (provenance?.authoring) return 'authored'
  if (source) return isLocalSource(source) ? 'local' : 'community'
  if (isLocalProvenance(provenance)) return 'local'
  if (provenance?.source) return 'community'
  return 'unknown'
}

/** A named list on one review line. `short` keeps the first four names and the count; use it only for
 * lists the review's technical details print in full. */
function named(label: string, names: readonly string[], short = true): string {
  return short && names.length > 4
    ? `${label} (${names.length}): ${names.slice(0, 4).join(', ')}, …`
    : `${label}: ${names.join(', ')}`
}

/** Declared switches, each one line under its review label. */
const SWITCHES = [
  ['model', 'model'],
  ['childAgents', 'childAgents'],
  ['ui', 'ui'],
  ['store', 'store'],
  ['device', 'device'],
  ['events', 'events'],
  ['tools.invoke', 'invoke'],
  ['network.publicRead', 'publicRead'],
  ['artifacts', 'artifacts'],
  ['subagent', 'subagent'],
  ['sessionWork', 'sessionWork'],
  ['autoTitle', 'autoTitle'],
  ['wake', 'wake'],
] as const satisfies readonly (readonly [keyof PluginCapabilities, string])[]

/** Each capability a package declares, as one line of plain words. Every manifest capability has a
 * line. Long tool, hook, slot, resource, service and projection lists show four names and the count;
 * the technical details list those in full. UI data and stream names are always listed in full. */
export function capabilityRequests(value: PluginCapabilities | undefined, t: Text): string[] {
  if (!value) return []
  const label = (key: string) => t(`capability.${key}`)
  const services = (profile: boolean) =>
    (value.services ?? []).filter((service) => (service.scope === 'profile') === profile).map((s) => s.name)
  return [
    ...(['network', 'exec', 'secrets', 'credentials'] as const).flatMap((key) =>
      (value[key] ?? []).map((scope) => `${label(key)}: ${scope}`),
    ),
    ...(['read', 'write'] as const).flatMap((key) =>
      (value.filesystem?.[key] ?? []).map((scope) => `${label(key)}: ${scope}`),
    ),
    ...SWITCHES.filter(([key]) => value[key] === true).map(([, key]) => label(key)),
    ...(value.tools
      ? [
          value.tools.names?.length
            ? named(label('tools'), value.tools.names)
            : `${label('tools')}: ${value.tools.prefix}*`,
        ]
      : []),
    ...(['hooks', 'slots', 'resources', 'uiData'] as const)
      .filter((key) => value[key]?.length)
      .map((key) => named(label(key), value[key] ?? [], key !== 'uiData')),
    ...(services(true).length ? [named(label('profileServices'), services(true))] : []),
    ...(services(false).length ? [named(label('services'), services(false))] : []),
    ...(['projections', 'streams'] as const)
      .filter((key) => value[key]?.length)
      .map((key) =>
        named(
          label(key),
          (value[key] ?? []).map((item) => item.name),
          key === 'projections',
        ),
      ),
    ...(value.managedServices ?? []).map((service) => `${label('managedService')}: ${service.id}`),
    ...(value.managedServices?.some((service) => service.sessions === true)
      ? [t('capability.sessions')]
      : []),
    ...(value.managedServices?.some((service) => service.channelTargets === true)
      ? [t('capability.channelTargets')]
      : []),
  ]
}

export function CapabilityReview({
  value,
  preflight,
  ownerApplication = false,
  origin = 'community',
  t,
}: {
  value: PluginCapabilities | undefined
  preflight?: PackagePreview['preflight']
  /** The Host proved the shipped copy whose release grants the bundled-application runtime. */
  ownerApplication?: boolean
  /** Determines the accurate footnote copy for built-in, local, or community plugins. */
  origin?: PluginTrustOrigin
  t: Text
}) {
  useUiText(PLUGIN_ADMIN_LOCALE_NAMESPACE, pluginAdminLocaleCatalog)
  const requests = [
    ...capabilityRequests(value, t),
    ...(ownerApplication ? [t('capability.ownerApplication')] : []),
  ]
  return (
    <section className="plugin-review-section" aria-label={t('capability.title')}>
      <h3 className="plugin-review-heading">{t('capability.title')}</h3>
      {requests.length ? (
        <CapabilityList items={requests} variant="rows" />
      ) : (
        <p className="plugin-review-empty">
          {t(value === undefined ? 'capability.undeclared' : 'capability.none')}
        </p>
      )}
      <p className="plugin-review-footnote">{t(`capability.${origin}`)}</p>
      {preflight && (
        <p className="plugin-review-footnote" data-testid="package-preflight">
          {t(`preflight.${preflight.level}`)} · {t(`preflight.next.${preflight.next}`)}
        </p>
      )}
    </section>
  )
}

export function FailureHelp({ reason, t }: { reason: string; t: Text }) {
  const advice = pluginFailureHelp(reason)
  return (
    <p className="resource-safe-error">
      {t('failure.repair')}{' '}
      <a href={advice.docsUrl} target="_blank" rel="noreferrer">
        {t('capability.docs')}
      </a>
    </p>
  )
}

export function ProvenanceReview({
  value,
  source,
  integrity,
  capabilityHash,
  bundled = false,
  showFacts = true,
  leadingRows,
  t,
}: {
  value: PackageProvenance | undefined
  /** Top-level package source for the target record. */
  source?: PackageSource | undefined
  /** Top-level package integrity digest for the target record. */
  integrity?: string | undefined
  /** Optional capability summary hash shown when no companion trust table renders it. */
  capabilityHash?: string | undefined
  /** The Host proved this is the copy shipped with this AGH; shown apart from publisher evidence. */
  bundled?: boolean
  /** When embedded above PreviewConfirmationFacts, omit the fact list so source and digests appear once. */
  showFacts?: boolean
  /** Optional scalar rows prepended to the provenance FactList (e.g. Trust state on the Permissions tab). */
  leadingRows?: readonly FactRow[] | undefined
  t: Text
}) {
  const { t: adminText } = useUiText(ADMIN_LOCALE_NAMESPACE, adminLocaleCatalog)
  const language = useDocumentLanguage()
  const zh = language === 'zh-CN'
  const primarySource = source ?? value?.source
  const distinctProvenanceSource =
    source && value?.source && !samePackageSource(source, value.source) ? value.source : undefined
  const primaryLocal =
    (primarySource ? isLocalSource(primarySource) : false) || (!source && isLocalProvenance(value))
  const originPrefix = bundled
    ? zh
      ? '内置插件'
      : 'Built-in plugin'
    : value?.signatureVerified && value.verification === 'official-ed25519'
      ? zh
        ? '官方签名包'
        : 'Signed official package'
      : value?.authoring
        ? zh
          ? '本地创作插件'
          : 'Locally authored plugin'
        : primaryLocal
          ? zh
            ? '本地文件夹或文件'
            : 'Local folder or file'
          : zh
            ? '远程插件来源'
            : 'Remote plugin source'
  const installedAt = value?.installedAt && new Date(value.installedAt)
  const resolvedLocation = value?.resolvedLocation?.trim()
  const normalizedLocation = resolvedLocation ? normalizeSourceRef(resolvedLocation) : ''
  const distinctLocation =
    resolvedLocation &&
    (!primarySource || normalizedLocation !== normalizeSourceRef(primarySource.ref)) &&
    (!value?.source || normalizedLocation !== normalizeSourceRef(value.source.ref))
      ? resolvedLocation
      : undefined
  const digestRows: FactRow[] = []
  const primaryIntegrity = integrity ?? value?.integrity
  const provenanceIntegrity = value?.integrity
  const treeIntegrity = value?.treeIntegrity
  const treeMatchesPrimary = !!primaryIntegrity && treeIntegrity === primaryIntegrity
  if (primaryIntegrity) {
    const primaryLabel = formatDigestLabel(
      t,
      treeMatchesPrimary ? 'provenance.digest' : 'provenance.integrity',
      primaryIntegrity,
    )
    digestRows.push({
      key: treeMatchesPrimary ? 'tree-digest' : 'integrity',
      label: primaryLabel,
      value: <CopyableValue label={primaryLabel} value={primaryIntegrity} />,
    })
  }
  if (
    provenanceIntegrity &&
    provenanceIntegrity !== primaryIntegrity &&
    provenanceIntegrity !== treeIntegrity
  ) {
    const recordLabel = formatDigestLabel(t, 'provenance.recordIntegrity', provenanceIntegrity)
    digestRows.push({
      key: 'provenance-integrity',
      label: recordLabel,
      value: <CopyableValue label={recordLabel} value={provenanceIntegrity} />,
    })
  }
  if (treeIntegrity && !treeMatchesPrimary) {
    const treeLabel = formatDigestLabel(t, 'provenance.digest', treeIntegrity)
    digestRows.push({
      key: 'tree-digest',
      label: treeLabel,
      value: <CopyableValue label={treeLabel} value={treeIntegrity} />,
    })
  }
  if (capabilityHash) {
    const capLabel = t('fact.capability-hash')
    digestRows.push({
      key: 'capability-hash',
      label: capLabel,
      value: <CopyableValue label={capLabel} value={capabilityHash} />,
    })
  }
  const rows: FactRow[] = showFacts
    ? [
        ...(leadingRows ?? []),
        ...(primarySource
          ? [
              {
                key: 'source',
                label: t('provenance.source'),
                value: `${originPrefix} · ${primarySource.ref}`,
                mono: true,
                layout: 'stacked' as const,
              },
            ]
          : []),
        ...(distinctProvenanceSource
          ? [
              {
                key: 'provenance-source',
                label: t('provenance.recordedSource'),
                value: sourceLabel(distinctProvenanceSource, adminText),
                mono: true,
                layout: 'stacked' as const,
              },
            ]
          : []),
        ...(distinctLocation
          ? [
              {
                key: 'location',
                label: t('provenance.location'),
                value: distinctLocation,
                mono: true,
                layout: 'stacked' as const,
              },
            ]
          : []),
        ...(value?.publisher
          ? [{ key: 'publisher', label: t('provenance.publisher'), value: value.publisher }]
          : []),
        ...digestRows,
        ...(value?.installedAt
          ? [
              {
                key: 'installed',
                label: t('provenance.installed'),
                value:
                  installedAt && Number.isFinite(installedAt.getTime())
                    ? new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeStyle: 'short' }).format(
                        installedAt,
                      )
                    : value.installedAt,
              },
            ]
          : []),
      ]
    : []
  const calloutTone = value?.signatureVerified ? 'verified' : bundled ? 'info' : 'warning'
  return (
    <section className="plugin-review-section" aria-label={t('provenance.title')}>
      <h3 className="plugin-review-heading">{t('provenance.title')}</h3>
      <div className="plugin-review-callout" data-tone={calloutTone}>
        <Icon
          name={value?.signatureVerified ? 'shield-check' : bundled ? 'info' : 'triangle-alert'}
          size={16}
          className="plugin-review-callout-icon"
        />
        <div className="plugin-review-callout-body">
          {bundled && (
            <p className="plugin-review-note" data-testid="provenance-bundled">
              {t('provenance.bundled')}
            </p>
          )}
          <p className="plugin-review-note">
            {t(
              value?.signatureVerified
                ? 'provenance.verified'
                : bundled
                  ? 'provenance.bundledSignature'
                  : 'provenance.unverified',
            )}
          </p>
          {value?.authoring && (
            <a
              className="plugin-review-link"
              data-testid="plugin-fact-chain"
              href={`/?session=${encodeURIComponent(value.authoring.origin.sessionKey)}&factCandidate=${encodeURIComponent(value.authoring.candidateId)}`}
            >
              {t('candidates.viewDrafting')}
            </a>
          )}
        </div>
      </div>
      {rows.length > 0 && <FactList className="confirm-facts-list" rows={rows} />}
    </section>
  )
}
