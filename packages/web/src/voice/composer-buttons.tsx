import type { VoiceComposer, VoicePort, VoiceUnavailable } from '@agnes/web-client'
import { Button, Icon, type IconName, Popover, Tooltip, type TooltipProps } from '@agnes/web-ui'
import { type ReactElement, useEffect, useSyncExternalStore } from 'react'
import { useVoiceText } from './voice-locale.js'

/** Reasons the side-model settings can fix; the others (page, tab, connection) cannot. */
const CONFIGURABLE = new Set<VoiceUnavailable>(['no-account', 'credential-missing', 'ambiguous', 'no-model'])
// The painted hover surface extends 20px above the center, even when the hit box is shorter.
const VOICE_HINT_ALIGN = {
  targetOffset: [0, '-50%'],
  offset: [0, -26],
  overflow: { adjustX: true, adjustY: true, shiftX: true, shiftY: true },
} satisfies NonNullable<TooltipProps['align']>

function VoiceButton({
  testId,
  icon,
  label,
  spin = false,
  level,
  reason,
  inactive = false,
  pressed,
  onClick,
  onConfigure,
}: {
  testId: string
  icon: IconName
  /** The icon turns: work is under way. */
  spin?: boolean
  label: string
  level: number
  reason?: VoiceUnavailable | undefined
  /** Not usable right now for a passing reason (the conversation is busy); no explanation needed. */
  inactive?: boolean
  pressed?: boolean
  onClick(): void
  onConfigure(): void
}): ReactElement {
  const t = useVoiceText()
  const blocked = reason !== undefined || inactive
  const button = (
    <Button
      htmlType="button"
      appearance="ghost"
      size="small"
      className="composer-voice-button"
      data-testid={testId}
      data-level={level}
      aria-label={label}
      aria-disabled={blocked || undefined}
      {...(pressed === undefined ? {} : { 'aria-pressed': pressed })}
      icon={<Icon name={icon} size={16} className={spin ? 'composer-voice-spin' : undefined} />}
      onClick={() => {
        if (!blocked) onClick()
      }}
    />
  )
  if (!reason || !CONFIGURABLE.has(reason)) {
    return (
      <Tooltip title={reason ? t(`voice.reason.${reason}`) : label} placement="top" align={VOICE_HINT_ALIGN}>
        {button}
      </Tooltip>
    )
  }
  // A disabled control still explains itself on hover or click, with the way to fix it.
  return (
    <Popover
      trigger={['hover', 'click']}
      rootClassName="composer-voice-hint"
      placement="top"
      align={VOICE_HINT_ALIGN}
      content={
        <span className="voice-reason">
          <span>{t(`voice.reason.${reason}`)}</span>
          <Button appearance="link" size="small" data-testid="voice-configure" onClick={onConfigure}>
            {t('voice.configure')}
          </Button>
        </span>
      }
    >
      {button}
    </Popover>
  )
}

/** The mic (dictation) and wave (voice conversation) buttons beside send, with their status line. */
export function VoiceComposerButtons({
  voice,
  composer,
}: {
  voice: VoicePort
  composer: VoiceComposer
}): ReactElement | null {
  const state = useSyncExternalStore(voice.state.subscribe, voice.state.getSnapshot)
  const t = useVoiceText()
  useEffect(() => voice.bindComposer(composer), [voice, composer])
  const { dictation, conversation, notice } = state
  if (!dictation.visible && !conversation.visible) return null
  const talking = conversation.phase !== 'idle'
  const transcribing = dictation.phase === 'transcribing'
  const micIcon: IconName =
    dictation.phase === 'recording' ? 'square' : transcribing ? 'loader-circle' : 'mic'
  const micLabel =
    dictation.phase === 'recording'
      ? t('voice.micStop')
      : transcribing
        ? t('voice.phase.transcribing')
        : t('voice.mic')
  const status = talking
    ? t(`voice.phase.${conversation.phase}`)
    : dictation.phase === 'recording'
      ? t('voice.seconds', { seconds: dictation.seconds })
      : transcribing
        ? t('voice.phase.transcribing')
        : ''
  return (
    <span className="composer-voice">
      {dictation.visible && (
        <VoiceButton
          testId="voice-mic"
          icon={micIcon}
          spin={transcribing}
          label={micLabel}
          level={talking ? conversation.level : dictation.level}
          reason={dictation.disabled}
          // In a conversation the mic only interrupts the reading; a transcription is not interrupted.
          inactive={(talking && conversation.phase !== 'reading') || transcribing}
          onClick={voice.toggleDictation}
          onConfigure={voice.openSettings}
        />
      )}
      {conversation.visible && (
        <VoiceButton
          testId="voice-wave"
          icon="audio-lines"
          label={talking ? t('voice.waveStop') : t('voice.wave')}
          level={conversation.level}
          reason={talking ? undefined : conversation.disabled}
          // A dictation being transcribed finishes first; its text would land in the conversation.
          inactive={!talking && transcribing}
          pressed={talking}
          onClick={voice.toggleConversation}
          onConfigure={voice.openSettings}
        />
      )}
      <span className="composer-voice-status">{status}</span>
      <span className="composer-voice-notice" role="status" data-testid="voice-notice">
        {notice ? t(`voice.notice.${notice.key}`) : ''}
      </span>
    </span>
  )
}
