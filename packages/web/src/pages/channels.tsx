import type { InstalledChannelSummary } from '@agnes/protocol'
import { Banner, Button, ChannelIcon, useDocumentLanguage } from '@agnes/web-ui'
import { channelText } from '../channels/channel-locale.js'
import { ConnectionCard } from './channel-connection.js'
import { openChannelPageDialog } from './channel-dialog-state.js'
import { channelsChanged, useChannelOverview } from './channel-model.js'
import { channelName } from './channel-name.js'
import { supportsBotBinding } from './channel-types.js'
import type { HomePageData } from './host.js'
import type { PluginView } from './plugins/admin-view.js'
import { openPlugins } from './plugins/route.js'

function ChannelPackageBanners({
  items,
  view,
  zh,
  onRefresh,
}: {
  items: readonly InstalledChannelSummary[]
  view?: PluginView | undefined
  zh: boolean
  onRefresh(): void
}) {
  if (!items.length) return null
  const openPackage = (packageId: string) => {
    const pkg = view?.state.installed.find((entry) => entry.id === packageId)
    if (pkg && view) {
      view.selectItem(pkg)
      return
    }
    openPlugins('plugins')
  }
  return (
    <div className="channel-package-banners" data-testid="channel-package-banners">
      {items.map((item) => {
        const pkg = view?.state.installed.find((entry) => entry.id === item.packageId)
        const name = item.displayName || (pkg && view ? view.nameOf(pkg) : undefined) || item.packageId
        const canActivate = view ? view.canEffect('packages.activate') : true
        const busy = pkg && view ? view.packageBusy(pkg.id) : false
        const tone = item.state === 'failed' ? 'error' : 'warning'
        return (
          <Banner key={item.packageId} tone={tone} data-testid={`channel-package-banner-${item.state}`}>
            <div className="channel-package-banner-row">
              <span>
                <strong>{name}</strong>{' '}
                {item.state === 'disabled'
                  ? zh
                    ? '已停用。启用后即可配置和管理机器人连接。'
                    : 'is disabled. Enable it to configure and manage bot connections.'
                  : item.state === 'untrusted'
                    ? zh
                      ? '尚未受信任。启用前请先审阅权限并信任此插件。'
                      : 'is not trusted yet. Review permissions and trust it before enabling.'
                    : zh
                      ? '启动失败。请查看插件详情，或在下方恢复模式中清理异常实例。'
                      : 'failed to start. Inspect plugin details or remove broken instances below in recovery mode.'}
              </span>
              <div className="channel-package-banner-actions">
                {item.state === 'disabled' && (
                  <Button
                    size="small"
                    appearance="primary"
                    data-testid="channel-package-enable"
                    disabled={busy || !canActivate}
                    loading={busy}
                    onClick={() => {
                      if (pkg && view) void view.confirmEnable(pkg)
                      else openPackage(item.packageId)
                    }}
                  >
                    {zh ? '启用插件' : 'Enable plugin'}
                  </Button>
                )}
                {item.state === 'untrusted' && (
                  <Button
                    size="small"
                    appearance="primary"
                    data-testid="channel-package-review"
                    disabled={busy}
                    onClick={() => openPackage(item.packageId)}
                  >
                    {zh ? '审阅并信任' : 'Review & trust'}
                  </Button>
                )}
                {item.state === 'failed' && (
                  <>
                    <Button
                      size="small"
                      appearance="ghost"
                      data-testid="channel-package-inspect"
                      onClick={() => openPackage(item.packageId)}
                    >
                      {zh ? '查看详情' : 'Inspect plugin'}
                    </Button>
                    <Button
                      size="small"
                      appearance="ghost"
                      data-testid="channel-package-refresh"
                      onClick={() => {
                        onRefresh()
                        channelsChanged()
                        void view?.refresh()
                      }}
                    >
                      {zh ? '重新检查' : 'Retry'}
                    </Button>
                  </>
                )}
              </div>
            </div>
          </Banner>
        )
      })}
    </div>
  )
}

export function ChannelsPanel({
  data,
  view,
  installedChannels,
  active = true,
}: {
  data: HomePageData
  view?: PluginView | undefined
  installedChannels?: readonly InstalledChannelSummary[] | undefined
  active?: boolean
}) {
  const zh = useDocumentLanguage() === 'zh-CN'
  const lang = zh ? 'zh-CN' : 'en'
  const { overview, error, refresh } = useChannelOverview(data, active)
  const groups = overview?.channels ?? []
  const attention = (installedChannels ?? overview?.installedChannels ?? []).filter(
    (item) => item.state !== 'active',
  )

  return (
    <section className="channel-page" data-testid="channels-panel">
      <header className="channel-page-heading">
        <div>
          <h2>{zh ? '渠道连接' : 'Channel connections'}</h2>
          <p>
            {zh ? '绑定机器人后，从这里进入对应的临时会话。' : 'Bind a bot and open its conversation here.'}
          </p>
        </div>
        <Button appearance="ghost" onClick={() => void refresh()}>
          {zh ? '刷新' : 'Refresh'}
        </Button>
      </header>
      <ChannelPackageBanners items={attention} view={view} zh={zh} onRefresh={() => void refresh()} />
      {error && (
        <Banner tone="error">{zh ? '无法读取渠道连接。' : 'Unable to load channel connections.'}</Banner>
      )}
      {!overview && !error && (
        <p className="channel-muted" role="status">
          {zh ? '正在读取渠道…' : 'Loading channels…'}
        </p>
      )}
      {overview && !groups.length && !attention.length && (
        <div className="channel-empty">
          {zh
            ? '安装并启用支持机器人绑定的渠道插件。'
            : 'Install and enable a channel plugin with bot binding.'}
        </div>
      )}
      {groups.map((group) => {
        const provider = group.provider
        const name = channelName(provider.manifest, zh)
        const supported = supportsBotBinding(provider)
        return (
          <section
            key={provider.extension}
            className="channel-group-shell"
            aria-label={name}
            data-testid={`channel-provider-${provider.manifest.id}`}
          >
            <div className="channel-bot-heading">
              <h3 className="channel-group-identity">
                <ChannelIcon className="channel-glyph" icon={provider.manifest.icon} />
                {name}
              </h3>
              {supported && (
                <Button
                  size="small"
                  appearance="primary"
                  disabled={!!group.error}
                  onClick={() => openChannelPageDialog({ provider })}
                >
                  {channelText('channel.bot.bind', { channel: name }, lang)}
                </Button>
              )}
            </div>
            {group.error ? (
              <p className="channel-group-error" role="alert">
                {zh ? '此渠道状态不可用，请刷新。' : 'Channel status unavailable. Refresh to retry.'}
              </p>
            ) : (
              <>
                {!!group.instances.length && (
                  <div className="channel-connection-list">
                    {group.instances.map((row) => (
                      <ConnectionCard key={row.id} data={data} group={group} row={row} />
                    ))}
                  </div>
                )}
                {!supported && (
                  <p className="channel-group-message">
                    {zh
                      ? '此插件版本暂不支持机器人绑定。'
                      : 'This plugin version does not support bot binding.'}
                  </p>
                )}
              </>
            )}
          </section>
        )
      })}
    </section>
  )
}
