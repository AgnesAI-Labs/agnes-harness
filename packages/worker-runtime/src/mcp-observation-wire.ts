import { applyMcpRowChange } from './commands.js'
import {
  isMcpObservationId,
  isMcpObservationTicket,
  MCP_OBSERVATION_ARG,
  type McpObservationTicket,
} from './frames.js'
import { signOutMcpRow } from './mcp-sign-out.js'

const changeMethods = ['resourceMcpApply', 'resourceMcpReconnect', 'resourceMcpSignOut'] as const
type Method = (typeof changeMethods)[number]

export function isMcpChange(method: string): method is Method {
  return changeMethods.some((change) => change === method)
}

/** The supervisor passes its invitation in this child invocation's arguments. */
export function mcpObservationInvitation(args: readonly string[]): string | undefined {
  const offers = args.filter((arg) => arg.startsWith(MCP_OBSERVATION_ARG))
  if (!offers.length) return undefined
  const offer = offers[0]?.slice(MCP_OBSERVATION_ARG.length)
  if (offers.length !== 1 || !isMcpObservationId(offer)) throw new Error('invalid MCP observation invitation')
  return offer
}

export async function workerMcpChange(
  context: Parameters<typeof applyMcpRowChange>[0],
  method: Method,
  input: { serverId?: unknown; mcpObservation?: unknown },
  negotiated: boolean,
) {
  const { serverId, mcpObservation } = input
  if (typeof serverId !== 'string') throw new TypeError('invalid MCP row request')
  let ticket: McpObservationTicket | undefined
  if (negotiated) {
    if (isMcpObservationTicket(mcpObservation)) ticket = mcpObservation
    else if (method !== 'resourceMcpApply' || mcpObservation !== null)
      throw new TypeError('invalid MCP observation request')
  } else if (Object.hasOwn(input, 'mcpObservation')) throw new TypeError('unexpected MCP observation request')
  const slot = context.resources
  // An observation-only Apply confirms the installation against the requested snapshot reload.
  // A deferred or failed reload may have left a usable row, but cannot confirm which one should
  // survive the change that the supervisor is trying to reconcile.
  const confirmationMark =
    slot && method === 'resourceMcpApply' && mcpObservation === null ? slot.staleMarks + 1 : undefined
  const status =
    method === 'resourceMcpSignOut'
      ? await signOutMcpRow(context, serverId, ticket)
      : await applyMcpRowChange(context, serverId, method === 'resourceMcpReconnect', ticket)
  if (slot && confirmationMark !== undefined && slot.reloadedMarks < confirmationMark)
    throw new Error('MCP snapshot reload did not complete')
  if (!status) throw new Error(`MCP server ${serverId} is not part of the current snapshot`)
  if (!negotiated) return status
  const observation = context.resources?.mcpRows?.evidence?.(status)?.observation
  return { status, observation: observation ?? null }
}
