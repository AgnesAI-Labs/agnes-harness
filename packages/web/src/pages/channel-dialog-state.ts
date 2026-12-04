import { homeNavigation } from '@agnes/web-client'

export type ChannelDialogRequest = {
  sessionId?: string | undefined
  extension?: string
  instanceId?: string
  rebind?: boolean
  /** Create a connection that binds no session; the flow ends once it exists. */
  dedicated?: boolean
  sessionQr?: { sessionId: string; extension: string; instanceId?: string }
  sourcePage?: { selection: ReturnType<typeof homeNavigation.getSnapshot> }
}
// Composer and home pages can live in separate lazily bundled modules. The shell event joins them.
const eventName = 'agnes-channel-dialog'
let request: ChannelDialogRequest | undefined
export function openChannelDialog(value: ChannelDialogRequest = {}) {
  request = value
  window.dispatchEvent(new CustomEvent(eventName, { detail: value }))
}
export function openChannelPageDialog(value: ChannelDialogRequest = {}) {
  openChannelDialog({ ...value, sourcePage: { selection: homeNavigation.getSnapshot() } })
}
export function closeChannelDialog() {
  request = undefined
  window.dispatchEvent(new CustomEvent(eventName))
}
export const channelDialogState = {
  getSnapshot: () => request,
  subscribe: (listener: () => void) => {
    const changed = (event: Event) => {
      request = (event as CustomEvent<ChannelDialogRequest | undefined>).detail
      listener()
    }
    window.addEventListener(eventName, changed)
    return () => window.removeEventListener(eventName, changed)
  },
}
