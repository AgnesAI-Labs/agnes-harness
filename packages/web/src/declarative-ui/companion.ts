import { onWindowFocus } from '../app/global-events.js'
import { localSidebarProjection } from '../backends/local-workbench-bus.js'
import type { ProfileAttention } from '../regions/profile-attention-state.js'
import {
  type CompanionClient,
  type CompanionStatus,
  companionClient,
  isCompanionLocal,
} from './companion-client.js'
import { type PluginUiCard, pluginUiDocument, pluginUiEntries } from './entries.js'

export const COMPANION_MODELS = 'skypilot-models'
type Command = 'status' | 'launch' | 'stop'
export type CompanionView = {
  entry: PluginUiCard
  client: CompanionClient
  status: CompanionStatus | undefined
  busy: boolean
  error?: string
  run(command: Command): void
}

const local = () => localSidebarProjection.read()?.active !== 'cloud' && isCompanionLocal()

function configure() {
  document.dispatchEvent(
    new CustomEvent('agnes:open-settings', {
      cancelable: true,
      detail: { section: `model/${COMPANION_MODELS}` },
    }),
  )
}

/** One client per observed release, shared by the sidebar and the model page across renderer bundles. */
export function bindCompanion(attention: ProfileAttention) {
  const view = pluginUiDocument.companion
  let current: PluginUiCard | undefined
  let controller: AbortController | undefined
  const reconcile = () => {
    const { entries, profile } = pluginUiEntries.getSnapshot()
    const enabled = local()
    const entry = enabled
      ? entries.find((item) => item.placement === 'sidebar' && item.companion === 'skypilot')
      : undefined
    if (entry === current && entry) return
    controller?.abort()
    current = entry
    if (!entry) {
      // A deep link can arrive before the first projection. Only a known absence retires it.
      if (profile || controller || !enabled) view.set(null)
      controller = undefined
      return
    }

    controller = new AbortController()
    const { signal } = controller
    const active = () => !signal.aborted && local()
    const client = companionClient({ profile, integrity: entry.integrity }, signal, (result) =>
      attention.receive(result, active),
    )
    let status: CompanionStatus | undefined
    let busy = false
    let pendingRefresh = false
    const run = async (command: Command) => {
      if (!active()) return
      if (busy) {
        if (command === 'status') pendingRefresh = true
        return
      }
      if (command === 'launch' && status && !status.configured) return configure()
      busy = true
      view.set({ entry, client, status, busy, run })
      try {
        if (command === 'status' || !status) status = await client.status()
        else {
          const { action } = await client[command]()
          if (!active()) return
          if (action === 'configure') {
            status = { ...status, configured: false }
            configure()
          } else status = { ...status, running: action !== 'stopped' }
        }
        if (active()) view.set({ entry, client, status, busy: false, run })
      } catch (error) {
        if (active()) view.set({ entry, client, status, busy: false, run, error: (error as Error).message })
      } finally {
        busy = false
        if (pendingRefresh) {
          pendingRefresh = false
          void run('status')
        }
      }
    }
    void run('status')
  }
  const stopEntries = pluginUiEntries.subscribe(reconcile)
  const stopBackend = localSidebarProjection.subscribe(reconcile)
  const stopFocus = onWindowFocus(() => {
    const control = view.getSnapshot()
    if (control && control.status?.supported !== false) control.run('status')
  })
  reconcile()
  return () => {
    stopFocus()
    stopBackend()
    stopEntries()
    controller?.abort()
    view.set(undefined)
  }
}
