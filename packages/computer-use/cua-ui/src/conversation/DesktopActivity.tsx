import type { ClientContext, ConversationCardInput, UiExtensionContext } from '@agnes/web-client'
import { Button } from '@agnes/web-ui'
import { useRef, useState } from 'react'
import { desktopText } from '../locales/index.js'
import { useDesktopScope } from '../state/public-state.js'
import { desktopRecord, type Selection } from '../state/record.js'
import { EvidenceGallery } from './EvidenceGallery.js'
import { HandoffCard } from './HandoffCard.js'
import { type DesktopViewer, useDesktopEvidence } from './useDesktopEvidence.js'

function Review({
  viewer,
  selection,
  interactive,
  session,
  t,
}: {
  viewer: DesktopViewer
  selection: Selection
  interactive: boolean
  session: string
  t: UiExtensionContext['t']
}) {
  const data = useDesktopEvidence(viewer, selection, session)
  const [opened, set] = useState<DesktopViewer>()
  const expanded = opened === viewer
  if (opened && (!data || !expanded)) set(undefined)
  if (!data) return <p role="status">{t('revoked')}</p>
  const handoff = data.handoff && (
    <HandoffCard
      handoff={data.handoff}
      viewer={viewer}
      interactive={interactive && selection.status === 'running' && selection.resultSeq === undefined}
      t={t}
    />
  )
  if (viewer.live) return handoff ?? null
  const observation = data.shots.length === 1 && data.shots[0]?.phase === 'observation'
  const delivery =
    data.dispatched === undefined
      ? observation
        ? 'observation'
        : 'dispatchUnknown'
      : data.dispatched
        ? 'dispatched'
        : 'notDispatched'
  return (
    <>
      <p role="status">
        {t(data.way)} · {t(delivery)}{' '}
        {(delivery === 'dispatchUnknown' || (delivery === 'dispatched' && selection.warning)) &&
          t('uncertain')}
      </p>
      {handoff}
      <Button size="small" aria-expanded={expanded} onClick={() => set(expanded ? undefined : viewer)}>
        {t('evidence')}
      </Button>
      {expanded && (
        <EvidenceGallery key={JSON.stringify(data.shots)} shots={data.shots} viewer={viewer} t={t} />
      )}
    </>
  )
}

type Props = { context: UiExtensionContext & { desktopViewer?: DesktopViewer }; card: ConversationCardInput }
export function createDesktopActivity(ctx: ClientContext) {
  return function DesktopActivity({ card, context }: Props) {
    const { session, binding, origin, key: scopeKey } = useDesktopScope(ctx)
    const s = card.kind === 'tool-inline' && desktopRecord(card.data)
    const [failed, setFailed] = useState<string>()
    const { desktopViewer } = context
    const t = desktopText(context.t)
    const initial = useRef<{ card: typeof card; origin: string }>()
    if (initial.current?.card !== card) initial.current = { card, origin }
    if (!s || !binding || initial.current.origin !== origin) return null
    const { sessionId } = session
    if (
      !sessionId ||
      (session.status !== 'ready' && session.status !== 'history-only') ||
      (context.session && context.session !== ctx.session)
    )
      return null
    const key = JSON.stringify([scopeKey, s.toolUseId, s.ref, s.revision])
    function open() {
      if (
        !s ||
        !sessionId ||
        ctx.session.readiness.getSnapshot() !== session ||
        ctx.availability.getSnapshot() !== binding
      )
        return
      try {
        if (context.openRecord?.(sessionId, s.seq, s.resultSeq)) return setFailed(undefined)
      } catch {
        /* safe fallback */
      }
      setFailed(key)
    }
    return (
      <article key={key}>
        <strong>{s.title}</strong> · {t('toolState')} · {t(s.status === 'completed' ? 'returned' : s.status)}{' '}
        {s.status === 'failed' && t('recovery')}
        {!desktopViewer && context.openRecord && <p>{t('textOnly')}</p>}
        {desktopViewer && (
          <Review
            selection={s}
            viewer={desktopViewer}
            session={sessionId}
            interactive={session.status === 'ready'}
            t={t}
          />
        )}
        {context.openRecord && (
          <Button size="small" appearance="link" onClick={open}>
            {t('open')}
          </Button>
        )}
        {(failed === key || (!context.openRecord && !desktopViewer)) && <p role="status">{t('noViewer')}</p>}
      </article>
    )
  }
}
