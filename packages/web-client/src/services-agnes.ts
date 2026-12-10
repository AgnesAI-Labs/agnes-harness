import { type Context, Service } from '@agnes/cordis'
import type {
  ClientEffectCaller,
  ClientProfileCaller,
  ClientServiceCaller,
  HostAgnesClient,
} from './service-contracts.js'

export class AgnesClientService extends Service {
  constructor(
    ctx: Context,
    readonly client: HostAgnesClient,
    readonly serviceCaller?: ClientServiceCaller,
    readonly effectCaller?: ClientEffectCaller,
    readonly profileCaller?: ClientProfileCaller,
    readonly sessionChanged?: (change: {
      sessionId: string
      cwd?: string
      created?: boolean
    }) => void | Promise<void>,
  ) {
    super(ctx, 'agnes')
  }

  /** Presentation invalidation only. A failed refresh cannot undo a successful native operation. */
  notifySessionChanged(change: { sessionId: string; cwd?: string; created?: boolean }): void {
    void Promise.resolve()
      .then(() => this.sessionChanged?.(change))
      .catch(() => {})
  }
}
