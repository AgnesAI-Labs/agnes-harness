import { homeNavigation } from '@agnes/web-client'
import { Dialog, useDocumentLanguage } from '@agnes/web-ui'
import { useEffect, useSyncExternalStore } from 'react'
import { channelText } from '../channels/channel-locale.js'
import { ChannelBotAuth } from './channel-bot-auth.js'
import { channelDialogState, closeChannelDialog } from './channel-dialog-state.js'
import { channelName } from './channel-name.js'
import type { HomePageData } from './host.js'

export function ChannelDialogHost({
  data,
  authScope,
  openConversation,
}: {
  data: HomePageData
  authScope?: (() => string) | undefined
  openConversation?: ((sessionId: string) => void) | undefined
}) {
  const request = useSyncExternalStore(channelDialogState.subscribe, channelDialogState.getSnapshot)
  const page = useSyncExternalStore(homeNavigation.subscribe, homeNavigation.getSnapshot)
  const zh = useDocumentLanguage() === 'zh-CN'
  const pageChanged = request !== undefined && request.page !== page
  useEffect(() => {
    if (pageChanged && channelDialogState.getSnapshot() === request) closeChannelDialog()
  }, [pageChanged, request])
  if (!request || pageChanged) return null

  const { provider, reauthorization } = request
  const title = channelText(
    reauthorization ? 'channel.bot.reauthorize' : 'channel.bot.bind',
    { channel: channelName(provider.manifest, zh) },
    zh ? 'zh-CN' : 'en',
  )
  return (
    <Dialog
      open
      size="sm"
      className="channel-dialog"
      title={title}
      footer={null}
      onCancel={closeChannelDialog}
      mask={{ closable: false }}
    >
      <div className="channel-dialog-body">
        <ChannelBotAuth
          key={JSON.stringify([provider.extension, reauthorization])}
          data={data}
          extension={provider.extension}
          feishu={provider.manifest.id === 'feishu'}
          reauthorization={reauthorization}
          authScope={authScope}
          openConversation={openConversation}
          zh={zh}
        />
      </div>
    </Dialog>
  )
}
