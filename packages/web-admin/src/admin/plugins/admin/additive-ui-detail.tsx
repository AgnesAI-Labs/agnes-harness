import type { AdditiveUiApproval, PackageInstalledDescriptor } from '@agnes/protocol'
import { Button, SettingsState } from '@agnes/web-ui'
import { useLayoutEffect, useState } from 'react'
import { visibleRefresh } from '../../../visible-refresh.js'
import { AdditiveUiDisclosure } from '../additive-ui-review.js'
import { AdminApiError, type PluginAdminApi } from '../api.js'
import type { PluginAdminViewContext } from './page.js'

type ApprovalRead =
  | { kind: 'checking' | 'unavailable' | 'unapproved' }
  | { kind: 'approved'; approval: AdditiveUiApproval }

export function AdditiveUiDetail({
  api,
  item,
  profile,
  view,
}: {
  api: PluginAdminApi
  item: PackageInstalledDescriptor
  profile: string
  view: PluginAdminViewContext
}) {
  const { t } = view
  const [read, setRead] = useState<ApprovalRead>({ kind: 'checking' })
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<{ kind: 'error' | 'state'; key: string }>()
  const packageId = item.id

  useLayoutEffect(() => {
    const lifetime = new AbortController()
    const reads = visibleRefresh(async () => {
      setRead({ kind: 'checking' })
      try {
        const { approvals } = await api.listAdditiveUiApprovals()
        if (lifetime.signal.aborted) return
        const approval = approvals.find((candidate) => candidate.packageId === packageId)
        setRead(approval ? { kind: 'approved', approval } : { kind: 'unapproved' })
      } catch {
        if (!lifetime.signal.aborted) setRead({ kind: 'unavailable' })
        return false
      }
    }, ['agnes:packages-changed', 'agnes:plugins-invalidated'])
    void reads.request()
    return () => {
      lifetime.abort()
      reads.dispose()
    }
  }, [api, packageId])

  const current = () =>
    view.api === api &&
    view.state.context?.profile === profile &&
    view.state.selectedId === packageId &&
    view.state.installed.some(
      (row) => row.id === packageId && row.integrity === item.integrity && row.additiveUiEligible === true,
    )
  const changed = () =>
    new AdminApiError({ code: 'ADDITIVE_UI_REVIEW_CHANGED', message: t('additive.reviewChanged') })
  const canManage = view.canEffect('packages.activate') && !view.packageBusy(packageId)

  const reviewInstalled = async () => {
    if (!canManage || busy) return
    setBusy(true)
    setNotice(undefined)
    try {
      const { review } = await api.previewAdditiveUi(packageId)
      if (!current()) return
      if (
        review?.packageId !== packageId ||
        review.version !== item.version ||
        review.integrity !== item.integrity
      )
        throw changed()
      view.configureConfirm({
        title: t('additive.review'),
        description: t('additive.reviewIntro'),
        facts: <AdditiveUiDisclosure review={review} profile={profile} />,
        label: t('additive.approve'),
        run: async () => {
          if (!current() || !view.canEffect('packages.activate')) throw changed()
          const approval = await api.approveAdditiveUi(review.id)
          if (approval.packageId !== packageId || approval.rowId !== review.rowId) throw changed()
          if (current()) window.dispatchEvent(new CustomEvent('agnes:packages-changed'))
        },
      })
    } catch (error) {
      if (current())
        setNotice({
          kind: 'error',
          key:
            error instanceof AdminApiError && error.details.code === 'ADDITIVE_UI_REVIEW_CHANGED'
              ? 'additive.reviewChanged'
              : 'additive.readFailed',
        })
    } finally {
      setBusy(false)
    }
  }

  const revoke = (approval: AdditiveUiApproval) => {
    view.configureConfirm({
      title: t('additive.revoke'),
      description: t('additive.revokeIntro'),
      label: t('additive.revoke'),
      facts: (
        <code translate="no">
          {packageId} · {approval.moduleClientId} · {profile}
        </code>
      ),
      danger: true,
      run: async () => {
        if (!current() || !view.canEffect('packages.activate')) throw changed()
        const result = await api.revokeAdditiveUiApproval(approval.approvalId)
        if (!current()) return
        window.dispatchEvent(new CustomEvent('agnes:packages-changed'))
        if (!result.revoked) throw changed()
        setNotice({ kind: 'state', key: 'additive.revoked' })
      },
    })
  }

  const approval = read.kind === 'approved' ? read.approval : undefined
  const runtime = approval ? view.state.runtime.get(approval.rowId) : undefined
  const failed = runtime?.revision === item.integrity && runtime.phase === 'failed'
  const suspended =
    runtime?.revision === item.integrity && (runtime.phase === 'idle' || runtime.phase === 'stopping')
  const displayed =
    !!approval &&
    runtime?.phase === 'active' &&
    runtime.revision === item.integrity &&
    view.hasDisplayedAdditiveUi?.(approval) === true
  const prefix = `${packageId}#`
  const pages =
    approval && displayed && view.openAdditiveUiPage
      ? view.displayedAdditiveUiPages
        ? [...view.displayedAdditiveUiPages(approval)]
        : (item.application?.presentation?.navigation?.entries ?? [])
            .filter((ref) => ref.startsWith(prefix))
            .map((ref) => ref.slice(prefix.length))
      : []
  let status: string
  switch (read.kind) {
    case 'checking':
      status = 'review.checking'
      break
    case 'unavailable':
      status = 'additive.readFailed'
      break
    case 'unapproved':
      status = 'additive.unapproved'
      break
    case 'approved':
      status = displayed
        ? 'additive.displayed'
        : failed
          ? 'additive.failed'
          : suspended
            ? 'additive.suspended'
            : 'additive.pending'
      break
  }

  return (
    <section
      data-testid="additive-ui-detail"
      className="agnes-settings-stack"
      aria-label={t('additive.title')}
    >
      <h3>{t('additive.title')}</h3>
      <SettingsState tone={failed || read.kind === 'unavailable' ? 'error' : 'empty'}>
        {t(status)}
        {failed && runtime?.error && ` · ${runtime.error.message}`}
      </SettingsState>
      {notice && (
        <SettingsState tone={notice.kind === 'error' ? 'error' : 'success'}>{t(notice.key)}</SettingsState>
      )}
      {(read.kind === 'unapproved' || approval) && (
        <div className="plugin-detail-actions">
          {failed && (
            <Button size="small" onClick={() => window.location.reload()}>
              {t('additive.reload')}
            </Button>
          )}
          {pages.map((pageId) => (
            <Button
              key={pageId}
              size="small"
              onClick={() => {
                if (view.openAdditiveUiPage?.(packageId, pageId)) view.closeDetail()
                else setNotice({ kind: 'error', key: 'additive.openFailed' })
              }}
            >
              {t('additive.open', { page: pageId })}
            </Button>
          ))}
          {approval ? (
            <Button
              data-testid="additive-ui-revoke"
              size="small"
              disabled={!canManage}
              onClick={() => revoke(approval)}
            >
              {t('additive.revoke')}
            </Button>
          ) : (
            <Button
              size="small"
              loading={busy}
              disabled={!canManage || busy}
              onClick={() => void reviewInstalled()}
            >
              {t('additive.review')}
            </Button>
          )}
        </div>
      )}
    </section>
  )
}
