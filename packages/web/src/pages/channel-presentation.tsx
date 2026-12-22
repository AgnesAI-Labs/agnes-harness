import { Badge } from '@agnes/web-ui'
import { channelText } from '../channels/channel-locale.js'

export function channelConnectionState(connection: { channel: string; daemon: string } | null) {
  if (!connection) return 'stopped'
  return connection.channel === 'connected' ? connection.daemon : connection.channel
}

const STATUS_KEYS: Record<string, string> = {
  ready: 'channel.status.ready',
  connected: 'channel.status.connected',
  starting: 'channel.status.connecting',
  connecting: 'channel.status.connecting',
  reconnecting: 'channel.status.reconnecting',
  degraded: 'channel.status.degraded',
  'auth-expired': 'channel.status.authExpired',
  failed: 'channel.status.failed',
  disconnected: 'channel.status.disconnected',
  stopped: 'channel.status.disconnected',
  closed: 'channel.status.disconnected',
}

export function ChannelStatus({ state, zh }: { state: string; zh: boolean }) {
  const lang = zh ? 'zh-CN' : 'en'
  const key = STATUS_KEYS[state] ?? 'channel.status.loading'
  return (
    <Badge
      tone={
        ['ready', 'connected'].includes(state)
          ? 'ok'
          : state === 'failed' || state === 'auth-expired'
            ? 'bad'
            : ['starting', 'connecting', 'reconnecting', 'degraded'].includes(state)
              ? 'warn'
              : 'off'
      }
    >
      {channelText(key, undefined, lang)}
    </Badge>
  )
}
