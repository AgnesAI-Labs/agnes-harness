import { getDesktopUpdaterBridge } from '@agnes/web-admin/settings/desktop-updater-types'
import { dispatchWorkbenchSelect } from '../backends/local-workbench-bus.js'
import { onSurfaceEvent } from './global-events.js'

type OpenSettingsRequest = {
  readonly section: string
  readonly localOnly: boolean
}

function parseOpenSettingsRequest(event: Event): OpenSettingsRequest | null {
  if (!(event instanceof CustomEvent)) return null
  const detail: unknown = event.detail
  if (typeof detail !== 'object' || detail === null) return null
  const section = 'section' in detail ? detail.section : undefined
  if (typeof section !== 'string' || !section) return null
  return { section, localOnly: 'localOnly' in detail && detail.localOnly === true }
}

export function bindSettingsNavigation(
  openSection: (section: string, fromWorkbench?: boolean) => void,
): () => void {
  const openLocal = (section: string) => {
    dispatchWorkbenchSelect('local')
    openSection(section, true)
  }
  const stopSurface = onSurfaceEvent('agnes:open-settings', (event) => {
    const request = parseOpenSettingsRequest(event)
    if (!request) return
    event.preventDefault()
    if (request.localOnly) {
      openLocal(request.section)
      return
    }
    openSection(request.section)
  })
  const stopDesktop = getDesktopUpdaterBridge()?.onNavigateDiagnostics(() => {
    openLocal('diagnostics')
  })
  return () => {
    stopSurface()
    stopDesktop?.()
  }
}
