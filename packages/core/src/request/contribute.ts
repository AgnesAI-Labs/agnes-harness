import type { RegistrySnapshot } from '../registry/tools.js'
import { type ContextEntry, orderContextEntries } from './session-context.js'

// Owned here: the author-facing package does not publish this name, and every core module that
// assembles a request reads it from this file.
/**
 * A system-prompt section Core itself adds after the static prompt: a loop's own instruction, the
 * catalogue of tools a layered assembly holds back. No Operation or extension contributes one.
 */
export type PromptSection = {
  id: string
  order: number
  text: string
  source: string
  /** Omitted means stable-section. Live items become durable, latest-deduplicated tail notes. */
  delivery?: 'stable-section' | 'live-note'
}

export type Contribution = {
  op: string
  tools?: string[]
  promptSections?: PromptSection[]
  /** Session facts for the context message; a later contribution replaces an earlier one's entry. */
  contextEntries?: ContextEntry[]
}
export type {
  Conflict,
  ContextBreakdownDiag,
  ContextSectionSummary,
} from '@agnes/core-common/context-diagnostics'
export type Merged = {
  tools: string[]
  sections: PromptSection[]
  entries: ContextEntry[]
}

/**
 * Folds what the ops contributed into one request input. Tools are a union clipped to the snapshot,
 * so an op naming a tool that is not registered contributes nothing rather than a name the model
 * would be offered and could not call.
 */
export function mergeContributions(contribs: Contribution[], snapshot: RegistrySnapshot): Merged {
  const tools = new Set<string>()
  for (const c of contribs) for (const t of c.tools ?? []) if (snapshot.byName.has(t)) tools.add(t)
  const sections = contribs
    .flatMap((c) => (c.promptSections ?? []).map((s, i) => ({ s, op: c.op, i })))
    .sort((a, b) => a.s.order - b.s.order || a.op.localeCompare(b.op) || a.i - b.i)
    .map((x) => x.s)
  return {
    tools: [...tools].sort(),
    sections,
    entries: orderContextEntries(contribs.flatMap((c) => c.contextEntries ?? [])),
  }
}
