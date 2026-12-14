import type { RejectedBeforeEffectError } from '@agnes/core'

const replyCode = (error: unknown): unknown =>
  error !== null && typeof error === 'object' ? (error as { code?: unknown }).code : undefined

/**
 * The daemon's management handlers refuse malformed requests with `INVALID_PARAMS` while validating
 * them, before they read or change anything, and the supervisor forwards that code as the reply's
 * `code`. Only that exact code is read as "nothing happened"; every other failure stays uncertain.
 */
export function refusedForParameters(
  operation: string,
): (error: unknown) => RejectedBeforeEffectError | undefined {
  return (error) =>
    replyCode(error) === 'INVALID_PARAMS'
      ? {
          code: 'INVALID_PARAMS',
          message: `${operation} refused the request before changing anything: its parameters are invalid for this action. Check the action's required fields and retry.`,
        }
      : undefined
}

/**
 * The codes the daemon's mcp_manage handler (`supervisor/mcp-manage-requests.ts`) raises only while it
 * checks a request, before it saves a receipt or changes a server, each with the step that gets past
 * it. A code it can also raise after its first write (`MCP_LOCAL_OWNER_REQUIRED`, a resource-control
 * failure) is not listed and stays uncertain.
 */
const MCP_REFUSALS: Readonly<Record<string, string>> = Object.freeze({
  MCP_DEFINITION_CONFLICT:
    'a server with this serverId is already registered with a different definition. Inspect it with list or status, or prepare it under a different serverId.',
  MCP_EXECUTABLE_NOT_FOUND:
    "the stdio executable was not found as an executable file. A bare command name is looked up on the AGH daemon's PATH; a path must be absolute and is checked as given. Check that the executable exists and is executable at that path, or install it first.",
  MCP_DEPLOYMENT_POLICY_DENIED:
    "this AGH deployment's MCP policy does not allow this executable. Use an allowed executable, or ask the user to change the deployment policy.",
  MCP_CREDENTIALS_USE_AGH_SETTINGS:
    'credentials cannot be set through mcp_manage. Prepare with secretBinding none and ask the user to add the credential in AGH Settings → MCP.',
  MCP_TOOL_REVIEW_AUTHORITY_REQUIRED:
    'tool definitions are reviewed by an administrator in AGH Settings → MCP. Leave toolReviews out of connection proposals.',
  MCP_PROPOSAL_LIMIT: 'too many proposals are open. Commit or cancel the ones already prepared, then retry.',
  MCP_REQUEST_LIMIT: 'too many mcp_manage requests are in progress. Wait for them to finish, then retry.',
  MCP_REQUEST_NOT_FOUND:
    'no proposal with this proposalId exists. Use the proposalId prepare returned, or prepare again.',
  MCP_REQUEST_BUSY: 'another request is committing this proposal. Check it with status instead of retrying.',
  MCP_PROPOSAL_EXPIRED:
    'this proposal expired before it was committed. Prepare it again, then commit the new proposalId.',
})

/** mcp_manage reads its parameter refusal and the daemon's own pre-write refusals as "nothing happened". */
export function mcpManageRefusal(error: unknown): RejectedBeforeEffectError | undefined {
  const parameters = refusedForParameters('mcp_manage')(error)
  if (parameters) return parameters
  const code = replyCode(error)
  if (typeof code !== 'string' || !Object.hasOwn(MCP_REFUSALS, code)) return undefined
  return {
    code,
    message: `mcp_manage refused the request before changing anything (${code}): ${MCP_REFUSALS[code]}`,
  }
}
