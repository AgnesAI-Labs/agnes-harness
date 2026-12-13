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

function needsInputs(tool: ToolDef) {
  const { required, properties } = tool.modelParameters ?? tool.parameters
  if (Array.isArray(required) && required.length > 0) return true
  // A literal role can be optional in JSON Schema. Only consider roles the model sees.
  const roles = registered(tool) && tool.source.action
  return !!roles && [roles.target, roles.body].some((key) => Object.hasOwn(properties ?? {}, key))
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
    return 'If only the user can supply a missing target, preference or exact wording, ask for those details together before discovery. For a concrete task, choose search terms yourself.'
  const localDraft =
    operations.some(
      ({ meta }) => !meta.isOpenWorld && !meta.outward && meta.paths?.some((p) => p.access === 'write'),
    ) &&
    surface.some(
      (n) =>
        n.kind === 'summary' &&
        history.summaries.get(n.seq)?.summary.effects.some((e) => e.executionOutcome === 'ok'),
    )
  if (localDraft)
    return 'If resuming a writing plan, use the latest instructions and receipts to find the next unfinished step. Within scope, draft from the brief without waiting for optional background. Respect the stopping point. Ask only for missing choices, facts, required sources or approval. Never invent exact wording or repeat completed or uncertain writes.'
  const choice = 'Use tools only for a necessary step. If none fits, explain the gap.'
  const write = operations.some(({ meta }) => !meta.isReadOnly && !meta.isPresentational)
  if (!write && !operations.some(needsInputs)) return choice
  const inputs = write
    ? 'Create requested drafts within scope. If only the user can supply a missing destination, exact wording or approval, ask once before calling tools. Never substitute defaults for those choices. Skip completed writes and verify uncertain ones without repeating them.'
    : 'If a required choice belongs to the user, ask for all missing choices in one reply before calling tools. Omit unspecified optional fields.'
  const lookup = operations.some(({ meta }) => meta.isReadOnly && !meta.isPresentational)
    ? ' Use an authorized lookup for missing facts or source text with a clear target.'
    : ''
  return `${choice} ${inputs}${lookup}`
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
