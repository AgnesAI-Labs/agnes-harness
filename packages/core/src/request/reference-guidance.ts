import { isBytes, isShortRef } from '@agnes/core-common/context-pipeline'
import { sha256Hex } from '@agnes/core-common/request/hash'
import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import type { RefReply } from '@agnes/extension-api'
import type { ToolCall, ToolResult, UserMessage } from '@agnes/protocol'
import { confirmedDescribes } from '../execution/turn/tool-disclosure.js'
import { hasTrustedToolCallProvenance } from '../registry/tool-policy.js'
import type { SessionImpl } from '../step/session.js'
import type { ContextHistory } from './context-history.js'
import { callHeader } from './header-evidence.js'
import { asksForSource, conversation, matchingReferences, type Passage } from './reference-selection.js'
import { replyLocation } from './reply-location.js'

// Bound optional guidance to eight citations total. Each range describes a
// separate selection. Showing an interval never authorizes reading across it.
function passageHint(passages: Passage[], limit: number, requested: Set<string>) {
  const selected = passages.slice(0, limit).sort((a, b) => a.bytes[0] - b.bytes[0])
  if (selected.every(({ ref }) => requested.has(ref))) return ''
  if (selected.length === 1 && selected[0]) return `[${selected[0].ref}]`
  const parts: string[] = []
  let end: number | undefined
  for (const { ref, bytes } of selected) {
    const [lo, hi] = bytes
    if (end !== undefined && end !== lo) parts.push(end < lo ? '(gap)' : '(overlap)')
    parts.push(`${requested.has(ref) ? '(requested)' : `[${ref}]`} ${lo}..${hi}`)
    end = Math.max(end ?? 0, hi)
  }
  if (passages.length > limit) parts.push('(more omitted)')
  return parts.join(' ')
}

function readReply(result: ToolResult): RefReply | undefined {
  const first = result.content[0]
  if (result.content.length !== 1 || first?.type !== 'text' || first.text.length > 65536) return
  try {
    return JSON.parse(first.text)
  } catch {
    return
  }
}

// Only use the numeric progress of a version-bound snapshot. A receipt's
// wording, cursor and version must never be interpolated into a trusted note.
function snapshotPage(s: SessionImpl, result: ToolResult, ref: string, offset: number) {
  const page = readReply(result)
  const entry = s.d.log.contextRef(s.lane, ref)
  if (
    !entry ||
    page?.ok !== true ||
    page.freshness !== 'historical' ||
    page.requested !== ref ||
    page.resolvedRef !== ref ||
    page.version !== entry.version ||
    page.spanSha !== entry.spanSha ||
    page.spanBytes !== entry.byteBounds[1] - entry.byteBounds[0] ||
    !isBytes(page.pageBounds)
  )
    return
  const [lo, hi] = page.pageBounds
  if (
    lo !== offset ||
    hi <= lo ||
    hi > page.spanBytes ||
    typeof page.text !== 'string' ||
    Buffer.byteLength(page.text) !== hi - lo ||
    page.lastPage !== (hi === page.spanBytes) ||
    (page.lastPage ? page.cursor !== null : typeof page.cursor !== 'string' || !page.cursor)
  )
    return
  if (!lo && page.lastPage && sha256Hex(page.text) !== entry.spanSha) return
  return { ref, start: lo, end: hi, size: page.spanBytes, cursor: page.cursor }
}

/** Keep a pending page separate from discovery. A failed read never authorizes a substitute. */
export async function referenceGuidance(
  s: SessionImpl,
  history: ContextHistory,
  surface: readonly SurfaceNode[],
  trigger: number,
  afterMiss: boolean,
  readerKey: string,
  deferred: boolean,
) {
  const input = surface.find((n) => n.seq === trigger && n.kind === 'user')?.event
  if (input?.origin !== 'principal' || input.actor.role !== 'owner' || input.trust !== 'trusted') return
  const { kind, system, content } = input.data as UserMessage
  const block = content[0]
  if (
    system ||
    kind === 'runtime_context' ||
    content.length !== 1 ||
    block?.type !== 'text' ||
    block.reference ||
    block.text.length > 2048 ||
    /\br1\.[a-z0-9]+\.\d+\b/iu.test(block.text)
  )
    return
  const verify = asksForSource(block.text)
  if (deferred && !verify) return
  const describe = confirmedDescribes(s)?.get('session_ref_read')
  let loaded = false
  const requested = new Set<string>()
  let repeated = false
  let missing: 'page' | 'reference' | undefined
  let page: ReturnType<typeof snapshotPage>
  const prefix = 'History guidance. '
  for (const node of surface) {
    if (node.seq <= trigger || node.kind !== 'tool_result') continue
    const callSeq = node.event.sourceEventSeqs?.[0]
    if (!callSeq || callSeq <= trigger || callSeq >= node.seq || node.event.sourceEventSeqs?.length !== 1)
      return
    if (afterMiss) {
      if (!['tool:tool_describe', 'tool:session_search', 'tool:session_recall'].includes(node.event.origin))
        return
      continue
    }
    if (callSeq === describe) {
      loaded = true
      continue
    }
    const result = node.event.data as ToolResult
    if (
      node.event.origin !== 'tool:session_ref_read' ||
      result.partial ||
      result.interrupted ||
      result.cancelledBy ||
      result.transformedBy
    )
      return
    const call = history.rows.get(callSeq)
    if (call?.origin.incarnation !== history.incarnation || !hasTrustedToolCallProvenance(call.event)) return
    const header = callHeader(history, call.event)
    if (
      !header?.some((d) => d.decision === 'auth-epoch' && d.reason === history.authEpoch) ||
      !header.some((d) => d.decision === 'offered-definition' && d.reason === readerKey)
    )
      return
    const { name, args, toolUseId } = call.event.data as ToolCall
    if (name !== 'session_ref_read' || toolUseId !== result.toolUseId) return
    const input = args as { ref?: unknown; mode?: unknown; cursor?: unknown }
    if (input?.cursor !== undefined) {
      if (!page?.cursor || page.cursor !== input.cursor) return
      // A failed continuation proves nothing about adjacent references.
      // Keep the owner aware of the gap without repeating the opaque cursor.
      if (result.isError === true) {
        missing = 'page'
        page = undefined
        continue
      }
      if (result.isError !== false) return
      page = snapshotPage(s, result, page.ref, page.end)
      if (!page) return
      repeated = false
      continue
    }
    if (input?.mode !== 'snapshot' || !isShortRef(input.ref)) return
    if (result.isError !== false) {
      const failure = readReply(result)
      if (result.isError !== true || failure?.ok !== false || failure.code !== 'NOT_FOUND') return
      missing = 'reference'
      page = undefined
      continue
    }
    repeated = requested.has(input.ref)
    requested.add(input.ref)
    page = snapshotPage(s, result, input.ref, 0)
    missing = undefined
  }
  if (missing)
    return {
      prefix,
      text:
        (missing === 'page' ? 'The snapshot is incomplete.' : 'The reference was not found.') +
        ' Do not guess neighboring numbers. Use only a relevant reference already supplied in this conversation. Check visible evidence and later corrections. Explain any remaining gap.',
    }
  const first = !afterMiss && !loaded && !requested.size
  if (first && !verify) return
  if (page?.cursor) {
    if (page.start)
      return {
        prefix,
        text: `The snapshot reached its two-page limit at byte ${page.end} of ${page.size}. The remaining text is unverified. Do not continue with this cursor. Explain the gap or check a specific missing passage at an authorized original source.`,
      }
    return {
      prefix,
      text: `The latest snapshot covers UTF-8 bytes 0..${page.end} of ${page.size}. If more is needed, pass only the returned cursor to session_ref_read. Omit ref, mode and expectedVersion.`,
    }
  }
  const opened =
    verify && page && page.start === 0 && !repeated && requested.size === 1 ? page.ref : undefined
  const match = matchingReferences(history, surface, block.text, verify ? trigger : 0, opened)
  if (!match) return
  if (verify && !match.inView && !afterMiss && !requested.size) {
    const reply = await replyLocation(s, history, surface, trigger, readerKey, match.wanted, match.strongest)
    if (reply)
      return {
        prefix,
        text: `An earlier assistant reply [${reply.ref}] matches the question. ${deferred ? 'Load session_ref_read with tool_describe first. ' : ''}Check the snapshot with session_ref_read${reply.large ? ' and pageBytes 8192' : ''}. The reply only establishes what the assistant said. Check corrections and original evidence.`,
      }
  }
  const matches = match.groups
  const progress = repeated
    ? 'The same snapshot was requested again.'
    : requested.size > 1
      ? `${requested.size} distinct citations requested in this turn.`
      : ''
  if (first && !match.inView && !matches.length && !conversation.test(block.text)) return
  if (match.inView || (!matches.length && match.visible)) {
    const source = match.inView
      ? 'A visible user message contains matching wording.'
      : 'The wording matches an original user passage already quoted here.'
    return {
      prefix,
      text: progress
        ? `${progress} ${source} Check later corrections and stop scanning for a citation number. If the visible text answers the question, use it and say if it has no reference. Open another snapshot only for a specific unresolved detail.`
        : `${source} Check it and later corrections first. The message may not have a citation. Do not substitute an unrelated reference.`,
    }
  }
  if (!matches.length && (afterMiss || (loaded && requested.size === 1 && !repeated))) return
  const limit = matches.length === 1 ? 8 : 4
  const remaining = repeated
    ? []
    : matches.map((group) => passageHint(group, limit, requested)).filter(Boolean)
  if (opened && !remaining.length && matches.some((group) => group.some((part) => part.ref === opened))) {
    const neighbors = passageHint(
      match.adjacent.filter((p) => !requested.has(p.ref)),
      2,
      requested,
    )
    if (neighbors)
      return {
        prefix,
        text:
          'The matching passage was read. Only if its context is needed, adjacent quotes from the same original block are ' +
          neighbors +
          '. Verify each separately. Do not infer further numbers.',
      }
  }
  if (deferred && remaining.length)
    return {
      prefix,
      text:
        'Matching citations by wording ' +
        remaining.join(' ') +
        '. Check later corrections. For verification, load session_ref_read with tool_describe and open the relevant snapshot.',
    }
  if (!remaining.length && progress) {
    return {
      prefix,
      text: `${progress} Continue for a specific verification or a new lead. If recent reads added no relevant evidence, stop scanning, answer from supported facts and state the gap.`,
    }
  }
  if (remaining.length && matches.some((group) => group.length > 1))
    return {
      prefix,
      text: `Possible citations by wording. Each line shows one source block (UTF-8 bytes, end exclusive).\n${remaining.join('\n')}\nCheck later corrections first. Read needed snapshots separately. Each citation has its own version and page offsets. Keep gaps explicit.`,
    }
  const text = !matches.length
    ? 'No clear wording match among the visible citations. They cover selected passages only. Use visible messages and later corrections when sufficient. If evidence is missing, open a specific lead or report the gap. Avoid scanning unrelated citations.'
    : remaining.length
      ? `Possible citation by wording ${remaining.join(' ')}. Check visible corrections first. For missing evidence or explicit verification, read the relevant snapshot in this branch.`
      : 'Check the passage already read against visible corrections. Continue only for a specific missing detail.'
  return { prefix, text }
}
