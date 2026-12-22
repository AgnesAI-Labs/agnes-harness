import type { UINode, UITurn } from '@agnes/protocol'
import { interactionToolPresentation } from '@agnes/web-ui/conversation'

const demoPrefix = '[Demo model — local, deterministic, no API key] Tool result: '

function precedingTools(nodes: readonly UINode[]) {
  const preceding = new Map<string, string | undefined>()
  let lastToolId: string | undefined
  for (const node of nodes) {
    if (!preceding.has(node.id)) preceding.set(node.id, lastToolId)
    if (node.kind === 'tool') lastToolId = node.id
  }
  return preceding
}

function interactionPreviews(nodes: readonly UINode[]) {
  const previews = new Map<string, number>()
  nodes.forEach((node, index) => {
    if (node.kind !== 'tool' || !node.resultPreview || !interactionToolPresentation(node)) return
    const preview = node.resultPreview.trim()
    if (!previews.has(preview)) previews.set(preview, index)
  })
  return previews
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

export function indexConversationMessages(nodes: readonly UINode[], turns: readonly UITurn[]) {
  const firstById = new Map<string, UINode>()
  const echoIds = new Set<string>()
  const rawEchoes = new Map<string, string[]>()
  let preceding: Map<string, string | undefined> | undefined
  let previews: Map<string, number> | undefined
  let suffixes: Suffix | undefined
  for (const node of nodes) {
    if (turns.length && !firstById.has(node.id)) firstById.set(node.id, node)
    if (node.kind !== 'assistant') continue
    const demo = node.text.startsWith(demoPrefix)
    let toolId: string | undefined
    if (demo) {
      preceding ??= precedingTools(nodes)
      toolId = preceding.get(node.id)
    }
    if (toolId === undefined) {
      previews ??= interactionPreviews(nodes)
      if (!previews.size) continue
      const text = node.text.trim()
      let index = previews.get(text)
      if (demo && index !== 0) {
        suffixes ??= demoSuffixes(previews)
        index = firstDemoMatch(suffixes, text, index)
      }
      const tool = index === undefined ? undefined : nodes[index]
      if (!tool) continue
      toolId = tool.id
    }
    // Fold raw demo receipts, including business JSON, into the tool's existing details.
    echoIds.add(node.id)
    const texts = rawEchoes.get(toolId)
    if (texts) texts.push(node.text)
    else rawEchoes.set(toolId, [node.text])
  }
  const answers = new Map<string, Extract<UINode, { kind: 'assistant' }>>()
  for (const turn of turns) {
    if (turn.finalAssistantId === undefined) continue
    const answer = firstById.get(turn.finalAssistantId)
    if (answer?.kind === 'assistant') answers.set(answer.id, answer)
  }
  return { answers, echoIds, rawEchoes }
}
