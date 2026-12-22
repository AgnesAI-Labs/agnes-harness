import type { UINode, UITurn } from '@agnes/protocol'
import { interactionToolPresentation } from '@agnes/web-ui/conversation'

const demoPrefix = '[Demo model — local, deterministic, no API key] Tool result: '

type Assistant = Extract<UINode, { kind: 'assistant' }>
// Keep raw matching values to detect in-place edits; only the tool name determines interaction eligibility.
type MatchInput = {
  id: string
  kind: UINode['kind']
  preceding: string | undefined
  name?: string
  text?: string | undefined
}
type Echoes = { echoIds: Set<string>; rawEchoes: Map<string, string[]> }
type History = Echoes & {
  inputs: MatchInput[]
  firstById: Map<string, number>
  lastToolId: string | undefined
  previews: Map<string, number>
  suffixes?: Suffix
}
type Snapshot = {
  history: History
  tail: { id: string; text: string; toolId: string | undefined } | undefined
}

function matches(input: MatchInput, node: UINode | undefined) {
  if (node?.id !== input.id || node.kind !== input.kind) return false
  if (node.kind === 'tool') return node.name === input.name && node.resultPreview === input.text
  return node.kind !== 'assistant' || node.text === input.text
}

function indexHistory(nodes: readonly UINode[], end: number): History {
  const inputs: MatchInput[] = []
  const firstById = new Map<string, number>()
  const previews = new Map<string, number>()
  let lastToolId: string | undefined
  for (const node of nodes) {
    if (inputs.length === end) break
    const { id, kind } = node
    const input: MatchInput = { id, kind, preceding: lastToolId }
    if (!firstById.has(id)) firstById.set(id, inputs.length)
    if (node.kind === 'assistant') input.text = node.text
    if (node.kind === 'tool') {
      lastToolId = id
      input.name = node.name
      input.text = node.resultPreview
      if (node.resultPreview && interactionToolPresentation(node)) {
        const preview = node.resultPreview.trim()
        if (!previews.has(preview)) previews.set(preview, inputs.length)
      }
    }
    inputs.push(input)
  }
  return { inputs, firstById, lastToolId, previews, echoIds: new Set(), rawEchoes: new Map() }
}

type Suffix = { index?: number; children?: Map<string, Suffix> }

// Nested markers can all start a match. Share their tails instead of hashing every overlapping suffix.
function demoSuffixes(previews: ReadonlyMap<string, number>) {
  const root: Suffix = {}
  for (const [preview, index] of previews) {
    let suffix = root
    for (const part of preview.replace(/\s+/g, ' ').split('Tool result: ').reverse()) {
      suffix.children ??= new Map<string, Suffix>()
      let child = suffix.children.get(part)
      if (!child) {
        child = {}
        suffix.children.set(part, child)
      }
      suffix = child
    }
    suffix.index ??= index
  }
  return root
}

function firstDemoMatch(root: Suffix, text: string, exact: number | undefined) {
  const parts = text.replace(/\s+/g, ' ').split('Tool result: ')
  parts.shift()
  let suffix = root
  let first = exact
  for (const part of parts.reverse()) {
    const child = suffix.children?.get(part)
    if (!child) break
    if (child.index !== undefined && (first === undefined || child.index < first)) first = child.index
    suffix = child
  }
  return first
}

function echoTool(history: History, node: Assistant) {
  const demo = node.text.startsWith(demoPrefix)
  // Fold raw demo receipts, including business JSON, into the tool's existing details.
  if (demo) {
    const first = history.firstById.get(node.id)
    const preceding = first === undefined ? history.lastToolId : history.inputs[first]?.preceding
    if (preceding !== undefined) return preceding
  }
  if (!history.previews.size) return undefined
  const text = node.text.trim()
  let index = history.previews.get(text)
  if (demo && index !== 0) {
    history.suffixes ??= demoSuffixes(history.previews)
    index = firstDemoMatch(history.suffixes, text, index)
  }
  return index === undefined ? undefined : history.inputs[index]?.id
}

function withTail(history: History, tail: Snapshot['tail']): Echoes {
  if (tail?.toolId === undefined) return history
  const echoIds = new Set(history.echoIds).add(tail.id)
  const rawEchoes = new Map(history.rawEchoes)
  rawEchoes.set(tail.toolId, [...(rawEchoes.get(tail.toolId) ?? []), tail.text])
  return { echoIds, rawEchoes }
}

function messageHistory(nodes: readonly UINode[], end: number, previous?: Snapshot) {
  if (previous) {
    const { history, tail } = previous
    const { inputs, lastToolId } = history
    const next = nodes[inputs.length]
    const append =
      end === inputs.length + 1 &&
      next?.kind === 'assistant' &&
      tail !== undefined &&
      next.id === tail.id &&
      next.text === tail.text
    if ((end === inputs.length || append) && inputs.every((input, i) => matches(input, nodes[i]))) {
      // A render may lazily build demo suffixes, but must never write to the committed snapshot.
      if (!append) return { ...history }
      const firstById = new Map(history.firstById)
      if (!firstById.has(tail.id)) firstById.set(tail.id, inputs.length)
      return {
        ...history,
        ...withTail(history, tail),
        firstById,
        inputs: inputs.concat({ id: tail.id, kind: 'assistant', text: tail.text, preceding: lastToolId }),
      }
    }
  }
  // A later tool can match an earlier answer, so index the entire window before pairing.
  const history = indexHistory(nodes, end)
  for (let i = 0; i < end; i++) {
    const node = nodes[i]
    if (node?.kind !== 'assistant') continue
    const toolId = echoTool(history, node)
    if (toolId === undefined) continue
    history.echoIds.add(node.id)
    const texts = history.rawEchoes.get(toolId)
    if (texts) texts.push(node.text)
    else history.rawEchoes.set(toolId, [node.text])
  }
  return history
}

export function indexConversationMessages(
  nodes: readonly UINode[],
  turns: readonly UITurn[],
  previous?: Snapshot,
) {
  const last = nodes.at(-1)
  const assistant = last?.kind === 'assistant' ? last : undefined
  const history = messageHistory(nodes, nodes.length - (assistant ? 1 : 0), previous)
  const tail = assistant && { id: assistant.id, text: assistant.text, toolId: echoTool(history, assistant) }
  const { echoIds, rawEchoes } = withTail(history, tail)
  const answers = new Map<string, Assistant>()
  for (const { finalAssistantId } of turns) {
    if (finalAssistantId === undefined) continue
    const first = history.firstById.get(finalAssistantId)
    const answer =
      first === undefined ? (assistant?.id === finalAssistantId ? assistant : undefined) : nodes[first]
    if (answer?.kind === 'assistant') answers.set(answer.id, answer)
  }
  return { answers, echoIds, rawEchoes, snapshot: { history, tail } }
}
