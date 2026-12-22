import type { HookEvent, HookRegisterOptions, Logger } from '@agnes/extension-api'
import type { HostCapabilityGrant } from '@agnes/package-manager'

const caps: Partial<Record<HookEvent, number>> = { turn_stopping: 15000, tool_result: 15000, tool_call: 3500 }

/** Author options never become Core metadata without a distribution-owned grant. */
export function hookTimeout(
  event: HookEvent,
  options: HookRegisterOptions | undefined,
  grant: HostCapabilityGrant | undefined,
  log: Logger,
): number | undefined {
  const request = options?.timeoutMs
  if (request === undefined) return undefined
  const cap = caps[event]
  const limit = grant?.hookTimeoutMs
  if (
    limit !== undefined &&
    Number.isFinite(limit) &&
    limit > 0 &&
    Number.isFinite(request) &&
    request > 0 &&
    cap !== undefined
  )
    return Math.min(request, limit, cap)
  try {
    log.warn('hook-timeout-ignored', { event })
  } catch {
    /* advisory */
  }
  return undefined
}
