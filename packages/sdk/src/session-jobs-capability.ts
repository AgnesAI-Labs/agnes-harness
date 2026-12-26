import { META_KEY, rpcError } from '@agnes/protocol'
import type { InitializeInfo } from './client-types.js'
import { JsonRpcError } from './errors.js'

export const conditionalJobsReadMethod = '_agnes/v1/session.jobs.readIfChanged'
const negotiated = new WeakSet<InitializeInfo>()

/** Capture the actual initialize reply before exposing its editable capabilities. */
export function captureJobsReadCapability(info: InitializeInfo): InitializeInfo {
  const meta = info.capabilities._meta as { [META_KEY]?: { jobsReadIfChanged?: unknown } } | undefined
  if (meta?.[META_KEY]?.jobsReadIfChanged === true) negotiated.add(info)
  return info
}

export function supportsConditionalJobsRead(info: InitializeInfo): boolean {
  return negotiated.has(info)
}

export function requireJobsReadCapability(method: string, info: InitializeInfo | undefined): void {
  if (method === conditionalJobsReadMethod && (!info || !negotiated.has(info)))
    throw new JsonRpcError(rpcError('CAPABILITY_DENIED'))
}
