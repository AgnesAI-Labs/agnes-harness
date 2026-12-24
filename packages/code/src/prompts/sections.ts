import { readFileSync } from 'node:fs'

/** Replaced with reviewed package assets by the CLI SEA build. */
declare const AGNES_CODE_PROMPT_TEXTS: Readonly<Record<string, string>> | undefined

export type PromptSectionSpec = {
  id: string
  order: number
  /** `file`: shipped as `prompts/<id>.md`. `dynamic`: built at assembly time from live facts. */
  source: 'file' | 'dynamic'
  /** Which package supplies the text. Sections owned elsewhere are registered here only so that
   * every order number in the assembled prompt has exactly one claimant. */
  owner: 'code' | 'base'
}

const OWNERS: ReadonlyArray<PromptSectionSpec['owner']> = ['code', 'base']

/**
 * Refuses a table that cannot produce one deterministic prompt. Two sections holding the same order
 * sort against each other by contributor name, so which of them the model reads first would depend
 * on what the assembly happened to be called; a section with no owner is a slot nobody has to fill,
 * and it fails as a hole in the prompt rather than as an error. Both are refused where the table is
 * written, not where the request is assembled, so a bad table cannot be shipped at all.
 */
export function validateSections(specs: ReadonlyArray<PromptSectionSpec>): ReadonlyArray<PromptSectionSpec> {
  const claimed = new Map<number, string>()
  const ids = new Set<string>()
  for (const s of specs) {
    if (!OWNERS.includes(s.owner)) throw new Error(`prompt section ${s.id} has no claimant`)
    if (!Number.isInteger(s.order)) throw new Error(`prompt section ${s.id} has a non-integer order`)
    if (ids.has(s.id)) throw new Error(`duplicate prompt section: ${s.id}`)
    const held = claimed.get(s.order)
    if (held !== undefined)
      throw new Error(`prompt section order ${s.order} is claimed by ${held} and ${s.id}`)
    ids.add(s.id)
    claimed.set(s.order, s.id)
  }
  return specs
}

/**
 * The contributed system prompt in order. Core prepends its untrusted-envelope rule outside
 * this table. Identity comes before plugin guidance; the remaining stable slots leave room
 * for additions without unrelated renumbering.
 */
export const PROMPT_SECTIONS: ReadonlyArray<PromptSectionSpec> = validateSections([
  { id: 'persona', order: 1, source: 'file', owner: 'code' },
  { id: 'environment', order: 110, source: 'dynamic', owner: 'code' },
  { id: 'workflow:receipts', order: 113, source: 'dynamic', owner: 'base' },
  { id: 'tools-available', order: 115, source: 'dynamic', owner: 'code' },
  // Background jobs that ended since the model was last told, from the official jobs extension.
  { id: 'jobs:completed', order: 117, source: 'dynamic', owner: 'base' },
  // Configured MCP servers still connecting or failed, from the official MCP search extension.
  { id: 'mcp:readiness', order: 118, source: 'dynamic', owner: 'base' },
  { id: 'mcp:tool-review', order: 119, source: 'dynamic', owner: 'base' },
  // Live repository rules contributed by the official context-rules extension.
  { id: 'agents-md', order: 120, source: 'dynamic', owner: 'base' },
  { id: 'tools-direct', order: 124, source: 'dynamic', owner: 'code' },
  { id: 'shell-foreground', order: 125, source: 'dynamic', owner: 'code' },
  // Where a memory limit can be read: the container's limits and a kernel memory kill, from the official jobs extension.
  { id: 'jobs:container-limits', order: 126, source: 'dynamic', owner: 'base' },
  { id: 'jobs:oom', order: 127, source: 'dynamic', owner: 'base' },
  { id: 'coding-doctrine', order: 130, source: 'file', owner: 'code' },
  // The check before a delivery: sent when a preset lists it, on a request that offers tools.
  { id: 'delivery-check', order: 132, source: 'dynamic', owner: 'code' },
  // Bench build only: sent when a preset names the `spec-fidelity` or `spec-fidelity-2` switch.
  { id: 'spec-fidelity', order: 133, source: 'dynamic', owner: 'code' },
  { id: 'code-doctrine', order: 140, source: 'file', owner: 'code' },
  { id: 'tools:sdk', order: 150, source: 'dynamic', owner: 'code' },
  // Skill routing catalog. It is a context-hook section, not additionalContext: the shared
  // additionalContext channel is capped at 8192 characters (UTF-16 units) by the hook schema.
  { id: 'skills', order: 160, source: 'dynamic', owner: 'base' },
  { id: 'plan-mode', order: 162, source: 'dynamic', owner: 'base' },
  { id: 'persistent-goal', order: 164, source: 'dynamic', owner: 'base' },
  { id: 'clock', order: 166, source: 'dynamic', owner: 'base' },
  { id: 'session-query', order: 168, source: 'dynamic', owner: 'base' },
  { id: 'channel-style', order: 170, source: 'file', owner: 'code' },
])

export function sectionOrder(id: string): number {
  const spec = PROMPT_SECTIONS.find((s) => s.id === id)
  if (!spec) throw new Error(`unregistered prompt section: ${id}`)
  return spec.order
}

/**
 * Drops a leading YAML frontmatter block. An unterminated `---` is not a block: treating it as one
 * would delete the whole prompt, and an empty section is far harder to notice than a stray fence.
 */
export function stripFrontmatter(text: string): string {
  return text.replace(/^---\r?\n[\s\S]*?\r?\n---[ \t]*\r?\n/, '')
}

/** Fills `{{name}}` placeholders. An unknown name is left standing rather than raising: a prompt
 * that is missing one fact is still usable, and the literal braces make the gap visible. */
export function applyVars(text: string, vars: Record<string, string>): string {
  return text.replace(/\{\{(\w+)\}\}/g, (whole, key: string) => vars[key] ?? whole)
}

export function loadPrompt(id: string): string {
  if (typeof AGNES_CODE_PROMPT_TEXTS !== 'undefined') {
    const text = AGNES_CODE_PROMPT_TEXTS[id]
    if (text === undefined) throw new Error(`missing bundled prompt ${id}`)
    return stripFrontmatter(text).trimEnd()
  }
  const url = new URL(`../../prompts/${id}.md`, import.meta.url)
  return stripFrontmatter(readFileSync(url, 'utf8')).trimEnd()
}

/**
 * Persona used to interpolate the model id and the cwd straight into this section's text, which
 * meant switching either one rewrote system's very first section on every request. Both facts are
 * still stated to the model, just not here: they are part of runtimeSnapshotFacts()
 * (code-mode/prompts.ts), rendered into the tail runtime-context message instead of a
 * system-prompt section.
 */
export function renderPersona(): string {
  return loadPrompt('persona')
}
