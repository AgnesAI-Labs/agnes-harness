import { capabilityRequests } from '@agnes/web-admin/admin/plugins/capability-review'
import {
  ADMIN_LOCALE_NAMESPACE,
  adminLocaleCatalog,
  Badge,
  Banner,
  Button,
  blockerText,
  IconTile,
  MetaText,
  PLUGIN_PRESENTATION_NAMESPACE,
  pluginIconName,
  pluginPresentationCatalog,
  SettingsCheckbox,
  SettingsGroup,
  SettingsItem,
  Tag,
  useUiText,
} from '@agnes/web-ui'
import { useEffect, useRef, useState } from 'react'
import { channelsChanged, PLUGINS_INVALIDATED } from '../channel-model.js'
import type { PluginView } from './admin-view.js'
import {
  inspectSuiteMember,
  installSuiteMember,
  type ResolvedChannelSuite,
  type SuiteMemberReview,
  suiteBaselineMatches,
} from './channel-suite-model.js'
import { MarketScreenshot } from './market-screenshot.js'

type Text = (key: string, vars?: Readonly<Record<string, string | number>>) => string
type Phase = 'select' | 'inspecting' | 'reviewed' | 'installing' | 'done'

function shortDigest(hash: string): string {
  return hash.length > 16 ? `${hash.slice(0, 12)}…` : hash
}

function isAbortError(error: unknown, signal: AbortSignal): boolean {
  return signal.aborted || (error instanceof Error && error.name === 'AbortError')
}

function reviewStatusBadge(item: SuiteMemberReview, t: Text) {
  switch (item.status) {
    case 'installed':
      return (
        <span data-testid="channel-suite-item-installed">
          <Badge tone="ok">{t('market.channelSuite.status.installed')}</Badge>
        </span>
      )
    case 'blocked':
      return (
        <Tag tone="bad" data-testid="channel-suite-item-blocked">
          {t(
            item.policyBlocked
              ? 'market.channelSuite.status.policyBlocked'
              : 'market.channelSuite.status.blocked',
          )}
        </Tag>
      )
    case 'failed':
      return (
        <Tag tone="bad" data-testid="channel-suite-item-failed">
          {t('market.channelSuite.status.failed')}
        </Tag>
      )
    case 'ready':
      return <Tag tone="info">{t('market.channelSuite.status.ready')}</Tag>
    case 'installing':
      return <Tag tone="info">{t('market.channelSuite.status.installing')}</Tag>
    default:
      return <Tag tone="info">{t('market.channelSuite.status.inspecting')}</Tag>
  }
}

function ChannelSuiteReviewItem({
  item,
  view,
  t,
  adminText,
}: {
  item: SuiteMemberReview
  view: PluginView
  t: Text
  adminText: Text
}) {
  const capabilities = item.preview ? capabilityRequests(item.preview.declaredCapabilities, view.t) : []
  const blockerSummary = item.blockers
    .map((blocker) => blockerText(blocker, adminText))
    .join(view.t('review.separator') === 'review.separator' ? ', ' : view.t('review.separator'))
  const description =
    item.status === 'blocked'
      ? blockerSummary || item.error || t('market.channelSuite.status.policyBlocked')
      : item.status === 'failed'
        ? item.error || t('market.channelSuite.error.inspectFailed')
        : item.preview
          ? [
              capabilities.length ? capabilities.join(' · ') : view.t('review.noAdditionalScopes'),
              item.preview.capabilityHash
                ? `${t('market.channelSuite.capabilityHash')}: ${shortDigest(item.preview.capabilityHash)}`
                : undefined,
            ]
              .filter(Boolean)
              .join(' · ')
          : t('market.channelSuite.status.inspecting')

  return (
    <div
      className="plugins-market-suite-review-row"
      data-testid="channel-suite-review-item"
      data-package-id={item.member.id}
      data-status={item.status}
    >
      <SettingsItem
        icon="plug"
        label={`${item.member.name} (${item.member.version})`}
        description={description}
      >
        {reviewStatusBadge(item, t)}
      </SettingsItem>
    </div>
  )
}

function ChannelSuiteReviewPanel({
  phase,
  reviews,
  view,
  t,
  canInstall,
  onCancel,
  onConfirm,
}: {
  phase: Exclude<Phase, 'select'>
  reviews: readonly SuiteMemberReview[]
  view: PluginView
  t: Text
  canInstall: boolean
  onCancel(): void
  onConfirm(): void
}) {
  const { t: adminText } = useUiText(ADMIN_LOCALE_NAMESPACE, adminLocaleCatalog)
  const readyCount = reviews.filter((item) => item.status === 'ready').length
  const blockedCount = reviews.filter((item) => item.status === 'blocked').length
  const failedCount = reviews.filter((item) => item.status === 'failed').length
  const installedCount = reviews.filter((item) => item.status === 'installed').length
  const busy = phase === 'inspecting' || phase === 'installing'
  return (
    <div className="plugins-market-suite-review" data-testid="channel-suite-review-panel">
      <div className="plugins-market-suite-review-head">
        <strong>{t('market.channelSuite.reviewTitle')}</strong>
        {phase === 'inspecting' && <MetaText>{t('market.channelSuite.reviewing')}</MetaText>}
      </div>
      {phase === 'reviewed' && blockedCount > 0 && readyCount > 0 && (
        <Banner tone="warning" data-testid="channel-suite-partial-block">
          {t('market.channelSuite.partialBlock', { blocked: blockedCount, ready: readyCount })}
        </Banner>
      )}
      {phase === 'reviewed' && readyCount === 0 && (
        <Banner tone="error" data-testid="channel-suite-all-blocked">
          {t('market.channelSuite.allBlocked')}
        </Banner>
      )}
      {phase === 'done' && (
        <Banner
          tone={failedCount > 0 || blockedCount > 0 ? 'warning' : 'info'}
          data-testid="channel-suite-done-banner"
        >
          {t('market.channelSuite.summaryDone', {
            installed: installedCount,
            blocked: blockedCount,
            failed: failedCount,
          })}
        </Banner>
      )}
      <SettingsGroup data-testid="channel-suite-review-list">
        {reviews.map((item) => (
          <ChannelSuiteReviewItem key={item.member.id} item={item} view={view} t={t} adminText={adminText} />
        ))}
      </SettingsGroup>
      <div className="plugins-market-suite-actions">
        {phase === 'done' ? (
          <Button appearance="primary" size="small" data-testid="channel-suite-done" onClick={onCancel}>
            {t('market.channelSuite.done')}
          </Button>
        ) : (
          <>
            <Button
              size="small"
              data-testid="channel-suite-review-cancel"
              disabled={phase === 'installing'}
              onClick={onCancel}
            >
              {t('market.channelSuite.cancel')}
            </Button>
            <Button
              appearance="primary"
              size="small"
              data-testid="channel-suite-confirm-install"
              loading={phase === 'installing'}
              disabled={busy || readyCount === 0 || !canInstall}
              {...(canInstall ? {} : { disabledReason: t('add.forbidden') })}
              onClick={onConfirm}
            >
              {phase === 'installing'
                ? t('market.channelSuite.installing')
                : t('market.channelSuite.confirmInstall', { count: readyCount })}
            </Button>
          </>
        )}
      </div>
    </div>
  )
}

/**
 * Logical "Messaging Channels" collection card over independent channel connector packages.
 * Each selected package is inspected and installed independently so enterprise policy blockers
 * on one connector never block installation of sibling connectors.
 */
export function ChannelSuiteCard({
  suite,
  view,
  t,
}: {
  suite: ResolvedChannelSuite
  view: PluginView
  t: Text
}) {
  const { t: purposeText } = useUiText(PLUGIN_PRESENTATION_NAMESPACE, pluginPresentationCatalog)
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set())
  const [phase, setPhase] = useState<Phase>('select')
  const [reviews, setReviews] = useState<SuiteMemberReview[]>([])
  const abortRef = useRef<AbortController | null>(null)
  const inFlightRef = useRef<AbortController | null>(null)

  useEffect(
    () => () => {
      abortRef.current?.abort()
      abortRef.current = null
      inFlightRef.current = null
    },
    [],
  )

  const selectable = suite.members.filter((member) => !member.installed)
  const selectedMembers = selectable.filter((member) => selected.has(member.id))
  const canInstall = view.canEffect('packages.install') && !!view.api
  const title = suite.curated && suite.name ? suite.name : t('market.channelSuite.title')
  const description =
    suite.curated && suite.description ? suite.description : t('market.channelSuite.description')

  const toggleMember = (id: string, checked: boolean) => {
    if (phase !== 'select') return
    setSelected((prev) => {
      const next = new Set(prev)
      if (checked) next.add(id)
      else next.delete(id)
      return next
    })
  }

  const startReview = async () => {
    const api = view.api
    if (!api || !canInstall || phase !== 'select' || !selectedMembers.length || inFlightRef.current) return
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    inFlightRef.current = controller
    const initial: SuiteMemberReview[] = selectedMembers.map((member) => ({
      member,
      status: 'inspecting',
      blockers: [],
      policyBlocked: false,
    }))
    setReviews(initial)
    setPhase('inspecting')

    try {
      const results = [...initial]
      for (let index = 0; index < selectedMembers.length; index++) {
        const member = selectedMembers[index]
        if (!member || controller.signal.aborted) return
        const installedBaseline = view.state.installed.find((row) => row.id === member.id)
        const reviewed = await inspectSuiteMember(api, member, controller.signal, t)
        if (controller.signal.aborted) return
        const activation =
          installedBaseline?.desired === 'enabled' && reviewed.preview
            ? view.reviewedUpdateActivation(installedBaseline, reviewed.preview)
            : undefined
        results[index] = { ...reviewed, installedBaseline, activation }
        setReviews([...results])
      }
      if (!controller.signal.aborted) setPhase('reviewed')
    } catch (error) {
      if (isAbortError(error, controller.signal)) return
      throw error
    } finally {
      if (inFlightRef.current === controller) inFlightRef.current = null
      if (abortRef.current === controller) abortRef.current = null
    }
  }

  const confirmInstall = async () => {
    const api = view.api
    if (!api || !canInstall || phase !== 'reviewed' || inFlightRef.current) return
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    inFlightRef.current = controller
    setPhase('installing')
    let installedAny = false

    try {
      const next = [...reviews]
      const permissions = {
        canTrust: view.can('packages.trust'),
        canActivate: view.canEffect('packages.activate'),
      }
      for (let index = 0; index < next.length; index++) {
        const item = next[index]
        if (item?.status !== 'ready' || !item.preview || item.preview.blockers.length > 0) continue
        if (controller.signal.aborted) return
        const latest = view.state.installed.find((row) => row.id === item.member.id)
        if (!suiteBaselineMatches(item.installedBaseline, latest)) {
          next[index] = { ...item, status: 'failed', error: t('market.channelSuite.error.stale') }
          setReviews([...next])
          continue
        }
        next[index] = { ...item, status: 'installing' }
        setReviews([...next])
        const outcome = await installSuiteMember(
          api,
          { ...item, preview: item.preview },
          permissions,
          controller.signal,
          t,
          () => {
            installedAny = true
          },
        )
        if (controller.signal.aborted) return
        if (outcome.ok) {
          installedAny = true
          next[index] = { ...item, status: 'installed', error: undefined }
        } else {
          if (outcome.installed) installedAny = true
          next[index] = { ...item, status: 'failed', error: outcome.error }
        }
        setReviews([...next])
      }
      if (controller.signal.aborted) return
      setPhase('done')
      setSelected(new Set())
    } catch (error) {
      if (isAbortError(error, controller.signal)) return
      throw error
    } finally {
      if (inFlightRef.current === controller) inFlightRef.current = null
      if (abortRef.current === controller) abortRef.current = null
      if (installedAny) {
        window.dispatchEvent(new CustomEvent('agnes:packages-changed'))
        window.dispatchEvent(new Event(PLUGINS_INVALIDATED))
        channelsChanged()
        try {
          void Promise.resolve(view.refresh?.()).catch(() => undefined)
        } catch {
          // Ignore synchronous refresh failure during teardown.
        }
      }
    }
  }

  const resetReview = () => {
    abortRef.current?.abort()
    abortRef.current = null
    inFlightRef.current = null
    setReviews([])
    setPhase('select')
  }

  return (
    <section
      className="plugins-market-suite-card"
      data-testid="channel-suite-card"
      data-collection-id={suite.id}
    >
      <header className="plugins-market-suite-head">
        <MarketScreenshot id="channels" name={title} t={t} />
        <div className="plugins-market-suite-copy">
          <div className="plugins-market-suite-title-row">
            <h2>{title}</h2>
            {suite.curated && <Tag tone="info">{t('market.channelSuite.curated')}</Tag>}
            <MetaText>{t('market.channelSuite.count', { count: suite.members.length })}</MetaText>
          </div>
          <p>{description}</p>
        </div>
      </header>
      <div className="plugins-market-suite-members" data-testid="channel-suite-members">
        {suite.members.map((member) => (
          <div
            key={member.id}
            className="plugins-market-suite-member"
            data-testid="channel-suite-member"
            data-package-id={member.id}
          >
            <div className="plugins-market-suite-member-main">
              <SettingsCheckbox
                data-testid={`channel-suite-check-${member.id}`}
                checked={member.installed || selected.has(member.id)}
                disabled={member.installed || phase !== 'select'}
                label={member.name}
                onChange={(event) => toggleMember(member.id, event.currentTarget.checked)}
              />
              <MetaText>
                {[purposeText(`origin.${member.origin}`), member.version].filter(Boolean).join(' · ')}
              </MetaText>
              {member.summary && (
                <span className="plugins-market-suite-member-summary">{member.summary}</span>
              )}
            </div>
            <div className="plugins-market-suite-member-meta">
              <IconTile name={pluginIconName(member.id)} />
              {member.installed && (
                <span data-testid="channel-suite-installed-badge">
                  <Badge tone="ok">{t('market.installed')}</Badge>
                </span>
              )}
            </div>
          </div>
        ))}
      </div>
      {phase === 'select' ? (
        <footer className="plugins-market-suite-footer">
          <div className="plugins-market-suite-selection">
            <MetaText>{t('market.channelSuite.selectedCount', { count: selectedMembers.length })}</MetaText>
            {selectable.length > 0 && selectedMembers.length < selectable.length && (
              <Button
                appearance="link"
                size="small"
                data-testid="channel-suite-select-all"
                onClick={() => setSelected(new Set(selectable.map((member) => member.id)))}
              >
                {t('market.channelSuite.selectAll')}
              </Button>
            )}
            {selectedMembers.length > 0 && (
              <Button
                appearance="link"
                size="small"
                data-testid="channel-suite-clear"
                onClick={() => setSelected(new Set())}
              >
                {t('market.channelSuite.clearSelection')}
              </Button>
            )}
          </div>
          <Button
            appearance="primary"
            size="small"
            data-testid="channel-suite-review"
            disabled={!canInstall || selectedMembers.length === 0}
            {...(view.canEffect('packages.install') ? {} : { disabledReason: t('add.forbidden') })}
            onClick={() => void startReview()}
          >
            {t('market.channelSuite.reviewSelected', { count: selectedMembers.length })}
          </Button>
        </footer>
      ) : (
        <ChannelSuiteReviewPanel
          phase={phase}
          reviews={reviews}
          view={view}
          t={t}
          canInstall={canInstall}
          onCancel={resetReview}
          onConfirm={() => void confirmInstall()}
        />
      )}
    </section>
  )
}
