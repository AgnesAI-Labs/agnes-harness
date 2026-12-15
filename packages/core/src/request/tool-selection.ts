import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import type { ToolDef } from '@agnes/extension-api'
import type { ToolCall, ToolResult, UserMessage } from '@agnes/protocol'
import { disclosureIdentity } from '../registry/tool-membership.js'
import { hasTrustedToolCallProvenance } from '../registry/tool-policy.js'
import type { RegisteredTool } from '../registry/tools.js'
import type { ContextHistory } from './context-history.js'
import { callHeader } from './header-evidence.js'
import { withNoteLanguage } from './note-language.js'

function discovery(tool: ToolDef) {
  return tool.meta.isReadOnly && (tool.name === 'tool_search' || tool.name === 'tool_describe')
}

function registered(tool: ToolDef): tool is RegisteredTool {
  return 'disclosureIssue' in tool && 'definitionFingerprint' in tool && 'source' in tool
}

// A literal role can be optional in JSON Schema. Only consider roles the model sees.
function literalInput(tool: ToolDef) {
  const roles = registered(tool) && tool.source.action
  const { properties } = tool.modelParameters ?? tool.parameters
  return !!roles && [roles.target, roles.body].some((key) => Object.hasOwn(properties ?? {}, key))
}

function needsInputs(tool: ToolDef) {
  const { required } = tool.modelParameters ?? tool.parameters
  return (Array.isArray(required) && required.length > 0) || literalInput(tool)
}

function canChangeState(tool: ToolDef) {
  return !tool.meta.isReadOnly && !tool.meta.isPresentational
}

// Siblings can settle in any order. Stay within the trailing results of one request.
function batchDescribe(history: ContextHistory, surface: readonly SurfaceNode[], end: number) {
  let header: number | undefined
  for (let i = end; i >= 0; i--) {
    const { event } = surface[i]!
    if (event.type !== 'tool/result') break
    const seq = event.sourceEventSeqs?.[0]
    const row = seq && history.rows.get(seq)
    if (!row || row.origin.incarnation !== history.incarnation || !hasTrustedToolCallProvenance(row.event))
      return
    const sources = row.event.sourceEventSeqs
    if (sources?.length !== 1 || (header !== undefined && header !== sources[0])) return
    header = sources[0]
    const call = row.event.data as ToolCall
    const result = event.data as ToolResult
    if (call.toolUseId !== result.toolUseId || event.origin !== `tool:${call.name}`) return
    if (call.name === 'tool_describe' && result.isError === false) return row.event
  }
}

// A describe can reveal a choice even for a call with no arguments. Compare actual offers
// at the same authority, without reading any text or suggested arguments from the result.
function revealedChoice(
  history: ContextHistory,
  surface: readonly SurfaceNode[],
  end: number,
  tools: readonly ToolDef[],
) {
  const prior = callHeader(history, batchDescribe(history, surface, end))
  if (!prior?.some((d) => d.decision === 'auth-epoch' && d.reason === history.authEpoch)) return false
  const deferred = new Set(prior.filter((d) => d.decision === 'deferred-definition').map((d) => d.reason))
  for (const d of prior) if (d.decision === 'offered-definition') deferred.delete(d.reason)
  return tools.some((tool) => {
    if (tool.meta.deferLoading !== true || !registered(tool)) return false
    // For declared actions, keep hidden roles out of the reminder.
    if (!needsInputs(tool) && (tool.source.action || !canChangeState(tool))) return false
    const id = disclosureIdentity(tool)
    return id !== undefined && deferred.has(id)
  })
}

function isLocalWriter(operations: readonly ToolDef[]) {
  return operations.some(
    ({ meta }) => !meta.isOpenWorld && !meta.outward && meta.paths?.some((p) => p.access === 'write'),
  )
}

function isResumingWritingPlan(
  history: ContextHistory,
  tools: readonly ToolDef[],
  surface: readonly SurfaceNode[],
) {
  const operations = tools.filter((tool) => !discovery(tool))
  return (
    isLocalWriter(operations) &&
    surface.some(
      (n) =>
        n.kind === 'summary' &&
        history.summaries.get(n.seq)?.summary.effects.some((e) => e.executionOutcome === 'ok'),
    )
  )
}

/**
 * Static tool-selection guidance folded into the fixed system prefix (`toolGuidance`), so ordinary
 * turns never append an ephemeral request-only `[tool selection]` tail message that would break
 * automatic prefix KV-caching between step 1 and step 2.
 *
 * Intentionally coarse-grained (read-only vs literal-delivery vs general write) so disclosing an
 * additional read-only or ordinary write tool via `tool_describe` keeps the cached system prompt
 * stable.
 */
export function staticToolSelectionGuidance(tools: readonly ToolDef[]): string {
  const operations = tools.filter((tool) => !discovery(tool))
  const readOnly = tools.every((t) => t.meta.isReadOnly && !t.meta.isDestructive)
  const lookup = ' Use an authorized lookup for missing facts.'
  if (readOnly)
    return (
      'Skip near matches. Ask once before discovery or dependent calls if only the user can supply a missing required choice. Omit unspecified optional fields.' +
      lookup
    )
  if (operations.some(literalInput))
    return (
      'Create requested drafts from the brief. For literal delivery use the chosen destination and exact wording from the user or verified source. Defaults cannot supply either or grant approval.' +
      lookup
    )
  return (
    'Skip near matches. Ask once before dependent calls if only the user can supply a missing required choice. Draft from the brief when asked; use documented defaults only for options and respect relative paths.' +
    lookup
  )
}

function recommendation(history: ContextHistory, tools: readonly ToolDef[], surface: readonly SurfaceNode[]) {
  const operations = tools.filter((tool) => !discovery(tool))
  if (!operations.length)
    return 'If only the user can choose a missing target or scope, ask before discovery. For a clear task, choose your own search terms.'
  const localWriter = isLocalWriter(operations)
  if (isResumingWritingPlan(history, tools, surface))
    return 'When resuming a writing plan, use current instructions and receipts to find the next unfinished step. Within scope, draft from the brief without waiting for optional background. Respect required sources, exact wording, relative paths, approvals and stopping points. Never repeat completed or uncertain writes.'
  const choice = 'Check the requested outcome first. Skip near matches even if the arguments fit.'
  const write = operations.some(canChangeState)
  if (!write && !operations.some(needsInputs)) return choice
  const lookup = operations.some(({ meta }) => meta.isReadOnly && !meta.isPresentational)
    ? ' Use an authorized lookup for missing facts or named sources.'
    : ''
  // An operation without a read-only guarantee need not be a delivery tool.
  if (operations.some(literalInput))
    return (
      'Create requested drafts from the brief. For literal delivery use the chosen destination and exact wording from the user or their verified source. Defaults cannot supply either or grant approval. Ask once for missing decisions before acting. Never repeat completed or uncertain writes.' +
      lookup
    )
  const inputs =
    'Ask once before dependent calls if only the user can supply a missing required choice. Use known details.'
  if (!write) return `${choice} ${inputs} Omit unspecified optional fields.${lookup}`
  const options = localWriter
    ? 'Draft from the brief when asked. Respect relative paths.'
    : 'Never invent facts. Use documented defaults only for options. Resolve relative paths in context.'
  return `${choice} ${inputs} ${options}${lookup}`
}

export function toolSelectionNote(
  history: ContextHistory,
  tools: readonly ToolDef[],
  surface: readonly SurfaceNode[],
  rebuilt: (node: SurfaceNode) => boolean,
) {
  const end = surface.findLastIndex((node) => !rebuilt(node))
  if (end < 0) return
  const revealed = revealedChoice(history, surface, end, tools)
  const resuming = !revealed && isResumingWritingPlan(history, tools, surface)
  if (!revealed && !resuming) return
  const input = revealed
    ? surface.findLast((n) => n.kind === 'user' && (n.event.data as UserMessage).kind !== 'runtime_context')
        ?.event
    : surface[end]!.event
  if (input?.type !== 'user/message' || input.origin !== 'principal' || input.trust !== 'trusted') return
  const data = input.data as UserMessage
  if (data.system || data.kind === 'runtime_context') return
  return { prefix: '[tool selection]\n', text: withNoteLanguage(recommendation(history, tools, surface)) }
}
