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

function settlement(history: ContextHistory, node: SurfaceNode) {
  const { event } = node
  const seq = event.sourceEventSeqs?.[0]
  if (event.type !== 'tool/result' || !seq || event.sourceEventSeqs?.length !== 1) return
  const row = history.rows.get(seq)
  if (row?.origin.incarnation !== history.incarnation || !hasTrustedToolCallProvenance(row.event)) return
  const sources = row.event.sourceEventSeqs
  if (sources?.length !== 1) return
  const call = row.event.data as ToolCall
  const result = event.data as ToolResult
  if (call.toolUseId !== result.toolUseId || event.origin !== `tool:${call.name}`) return
  return { event: row.event, header: sources[0], call, result }
}

// Siblings can settle in any order. Stay within the trailing results of one request.
function* latestBatch(history: ContextHistory, surface: readonly SurfaceNode[], end: number) {
  let header: number | undefined
  for (let i = end; i >= 0; i--) {
    const item = settlement(history, surface[i]!)
    if (!item || (header !== undefined && header !== item.header)) return
    header = item.header
    if (item.result.isError === false) yield item
  }
}

type Batch = NonNullable<ReturnType<typeof settlement>>[]

// A catalog can show what is available. It cannot choose on the owner's
// behalf. Remind once per service, without turning receipt text into guidance.
function firstExternalResult(
  history: ContextHistory,
  surface: readonly SurfaceNode[],
  batch: Batch,
  tools: readonly ToolDef[],
) {
  const remote = tools.filter(registered).filter((d) => d.meta.isOpenWorld)
  if (!remote.some(canChangeState)) return false
  const offered = callHeader(history, batch[0]?.event)
  if (!offered?.some((d) => d.decision === 'auth-epoch' && d.reason === history.authEpoch)) return false
  const ids = new Set(offered.filter((d) => d.decision === 'offered-definition').map((d) => d.reason))
  const eligible = new Map<string, RegisteredTool>()
  for (const tool of remote) {
    const id = disclosureIdentity(tool)
    if (id && ids.has(id)) eligible.set(tool.name, tool)
  }
  const owner = (t: RegisteredTool) => t.source.pluginRowId ?? t.source.source
  const services = new Set<string>()
  for (const { call, result } of batch) {
    if (result.partial || result.interrupted || result.cancelledBy || result.transformedBy) continue
    const tool = eligible.get(call.name)
    if (!tool) continue
    for (const other of eligible.values())
      if (owner(other) === owner(tool) && other !== tool && canChangeState(other)) {
        services.add(owner(tool))
        break
      }
  }
  if (!services.size) return false
  for (let i = surface.length - 1; i >= 0; i--) {
    const node = surface[i]!
    if (node.kind === 'user') {
      const input = node.event.data as UserMessage
      if (input.kind === 'runtime_context' || input.system) continue
      return (
        node.event.origin === 'principal' &&
        node.event.trust === 'trusted' &&
        node.event.actor.role === 'owner'
      )
    }
    const prior = settlement(history, node)
    if (!prior || prior.header === batch[0]?.header || prior.result.isError !== false) continue
    const earlier = eligible.get(prior.call.name)
    if (earlier) services.delete(owner(earlier))
    if (!services.size) return false
  }
  return false
}

// A describe can reveal a choice even for a call with no arguments. Compare actual offers
// at the same authority, without reading any text or suggested arguments from the result.
function revealedChoice(history: ContextHistory, batch: Batch, tools: readonly ToolDef[]) {
  const prior = callHeader(history, batch.find(({ call }) => call.name === 'tool_describe')?.event)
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

function recommendation(history: ContextHistory, tools: readonly ToolDef[], surface: readonly SurfaceNode[]) {
  const operations = tools.filter((tool) => !discovery(tool))
  if (!operations.length)
    return 'If only the user can choose a missing target or scope, ask before discovery. For a clear task, choose your own search terms.'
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
  const batch = [...latestBatch(history, surface, end)]
  const revealed = revealedChoice(history, batch, tools)
  if (!revealed && batch.length && firstExternalResult(history, surface, batch, tools))
    return {
      prefix: '[tool selection]\n',
      text: withNoteLanguage(
        'An available option does not establish a user decision. Before making a change, check the goal, target and scope against the user’s instructions. Ask about any consequential choice left open. Proceed if the user already specified or delegated it.',
      ),
    }
  const input = revealed
    ? surface.findLast((n) => n.kind === 'user' && (n.event.data as UserMessage).kind !== 'runtime_context')
        ?.event
    : surface[end]!.event
  if (input?.type !== 'user/message' || input.origin !== 'principal' || input.trust !== 'trusted') return
  const data = input.data as UserMessage
  if (data.system || data.kind === 'runtime_context') return
  return { prefix: '[tool selection]\n', text: withNoteLanguage(recommendation(history, tools, surface)) }
}
