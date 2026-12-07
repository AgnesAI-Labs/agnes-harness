import { homeNavigation } from '@agnes/web-client'
import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { frontendBackendIdentity } from '../remote-frontend.js'
import { ChannelAuthFlow } from './channel-auth-flow.js'
import { type BotReauthorization, channelDialogState, closeChannelDialog } from './channel-dialog-state.js'
import { channelsChanged } from './channel-model.js'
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

export function ChannelBotAuth({
  data,
  extension,
  feishu,
  zh,
  reauthorization,
  authScope,
  openConversation,
}: {
  data: HomePageData
  extension: string
  feishu: boolean
  zh: boolean
  reauthorization?: BotReauthorization | undefined
  authScope?: (() => string) | undefined
  openConversation?: ((sessionId: string) => void) | undefined
}) {
  const [scope] = useState(() => authScope?.() ?? frontendBackendIdentity())
  const key = `agnes:wechat-session:${JSON.stringify([scope, extension])}`
  const [operationId, setOperationId] = useState(() => (reauthorization ? '' : recoverOperation(key)))
  const bind = useMemo(
    () => reauthorization ?? { kind: 'new-session' as const, operationId },
    [operationId, reauthorization],
  )
  const [request] = useState(channelDialogState.getSnapshot)
  const [page] = useState(() => request?.page ?? homeNavigation.getSnapshot())
  const alive = useRef(false)
  const cancelled = useRef(false)
  const cancelRequested = useRef(false)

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
      feishu={feishu}
      zh={zh}
      bind={bind}
      onApprovalRequired={(receipt) => {
        if (isCurrent()) data.requestProfileApproval?.(receipt)
      }}
      onBound={({ sessionId, created }) => {
        if (!reauthorization) finishOperation(key, operationId)
        channelsChanged()
        if (!isCurrent()) return
        closeChannelDialog()
        if (feishu && !reauthorization && !cancelRequested.current && created && sessionId)
          openConversation?.(sessionId)
      }}
      onCancelRequested={() => {
        cancelRequested.current = true
      }}
      onCancel={() => {
        if (reauthorization) return
        cancelled.current = true
        finishOperation(key, operationId)
      }}
      onRetry={() => {
        cancelRequested.current = false
        if (!cancelled.current) return
        cancelled.current = false
        setOperationId(recoverOperation(key))
      }}
    />
  )
}
