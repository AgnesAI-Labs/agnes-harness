import type { UiActionReceipt, UiReadResult, UiSurfaceRecord } from '@agnes/protocol/gen/intelligent-ui'
import type { Client, Session } from '@agnes/sdk/browser'
import type { IntelligentUiServer } from './types.js'

export function intelligentUiServer(client: Client, session: Session): IntelligentUiServer {
  const sharedSession: Session & { joinEventStream?: () => Promise<void> } = session
  let listening: { onGap: () => void } | undefined
  return {
    read: (params) => client.call<UiReadResult>('_agnes/v1/ui.read', params),
    refresh: (params) => client.call<UiSurfaceRecord>('_agnes/v1/ui.refresh', params),
    action: (params) => client.call<UiActionReceipt>('_agnes/v1/ui.action', params),
    listen(onEvent, onGap) {
      const subscription = { onGap }
      listening = subscription
      const listener: Parameters<typeof session.listeners.add>[0] = (method, params) => {
        if (listening !== subscription || method !== '_agnes/v1/session.event') return
        const event = params.event
        if (
          !event ||
          typeof event !== 'object' ||
          !('seq' in event) ||
          !('type' in event) ||
          typeof event.seq !== 'number' ||
          typeof event.type !== 'string'
        )
          return
        onEvent({ seq: event.seq, type: event.type })
      }
      session.listeners.add(listener)
      const stops = ['reconnecting', 'reconnected', 'closed', 'gap', 'generationChanged'] as const
      const off = stops.map((name) =>
        client.on(name, (payload) => {
          if (listening !== subscription) return
          if (name === 'gap' || name === 'generationChanged') {
            if (
              !payload ||
              typeof payload !== 'object' ||
              !('sessionId' in payload) ||
              payload.sessionId !== session.id
            )
              return
          }
          onGap()
        }),
      )
      return () => {
        if (listening === subscription) listening = undefined
        session.listeners.delete(listener)
        for (const stop of off) stop()
      }
    },
    async attach(afterSeq) {
      const subscription = listening
      // The UI watermark is for projection recovery. The session owns its event filter and cursor.
      if (typeof sharedSession.joinEventStream === 'function') await sharedSession.joinEventStream()
      else if (!session.attached) await session.attach({ filter: session.filter })
      if (subscription === listening && !session.closed && session.lastServerSeq > afterSeq)
        subscription?.onGap()
    },
  }
}
