export interface DesktopUpdateNotes {
  readonly en: readonly string[]
  readonly 'zh-CN': readonly string[]
}

export type DesktopUpdaterState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'checking' }
  | {
      readonly kind: 'up-to-date'
      readonly latestVersion: string
      readonly releaseUrl: string | null
    }
  | {
      readonly kind: 'downloading'
      readonly targetVersion: string
      readonly receivedBytes: number
      readonly totalBytes: number
      readonly percent: number
      readonly notes: DesktopUpdateNotes
      readonly releaseUrl: string
    }
  | {
      readonly kind: 'ready'
      readonly targetVersion: string
      readonly notes: DesktopUpdateNotes
      readonly releaseUrl: string
      readonly assetPath: string
      readonly sha256: string
      readonly size: number
    }
  | {
      readonly kind: 'checking-busy'
      readonly targetVersion: string
      readonly notes: DesktopUpdateNotes
      readonly releaseUrl: string
    }
  | {
      readonly kind: 'blocked-busy'
      readonly targetVersion: string
      readonly activeCount: number
      readonly runningCount: number
      readonly waitingCount: number
      readonly reason: string
      readonly notes: DesktopUpdateNotes
      readonly releaseUrl: string
    }
  | {
      readonly kind: 'installing'
      readonly targetVersion: string
      readonly notes: DesktopUpdateNotes
      readonly releaseUrl: string
    }
  | {
      readonly kind: 'manual-required'
      readonly targetVersion: string
      readonly reason: string
      readonly assetPath: string
      readonly notes: DesktopUpdateNotes
      readonly releaseUrl: string
    }
  | {
      readonly kind: 'error'
      readonly code: string
      readonly message: string
      readonly retryable: boolean
      readonly releaseUrl: string | null
      readonly targetVersion: string | null
    }

export interface DesktopUpdaterSnapshot {
  readonly currentVersion: string
  readonly currentCommit: string | null
  readonly platform: string
  readonly arch: string
  readonly channel: 'latest'
  readonly lastCheckedAt: string | null
  readonly state: DesktopUpdaterState
}

export interface DesktopUpdaterBridge {
  readonly getState: () => Promise<DesktopUpdaterSnapshot>
  readonly checkForUpdates: () => Promise<DesktopUpdaterSnapshot>
  readonly cancelDownload: () => Promise<DesktopUpdaterSnapshot>
  readonly installAndRestart: () => Promise<DesktopUpdaterSnapshot>
  readonly openManualInstaller: () => Promise<void>
  readonly openReleasePage: () => Promise<void>
  readonly subscribe: (listener: (snapshot: DesktopUpdaterSnapshot) => void) => () => void
  readonly onNavigateDiagnostics: (listener: () => void) => () => void
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

const BRIDGE_METHODS = [
  'getState',
  'checkForUpdates',
  'cancelDownload',
  'installAndRestart',
  'openManualInstaller',
  'openReleasePage',
  'subscribe',
  'onNavigateDiagnostics',
] as const

export function isDesktopUpdaterBridge(value: unknown): value is DesktopUpdaterBridge {
  if (!isObjectRecord(value)) return false
  return BRIDGE_METHODS.every((method) => typeof value[method] === 'function')
}

export function getDesktopUpdaterBridge(target: unknown = globalThis): DesktopUpdaterBridge | undefined {
  if (!isObjectRecord(target) || !('aghDesktopUpdater' in target)) return undefined
  const candidate = target.aghDesktopUpdater
  return isDesktopUpdaterBridge(candidate) ? candidate : undefined
}
