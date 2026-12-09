import { redactSecrets, type ToolMeta, type ToolResult } from '@agnes/extension-api'

type Channel = 'file' | 'exec' | 'egress' | 'tool'
type Denial = { code: string; policyId: string | null; channel: Channel; reason: string }

export function toolChannel(name: string, meta: ToolMeta | undefined): Channel {
  if (meta?.commandArg || name === 'shell' || name === 'pty_send') return 'exec'
  if (meta?.outward || name === 'web_fetch' || name === 'web_search') return 'egress'
  return meta?.paths?.length ? 'file' : 'tool'
}

export function policyDenial(
  code: string,
  policyId: string | null,
  channel: Channel,
  message: string,
  exitCode?: number,
): ToolResult {
  const reason = redactSecrets(message)
  const denial: Denial = { code, policyId, channel, reason }
  const structured = exitCode === undefined ? denial : { ...denial, exitCode, exit_code: exitCode }
  return {
    isError: true,
    structured,
    details: structured,
    content: [{ type: 'text', text: reason }],
  }
}

/** Consume diagnostic codes emitted by the file/network boundary or the confined exec backend.
 * A process-level permission error cannot identify which policy (if any) made the decision. */
export function channelResult(result: ToolResult, channel: Channel): ToolResult {
  if (!result.isError) return result
  const fields = result.structured as Record<string, unknown> | undefined
  const details = result.details as Record<string, unknown> | undefined
  const code = fields?.code ?? details?.code
  if (code === 'E_FS_DENIED' || code === 'FS_DENIED')
    return policyDenial(
      code,
      'workspace-path',
      channel,
      'Workspace file policy denied this operation. Choose an allowed path.',
    )
  if (channel === 'egress' && code === 'WEB_BLOCKED_URL')
    return policyDenial(
      code,
      'public-web',
      channel,
      'Public network policy refused this destination. Choose an allowed public URL.',
    )
  if (channel !== 'exec') return result
  const evidence = fields?.sandbox_denial ?? details?.sandbox_denial
  const status = fields?.exitCode ?? fields?.exit_code ?? details?.exitCode ?? details?.exit_code
  const exitCode = typeof status === 'number' && Number.isSafeInteger(status) ? status : undefined
  if (evidence === 'sandbox-policy' || evidence === 'sigsys')
    return policyDenial(
      'POLICY_DENIED',
      'process-sandbox',
      channel,
      'The confined process reported a sandbox denial. Choose an operation allowed by the sandbox policy.',
      exitCode,
    )
  const processPermission =
    code === 'SHELL_EXIT' &&
    typeof fields?.stderr === 'string' &&
    /(?:^|: )(?:Permission denied|Operation not permitted)[.\r]?$/im.test(fields.stderr)
  if (evidence === 'permission' || code === 'EACCES' || code === 'EPERM' || processPermission)
    return policyDenial(
      typeof code === 'string' ? code : 'EACCES',
      null,
      channel,
      'The process reported a permission error. Check filesystem permissions and the active sandbox policy.',
      exitCode,
    )
  return result
}
