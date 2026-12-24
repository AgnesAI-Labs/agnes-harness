import type { Manifest, Ref, StopResult } from './index.js'
export type InstallState = 'absent' | 'verified' | 'damaged' | 'incompatible' | 'foreign' | 'unknown'
export type ServiceState = 'off' | 'provisioning' | 'starting' | 'limited' | 'ready' | 'draining' | 'failed'
export type Change = 'install' | 'upgrade' | 'repair' | 'rollback' | 'uninstall'
export type MacPermission = 'accessibility' | 'screen_capture' | 'input_monitoring'
export type PermissionState =
  | 'not_required'
  | 'unknown'
  | 'not_granted'
  | 'restricted'
  | 'restart_required'
  | 'granted'
export type PermissionSnapshot = Readonly<{
  kind: MacPermission
  state: PermissionState
  helperBuild: string
  processEpoch: number
  revision: number
  checkedAt: string
}>
export type InstallationStatus = Readonly<{
  state: InstallState
  revision: number
  installedBuild?: string
  offeredBuild?: string
  activeLeases: number
  otherOwners: number
  inFlightWrites: number
  cleanup: StopResult['cleanup']
  activeChange?: Change
}>
export type ChangeContext = Readonly<{
  requestId: Ref
  expectedRevision: number
  owner: Ref
  signal: AbortSignal
}>
export type ChangeResult =
  | { ok: true; status: InstallationStatus; changed: boolean }
  | { ok: false; code: string; status: InstallationStatus; retryable: boolean }
export interface HelperInstaller {
  inspect(signal: AbortSignal): Promise<InstallationStatus>
  verify(signal: AbortSignal): Promise<InstallationStatus>
  install(ctx: ChangeContext): Promise<ChangeResult>
  upgrade(ctx: ChangeContext): Promise<ChangeResult>
  repair(ctx: ChangeContext): Promise<ChangeResult>
  rollback(ctx: ChangeContext, authorization: Ref): Promise<ChangeResult>
  uninstall(ctx: ChangeContext, confirmation: Ref): Promise<ChangeResult>
}
export interface PlatformInstallation {
  inspect(signal: AbortSignal): Promise<InstallationStatus>
  stage(manifest: Manifest, signal: AbortSignal): Promise<Ref>
  verify(candidate: Ref, signal: AbortSignal): Promise<void>
  activate(candidate: Ref, signal: AbortSignal): Promise<Ref>
  healthCheck(candidate: Ref, signal: AbortSignal): Promise<void>
  restore(previous: Ref, signal: AbortSignal): Promise<void>
  removeOwned(installation: Ref, signal: AbortSignal): Promise<void>
}
export interface PermissionGuide {
  probe(kind: MacPermission, signal: AbortSignal): Promise<PermissionSnapshot>
  present(kind: MacPermission, gesture: Ref, signal: AbortSignal): Promise<{ guideId: Ref }>
  dismiss(guideId: Ref): Promise<void>
}
export type SystemPermission =
  | (PermissionSnapshot & { platform: 'darwin' })
  | { platform: 'win32'; kind: 'integrity' | 'interactive_desktop'; state: PermissionState; revision: number }
  | {
      platform: 'linux'
      kind: 'atspi' | 'display' | 'portal_source' | 'portal_control'
      state: PermissionState
      revision: number
      sourceEpoch?: number
    }
export type LifecycleView = Readonly<{
  enabled: boolean
  runtime: ServiceState
  installation: InstallationStatus
  permissions: readonly SystemPermission[]
  controlEpoch: number
}>
