import { isHarnessNote } from '@agnes/protocol'
import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import type { PromptSection } from './contribute.js'

/** Reserved family of trusted, durable notes; identity is independent of the current text. */
export const LIVE_CONTEXT_PREFIX = '[live context '
const CLEARED = 'This context item no longer applies.'

function notePrefix(section: Pick<PromptSection, 'source' | 'id'>) {
  return `${LIVE_CONTEXT_PREFIX}${sha256Hex(canonicalJson([section.source, section.id]))}]\n`
}

function visibleNote(node: SurfaceNode) {
  if (node.kind !== 'user' || node.event.type !== 'user/message') return undefined
  if (node.event.origin !== 'system' || node.event.trust !== 'trusted') return undefined
  const data = node.event.data as { kind?: unknown; content?: Array<{ type?: string; text?: string }> }
  const text = data.content?.[0]?.text
  return isHarnessNote(data.kind) && typeof text === 'string' ? text : undefined
}

/** Core items use a fixed title and can supply the current turn's language when they are cleared. */
export function pendingLiveContextClear(
  section: Pick<PromptSection, 'id' | 'source'>,
  title: string,
  surface: readonly SurfaceNode[],
) {
  const prefix = notePrefix(section)
  for (let i = surface.length - 1; i >= 0; i--) {
    const text = visibleNote(surface[i]!)
    if (!text?.startsWith(prefix)) continue
    const body = text.slice(prefix.length)
    return body.split('\n', 3)[2] === CLEARED ? undefined : `${title}\n${CLEARED}`
  }
  return undefined
}

/**
 * Compare against model-visible history, never a process cache: forks/resumes inherit the
 * decision, and a masked note becomes eligible again after compaction. Missing items explicitly
 * clear their previous value. Each file can therefore be an independently changing context item.
 * The returned candidates use deriveRequest's ordinary latest-note dedup and sanitization path.
 */
export function liveContextNotes(sections: readonly PromptSection[], surface: readonly SurfaceNode[]) {
  const current = new Map<string, string>()
  for (const section of sections) {
    if (section.delivery !== 'live-note' || !section.text) continue
    current.set(notePrefix(section), `${section.id}\n${section.text}`)
  }
  const seen = new Set(current.keys())
  for (const node of [...surface].reverse()) {
    const text = visibleNote(node)
    if (!text) continue
    const prefix = /^\[live context [a-f0-9]{64}\]\n/.exec(text)?.[0]
    if (!prefix || seen.has(prefix)) continue
    seen.add(prefix)
    // A Core tombstone can have its own language line. Once cleared, looking further back
    // or minting a second, language-less tombstone would revive an obsolete revision.
    const [id = '', title = '', body] = text.slice(prefix.length).split('\n', 3)
    if ((id === 'core:permissions' || id === 'core:session-rules') && body === CLEARED) continue
    current.set(prefix, `${id}\n${title && title !== CLEARED ? `${title}\n` : ''}${CLEARED}`)
  }
  return [...current].map(([prefix, text]) => ({ prefix, text, dedup: { kind: 'latest' as const } }))
}
