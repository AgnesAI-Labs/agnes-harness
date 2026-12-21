import { type PackagePreview, type PackageSource, resolvePluginMetadata } from '@agnes/protocol'
import {
  ADMIN_LOCALE_NAMESPACE,
  adminLocaleCatalog,
  Banner,
  Button,
  blockerText,
  type IconName,
  IconTile,
  SettingsGroup,
  SettingsItem,
  SettingsTechnicalDetails,
  sourceLabel,
  UpdateDiff,
  useUiText,
} from '@agnes/web-ui'
import type { ReactNode } from 'react'
import { AdditiveUiDisclosure } from './additive-ui-review.js'
import { PreviewTechnicalFacts } from './admin/confirms.js'
import {
  capabilityRequests,
  isLocalSource,
  resolveTrustOrigin,
  samePackageSource,
} from './capability-review.js'
import { PLUGIN_ADMIN_LOCALE_NAMESPACE, pluginAdminLocaleCatalog } from './locales/admin.js'
import { McpRequirements } from './mcp-requirements.js'
import type { InstallReviewState } from './types.js'

/**
 * The one page that asks before a package is installed: the plugins marketplace, Add plugin and a
 * business agent's one-click start all show it. Only what the reader judges is up front (what it
 * gets, whether its source is verified); hashes, paths and the full record sit under Technical details,
 * collapsed, where long values wrap instead of running off the page.
 */
export function InstallReview({
  testId = 'install-review',
  getsTestId = 'install-review-gets',
  icon = 'puzzle',
  name,
  meta,
  lead,
  before,
  gets,
  getsNote,
  verified,
  bundled = false,
  source,
  recordedSource,
  notices,
  warnings = [],
  technical,
  error,
  retryLabel,
  onRetry,
  actions,
}: {
  testId?: string
  getsTestId?: string
  icon?: IconName
  name: ReactNode
  /** Kind, version and source tier, shown under the name. */
  meta: readonly (string | undefined)[]
  lead?: ReactNode
  /** Sections the reader judges first, such as what an update changes. */
  before?: ReactNode
  /** Rows of 「What it will get」; the sandbox and network row is always added after them. */
  gets: ReactNode
  getsNote?: ReactNode
  /** Whether the publisher evidence was verified; undefined when nothing was reported. */
  verified: boolean | undefined
  /** The Host proved this is the copy shipped with this AGH. It is shown apart from publisher
   * evidence, which stays unverified, and replaces the unverified-source warning. */
  bundled?: boolean
  /** A short name for where it comes from, never an absolute path. */
  source: string
  /** Optional provenance source shown separately when it differs from the requested source. */
  recordedSource?: string | undefined
  notices?: ReactNode
  warnings?: readonly string[]
  technical: ReactNode
  /** Why the last attempt stopped, with its retry beside it. */
  error?: ReactNode
  retryLabel?: string
  onRetry?: () => void
  actions: ReactNode
}) {
  const { t } = useUiText(PLUGIN_ADMIN_LOCALE_NAMESPACE, pluginAdminLocaleCatalog)
  const unverified = verified !== true && !bundled
  return (
    <div className="install-review" data-testid={testId}>
      <div className="install-review-hero">
        <IconTile name={icon} />
        <div>
          <strong className="install-review-name">{name}</strong>
          <p className="install-review-meta" data-testid="install-review-meta">
            {meta.filter(Boolean).join(' · ')}
          </p>
        </div>
      </div>
      {lead && <p className="install-review-lead">{lead}</p>}
      {before}
      <section aria-labelledby={`${testId}-gets`}>
        <h3 id={`${testId}-gets`}>{t('capability.title')}</h3>
        <SettingsGroup data-testid={getsTestId}>
          {gets}
          <SettingsItem
            icon="shield-check"
            label={t('review.policy')}
            description={t('review.policy.current')}
          />
        </SettingsGroup>
        {getsNote && <p className="install-review-note">{getsNote}</p>}
      </section>
      <section aria-labelledby={`${testId}-source`}>
        <h3 id={`${testId}-source`}>{t('review.source')}</h3>
        {(unverified || warnings.length > 0) && (
          <Banner tone="warning" data-testid="install-review-unverified">
            {[...new Set([...(unverified ? [t('provenance.unverified')] : []), ...warnings])].map(
              (warning) => (
                <p key={warning}>{warning}</p>
              ),
            )}
          </Banner>
        )}
        <SettingsGroup data-testid="install-review-source">
          <SettingsItem
            icon={verified ? 'shield-check' : bundled ? 'circle-check' : 'folder-open'}
            label={recordedSource ? t('review.requestedSource') : t('review.source')}
            info={bundled ? t('provenance.bundled') : undefined}
            description={bundled ? `${t('review.bundled')} · ${source}` : source}
          />
          {recordedSource && (
            <SettingsItem
              icon="file-text"
              label={t('provenance.recordedSource')}
              description={recordedSource}
            />
          )}
          {bundled && verified !== true && (
            <SettingsItem
              icon="info"
              label={t('review.signature')}
              description={t('review.signatureBundled')}
            />
          )}
        </SettingsGroup>
      </section>
      {notices}
      <SettingsTechnicalDetails data-testid="install-review-technical" className="install-review-technical">
        {technical}
      </SettingsTechnicalDetails>
      {error && (
        <p className="install-review-error" role="alert" data-testid="install-review-error">
          <span>{error}</span>
          {onRetry && (
            <Button appearance="link" data-testid="install-review-retry" onClick={onRetry}>
              {retryLabel ?? t('review.retry')}
            </Button>
          )}
        </p>
      )}
      <div className="home-push-actions install-review-bar">{actions}</div>
    </div>
  )
}

const LOCAL_SOURCES = new Set(['file', 'local', 'workspace', 'path'])

function isAbsoluteLocalRef(source: PackageSource): boolean {
  if (!LOCAL_SOURCES.has(source.type)) return false
  const stripped = source.ref.replace(/^[a-z]+:/i, '')
  return stripped.startsWith('/') || /^[A-Za-z]:[\\/]/.test(stripped)
}

/** The last part of a folder or archive path, so the review never shows an absolute local path. */
export function shortSource(source: PackageSource): string {
  if (!LOCAL_SOURCES.has(source.type)) return source.ref
  const path = source.ref.replace(/^[a-z]+:/i, '').replace(/[\\/]+$/, '')
  return path.split(/[\\/]/).at(-1) || source.ref
}

type Text = (key: string, vars?: Readonly<Record<string, string | number>>) => string

/** A warning in the reader's language; a code this page does not know keeps the Host's text. */
function warningText(warning: PackagePreview['warnings'][number], t: Text): string {
  const key = `review.warning.${warning.code}`
  const text = t(key)
  return text === key ? warning.safeMessage : text
}

/**
 * The review of a finished plugin check, for an install or an update. Every fact and choice the
 * confirmation used to show is here; only their grouping changed.
 */
export function PluginInstallReview({
  review,
  name,
  kind,
  tier,
  t,
  onCancel,
  onConfirm,
  onReviewDependents,
}: {
  review: InstallReviewState
  name: string
  /** The package's kind in words, such as Execution method (Agent Loop). */
  kind: string | undefined
  /** Where it ranks as a source, such as Official example. */
  tier: string | undefined
  t: Text
  onCancel(): void
  onConfirm(enableAfter: boolean): void
  onReviewDependents?(): void
}) {
  const { t: adminText, locale } = useUiText(ADMIN_LOCALE_NAMESPACE, adminLocaleCatalog)
  const { preview, mode, current, combined, enables, enableAfter, busy, error, additiveUi } = review
  const description = resolvePluginMetadata(preview.metadata, locale)?.description?.trim()
  const describe = mode === 'install' ? mode : combined ? 'update-combined' : 'update-compatible'
  const action = combined
    ? 'update-activate'
    : enables
      ? 'install-enable'
      : mode === 'install'
        ? 'install'
        : 'update'
  const requests = capabilityRequests(preview.declaredCapabilities, t)
  const blocked = preview.blockers.length > 0
  const bundled = preview.bundledOrigin !== undefined
  const origin = resolveTrustOrigin({
    bundled,
    provenance: preview.provenance,
    source: preview.source,
  })
  const bannerWarnings: PackagePreview['warnings'][number][] = []
  const seenWarningCodes = new Set<string>()
  for (const warning of preview.warnings) {
    if (warning.code === 'unverified-provenance' && preview.provenance.signatureVerified !== true) continue
    if (seenWarningCodes.has(warning.code)) continue
    seenWarningCodes.add(warning.code)
    bannerWarnings.push(warning)
  }
  const omitWarningCodes = [
    ...(preview.provenance.signatureVerified !== true ? ['unverified-provenance'] : []),
    ...bannerWarnings.map((warning) => warning.code),
  ]
  const sourcesDiffer = !samePackageSource(preview.source, preview.provenance.source)
  const recordedSource = sourcesDiffer
    ? sourceLabel(
        {
          type: preview.provenance.source.type,
          ref: isAbsoluteLocalRef(preview.provenance.source)
            ? shortSource(preview.provenance.source)
            : preview.provenance.source.ref,
        },
        adminText,
      )
    : undefined
  const requestedTier =
    bundled || (sourcesDiffer && origin === 'authored' && !isLocalSource(preview.source)) ? undefined : tier
  return (
    <InstallReview
      name={name}
      meta={[kind, preview.version, tier]}
      lead={mode === 'install' ? undefined : t(`preview.description.${describe}`)}
      before={
        <>
          {description && (
            <section
              className="install-review-data-use"
              data-testid="install-review-data-use"
              aria-label={t('review.dataUse')}
            >
              <h3>{t('review.dataUse')}</h3>
              <p className="install-review-data-use-card">{description}</p>
            </section>
          )}
          {current && <UpdateDiff preview={preview} fromVersion={current.version} current={current} />}
        </>
      }
      gets={
        <>
          <SettingsItem
            icon="key-round"
            label={t('review.capabilities')}
            description={
              requests.length ? requests.join(t('review.separator')) : t('review.noAdditionalScopes')
            }
          />
          {!!preview.presentation?.requiredMcp?.length && (
            <SettingsItem
              icon="plug"
              label={t('mcp.required')}
              description={
                <McpRequirements
                  presentation={preview.presentation}
                  requirements={preview.mcpRequirements}
                  t={t}
                />
              }
            />
          )}
          {preview.bundledOrigin?.ownerApplication && (
            <SettingsItem
              icon="lock-keyhole"
              label={t('review.ownerApplication')}
              description={t('capability.ownerApplication')}
            />
          )}
        </>
      }
      getsNote={t(`capability.${origin}`)}
      verified={preview.provenance.signatureVerified}
      bundled={bundled}
      source={[requestedTier, shortSource(preview.source)].filter(Boolean).join(' · ')}
      recordedSource={recordedSource}
      warnings={bannerWarnings.map((warning) => warningText(warning, t))}
      notices={
        <>
          {blocked && (
            <Banner tone="error" data-testid="install-review-blocked">
              {preview.blockers.map((blocker) => blockerText(blocker, adminText)).join(t('review.separator'))}
              {onReviewDependents && preview.blockers.some((blocker) => blocker.code === 'dependency') && (
                <Button data-testid="review-dependent-updates" disabled={busy} onClick={onReviewDependents}>
                  {t('update.dependents.review')}
                </Button>
              )}
            </Banner>
          )}
          {additiveUi && (
            <AdditiveUiDisclosure
              review={additiveUi.review}
              profile={additiveUi.profile}
              optIn={{ ...additiveUi, disabled: busy }}
            />
          )}
        </>
      }
      technical={
        <PreviewTechnicalFacts
          preview={preview}
          current={current}
          combined={combined}
          omitWarningCodes={omitWarningCodes}
          t={t}
        />
      }
      error={error ? (error.message ? error.message : t('error.operation-failed')) : undefined}
      {...(error ? { onRetry: () => onConfirm(enableAfter) } : {})}
      actions={
        <>
          <Button data-testid="install-review-cancel" disabled={busy} onClick={onCancel}>
            {t('review.cancel')}
          </Button>
          {enables && (
            <Button data-testid="install-review-secondary" disabled={busy} onClick={() => onConfirm(false)}>
              {t('preview.action.install-only')}
            </Button>
          )}
          <Button
            appearance="primary"
            data-testid="install-review-confirm"
            loading={busy}
            disabled={busy || blocked}
            onClick={() => onConfirm(enables)}
          >
            {additiveUi?.checked
              ? t(mode === 'install' ? 'additive.install' : 'additive.update')
              : t(`preview.action.${action}`)}
          </Button>
        </>
      }
    />
  )
}

export { ExampleManagementNotice } from './admin/example-parent.js'
