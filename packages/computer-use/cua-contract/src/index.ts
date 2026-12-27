import type { nativeProtocol } from './manifest.js'
import type { ConnectionPeer, DeviceSource } from './ports.js'
import type { VisualFeedbackAction } from './visual.js'

export type * from './lifecycle.js'
export type * from './manifest.js'
export type {
  ConnectionPeer,
  DeviceCapabilities,
  DeviceFeature,
  DeviceInspection,
  DeviceSource,
} from './ports.js'
export type * from './visual.js'
export const policyVersion = 'agh-native.v1.6' as const
export type Mode = 'app' | 'step'
export type Way = 'background' | 'restore' | 'focus' | 'system_input'
export type Ref = string
export type FeedbackControl =
  | { method: 'turn.begin' | 'feedback.preference'; turn: Ref; animation: boolean }
  | { method: 'turn.end' | 'feedback.keepAlive'; turn: Ref }
export type Method =
  | FeedbackControl['method']
  | 'hello'
  | 'open'
  | 'operate'
  | 'cancel'
  | 'revoke'
  | 'close'
  | 'ping'
  | 'guide.present'
  | 'guide.dismiss'
  | 'permission.probe'
export type Header = {
  v: typeof nativeProtocol
  connection: string
  seq: number
  requestId: string
  method: Method
  leaseId?: string
  actionId?: string
  timeoutMs: number
}
export type WireFrame =
  | { kind: 'request'; header: Header; payload: Json }
  | { kind: 'response'; requestId: Ref; seq: number; ok: true; payload: Json }
  | {
      kind: 'response'
      requestId: Ref
      seq: number
      ok: false
      code: Failure
      phase: string
      retryableRead: false
    }
  | {
      kind: 'event'
      streamSeq: number
      epoch: number
      topic: 'cue' | 'activity' | 'permission' | 'visual'
      payload: Json
    }
  | { kind: 'cancelAck'; requestId: Ref; seq: number; result: StopResult }
export type Platform = 'darwin' | 'win32' | 'linux'
export type Backend = 'macos' | 'windows' | 'x11' | 'wayland' | 'xwayland'
export type Call = Readonly<{
  actor: Ref
  profile: Ref
  generation: Ref
  device: Ref
  desktop: Ref
  rootId: Ref
  session: Ref
  lane: Ref
  toolUseId: Ref
  cancelEpoch: number
  definitionFingerprint: Ref
  permissionMode: Mode
}>
export type Lease = Readonly<{ id: Ref; connection: Ref; epoch: number; ttlMs: number }>
export type Json = null | boolean | string | number | Json[] | { [key: string]: Json }
export type StopResult = { epoch: number; inFlight: readonly Ref[]; cleanup: 'clear' | 'unknown' | 'failed' }
export type LaunchSpec = {
  platform: Platform
  arch: 'x64' | 'arm64'
  device: Ref
  desktop: Ref
  helperBuild: Ref
  manifestDigest: Ref
  protocol: typeof nativeProtocol
}
export interface Provider {
  readonly platform: Platform
  connect(spec: LaunchSpec, signal: AbortSignal): Promise<Connection>
}
/** Evidence of the action set observed on the original lease, never a grant. */
export type ActionBinding = Readonly<{ actionRef: string; schemaRevision: string }>
/** A reviewed method call. The {method, params} JSON is signed intact by the paired launcher. */
export type MethodCall = Partial<ActionBinding> & {
  // Only a Host-issued screenshot may target the consent-bound private store.
  // The isolated debug receiver also needs a separate signed purpose.
  destination?: 'history' | 'sample'
  /** Private, authenticated limit on one macOS getState result, in encoded UTF-8 bytes. */
  stateBytes?: number
  /** One reviewed application show may reopen when no windows remain. */
  allowReopen?: true
  /** This move may reveal AX alternate UI only. No pointer event is authorized. */
  semanticHover?: true
  /** Only an independently verified plain-text menu command may run. */
  menuPaste?: true
  toolUseId: string
  request: string
  grantRevision: number
  cancelEpoch: number
  operationId: string
  permit: string
}
/** Local validation scope for one reviewed call. Never part of MethodCall or the signed frame. */
export type OperationView<M extends string = string> = Readonly<{
  platform: 'darwin' | 'win32'
  systemInput?: readonly M[]
  directedScroll?: boolean
  expandedState?: boolean
  statePages?: boolean
}>
export interface Connection {
  /** Only a verified execution handshake can supply a live peer. */
  readonly peer?: ConnectionPeer
  readonly device?: DeviceSource
  operate(lease: Lease, op: MethodCall, signal: AbortSignal, view?: OperationView): Promise<unknown>
  feedback?(lease: Lease, control: FeedbackControl): Promise<void>
  /** Subscribe to authorized visual feedback instructions emitted by the helper. */
  onVisual?(listener: (event: VisualFeedbackAction) => void): () => void
  open(ctx: Call, signal: AbortSignal): Promise<Lease>
  interrupt(
    scope: { leaseId: Ref; actionId?: Ref; epoch: number },
    reason: 'cancel' | 'revoke',
    controlSignal: AbortSignal,
  ): Promise<StopResult>
  close(lease: Lease, controlSignal: AbortSignal): Promise<StopResult>
  dispose(): Promise<void>
}
export interface Registry {
  register(provider: Provider): void
  resolve(target: Platform): Provider
  seal(): void
}
export type GrantTerm = Readonly<{ lifetime: 'session'; session: Ref } | { lifetime: 'persistent' }>
export type GrantOptions = Readonly<{
  canPersist: boolean
  selected: GrantTerm['lifetime']
}>
export const desktopDefaults = {
  permissionMode: 'app',
  allowSystemInput: false,
  allowClipboard: false,
  defaultAppLifetime: 'persistent',
} as const
export type GrantScope = Readonly<
  {
    readModes: readonly string[]
    destinations: readonly string[]
  } & ({ mode: 'app'; operations: 'all' } | { mode: 'step'; operations: 'ordinary' })
>
export type Failure =
  | 'DENIED'
  | 'BLOCKED'
  | 'CANCELLED'
  | 'STALE_TARGET'
  | 'CONTROL_LOST'
  | 'EXPIRED_PLAN'
  | 'STALE_REVIEW'
  | 'USER_BUSY'
  | 'RESOURCE_BUSY'
  | 'CAPTURE_LIMIT'
  | 'CAPTURE_ENUMERATION_FAILED'
  | 'CAPTURE_FAILED'
  | 'ENCODE_FAILED'
  | 'DESKTOP_QUEUE_TIMEOUT'
  | 'UNSUPPORTED'
  | 'PERMISSION_REQUIRED'
  | 'UNKNOWN_OUTCOME'
  | 'PARTIAL'
  | 'READBACK_FAILED'
  | 'VERIFY_REQUIRED'
  | 'CLEANUP_FAILED'
  | 'NOT_RUNNING'
  | 'AMBIGUOUS'
  | 'WINDOW_NOT_EXPOSED'
  | 'WINDOW_UNAVAILABLE'
  | 'WINDOW_CHANGED'
  | 'STALE_SNAPSHOT'
  | 'BACKGROUND_RESTORE_UNAVAILABLE'
  | 'UNVERIFIED'
  | 'LOGIN_REQUIRED'
  | 'SENSITIVE'
  | 'UNAVAILABLE'
  | 'INVALID_REQUEST'
  | 'TIMEOUT'
export type Principal = Readonly<{ actor: Ref; profile: Ref; session: Ref; lane: Ref; generation: Ref }>
export type Handoff = Readonly<{
  id: Ref
  owner: Principal
  operationId: Ref
  appIdentity: Ref
  targetDigest: Ref
  continuationRef: Ref
  reason: 'login' | 'verification' | 'user_action'
  expiresAt: string
  cancelEpoch: number
  revision: number
  wakeBinding?: Ref
  state: 'waiting_for_user' | 'paused' | 'resuming' | 'cancelled' | 'expired' | 'revoked' | 'completed'
}>
export type ProviderFactory = () => Provider
export type ConformanceSuite = (factory: ProviderFactory, spec: LaunchSpec) => Promise<void>
export type GrantState = Readonly<
  { revision: number } & (
    | { access: 'granted'; identity: Ref; scope: GrantScope; term: GrantTerm }
    | { access: 'missing' | 'denied' }
  )
>
