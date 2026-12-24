// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { HandoffCard } from '../src/conversation/HandoffCard.js'
import { createHandoffControls } from '../src/conversation/HandoffControls.js'

const labels = {
  pause: 'Pause',
  continue: 'Continue',
  recheck: 'Check',
  cancel: 'Cancel',
  extend: 'Extend',
  unavailable: 'Unavailable',
}
it.each(['pause', 'recheck', 'cancel', 'extend', 'continue'] as const)(
  'binds %s to one live viewer revision',
  (action) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const node = document.createElement('div')
    const root = createRoot(node)
    const request = vi.fn(async () => {})
    const current = new AbortController()
    const expiresAt = new Date(Date.now() + 10000).toISOString()
    const Controls = createHandoffControls(
      {
        state: action === 'continue' ? 'paused' : 'waiting_for_user',
        revision: 2,
        expiresAt,
        revoked: current.signal,
        request,
      },
      labels,
    )
    const viewer = {
      HandoffControls: Controls,
      Image: () => null,
      getSnapshot: () => null,
      subscribe: () => () => {},
    }
    try {
      act(() => root.render(<Controls revision={1} />))
      expect(node.querySelector('button')).toBeNull()
      act(() =>
        root.render(
          <HandoffCard
            interactive
            viewer={viewer}
            t={(key) => key}
            handoff={{
              state: action === 'continue' ? 'paused' : 'waiting_for_user',
              revision: 2,
              expiresAt,
              reason: 'login',
              appName: 'Editor',
            }}
          />,
        ),
      )
      const button = Array.from(node.querySelectorAll('button')).find((b) => b.textContent === labels[action])
      act(() => {
        button?.click()
        button?.click()
      })
      expect(request.mock.calls).toEqual([[2, action]])
      act(() => current.abort())
      expect(node.querySelector('button')).toBeNull()
    } finally {
      act(() => root.unmount())
      vi.unstubAllGlobals()
    }
  },
)
