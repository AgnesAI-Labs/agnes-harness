import { jcs, type McpServerDefinitionInput, type McpStatus, rpcError } from '@agnes/protocol'
import type { McpRow } from './mcp.js'
import type { ResourceAuthority } from './permissions.js'

export function mcpWorkerRows(servers: Readonly<Record<string, McpRow>>) {
  return Object.values(servers).map((row) => ({
    definition: structuredClone(row.definition),
    ...(row.localStartApproval ? { localStartApproval: row.localStartApproval } : {}),
    revision: row.revision,
    desired: row.desired,
    trust: row.trust,
  }))
}

export function withToolReviews(
  prior: McpServerDefinitionInput | undefined,
  definition: McpServerDefinitionInput,
  authority: ResourceAuthority,
): McpServerDefinitionInput {
  const previous = prior?.toolReviews
  const reviews = definition.toolReviews ?? previous
  if (reviews === undefined) return definition
  if (jcs(previous ?? null) !== jcs(reviews)) {
    if (authority.admission || !authority.permissions.includes('mcp.trust'))
      throw rpcError('CAPABILITY_DENIED', { code: 'MCP_TOOL_REVIEW_AUTHORITY_REQUIRED' })
    if (prior && !onlyToolReviewsChanged(prior, { ...definition, toolReviews: reviews }))
      throw rpcError('SEMANTIC_REJECTED', { code: 'MCP_TOOL_REVIEWS_UPDATE_ONLY' })
    const byDigest = new Map(reviews.map((review) => [review.digest, review]))
    if (
      byDigest.size !== reviews.length ||
      reviews.some((review) => review.decision === 'rejected' && review.readOnly !== undefined)
    )
      throw rpcError('SEMANTIC_REJECTED', { code: 'MCP_TOOL_REVIEWS_INVALID' })
    if (
      previous?.some(
        (review) => review.decision === 'rejected' && byDigest.get(review.digest)?.decision !== 'rejected',
      )
    )
      throw rpcError('SEMANTIC_REJECTED', { code: 'MCP_TOOL_REVIEW_REJECTION_RETAINED' })
  }
  return { ...definition, toolReviews: reviews }
}

export function onlyToolReviewsChanged(
  before: McpServerDefinitionInput,
  after: McpServerDefinitionInput,
): boolean {
  const { toolReviews: was, ...restBefore } = before
  const { toolReviews: now, ...restAfter } = after
  return jcs(was ?? null) !== jcs(now ?? null) && jcs(restBefore) === jcs(restAfter)
}

/** True when two definitions differ only in `toolDisclosure` (an omitted mode is `auto`). */
export function onlyDisclosureChanged(
  before: McpServerDefinitionInput,
  after: McpServerDefinitionInput,
): boolean {
  const { toolDisclosure: was, ...restBefore } = before
  const { toolDisclosure: now, ...restAfter } = after
  return (was ?? 'auto') !== (now ?? 'auto') && jcs(restBefore) === jcs(restAfter)
}

/** True when the only change is from no credential to a plain OAuth sign-in (no client settings):
 * what runs and where it connects stay the same; only the user's sign-in is sent along. */
function onlySignInAdded(before: McpServerDefinitionInput, after: McpServerDefinitionInput): boolean {
  const { secretBinding: was, ...restBefore } = before
  const { secretBinding: now, ...restAfter } = after
  return was.kind === 'none' && jcs(now) === jcs({ kind: 'oauth' }) && jcs(restBefore) === jcs(restAfter)
}

/**
 * The journal row a create or update writes. A change to the source starts untrusted and disabled.
 * Changing how tools reach the model, recording tool reviews, or enabling OAuth sign-in preserves
 * trust, enablement and any local start approval.
 */
export function definedRow(
  /** The current row on update; a create never has one. */
  prior: McpRow | undefined,
  definition: McpServerDefinitionInput,
  revision: string,
  unavailable: McpStatus,
): McpRow {
  const reviewChanged = prior && onlyToolReviewsChanged(prior.definition, definition)
  if (
    prior &&
    (onlyDisclosureChanged(prior.definition, definition) ||
      reviewChanged ||
      onlySignInAdded(prior.definition, definition))
  )
    return {
      ...prior,
      definition,
      revision,
      ...(reviewChanged && prior.desired === 'enabled' ? { status: unavailable } : {}),
      ...(prior.localStartApproval ? { localStartApproval: revision } : {}),
    }
  return {
    definition,
    revision,
    trust: 'untrusted',
    desired: 'disabled',
    status: unavailable,
  }
}
