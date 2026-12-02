import type { ResourceOperation } from '@agnes/protocol'
import { type OperationFeedback, publishFeedback, resolveFeedback, type Translate } from '@agnes/web-ui'

/** MCP kinds that change which connections are configured, enabled and trusted. */
const MCP_SETUP_KINDS = new Set([
  '_agnes/v1/mcp.servers.create',
  '_agnes/v1/mcp.servers.update',
  '_agnes/v1/mcp.servers.remove',
  '_agnes/v1/mcp.servers.enable',
  '_agnes/v1/mcp.servers.disable',
  '_agnes/v1/mcp.servers.trust.set',
])

/** Plugins whose bundles need an MCP connection show it as set up or not; they read again. */
function announceMcpSetupChange(operation: ResourceOperation): void {
  if (operation.state === 'succeeded' && MCP_SETUP_KINDS.has(operation.kind))
    window.dispatchEvent(new Event('agnes:plugins-invalidated'))
}

export type ResourceCompletion = { message: string; effect?: OperationFeedback['effect'] }
export function reportResourceCompleted(
  operation: ResourceOperation,
  t: Translate,
  completion?: ResourceCompletion,
): void {
  if (operation.state !== 'succeeded') return
  if (operation.kind === '_agnes/v1/skills.refresh') resolveFeedback('skill-folders')
  if (['_agnes/v1/mcp.servers.enable', '_agnes/v1/mcp.servers.remove'].includes(operation.kind))
    resolveFeedback(`resource:${operation.target}`)
  publishFeedback({
    id: operation.operationId,
    scope: `resource:${operation.target}`,
    outcome: 'success',
    message: completion?.message ?? t('notice.succeeded'),
    ...(completion?.effect ? { effect: completion.effect } : {}),
  })
}

/** Notices belong to the page that created them; navigation also retires late completions. */
export class ResourcePageFeedback {
  #revision = 0
  readonly #scopes = new Set<string>()
  capture() {
    const revision = this.#revision
    return (
      operation: ResourceOperation,
      t: Translate,
      completion?: ResourceCompletion,
      deferSuccess = false,
    ): boolean => {
      // Even a notice the page no longer shows changed the connections other pages read.
      announceMcpSetupChange(operation)
      if (revision !== this.#revision) return false
      if (operation.state === 'succeeded') this.#scopes.add(`resource:${operation.target}`)
      if (!deferSuccess) reportResourceCompleted(operation, t, completion)
      return true
    }
  }
  completed(operation: ResourceOperation | undefined, t: Translate, message: string): void {
    if (operation) this.capture()(operation, t, { message })
  }
  clear(): void {
    this.#revision++
    for (const scope of this.#scopes) resolveFeedback(scope)
    this.#scopes.clear()
  }
}
