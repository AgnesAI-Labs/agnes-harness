import type { PackageCatalogDescriptor } from '@agnes/protocol'
import { Button, FactList, Icon, PushPage, Tag } from '@agnes/web-ui'
import type { ReactNode } from 'react'
import { MarketPin, type PinControl } from './market-pins.js'
import { MarketArtwork, marketVersion } from './market-presentation.js'
import { MarketScreenshot } from './market-screenshot.js'

type Text = (key: string, vars?: Readonly<Record<string, string | number>>) => string
export function MarketOverview({
  segment,
  item,
  pin,
  name,
  summary,
  origin,
  version,
  installed,
  capabilities,
  compatibility,
  check,
  blocker,
  onManage,
  onClose,
  t,
}: {
  segment: string
  item: PackageCatalogDescriptor
  pin: PinControl
  name: string
  summary: string
  origin: string
  version: ReactNode
  installed: string | undefined
  capabilities: readonly string[] | undefined
  compatibility: string
  check: ReactNode
  blocker: string | undefined
  onManage(): void
  onClose(): void
  t: Text
}) {
  const unsupported = item.compatibility === 'unsupported'
  const current = installed === item.version
  const warning = unsupported ? t('market.incompatibleHint') : check ? blocker : undefined
  const manage = (
    <Button data-testid="market-manage" appearance={check ? 'link' : 'primary'} onClick={onManage}>
      {t('market.manage')}
    </Button>
  )
  return (
    <PushPage id={segment} title={name}>
      <div className="market-details market-overview">
        <div className="agnes-settings-stack" data-testid="market-details">
          <div className="market-detail-header">
            <MarketArtwork name={name} id={item.id} provides={item.provides} />
            <h3>{name}</h3>
            <MarketPin pin={pin} name={name} t={t} />
          </div>
          <p className="community-market-description">{summary}</p>
          <MarketScreenshot key={pin.id} id={pin.id} name={name} t={t} detail />
          <FactList
            rows={[
              { key: 'id', label: t('market.pluginId'), value: item.id, mono: true },
              { key: 'source', label: t('market.source'), value: origin },
              { key: 'version', label: t('community.version'), value: version },
              ...(installed
                ? [
                    {
                      key: 'installed',
                      label: t('community.installedVersion'),
                      value: marketVersion(installed),
                    },
                  ]
                : []),
              {
                key: 'type',
                label: t('market.type'),
                value: capabilities?.join(' · ') || t('community.typeUnknown'),
              },
              {
                key: 'compatibility',
                label: t('community.compatibility'),
                value: <Tag tone={unsupported ? 'bad' : 'info'}>{compatibility}</Tag>,
              },
            ]}
          />
          {check && <div className="community-market-links">{manage}</div>}
        </div>
        <div className="market-detail-footer">
          {(unsupported || current || check) && (
            <div className="market-detail-note" role="status" data-warning={!!warning}>
              <Icon name={warning ? 'triangle-alert' : current ? 'circle-check' : 'shield-check'} />
              <span>{warning ?? t(current ? 'community.installedCurrent' : 'market.inspectHint')}</span>
            </div>
          )}
          <div className="community-market-actions">
            <Button data-testid="market-back" onClick={onClose}>
              {t('market.backToMarket')}
            </Button>
            {check || manage}
          </div>
        </div>
      </div>
    </PushPage>
  )
}
