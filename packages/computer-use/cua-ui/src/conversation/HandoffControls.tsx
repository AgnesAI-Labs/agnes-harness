import { Button } from '@agnes/web-ui'
import { useEffect, useState } from 'react'
import type { DesktopViewer } from './useDesktopEvidence.js'

type Choice = 'pause' | 'cancel' | 'continue' | 'recheck' | 'extend'
type Source = {
  revision: number
  state: 'waiting_for_user' | 'paused'
  expiresAt: string
  revoked: AbortSignal
  request(revision: number, action: Choice): Promise<void>
}

// Created by a trusted viewer for one live record. The card gets no route,
// credentials, principal, editable request fields or arbitrary command API.
export function createHandoffControls(
  source: Source,
  labels: Record<Choice | 'unavailable', string>,
): NonNullable<DesktopViewer['HandoffControls']> {
  const { revision, state, revoked, expiresAt } = source
  const deadline = Date.parse(expiresAt)
  const live = () => !revoked.aborted && deadline > Date.now()
  const actions: Choice[] =
    state === 'paused' ? ['continue', 'extend', 'cancel'] : ['recheck', 'pause', 'extend', 'cancel']
  let consumed = false
  return function HandoffControls(props) {
    const [status, set] = useState<'ready' | 'sent' | 'unavailable'>('ready')
    useEffect(() => {
      let timeout: ReturnType<typeof setTimeout>
      const stop = () => set('unavailable')
      function expire() {
        if (!live()) stop()
        else timeout = setTimeout(expire, Math.min(60000, deadline - Date.now()))
      }
      revoked.addEventListener('abort', stop)
      expire()
      return () => {
        clearTimeout(timeout)
        revoked.removeEventListener('abort', stop)
      }
    }, [])
    if (props.revision !== revision || !live() || status === 'unavailable')
      return <span role="status">{labels.unavailable}</span>
    async function request(action: Choice) {
      if (consumed || !live() || props.revision !== revision) return
      consumed = true
      set('sent')
      try {
        await source.request(revision, action)
      } catch {
        set('unavailable')
      }
    }
    return (
      <>
        {actions.map((action) => (
          <Button
            key={action}
            size="small"
            disabled={consumed || status === 'sent'}
            onClick={() => void request(action)}
          >
            {labels[action]}
          </Button>
        ))}
      </>
    )
  }
}
