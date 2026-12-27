import type { UiExtensionContext } from '@agnes/web-client'
import type { DesktopViewer, useDesktopEvidence } from './useDesktopEvidence.js'

export function HandoffCard({
  handoff,
  interactive,
  viewer,
  t,
}: {
  handoff: NonNullable<NonNullable<ReturnType<typeof useDesktopEvidence>>['handoff']>
  interactive: boolean
  viewer: DesktopViewer
  t: UiExtensionContext['t']
}) {
  const Controls = viewer.HandoffControls
  const waiting = handoff.state === 'waiting_for_user'
  return (
    <section aria-live="polite">
      {waiting ? t(handoff.reason, { app: handoff.appName }) : t(handoff.state)}{' '}
      {waiting && t('handoffSafety')}{' '}
      {(waiting || handoff.state === 'paused') &&
        (interactive && Controls ? (
          <Controls key={handoff.revision} revision={handoff.revision} />
        ) : (
          t('local')
        ))}
    </section>
  )
}
