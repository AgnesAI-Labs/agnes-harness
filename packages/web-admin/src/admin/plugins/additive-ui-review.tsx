import type { AdditiveUiReview } from '@agnes/protocol'
import {
  ADMIN_LOCALE_NAMESPACE,
  adminLocaleCatalog,
  SettingsCheckbox,
  sourceLabel,
  useUiText,
} from '@agnes/web-ui'
import { PLUGIN_ADMIN_LOCALE_NAMESPACE, pluginAdminLocaleCatalog } from './locales/admin.js'

export function AdditiveUiDisclosure({
  review,
  profile,
  optIn,
}: {
  review: AdditiveUiReview
  profile: string
  optIn?: { checked: boolean; disabled: boolean; onChange(checked: boolean): void }
}) {
  const { t } = useUiText(PLUGIN_ADMIN_LOCALE_NAMESPACE, pluginAdminLocaleCatalog)
  const { t: adminText } = useUiText(ADMIN_LOCALE_NAMESPACE, adminLocaleCatalog)
  const facts = [
    [t('additive.package'), `${review.packageId} · ${review.version}`],
    [t('review.source'), sourceLabel(review.source, adminText)],
    [t('additive.profile'), profile],
    [t('additive.client'), `${review.moduleClientId} · ${review.rowId}`],
    [t('additive.pages'), review.pages.join(t('review.separator'))],
    [t('additive.scope'), t(review.hasStyles ? 'additive.codeStyles' : 'additive.codeOnly')],
  ]
  return (
    <section className="agnes-settings-stack" aria-label={t('additive.title')}>
      {optIn && (
        <SettingsCheckbox
          label={t('additive.optIn')}
          data-testid="additive-ui-opt-in"
          checked={optIn.checked}
          disabled={optIn.disabled}
          onChange={(event) => optIn.onChange(event.currentTarget.checked)}
        />
      )}
      <dl className="plugin-facts">
        {facts.map(([name, value]) => (
          <div key={name}>
            <dt>{name}</dt>
            <dd>{value}</dd>
          </div>
        ))}
        {review.handoffs?.map(({ id, workspace, agent, prepare, start }) => (
          <div key={id}>
            <dt>{t('additive.handoff')}</dt>
            <dd>{[id, workspace, agent, prepare, start].join(' · ')}</dd>
          </div>
        ))}
      </dl>
      <p>{t('additive.warning')}</p>
      <p>{t('additive.recovery')}</p>
    </section>
  )
}
