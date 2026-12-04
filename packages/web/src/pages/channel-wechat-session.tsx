import { withRemoteFrontend } from '@agnes/protocol'
import { homeNavigation } from '@agnes/web-client'
import { Button } from '@agnes/web-ui'
import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { channelText } from '../channels/channel-locale.js'
import { frontendBackendIdentity } from '../remote-frontend.js'
import { ChannelAuthFlow } from './channel-auth-flow.js'
import { channelDialogState, closeChannelDialog } from './channel-dialog-state.js'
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

export type ChannelSessionNavigation = {
  scope(): string
  open(sessionId: string, isCurrent: () => boolean): Promise<boolean>
}

export function WeChatSessionAuth({
  data,
  extension,
  zh,
  navigation,
}: {
  data: HomePageData
  extension: string
  zh: boolean
  navigation?: ChannelSessionNavigation | undefined
}) {
  const lang = zh ? 'zh-CN' : 'en'
  const [scope] = useState(() => navigation?.scope() ?? frontendBackendIdentity())
  const key = `agnes:wechat-session:${JSON.stringify([scope, extension])}`
  const [operationId, setOperationId] = useState(() => recoverOperation(key))
  const [sessionId, setSessionId] = useState<string>()
  const bind = useMemo(() => ({ kind: 'new-session' as const, operationId }), [operationId])
  const [request] = useState(channelDialogState.getSnapshot)
  const [page] = useState(() => request?.sourcePage?.selection ?? homeNavigation.getSnapshot())
  const alive = useRef(false)
  const cancelled = useRef(false)

  const isCurrentDialog = () => alive.current && channelDialogState.getSnapshot() === request
  const isCurrent = () =>
    isCurrentDialog() &&
    homeNavigation.getSnapshot() === page &&
    (navigation?.scope() ?? frontendBackendIdentity()) === scope &&
    document.body.dataset.aghActiveBackend !== 'cloud'

  useLayoutEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  return (
    <>
      <ChannelAuthFlow
        call={data.channelCall ?? data.call}
        extension={extension}
        mode="qr"
        zh={zh}
        bind={bind}
        onApprovalRequired={(receipt) => {
          if (isCurrent()) data.requestProfileApproval?.(receipt)
        }}
        onBound={(result) => {
          if (!result.sessionId) return
          finishOperation(key, operationId)
          setSessionId(result.sessionId)
          channelsChanged()
          if (navigation && isCurrent()) {
            void navigation.open(result.sessionId, isCurrent).then(
              (opened) => {
                if (opened && isCurrentDialog()) closeChannelDialog()
              },
              () => {
                // The authorized session remains available through the link below.
              },
            )
          }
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
      {sessionId && (
        <Button
          appearance="primary"
          href={withRemoteFrontend(`?session=${encodeURIComponent(sessionId)}`, location.href)}
        >
          {channelText('channel.wechat.open', undefined, lang)}
        </Button>
      )}
    </>
  )
}
