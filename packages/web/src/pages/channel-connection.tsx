import { withRemoteFrontend } from '@agnes/protocol'
import { Button, useDocumentLanguage } from '@agnes/web-ui'
import { useState } from 'react'
import { channelText } from '../channels/channel-locale.js'
import { openChannelPageDialog } from './channel-dialog-state.js'
import { channelName } from './channel-name.js'
import { ChannelStatus, channelConnectionState } from './channel-presentation.js'
import { RemoveConnection } from './channel-remove.js'
import { type ChannelGroup, type ManagedInstance, supportsBotBinding } from './channel-types.js'
import type { HomePageData } from './host.js'

export function ConnectionCard({
  data,
  group,
  row,
}: {
  data: HomePageData
  group: ChannelGroup
  row: ManagedInstance
}) {
  const zh = useDocumentLanguage() === 'zh-CN'
  const lang = zh ? 'zh-CN' : 'en'
  const [removing, setRemoving] = useState(false)
  const connectionState = channelConnectionState(row.connection)
  const [binding] = row.bindings
  const title = row.label || binding?.label || channelName(group.provider.manifest, zh)
  const canManage = !row.unavailable && !row.statusUnavailable && !group.error
  const reauthorization =
    supportsBotBinding(group.provider) &&
    connectionState === 'auth-expired' &&
    row.bindings.length === 1 &&
    binding?.state === 'active'
      ? { sessionId: binding.sessionId, instanceId: row.id }
      : undefined
  return (
    <article className="channel-connection" data-instance-id={row.id}>
      <div className="channel-connection-summary">
        <div className="channel-connection-identity">
          <div className="channel-connection-title">
            <strong title={title}>{title}</strong>
          </div>
          {connectionState === 'auth-expired' && (
            <p className="channel-muted" data-testid="channel-auth-expired-hint">
              {channelText('channel.status.authExpiredHint', undefined, lang)}
            </p>
          )}
          {connectionState === 'degraded' && (
            <p className="channel-muted">{channelText('channel.status.degradedHint', undefined, lang)}</p>
          )}
          {row.unavailable && (
            <p className="channel-muted">{channelText('channel.bot.unavailable', undefined, lang)}</p>
          )}
          {row.statusUnavailable && (
            <p className="channel-muted">{channelText('channel.bot.statusUnavailable', undefined, lang)}</p>
          )}
          {row.recovery && (
            <p className="channel-muted">{channelText('channel.bot.recovery', undefined, lang)}</p>
          )}
          {row.bindings.map(({ sessionId, sessionTitle }) => (
            <Button
              key={sessionId}
              size="small"
              appearance="link"
              title={sessionTitle}
              href={withRemoteFrontend(`?session=${encodeURIComponent(sessionId)}`, location.href)}
            >
              {channelText('channel.connection.enter', undefined, lang)}
            </Button>
          ))}
        </div>
        <ChannelStatus state={connectionState} zh={zh} />
        <div className="channel-card-actions">
          {reauthorization && (
            <Button
              size="small"
              disabled={removing || !canManage}
              onClick={() => openChannelPageDialog({ provider: group.provider, reauthorization })}
            >
              {channelText(
                'channel.bot.reauthorize',
                { channel: channelName(group.provider.manifest, zh) },
                lang,
              )}
            </Button>
          )}
          <RemoveConnection
            data={data}
            group={group}
            row={row}
            zh={zh}
            onPending={setRemoving}
            disabled={!canManage || !group.configurationRevision}
          />
        </div>
      </div>
    </article>
  )
}
