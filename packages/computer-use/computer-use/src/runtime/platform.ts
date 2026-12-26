import type {
  CuaProvider,
  NativeAuthority,
  NativeChannel,
  ProviderCapabilities,
  summarizeCapabilities,
} from '@agnes/cua'
import type { CuaOperation } from '@agnes/cua/protocol'
import type { Call, LaunchSpec, Lease, Principal } from '@agnes/cua-contract'
import type { ActionReviewCall, ActionReviewPort } from '@agnes/extension-api/action-review'
import type { CatalogEntry } from './catalog.js'
import type { desktopApproval } from './desktop-approval.js'
import type { HandoffControl, HandoffControlStore, HandoffViewer } from './handoff-control.js'
import type { HandoffStore } from './handoffs.js'
import type { SessionHistory } from './history.js'
import type { MethodDevice } from './method-review.js'
import type { BindingOptions } from './owners.js'

export interface SessionScope {
  report: Parameters<ActionReviewPort['prepare']>[4]
  options: BindingOptions
  profile: string
  identity: Pick<ActionReviewPort, 'generation' | 'instanceId' | 'integrity'>
  id: ActionReviewCall
  op: CuaOperation
  current(): boolean
  stop(): void
}

export interface DesktopSession {
  methods: MethodDevice
  summary: boolean
  owns(id: ActionReviewCall): boolean
  parked(): boolean
  describe?(id: ActionReviewCall, seq: number): void
  handoff?(key: string, toolUseId: string, signal: AbortSignal): Promise<unknown>
  close(): Promise<void>
}

export interface DesktopPlatform {
  systemInput?(): boolean
  platform: 'darwin' | 'win32'
  actionCatalog?: NonNullable<CuaProvider['actionCatalog']>
  afterHandoff(profile: string, id: ActionReviewCall, seq: number): boolean
  acquire(scope: SessionScope, signal: AbortSignal): Promise<DesktopDevice>
  diagnostics?: {
    select(): { local: boolean; sample: string }
    open(scope: SessionScope, signal: AbortSignal): Promise<DesktopSession>
  }
}

type Approval = Pick<
  ReturnType<typeof desktopApproval>,
  | 'mode'
  | 'current'
  | 'preflight'
  | 'grantRevision'
  | 'clipboard'
  | 'launch'
  | 'confirm'
  | 'handoffViewer'
  | 'releasePresenter'
>
export type SessionHandoffs = HandoffControlStore & Pick<HandoffStore, 'park'> & { close(): void }
export type DesktopStatus = Parameters<typeof summarizeCapabilities>[1] & { ready: boolean }

// Only the verified installation can supply these ports. No native path, launch credential
// or endpoint is accepted from a tool request or stored in a reviewed operation.
export interface DesktopDevice {
  target: LaunchSpec
  epoch: number
  capabilities: ProviderCapabilities
  approval: Approval | undefined
  inspect(): DesktopStatus
  provider(authority: NativeAuthority, onExit: () => void, onTargetLost: () => void): CuaProvider
  catalog(op: CuaOperation<'listApps' | 'findApps'>, signal: AbortSignal): Promise<CatalogEntry[]>
  feedback(channel: NativeChannel): {
    begin(lease: Lease, turn: AbortSignal): Promise<void>
    end(): void
  }
  history(visible: (p: Principal) => boolean, allowed: (app: string) => boolean): SessionHistory
  handoffs(
    revision: (call: Call, app: string) => number,
    seq: (tool: string) => number | undefined,
  ): SessionHandoffs
  control(
    toolUseId: string,
    retired: { lease: Lease; has(ref: string): boolean },
    readable: () => boolean,
  ): HandoffControl & { viewer: HandoffViewer | undefined }
  release(): void
}
