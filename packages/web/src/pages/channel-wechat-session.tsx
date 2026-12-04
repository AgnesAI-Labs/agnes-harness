import { homeNavigation } from '@agnes/web-client'
import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { frontendBackendIdentity } from '../remote-frontend.js'
import { ChannelAuthFlow } from './channel-auth-flow.js'
import { channelDialogState, closeChannelDialog } from './channel-dialog-state.js'
import { channelBindingCompleted, channelsChanged } from './channel-model.js'
import type { HomePageData } from './host.js'

const OPERATION_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u

function recoverOperation(key: string): string {
  const fresh = crypto.randomUUID()
  try {
    const saved = sessionStorage.getItem(key)
    if (saved && OPERATION_ID.test(saved)) return saved
    sessionStorage.setItem(key, fresh)
  } catch {
    // Keep the operation in memory when this browser denies session storage.
  }
  return fresh
}

function finishOperation(key: string, operationId: string): void {
  try {
    if (sessionStorage.getItem(key) === operationId) sessionStorage.removeItem(key)
  } catch {
    // Session storage is optional.
  }
}

export function WeChatSessionAuth({
  data,
  extension,
  zh,
  authScope,
}: {
  data: HomePageData
  extension: string
  zh: boolean
  authScope?: (() => string) | undefined
}) {
  const [scope] = useState(() => authScope?.() ?? frontendBackendIdentity())
  const key = `agnes:wechat-session:${JSON.stringify([scope, extension])}`
  const [operationId, setOperationId] = useState(() => recoverOperation(key))
  const bind = useMemo(() => ({ kind: 'new-session' as const, operationId }), [operationId])
  const [request] = useState(channelDialogState.getSnapshot)
  const [page] = useState(() => request?.sourcePage?.selection ?? homeNavigation.getSnapshot())
  const alive = useRef(false)
  const cancelled = useRef(false)

  const isCurrent = () =>
    alive.current &&
    channelDialogState.getSnapshot() === request &&
    homeNavigation.getSnapshot() === page &&
    (authScope?.() ?? frontendBackendIdentity()) === scope &&
    document.body.dataset.aghActiveBackend !== 'cloud'

  useLayoutEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  return (
    <ChannelAuthFlow
      call={data.channelCall ?? data.call}
      extension={extension}
      mode="qr"
      zh={zh}
      bind={bind}
      onApprovalRequired={(receipt) => {
        if (isCurrent()) data.requestProfileApproval?.(receipt)
      }}
      onBound={() => {
        finishOperation(key, operationId)
        if (!isCurrent()) {
          channelsChanged()
          return
        }
        channelBindingCompleted(extension)
        closeChannelDialog()
      }}
      onCancel={() => {
        cancelled.current = true
        finishOperation(key, operationId)
      }}
      onRetry={() => {
        if (!cancelled.current) return
        cancelled.current = false
        setOperationId(recoverOperation(key))
      }}
    />
  )
}
