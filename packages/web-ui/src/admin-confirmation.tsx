import type {
  Capabilities,
  PackageBlocker,
  PackageContributionSummary,
  PackageInstalledDescriptor,
  PackagePreview,
  SurfaceServiceGrant,
} from '@agnes/protocol'
import { isWebClientModuleSlotName } from '@agnes/protocol'
import type { JSX, ReactNode } from 'react'
import { ADMIN_LOCALE_NAMESPACE, blockerText, sourceLabel } from './admin-text.js'
import { adminLocaleCatalog } from './locales/admin.js'
import {
  ADMIN_CONFIRMATION_LOCALE_NAMESPACE,
  adminConfirmationLocaleCatalog,
} from './locales/admin-confirmation.js'
import { CopyableValue } from './ui/copy-value.js'
import { Disclosure } from './ui/disclosure.js'
import { FactList, type FactRow } from './ui/fact-list.js'
import { type LocaleTranslator, useUiText } from './ui-locale.js'

type Fact = readonly [label: string, value: ReactNode, mono?: boolean, layout?: 'inline' | 'stacked']

/** Extracts the explicit algorithm prefix from an SRI digest (e.g. "sha256-..." -> "SHA256"). */
export function digestAlgorithm(value: string | undefined): string | undefined {
  if (!value) return undefined
  const match = /^(sha256|sha384|sha512)-/i.exec(value.trim())
  return match?.[1]?.toUpperCase()
}

function formatDigestLabel(t: LocaleTranslator, baseKey: string, value: string | undefined): string {
  const alg = digestAlgorithm(value)
  return alg ? t(`${baseKey}-with-alg`, { alg }) : t(baseKey)
}

function normalizeSourceRef(value: string): string {
  return value.trim().replace(/^(?:file|path|local):/i, '')
}

function signatureStatus(provenance: PackagePreview['provenance'], t: LocaleTranslator): string {
  if (!provenance.signatureVerified) return t('value.unverified')
  if (provenance.verification === 'official-ed25519') return t('value.verified-official')
  if (provenance.verification && provenance.verification !== 'unverified') {
    return t('value.verified-method', { method: provenance.verification })
  }
  return t('value.verified')
}

function samePackageSource(a: PackagePreview['source'], b: PackagePreview['source']): boolean {
  return a.type === b.type && normalizeSourceRef(a.ref) === normalizeSourceRef(b.ref)
}

function FactsList({ items, flat = false }: { items: readonly Fact[]; flat?: boolean }): JSX.Element {
  const rows: FactRow[] = items.map(([label, value, mono, layout], index) => ({
    key: `${index}:${label}`,
    label,
    value,
    ...(mono ? { mono: true } : {}),
    ...(layout ? { layout } : {}),
  }))
  return <FactList className="confirm-facts-list" flat={flat} rows={rows} />
}

function hashValue(value: string, label: string): ReactNode {
  return <CopyableValue label={label} value={value} />
}

function ReviewSection({ title, children }: { title: string; children: ReactNode }): JSX.Element {
  return (
    <Disclosure variant="plain" className="confirm-review-section" summary={title}>
      <div className="confirm-review-content">{children}</div>
    </Disclosure>
  )
}

function TextList({ items, empty }: { items: readonly string[]; empty: string }): JSX.Element {
  if (!items.length) return <p className="confirm-empty-fact">{empty}</p>
  return (
    // biome-ignore lint/a11y/noRedundantRoles: WebKit drops native list role when list-style is none.
    <ul role="list" className="agh-structured-list agh-structured-list--compact">
      {items.map((item) => (
        <li key={item}>{item}</li>
      ))}
    </ul>
  )
}

function serviceGrant(grant: SurfaceServiceGrant): string {
  return `${grant.extension} · ${grant.name} · ${grant.range}`
}

function capabilityLines(capabilities: Capabilities, t: LocaleTranslator): string[] {
  const lines: string[] = []
  if (capabilities.tools) {
    const names = capabilities.tools.names?.length
      ? t('capability.names', { names: capabilities.tools.names.join(t('list.separator')) })
      : t('capability.names-unknown')
    lines.push(
      `${t('capability.tools')}: ${t('capability.prefix')} ${capabilities.tools.prefix || t('value.no-prefix')} · ${names}`,
    )
  }
  if (capabilities['tools.invoke'] !== undefined)
    lines.push(
      `${t('capability.invoke')}: ${t(capabilities['tools.invoke'] ? 'boolean.allowed' : 'boolean.denied')}`,
    )
  if (capabilities.hooks?.length)
    lines.push(`${t('capability.hooks')}: ${capabilities.hooks.join(t('list.separator'))}`)
  if (capabilities.slots?.length)
    lines.push(`${t('capability.slots')}: ${capabilities.slots.join(t('list.separator'))}`)
  if (capabilities.events !== undefined)
    lines.push(`${t('capability.events')}: ${t(capabilities.events ? 'boolean.allowed' : 'boolean.denied')}`)
  if (capabilities.resources?.length)
    lines.push(`${t('capability.resources')}: ${capabilities.resources.join(t('list.separator'))}`)
  if (capabilities.network !== undefined) {
    lines.push(
      capabilities.network.length === 0
        ? t('capability.network-denied')
        : t('capability.network-hosts', { hosts: capabilities.network.join(t('list.separator')) }),
    )
  }
  if (capabilities.artifacts !== undefined)
    lines.push(
      `${t('capability.artifacts')}: ${t(capabilities.artifacts ? 'boolean.allowed' : 'boolean.denied')}`,
    )
  if (capabilities['network.publicRead'] !== undefined)
    lines.push(
      `${t('capability.public-read')}: ${t(
        capabilities['network.publicRead'] ? 'capability.public-read-allowed' : 'boolean.denied',
      )}`,
    )
  if (capabilities.subagent !== undefined)
    lines.push(
      `${t('capability.subagent')}: ${t(capabilities.subagent ? 'boolean.allowed' : 'boolean.denied')}`,
    )
  for (const service of capabilities.services ?? []) {
    lines.push(
      t('capability.service', { name: service.name, kind: service.kind, timeoutMs: service.timeoutMs }),
    )
  }
  for (const projection of capabilities.projections ?? []) {
    lines.push(
      t('capability.projection', {
        name: projection.name,
        inputs: projection.inputEventTypes.join(t('list.separator')),
        maxStateBytes: projection.maxStateBytes,
      }),
    )
  }
  return lines
}

function contributionLines(
  contribution: PackageContributionSummary,
  t: LocaleTranslator,
  adminText: LocaleTranslator,
): string[] {
  const contributionKey = `contribution.${contribution.kind}`
  const translatedKind = adminText(contributionKey)
  const kind = translatedKind === contributionKey ? contribution.kind : translatedKind
  const lines = [`${kind} · ${contribution.id}`]
  switch (contribution.kind) {
    case 'client':
      return [
        ...lines,
        t('contribution.description', { value: contribution.path }),
        t('contribution.backend-row', { value: contribution.rowId }),
        ...('client' in contribution
          ? [t('contribution.browser-entry', { value: contribution.client.entry })]
          : []),
        ...('client' in contribution && contribution.client.services?.length
          ? [t('contribution.services', { services: contribution.client.services.join(t('list.separator')) })]
          : []),
      ]
    case 'extension': {
      lines.push(
        t('contribution.entry', { value: contribution.path }),
        t('contribution.api-range', { value: contribution.apiRange }),
      )
      if (contribution.runtimeSupports?.length)
        lines.push(
          t('contribution.run-mode', { modes: contribution.runtimeSupports.join(t('list.separator')) }),
        )
      const declared = capabilityLines(contribution.capabilities, t)
      lines.push(...(declared.length ? declared : [t('contribution.no-declared-capabilities')]))
      const clientSlots = contribution.client?.slots ?? []
      if (clientSlots.length) {
        lines.push(t('contribution.client-slots', { slots: clientSlots.join(t('list.separator')) }))
        const unsupported = clientSlots.filter((slot) => !isWebClientModuleSlotName(slot))
        if (unsupported.length)
          lines.push(t('contribution.unsupported-slots', { slots: unsupported.join(t('list.separator')) }))
      }
      return lines
    }
    case 'seam':
      return [
        ...lines,
        t('contribution.entry', { value: contribution.path }),
        t('contribution.api-range', { value: contribution.apiRange }),
        t('contribution.provides', { value: contribution.provides.join(t('list.separator')) }),
      ]
    case 'provider':
    case 'runtime':
      return [
        ...lines,
        t('contribution.entry', { value: contribution.path }),
        t('contribution.api-range', { value: contribution.apiRange }),
      ]
    case 'skill':
    case 'preset':
      return [...lines, t('contribution.entry', { value: contribution.path })]
    case 'surface': {
      const { descriptor } = contribution
      const artifact =
        descriptor.artifact.kind === 'node' ? descriptor.artifact.entry : descriptor.artifact.image
      return [
        ...lines,
        t('contribution.surface', { value: descriptor.id }),
        t('contribution.api-range', { value: descriptor.apiRange }),
        t('contribution.artifact', { kind: descriptor.artifact.kind, value: artifact }),
        t('contribution.health-check', { value: descriptor.healthPath }),
        ...(descriptor.requires.services.length
          ? descriptor.requires.services.map((grant) =>
              t('contribution.required-service', { value: serviceGrant(grant) }),
            )
          : [t('contribution.no-required-services')]),
      ]
    }
  }
}

function Contributions({
  values,
  t,
  adminText,
}: {
  values: readonly PackageContributionSummary[]
  t: LocaleTranslator
  adminText: LocaleTranslator
}): JSX.Element {
  if (!values.length) {
    return <TextList items={[]} empty={t('empty.contributions')} />
  }
  return (
    // biome-ignore lint/a11y/noRedundantRoles: WebKit drops native list role when list-style is none.
    <ul role="list" className="confirm-contributions agh-structured-list">
      {values.map((contribution) => (
        <li
          key={`${contribution.kind}:${contribution.id}:${contributionLines(contribution, t, adminText).join('|')}`}
        >
          {contributionLines(contribution, t, adminText).map((line) => (
            <p key={line}>{line}</p>
          ))}
        </li>
      ))}
    </ul>
  )
}

function Blockers({
  values,
  t,
  adminText,
}: {
  values: readonly PackageBlocker[]
  t: LocaleTranslator
  adminText: LocaleTranslator
}): JSX.Element {
  return (
    <TextList items={values.map((blocker) => blockerText(blocker, adminText))} empty={t('empty.blockers')} />
  )
}

const capabilityLabels: Record<string, [string, string]> = {
  network: ['Network access', '网络访问'],
  exec: ['Run commands', '运行命令'],
  secrets: ['Read secrets', '读取密钥'],
  credentials: ['Use credentials', '使用凭据'],
  'filesystem.read': ['Read files', '读取文件'],
  'filesystem.write': ['Write files', '写入文件'],
  model: ['Call models', '调用模型'],
  childAgents: ['Start child agents', '启动子智能体'],
  ui: ['Display interface', '显示界面'],
  store: ['Store data', '存储数据'],
  device: ['Use devices', '使用设备'],
  wake: ['Run in background', '后台运行'],
}
function capabilityLabel(value: string, language: string): string {
  const at = value.indexOf(':')
  const key = at < 0 ? value : value.slice(0, at)
  const label = capabilityLabels[key]?.[language === 'zh-CN' ? 1 : 0]
  return label ? label + (at < 0 ? '' : ': ' + value.slice(at + 1)) : value
}

function CapabilityDiff({ preview, t }: { preview: PackagePreview; t: LocaleTranslator }): JSX.Element {
  const { locale } = useUiText(ADMIN_CONFIRMATION_LOCALE_NAMESPACE, adminConfirmationLocaleCatalog)
  const diff = preview.capabilityDiff
  const changes = [
    ...diff.added.map((item) => t('diff.added', { item: capabilityLabel(item, locale) })),
    ...diff.removed.map((item) => t('diff.removed', { item: capabilityLabel(item, locale) })),
    ...diff.runtimeSupportRemoved.map((item) => t('diff.runtime-removed', { item })),
    ...diff.dependenciesAdded.map((item) => t('diff.dependency-added', { item })),
    ...diff.serviceGrantsAdded.map((item) => t('diff.service-added', { value: serviceGrant(item) })),
  ]
  return <TextList items={changes} empty={t('empty.capability-diff')} />
}

/** What an update changes against the installed version: the version step, then each difference. */
export function UpdateDiff({
  preview,
  fromVersion,
  current,
}: {
  preview: PackagePreview
  fromVersion: string
  current?: PackageInstalledDescriptor | undefined
}): JSX.Element {
  const { t } = useUiText(ADMIN_CONFIRMATION_LOCALE_NAMESPACE, adminConfirmationLocaleCatalog)
  return (
    <section aria-label={t('section.update-changes')} data-testid="plugin-update-diff">
      <h3>{t('section.update-changes')}</h3>
      <p className="confirm-version-step" translate="no">
        {fromVersion} → {preview.version}
      </p>
      <CapabilityDiff preview={preview} t={t} />
      {(!preview.declaredCapabilities || !current?.declaredCapabilities) && (
        <p>{t('diff.permissions-unavailable')}</p>
      )}
      <p>{t('diff.files-unavailable')}</p>
    </section>
  )
}

function Dependencies({
  entries,
  t,
}: {
  entries: Readonly<Record<string, string>>
  t: LocaleTranslator
}): JSX.Element {
  return (
    <TextList
      items={Object.entries(entries).map(([name, range]) => `${name} · ${range}`)}
      empty={t('empty.dependencies')}
    />
  )
}

function filterWarnings(
  warnings: PackagePreview['warnings'],
  omitCodes?: readonly string[],
): PackagePreview['warnings'] {
  const seen = new Set(omitCodes ?? [])
  const result: PackagePreview['warnings'][number][] = []
  for (const warning of warnings) {
    if (seen.has(warning.code)) continue
    seen.add(warning.code)
    result.push(warning)
  }
  return result
}

function Warnings({
  warnings,
  t,
}: {
  warnings: PackagePreview['warnings']
  t: LocaleTranslator
}): JSX.Element {
  return (
    <TextList
      items={warnings.map((warning) =>
        t('warning.label', { code: warning.code, message: warning.safeMessage }),
      )}
      empty={t('empty.warnings')}
    />
  )
}

function hasCapabilityDiff(preview: PackagePreview): boolean {
  const diff = preview.capabilityDiff
  return (
    diff.added.length > 0 ||
    diff.removed.length > 0 ||
    diff.runtimeSupportRemoved.length > 0 ||
    diff.dependenciesAdded.length > 0 ||
    diff.serviceGrantsAdded.length > 0
  )
}

/** Renders the exact preview DTO as inert text nodes before an install or update is confirmed. */
export function PreviewConfirmationFacts({
  preview,
  embedded = false,
  omitWarningCodes,
}: {
  preview: PackagePreview
  /** Embedded inside InstallReview's Technical Details: omits lead boilerplate and empty accordions. */
  embedded?: boolean
  /** Warning codes already rendered in an enclosing review banner so each code is shown once. */
  omitWarningCodes?: readonly string[] | undefined
}): JSX.Element {
  const { locale, t } = useUiText(ADMIN_CONFIRMATION_LOCALE_NAMESPACE, adminConfirmationLocaleCatalog)
  const { t: adminText } = useUiText(ADMIN_LOCALE_NAMESPACE, adminLocaleCatalog)
  const requestedSource = sourceLabel(preview.source, adminText, {
    bundled: preview.bundledOrigin !== undefined,
  })
  const provenanceSourceDiffers = !samePackageSource(preview.source, preview.provenance.source)
  const resolvedLocation = preview.provenance.resolvedLocation?.trim()
  const normalizedLocation = resolvedLocation ? normalizeSourceRef(resolvedLocation) : ''
  const distinctLocation =
    resolvedLocation &&
    normalizedLocation !== normalizeSourceRef(preview.source.ref) &&
    normalizedLocation !== normalizeSourceRef(preview.provenance.source.ref)
      ? resolvedLocation
      : undefined
  const treeIntegrity = preview.provenance.treeIntegrity
  const provenanceIntegrity = preview.provenance.integrity
  const treeMatchesPackage = treeIntegrity !== undefined && treeIntegrity === preview.integrity
  const distinctTreeIntegrity = treeIntegrity && !treeMatchesPackage ? treeIntegrity : undefined
  const distinctProvenanceIntegrity =
    provenanceIntegrity && provenanceIntegrity !== preview.integrity && provenanceIntegrity !== treeIntegrity
      ? provenanceIntegrity
      : undefined
  const primaryDigestLabel = formatDigestLabel(
    t,
    treeMatchesPackage ? 'fact.tree-digest' : 'fact.integrity',
    preview.integrity,
  )
  const facts: Fact[] = [
    [t('fact.version'), preview.version, true],
    [t('fact.source'), requestedSource, true, 'stacked'],
    ...(provenanceSourceDiffers
      ? ([
          [t('fact.provenance-source'), sourceLabel(preview.provenance.source, adminText), true, 'stacked'],
        ] as const)
      : []),
    ...(distinctLocation
      ? ([[t('fact.resolved-location'), distinctLocation, true, 'stacked']] as const)
      : []),
    [primaryDigestLabel, hashValue(preview.integrity, primaryDigestLabel)],
    ...(distinctProvenanceIntegrity
      ? ([
          [
            formatDigestLabel(t, 'fact.provenance-integrity', distinctProvenanceIntegrity),
            hashValue(
              distinctProvenanceIntegrity,
              formatDigestLabel(t, 'fact.provenance-integrity', distinctProvenanceIntegrity),
            ),
          ],
        ] as const)
      : []),
    ...(distinctTreeIntegrity
      ? ([
          [
            formatDigestLabel(t, 'fact.tree-digest', distinctTreeIntegrity),
            hashValue(distinctTreeIntegrity, formatDigestLabel(t, 'fact.tree-digest', distinctTreeIntegrity)),
          ],
        ] as const)
      : []),
    [
      t('fact.capability-hash'),
      preview.capabilityHash
        ? hashValue(preview.capabilityHash, t('fact.capability-hash'))
        : t('value.not-reported-cannot-trust'),
      !preview.capabilityHash,
    ],
    [t('fact.license'), preview.license],
    ...(preview.provenance.publisher ? ([[t('fact.publisher'), preview.provenance.publisher]] as const) : []),
    ...(preview.provenance.releasedAt
      ? ([
          [
            t('fact.release-time'),
            new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(
              new Date(preview.provenance.releasedAt),
            ),
          ],
        ] as const)
      : []),
    [t('fact.provenance-signature'), signatureStatus(preview.provenance, t)],
  ]
  const visibleWarnings = filterWarnings(preview.warnings, omitWarningCodes)
  const hasContributions = preview.contributions.length > 0
  const hasDiff = hasCapabilityDiff(preview)
  const hasDependencies = Object.keys(preview.dependencies).length > 0
  const hasAlerts = visibleWarnings.length > 0 || preview.blockers.length > 0
  return (
    <>
      {!embedded && <p className="confirm-facts-lead">{t('lead.preview')}</p>}
      <FactsList items={facts} flat={embedded} />
      {(!embedded || hasContributions) && (
        <ReviewSection title={t('section.reported-contributions')}>
          <Contributions values={preview.contributions} t={t} adminText={adminText} />
        </ReviewSection>
      )}
      {(!embedded || hasDiff) && (
        <ReviewSection title={t('section.capability-diff')}>
          <CapabilityDiff preview={preview} t={t} />
        </ReviewSection>
      )}
      {(!embedded || hasDependencies) && (
        <ReviewSection title={t('section.dependencies')}>
          <Dependencies entries={preview.dependencies} t={t} />
        </ReviewSection>
      )}
      {(!embedded || hasAlerts) && (
        <ReviewSection title={t('section.warnings-blockers')}>
          <Warnings warnings={visibleWarnings} t={t} />
          <Blockers values={preview.blockers} t={t} adminText={adminText} />
        </ReviewSection>
      )}
    </>
  )
}

/** Renders the installed DTO that will be bound by a trust decision. */
export function TrustConfirmationFacts({
  item,
  lead,
  leadKey = 'lead.trust',
  embedded = false,
}: {
  item: PackageInstalledDescriptor
  lead?: string
  leadKey?: 'lead.trust' | 'lead.trust-enable'
  /** Embedded under ProvenanceReview inside Technical Details: omits source and integrity shown above. */
  embedded?: boolean
}): JSX.Element {
  const { t } = useUiText(ADMIN_CONFIRMATION_LOCALE_NAMESPACE, adminConfirmationLocaleCatalog)
  const { t: adminText } = useUiText(ADMIN_LOCALE_NAMESPACE, adminLocaleCatalog)
  const integrityLabel = formatDigestLabel(t, 'fact.integrity', item.integrity)
  const items: Fact[] = [
    [t('fact.version'), item.version, true],
    ...(!embedded
      ? ([
          [
            t('fact.source'),
            sourceLabel(item.source, adminText, { bundled: item.bundledOrigin !== undefined }),
            true,
            'stacked',
          ],
          [integrityLabel, hashValue(item.integrity, integrityLabel)],
        ] as const)
      : []),
    [
      t('fact.capability-hash'),
      item.capabilityHash
        ? hashValue(item.capabilityHash, t('fact.capability-hash'))
        : t('value.not-reported'),
      !item.capabilityHash,
    ],
  ]
  return (
    <>
      <p className="confirm-facts-lead">{lead ?? t(leadKey)}</p>
      <FactsList items={items} flat={embedded} />
      <ReviewSection title={t('section.trust-contributions')}>
        <Contributions values={item.contributions} t={t} adminText={adminText} />
      </ReviewSection>
      <ReviewSection title={t('section.current-blockers')}>
        <Blockers values={item.blockers} t={t} adminText={adminText} />
      </ReviewSection>
    </>
  )
}

/** Renders the immutable baselines that make a trust revocation race-safe. */
export function UntrustConfirmationFacts({ item }: { item: PackageInstalledDescriptor }): JSX.Element {
  const { t } = useUiText(ADMIN_CONFIRMATION_LOCALE_NAMESPACE, adminConfirmationLocaleCatalog)
  const { t: adminText } = useUiText(ADMIN_LOCALE_NAMESPACE, adminLocaleCatalog)
  const integrityLabel = formatDigestLabel(t, 'fact.integrity', item.integrity)
  return (
    <>
      <p className="confirm-facts-lead">{t('lead.untrust')}</p>
      <FactsList
        items={[
          [t('fact.version'), item.version, true],
          [
            t('fact.source'),
            sourceLabel(item.source, adminText, { bundled: item.bundledOrigin !== undefined }),
            true,
            'stacked',
          ],
          [integrityLabel, hashValue(item.integrity, integrityLabel)],
          [
            t('fact.capability-hash'),
            item.capabilityHash
              ? hashValue(item.capabilityHash, t('fact.capability-hash'))
              : t('value.not-reported'),
            !item.capabilityHash,
          ],
        ]}
      />
      <ReviewSection title={t('section.revoked-contributions')}>
        <Contributions values={item.contributions} t={t} adminText={adminText} />
      </ReviewSection>
      <ReviewSection title={t('section.current-blockers')}>
        <Blockers values={item.blockers} t={t} adminText={adminText} />
      </ReviewSection>
    </>
  )
}

/** Shows both immutable baselines bound by an atomic update-and-activate confirmation. */
export function UpdateActivationFacts({
  installed,
  preview,
  embedded = false,
  omitWarningCodes,
}: {
  installed: PackageInstalledDescriptor
  preview: PackagePreview
  embedded?: boolean
  omitWarningCodes?: readonly string[] | undefined
}): JSX.Element {
  const { t } = useUiText(ADMIN_CONFIRMATION_LOCALE_NAMESPACE, adminConfirmationLocaleCatalog)
  return (
    <>
      <PreviewConfirmationFacts preview={preview} embedded={embedded} omitWarningCodes={omitWarningCodes} />
      <ReviewSection title={t('section.current-baseline')}>
        <FactsList
          flat
          items={[
            [t('fact.current-install-version'), installed.version, true],
            [
              t('fact.current-install-integrity'),
              hashValue(installed.integrity, t('fact.current-install-integrity')),
            ],
            [t('fact.current-runtime-version'), installed.actualVersion ?? t('fact.not-confirmed'), true],
            [
              t('fact.current-runtime-integrity'),
              installed.actualIntegrity
                ? hashValue(installed.actualIntegrity, t('fact.current-runtime-integrity'))
                : installed.actual === 'not-running'
                  ? t('fact.not-running')
                  : t('fact.not-confirmed'),
              !installed.actualIntegrity,
            ],
            [t('fact.target-trust-integrity'), t('value.same-as-target-above')],
            [
              t('fact.target-capability-hash'),
              preview.capabilityHash
                ? t('value.same-as-target-capability-above')
                : t('value.not-reported-cannot-activate'),
            ],
          ]}
        />
      </ReviewSection>
    </>
  )
}

/** Shows the verified rollback target and current baselines without exposing internal tree hashes. */
export function RollbackActivationFacts({
  installed,
}: {
  installed: PackageInstalledDescriptor
}): JSX.Element {
  const { t } = useUiText(ADMIN_CONFIRMATION_LOCALE_NAMESPACE, adminConfirmationLocaleCatalog)
  const { t: adminText } = useUiText(ADMIN_LOCALE_NAMESPACE, adminLocaleCatalog)
  const target = installed.rollbackTarget
  return (
    <>
      <p className="confirm-facts-lead">{t('lead.rollback')}</p>
      <FactsList
        items={[
          [t('fact.current-install-version'), installed.version, true],
          [
            t('fact.current-install-integrity'),
            hashValue(installed.integrity, t('fact.current-install-integrity')),
          ],
          [t('fact.current-runtime-version'), installed.actualVersion ?? t('fact.not-confirmed'), true],
          [
            t('fact.current-runtime-integrity'),
            installed.actualIntegrity
              ? hashValue(installed.actualIntegrity, t('fact.current-runtime-integrity'))
              : installed.actual === 'not-running'
                ? t('fact.not-running')
                : t('fact.not-confirmed'),
            !installed.actualIntegrity,
          ],
          [t('fact.rollback-target-version'), target?.version ?? t('fact.rollback-target-missing'), true],
          [
            t('fact.rollback-target-integrity'),
            target?.integrity
              ? hashValue(target.integrity, t('fact.rollback-target-integrity'))
              : t('fact.rollback-target-missing'),
            !target?.integrity,
          ],
          [
            t('fact.target-capability-hash'),
            target?.capabilityHash
              ? hashValue(target.capabilityHash, t('fact.target-capability-hash'))
              : t('fact.rollback-target-missing'),
            !target?.capabilityHash,
          ],
        ]}
      />
      <ReviewSection title={t('section.rollback-blockers')}>
        <Blockers values={installed.blockers} t={t} adminText={adminText} />
      </ReviewSection>
    </>
  )
}
