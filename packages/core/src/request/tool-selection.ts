import type { Event } from '@agnes/core-common/types'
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

// A describe can reveal required inputs for the first time. Compare the actual offers
// at the same authority, without reading any text or suggested arguments from the result.
function revealedInputs(history: ContextHistory, event: Event, tools: readonly ToolDef[]) {
  if (event.type !== 'tool/result' || event.origin !== 'tool:tool_describe') return false
  const result = event.data as ToolResult
  const seq = event.sourceEventSeqs?.[0]
  const row = seq && history.rows.get(seq)
  if (
    result.isError !== false ||
    !row ||
    row.origin.incarnation !== history.incarnation ||
    !hasTrustedToolCallProvenance(row.event)
  )
    return false
  const call = row.event.data as ToolCall
  if (call.name !== 'tool_describe' || call.toolUseId !== result.toolUseId) return false
  const prior = callHeader(history, row.event)
  if (!prior?.some((d) => d.decision === 'auth-epoch' && d.reason === history.authEpoch)) return false
  const deferred = new Set(prior.filter((d) => d.decision === 'deferred-definition').map((d) => d.reason))
  for (const d of prior) if (d.decision === 'offered-definition') deferred.delete(d.reason)
  return tools.some((tool) => {
    if (tool.meta.deferLoading !== true || !registered(tool) || !needsInputs(tool)) return false
    const id = disclosureIdentity(tool)
    return id !== undefined && deferred.has(id)
  })
}

function recommendation(history: ContextHistory, tools: readonly ToolDef[], surface: readonly SurfaceNode[]) {
  const operations = tools.filter((tool) => !discovery(tool))
  if (!operations.length)
    return 'If a required choice is missing and only the user can make it, ask before discovery. For a clear task, choose your own search terms.'
  const localWriter = operations.some(
    ({ meta }) => !meta.isOpenWorld && !meta.outward && meta.paths?.some((p) => p.access === 'write'),
  )
  if (
    localWriter &&
    surface.some(
      (n) =>
        n.kind === 'summary' &&
        history.summaries.get(n.seq)?.summary.effects.some((e) => e.executionOutcome === 'ok'),
    )
  )
    return 'When resuming a writing plan, use current instructions and receipts to find the next unfinished step. Within scope, draft from the brief without waiting for optional background. Respect required sources, exact wording, relative paths, approvals and stopping points. Never repeat completed or uncertain writes.'
  const choice = 'Match the requested result, scope and units. Skip near matches.'
  const write = operations.some(({ meta }) => !meta.isReadOnly && !meta.isPresentational)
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
    'Ask once before calling if a required choice is missing and only the user can make it. Act when ready.'
  if (!write) return `${choice} ${inputs} Omit unspecified optional fields.${lookup}`
  const options = localWriter
    ? 'Draft from the brief when asked. Respect relative paths.'
    : 'Never invent facts. Use documented defaults only for options. Resolve relative paths in context.'
  return `${choice} ${inputs} ${options} Never repeat completed or uncertain writes.${lookup}`
}

export function toolSelectionNote(
  history: ContextHistory,
  tools: readonly ToolDef[],
  surface: readonly SurfaceNode[],
  rebuilt: (node: SurfaceNode) => boolean,
) {
  const latest = surface.findLast((node) => !rebuilt(node))?.event
  if (!latest) return
  const input = revealedInputs(history, latest, tools)
    ? surface.findLast((n) => n.kind === 'user' && (n.event.data as UserMessage).kind !== 'runtime_context')
        ?.event
    : latest
  if (input?.type !== 'user/message' || input.origin !== 'principal' || input.trust !== 'trusted') return
  const data = input.data as UserMessage
  if (data.system || data.kind === 'runtime_context') return
  return { prefix: '[tool selection]\n', text: withNoteLanguage(recommendation(history, tools, surface)) }
}
