import type { Translate } from '@agnes/web-conversation/presentation'
import { Button, Icon, ListRow, SettingsList, SettingsSection, SettingsState, Tag } from '@agnes/web-ui'
import type { SessionChannelBinding } from './session-channel-types.js'

export type SessionRuntimeChannels =
  | readonly SessionChannelBinding[]
  | { failed: true }
  | 'hidden'
  | undefined

function modeKey(mode: SessionChannelBinding['mode']): string {
  if (mode === 'notify-approve') return 'session.runtime.channelMode.notify'
  if (mode === 'context-only') return 'session.runtime.channelMode.context'
  return 'session.runtime.channelMode.sync'
}

function stateKey(state: string): string {
  if (state === 'waiting') return 'session.runtime.channelState.waiting'
  if (state === 'pending') return 'session.runtime.channelState.pending'
  return 'session.runtime.channelState.active'
}

/** Shows currently bound channel targets inside RuntimeInfo with a quick detach action. */
export function SessionChannelList({
  channels,
  detaching,
  onDetach,
  t,
}: {
  channels: SessionRuntimeChannels
  detaching?: string | undefined
  onDetach?: ((binding: SessionChannelBinding) => void) | undefined
  t: Translate
}) {
  if (channels === 'hidden') return null
  return (
    <SettingsSection
      title={t('session.runtime.channels')}
      description={t('session.runtime.channelsHelp')}
      data-testid="session-runtime-channels"
    >
      {channels === undefined ? (
        <SettingsState tone="loading">{t('session.runtime.channelsLoading')}</SettingsState>
      ) : 'failed' in channels ? (
        <SettingsState tone="error">{t('session.runtime.channelsUnavailable')}</SettingsState>
      ) : channels.length === 0 ? (
        <SettingsState>{t('session.runtime.channelsEmpty')}</SettingsState>
      ) : (
        <SettingsList>
          {channels.map((binding) => {
            const key = `${binding.extension}:${binding.instanceId}:${binding.targetId}`
            const modeText =
              binding.mode === 'sync'
                ? `${t(modeKey(binding.mode))} · ${t(
                    binding.verbosity === 'verbose'
                      ? 'session.runtime.channelVerbosity.verbose'
                      : 'session.runtime.channelVerbosity.concise',
                  )}`
                : t(modeKey(binding.mode))
            const busy = detaching === key
            return (
              <ListRow
                key={key}
                data-testid="session-runtime-channel-row"
                icon={<Icon name="message-square" size={16} />}
                title={binding.label}
                description={`${binding.providerName} · ${binding.instanceLabel} · ${modeText}`}
                status={
                  <Tag tone={binding.state === 'active' ? 'info' : 'warn'}>{t(stateKey(binding.state))}</Tag>
                }
                actions={
                  onDetach ? (
                    <Button
                      size="small"
                      data-testid="session-runtime-channel-detach"
                      loading={busy}
                      disabled={detaching !== undefined}
                      onClick={() => onDetach(binding)}
                    >
                      {t(busy ? 'session.runtime.channelDetaching' : 'session.runtime.channelDetach')}
                    </Button>
                  ) : undefined
                }
              />
            )
          })}
        </SettingsList>
      )}
    </SettingsSection>
  )
}
