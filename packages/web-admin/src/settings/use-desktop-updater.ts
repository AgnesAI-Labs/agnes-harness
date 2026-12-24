import { useCallback, useEffect, useState } from 'react'
import {
  type DesktopUpdaterBridge,
  type DesktopUpdaterSnapshot,
  getDesktopUpdaterBridge,
} from './desktop-updater-types.js'

export interface UseDesktopUpdaterOptions {
  readonly bridge?: DesktopUpdaterBridge
  readonly enabled?: boolean
}

export interface DesktopUpdaterController {
  readonly available: boolean
  readonly snapshot: DesktopUpdaterSnapshot | undefined
  readonly checking: boolean
  readonly installing: boolean
  readonly checkForUpdates: () => Promise<DesktopUpdaterSnapshot | undefined>
  readonly cancelDownload: () => Promise<DesktopUpdaterSnapshot | undefined>
  readonly installAndRestart: () => Promise<DesktopUpdaterSnapshot | undefined>
  readonly openManualInstaller: () => Promise<void>
  readonly openReleasePage: () => Promise<void>
}

export function useDesktopUpdater(options: UseDesktopUpdaterOptions = {}): DesktopUpdaterController {
  const enabled = options.enabled ?? true
  const bridge = enabled ? (options.bridge ?? getDesktopUpdaterBridge()) : undefined
  const [snapshot, setSnapshot] = useState<DesktopUpdaterSnapshot>()

  useEffect(() => {
    if (!bridge) {
      setSnapshot(undefined)
      return
    }
    let active = true
    const unsubscribe = bridge.subscribe((next) => {
      if (active) setSnapshot(next)
    })
    void bridge
      .getState()
      .then((initial) => {
        if (active) setSnapshot(initial)
      })
      .catch(() => undefined)
    return () => {
      active = false
      unsubscribe()
    }
  }, [bridge])

  const checkForUpdates = useCallback(async () => {
    if (!bridge) return undefined
    try {
      const next = await bridge.checkForUpdates()
      setSnapshot(next)
      return next
    } catch {
      return undefined
    }
  }, [bridge])

  const cancelDownload = useCallback(async () => {
    if (!bridge) return undefined
    try {
      const next = await bridge.cancelDownload()
      setSnapshot(next)
      return next
    } catch {
      return undefined
    }
  }, [bridge])

  const installAndRestart = useCallback(async () => {
    if (!bridge) return undefined
    try {
      const next = await bridge.installAndRestart()
      setSnapshot(next)
      return next
    } catch {
      return undefined
    }
  }, [bridge])

  const openManualInstaller = useCallback(async () => {
    if (!bridge) return
    await bridge.openManualInstaller().catch(() => undefined)
  }, [bridge])

  const openReleasePage = useCallback(async () => {
    if (!bridge) return
    await bridge.openReleasePage().catch(() => undefined)
  }, [bridge])

  const kind = snapshot?.state.kind
  return {
    available: bridge !== undefined,
    snapshot,
    checking: kind === 'checking',
    installing: kind === 'checking-busy' || kind === 'installing',
    checkForUpdates,
    cancelDownload,
    installAndRestart,
    openManualInstaller,
    openReleasePage,
  }
}
