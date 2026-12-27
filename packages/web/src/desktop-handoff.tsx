import type { UINode } from '@agnes/protocol'
import { conversationCards, type SessionService, type UiExtensionContext } from '@agnes/web-client'
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'

// The page receives display fields only. The isolated preload owns all buttons,
// IPC, and correlation with the still-live Host invocation.
function HandoffControls({ revision }: { revision: number }) {
  return <span data-agh-revision={revision} />
}

export default function DesktopHandoff({
  session,
  node,
  t,
}: {
  session: SessionService
  node: Extract<UINode, { kind: 'tool' }>
  t: UiExtensionContext['t']
}) {
  const state = useSyncExternalStore(session.readiness.subscribe, session.readiness.getSnapshot)
  useSyncExternalStore(conversationCards.subscribe, conversationCards.getSnapshot)
  const registration = conversationCards.get('agh-desktop-activity')
  const key = JSON.stringify([state.sessionId, node.toolUseId])
  const slot = useRef<HTMLDivElement>(null)
  const [status, set] = useState<unknown>()
  const live =
    state.status === 'ready' &&
    !!state.sessionId &&
    session.getSnapshot() === state.sessionId &&
    node.status === 'running' &&
    node.resultSeq === undefined &&
    node.name === 'computer_use' &&
    !!registration
  useLayoutEffect(() => {
    const target = slot.current
    if (!live || !target || target.dataset.aghHandoff !== key) return
    const read = () => {
      const raw = target.dataset.aghStatus
      try {
        set(raw && raw.length <= 2048 ? JSON.parse(raw) : undefined)
      } catch {
        set(undefined)
      }
    }
    const observer = new MutationObserver(read)
    observer.observe(target, { attributes: true, attributeFilter: ['data-agh-status'] })
    read()
    return () => {
      observer.disconnect()
      set(undefined)
    }
  }, [live, key])
  if (!live || !registration) return null
  const Component = registration.component
  const desktopRecord = { v: 1, ref: 'live', revision: 1 }
  const payload = { title: t('desktop.status'), desktopRecord }
  const card = { kind: 'tool-inline', data: { node, payload, extId: 'ext:agnes.computer-use/main' } }
  const snapshot = {
    session: state.sessionId,
    toolUseId: node.toolUseId,
    callSeq: node.seq,
    ...desktopRecord,
    way: 'background',
    outcome: 'unknown',
    shots: [],
    handoff: status,
  }
  const desktopViewer = {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    Image: () => null,
    HandoffControls,
    live: true,
  }
  const context = { session, t, desktopViewer }
  return (
    <div key={key} ref={slot} data-agh-handoff={key}>
      {status && registration.matches(card) ? <Component context={context} card={card} /> : null}
    </div>
  )
}
