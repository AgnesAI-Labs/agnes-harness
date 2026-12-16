import { utf8 } from '@agnes/core-common/request/hash'
import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import type { OpContext } from '../step/session.js'
import type { DeriveInput } from './derive.js'
import { plainUntrusted, sanitize, wrapUntrusted } from './envelope.js'
import { groupedGrep } from './grouped-grep.js'
import type { RequestMessage } from './mint.js'
import { blocksOf, textOf } from './render-history.js'

export type ToolOutputView = Pick<OpContext, 'preset' | 'snapshot'>
type Call = NonNullable<RequestMessage['toolCalls']>[number]
type Fields = Record<string, unknown>

const KEEP_BATCHES = 3
const MIN_BYTES = 4096
const OMITTED = '[Earlier successful tool output omitted. Inspect the source again only if needed.]'

function fields(value: unknown): Fields | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : undefined
}

// The window counts complete assistant batches, not individual results. No guesswork
// about ownership if a replacement, synthetic message or duplicate id breaks a pair.
function pairedBatches(messages: RequestMessage[], entries: DeriveInput['toolCalls']) {
  // Only the live array is safe to revisit. Leave other iterables to the request minter.
  if (!Array.isArray(entries)) return
  const owners = new Map<number, Call[]>()
  const seen = new Set<string>()
  for (const call of entries) {
    const batch = owners.get(call.assistantSeq) ?? []
    batch.push(call)
    owners.set(call.assistantSeq, batch)
  }
  const batches: { index: number; call: Call }[][] = []
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]
    if (!message || message.role === 'tool') return
    if (message.role !== 'assistant') continue
    const calls = owners.get(message.seq)
    if (!calls) continue
    const batch = []
    for (const call of calls.toSorted((a, b) => a.ordinal - b.ordinal)) {
      const message = messages[++i]
      const result = message?.content[0]
      if (
        message?.role !== 'tool' ||
        result?.type !== 'tool_result' ||
        result.toolUseId !== call.toolUseId ||
        seen.has(call.toolUseId)
      )
        return
      seen.add(call.toolUseId)
      batch.push({ index: i, call })
    }
    batches.push(batch)
  }
  return batches
}

function completeOutput(name: string, data: Fields, text: string): boolean {
  const info = fields(data.structured)
  if (!info || data.artifactRefs || info.truncated || data.artifactRefsTruncated) return false
  if (name === 'read') {
    const observed = fields(info.sourceObservation)
    return observed?.captureComplete === true && observed.viewComplete === true
  }
  if (name === 'shell') {
    // A successful foreground command can still own a running background process.
    return (
      data.exitCode === 0 &&
      data.signal === null &&
      data.timedOut === false &&
      data.providerExecuted === true &&
      info.status === 'completed' &&
      info.stderr === '' &&
      info.truncated === false &&
      !info.shellStateReset &&
      !info.sandbox_denial &&
      !/background job |still running|left the process running|shell state reset/i.test(text)
    )
  }
  return false
}

function project(
  node: SurfaceNode,
  call: Call,
  original: RequestMessage,
  input: DeriveInput,
): RequestMessage {
  const { name } = call
  const block = original.content[0]
  const data = fields(node.event.data)
  if (
    node.pinned ||
    node.masked ||
    node.seq < 1 ||
    node.kind !== 'tool_result' ||
    node.event.type !== 'tool/result' ||
    node.event.origin !== `tool:${name}` ||
    block?.type !== 'tool_result' ||
    block.isError ||
    original.content.length !== 1 ||
    !data ||
    data.isError !== false ||
    data.toolUseId !== block.toolUseId ||
    data.partial ||
    data.code ||
    data.deferred ||
    input.history?.receiptHints?.has(node.seq)
  )
    return original
  const blocks = blocksOf(data.content)
  const first = blocks[0]
  if (first?.type !== 'text' || typeof first.text !== 'string') return original
  let replacement: string
  if (name === 'grep') {
    if (blocks.slice(1).some((b) => b.type !== 'resource_link')) return original
    const grouped = groupedGrep(first.text, fields(data.structured), fields(call.args))
    if (!grouped) return original
    replacement = grouped + textOf(blocks.slice(1))
  } else {
    if (blocks.length !== 1 || utf8(first.text).length < MIN_BYTES || !completeOutput(name, data, first.text))
      return original
    replacement = OMITTED
  }
  const render = (text: string) =>
    node.event.trust === 'untrusted'
      ? input.plainUntrusted
        ? plainUntrusted(text)
        : wrapUntrusted(node, input.envelopeNonceFor(node.seq) ?? input.nonce, text, 0)
      : sanitize(text)
  if (block.text !== render(textOf(blocks))) return original
  return { ...original, content: [{ ...block, text: render(replacement) }] }
}

/** Only replace entries in the freshly rendered array. Never edit surface nodes,
 * cached envelopes or receipts. Run before repeated reads can cite an omitted row. */
export function projectToolOutputs(view: ToolOutputView, input: DeriveInput, messages: RequestMessage[]) {
  const sections = view.preset.model.promptSections
  if (input.kind !== 'turn' || input.model.slot !== 'primary' || !sections?.includes('tools-direct')) return
  const mask = sections.includes('history-mask')
  const group = sections.includes('grep-grouped')
  if (!mask && !group) return
  const batches = pairedBatches(messages, input.toolCalls)
  if (!batches) return
  const nodes = new Map(input.surface.map((node) => [node.seq, node]))
  for (const [position, batch] of batches.entries()) {
    for (const { index, call } of batch) {
      const search = call.name === 'grep'
      if (!search && call.name !== 'read' && call.name !== 'shell') continue
      if (search ? !group : !mask || position >= batches.length - KEEP_BATCHES) continue
      const owner = view.snapshot.byName.get(call.name)
      if (
        owner?.source.trust !== 'builtin' ||
        owner.packageIdentity !== '@agnes/base' ||
        owner.source.source !== (search ? 'agnes/tools-search' : 'agnes/tools-core') ||
        !input.disclosed.some((d) => d.name === call.name)
      )
        continue
      const message = messages[index]
      const node = message && nodes.get(message.seq)
      if (message && node) messages[index] = project(node, call, message, input)
    }
  }
}
