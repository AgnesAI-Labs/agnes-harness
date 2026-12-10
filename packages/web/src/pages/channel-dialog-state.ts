import { homeNavigation } from '@agnes/web-client'
import type { Provider } from './channel-types.js'

export type BotReauthorization = { sessionId: string; instanceId: string }
export type ChannelDialogRequest = {
  provider: Provider
  reauthorization?: BotReauthorization
}

const eventName = 'agnes-channel-dialog'
type ChannelDialogSelection = ChannelDialogRequest & {
  page: ReturnType<typeof homeNavigation.getSnapshot>
}
let request: ChannelDialogSelection | undefined

export function openChannelPageDialog(value: ChannelDialogRequest) {
  request = { ...value, page: homeNavigation.getSnapshot() }
  window.dispatchEvent(new CustomEvent(eventName, { detail: request }))
}

export function closeChannelDialog() {
  request = undefined
  window.dispatchEvent(new Event(eventName))
}

export const channelDialogState = {
  getSnapshot: () => request,
  subscribe: (listener: () => void) => {
    const changed = (event: Event) => {
      request = (event as CustomEvent<ChannelDialogSelection | undefined>).detail ?? undefined
      listener()
    }
    window.addEventListener(eventName, changed)
    return () => window.removeEventListener(eventName, changed)
  },
}
