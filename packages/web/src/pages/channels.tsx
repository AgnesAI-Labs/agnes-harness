import type { InstalledChannelSummary } from '@agnes/protocol'
import { Banner, Button, ChannelIcon, Disclosure, SettingsInput, useDocumentLanguage } from '@agnes/web-ui'
import { useEffect, useState } from 'react'
import { channelText } from '../channels/channel-locale.js'
import { ConnectionCard } from './channel-connection.js'
import { openChannelPageDialog } from './channel-dialog-state.js'
import { CHANNELS_CHANGED, channelsChanged, useChannelOverview } from './channel-model.js'
import { channelName } from './channel-name.js'
import { channelConnectionState } from './channel-presentation.js'
import { type ManagedInstance, supportsWeChatSession } from './channel-types.js'
import type { HomePageData } from './host.js'
import type { PluginView } from './plugins/admin-view.js'
import { openPlugins } from './plugins/route.js'

const PREVIEW_COUNT = 3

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
  const { overview, error, refresh } = useChannelOverview(data, active)
  const [filter, setFilter] = useState('all')
  const [query, setQuery] = useState('')
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({})
  const [showAll, setShowAll] = useState<Record<string, boolean>>({})
  useEffect(() => {
    if (!active) return
    const revealBinding = (event: Event) => {
      if (!(event instanceof CustomEvent)) return
      const extension = event.detail as string
      setCollapsed((previous) => ({ ...previous, [extension]: false }))
      setShowAll((previous) => ({ ...previous, [extension]: true }))
      setFilter((previous) => (previous === 'all' ? previous : extension))
      setQuery('')
    }
    window.addEventListener(CHANNELS_CHANGED, revealBinding)
    return () => window.removeEventListener(CHANNELS_CHANGED, revealBinding)
  }, [active])
  const groups = overview?.channels ?? []
  const attentionChannels = (installedChannels ?? overview?.installedChannels ?? []).filter(
    (item) => item.state !== 'active',
  )
  const instances = groups.flatMap((group) => group.instances)
  const search = query.trim().toLocaleLowerCase()
  const matches = (row: ManagedInstance) =>
    [
      row.id,
      row.label,
      row.workspace,
      row.intendedSession?.title,
      ...row.bindings.flatMap((binding) => [binding.sessionTitle, binding.label]),
    ]
      .join(' ')
      .toLocaleLowerCase()
      .includes(search)
  const selectedGroups = groups.filter((group) => filter === 'all' || filter === group.provider.extension)
  const visibleGroups = search
    ? selectedGroups.filter((group) => group.instances.some(matches))
    : selectedGroups
  const toggleAll = (closed: boolean) => {
    setCollapsed((previous) => ({
      ...previous,
      ...Object.fromEntries(selectedGroups.map((group) => [group.provider.extension, closed])),
    }))
    if (!closed)
      setShowAll((previous) => ({
        ...previous,
        ...Object.fromEntries(selectedGroups.map((group) => [group.provider.extension, true])),
      }))
  }
  return (
    <section className="channel-page" data-testid="channels-panel">
      <header className="channel-page-heading">
        <div>
          <h2>{zh ? '渠道连接' : 'Channel connections'}</h2>
          <p>
            {zh
              ? '管理机器人连接，并在任意会话顶部按需绑定或切换同步模式。'
              : 'Manage bot connections and attach them to conversations on demand.'}
          </p>
        </div>
        <div className="channel-page-actions">
          <Button
            appearance="primary"
            data-testid="channel-add-connection"
            disabled={!groups.length}
            disabledReason={zh ? '请先启用至少一个渠道插件。' : 'Enable at least one channel plugin first.'}
            onClick={() => openChannelPageDialog()}
          >
            {zh ? '添加机器人连接' : 'Add bot connection'}
          </Button>
        </div>
      </header>
      <ChannelPackageBanners items={attentionChannels} view={view} zh={zh} onRefresh={() => void refresh()} />
      <div className="channel-metrics">
        <span>
          <strong>{groups.length}</strong>
          {zh ? '个渠道' : 'channels'}
        </span>
        <span>
          <strong>{instances.length}</strong>
          {zh ? '个连接' : 'connections'}
        </span>
        <span>
          <strong>{instances.reduce((sum, row) => sum + row.bindings.length, 0)}</strong>
          {zh ? '个会话绑定' : 'session bindings'}
        </span>
      </div>
      <div className="channel-toolbar">
        <fieldset className="channel-filters" aria-label={zh ? '筛选渠道' : 'Filter channels'}>
          <Button
            appearance={filter === 'all' ? 'primary' : 'ghost'}
            size="small"
            aria-pressed={filter === 'all'}
            onClick={() => setFilter('all')}
          >
            {zh ? '全部渠道' : 'All channels'}
          </Button>
          {groups.map((group) => (
            <Button
              key={group.provider.extension}
              size="small"
              appearance={filter === group.provider.extension ? 'primary' : 'ghost'}
              aria-pressed={filter === group.provider.extension}
              onClick={() => setFilter(group.provider.extension)}
            >
              {channelName(group.provider.manifest, zh)}
              <span className="channel-count">{group.instances.length}</span>
            </Button>
          ))}
        </fieldset>
        <SettingsInput
          aria-label={zh ? '搜索会话或连接' : 'Search sessions or connections'}
          placeholder={zh ? '搜索会话、聊天对象…' : 'Search sessions, chats…'}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <Button appearance="ghost" size="small" onClick={() => void refresh()}>
          {zh ? '刷新' : 'Refresh'}
        </Button>
      </div>
      {!!groups.length && (
        <div className="channel-list-tools">
          <span>
            {search
              ? zh
                ? `找到 ${visibleGroups.reduce((sum, group) => sum + group.instances.filter(matches).length, 0)} 个匹配连接`
                : `${visibleGroups.reduce((sum, group) => sum + group.instances.filter(matches).length, 0)} matching connections`
              : zh
                ? '按渠道分组 · 展开详情以查看完整配置'
                : 'Grouped by channel · Open details for full configuration'}
          </span>
          {search ? (
            <Button appearance="ghost" size="small" onClick={() => setQuery('')}>
              {zh ? '清除搜索' : 'Clear search'}
            </Button>
          ) : (
            <div>
              <Button appearance="ghost" size="small" onClick={() => toggleAll(false)}>
                {zh ? '全部展开' : 'Expand all'}
              </Button>
              <Button appearance="ghost" size="small" onClick={() => toggleAll(true)}>
                {zh ? '全部收起' : 'Collapse all'}
              </Button>
            </div>
          )}
        </div>
      )}
      {error && (
        <p role="alert">{zh ? '渠道读取失败，请刷新重试。' : 'Unable to load channels. Refresh to retry.'}</p>
      )}
      {!overview && !error && <p role="status">{zh ? '正在读取连接…' : 'Loading connections…'}</p>}
      {overview && !groups.length && (
        <div className="channel-empty">
          <h3>
            {attentionChannels.length
              ? zh
                ? '当前没有运行中的渠道插件'
                : 'No active channel plugins'
              : zh
                ? '还没有渠道插件'
                : 'No channel plugins yet'}
          </h3>
          <p>
            {attentionChannels.length
              ? zh
                ? '请先启用或修复上方的渠道插件，再添加机器人连接。'
                : 'Enable or repair an installed channel plugin above to add bot connections.'
              : zh
                ? '安装并启用渠道插件后，它们会自动出现在这里和会话绑定窗口中。'
                : 'Installed and enabled channel plugins appear here and in the binding dialog automatically.'}
          </p>
        </div>
      )}
      {!!groups.length && !visibleGroups.length && (
        <div className="channel-empty" role="status">
          {zh ? '没有匹配的连接，试试其他关键词。' : 'No matching connections. Try another search.'}
        </div>
      )}
      {visibleGroups.map((group) => {
        const key = group.provider.extension,
          name = channelName(group.provider.manifest, zh)
        const weChatSession = supportsWeChatSession(group.provider)
        const rows = group.instances.filter(matches),
          showingAll = !!search || showAll[key]
        const connected = group.instances.filter(
          (row) => channelConnectionState(row.connection) === 'connected',
        ).length
        return (
          <section
            key={key}
            className="channel-group-shell"
            aria-label={name}
            data-testid={`channel-provider-${group.provider.manifest.id}`}
          >
            <Disclosure
              className="channel-group"
              variant="card"
              open={!!search || !collapsed[key]}
              onOpenChange={(open) => setCollapsed((previous) => ({ ...previous, [key]: !open }))}
              summaryProps={{ 'aria-label': `${name} ${zh ? '连接' : 'connections'}`, disabled: !!search }}
              summary={
                <span className="channel-group-identity">
                  <ChannelIcon className="channel-glyph" icon={group.provider.manifest.icon} />
                  <span className="channel-group-name">
                    {name}
                    <small>
                      {group.instances.length} {zh ? '个连接' : 'connections'}
                    </small>
                  </span>
                </span>
              }
              meta={
                group.error ? (
                  <span className="channel-group-warning">{zh ? '状态不可用' : 'Status unavailable'}</span>
                ) : (
                  <span className="channel-group-counts">
                    {connected}/{group.instances.length} {zh ? '已连接' : 'connected'}
                  </span>
                )
              }
            >
              {group.error ? (
                <p className="channel-group-error" role="alert">
                  {zh ? '此渠道状态不可用，请刷新。' : 'Channel status unavailable. Refresh to retry.'}
                </p>
              ) : !group.instances.length ? (
                <div className="channel-empty channel-empty--compact">
                  {zh
                    ? '暂无连接。点击“添加机器人连接”开始配置。'
                    : 'No connections. Choose Add bot connection to get started.'}
                </div>
              ) : (
                <>
                  <div className="channel-connection-list">
                    {rows.map((row, index) => (
                      <ConnectionCard
                        key={row.id}
                        data={data}
                        group={group}
                        row={row}
                        hidden={!showingAll && index >= PREVIEW_COUNT}
                      />
                    ))}
                  </div>
                  {rows.length > PREVIEW_COUNT && !search && (
                    <div className="channel-show-more">
                      <Button
                        appearance="ghost"
                        size="small"
                        onClick={() => setShowAll((previous) => ({ ...previous, [key]: !previous[key] }))}
                      >
                        {showingAll
                          ? zh
                            ? '收起更多连接'
                            : 'Show fewer connections'
                          : zh
                            ? `查看其余 ${rows.length - PREVIEW_COUNT} 个连接`
                            : `Show ${rows.length - PREVIEW_COUNT} more connections`}
                      </Button>
                    </div>
                  )}
                </>
              )}
            </Disclosure>
            <Button
              className="channel-group-add"
              appearance="ghost"
              size="small"
              disabled={Boolean(group.error)}
              aria-label={
                weChatSession
                  ? channelText('channel.wechat.bind', undefined, zh ? 'zh-CN' : 'en')
                  : `${zh ? '添加连接' : 'Add connection'}: ${name}`
              }
              onClick={() => openChannelPageDialog({ extension: key })}
            >
              {weChatSession
                ? channelText('channel.wechat.bind', undefined, zh ? 'zh-CN' : 'en')
                : zh
                  ? '添加连接'
                  : 'Add connection'}
            </Button>
          </section>
        )
      })}
    </section>
  )
}
