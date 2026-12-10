import { type Context, Service } from '@agnes/cordis'
import type {
  ClientEffectCaller,
  ClientHandoffCaller,
  ClientProfileCaller,
  ClientServiceCaller,
  HostAgnesClient,
} from './service-contracts.js'

export type ClientModuleSessionChange = {
  sessionId: string
  cwd?: string
  created?: boolean
  workspaceId?: string
}

export class AgnesClientService extends Service {
  constructor(
    ctx: Context,
    readonly client: HostAgnesClient,
    readonly serviceCaller?: ClientServiceCaller,
    readonly effectCaller?: ClientEffectCaller,
    readonly profileCaller?: ClientProfileCaller,
    readonly sessionChanged?: (change: ClientModuleSessionChange) => void | Promise<void>,
    readonly handoffCaller?: ClientHandoffCaller,
  ) {
    super(ctx, 'agnes')
  }

  /** Presentation invalidation only. A failed refresh cannot undo a successful native operation. */
  notifySessionChanged(change: ClientModuleSessionChange): void {
    void Promise.resolve()
      .then(() => this.sessionChanged?.(change))
      .catch(() => {})
  }
}
