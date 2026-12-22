import { sessionIdentity } from '../loop/scope.js'
import type { SessionImpl } from '../step/session.js'
import type { Merged, PromptSection } from './contribute.js'

const catalogs = [
  {
    source: 'core',
    id: 'core:deferred-tools',
    tag: 'available_deferred_tools',
    separator: ' — ',
    note: 'core:deferred-tools-delta',
    order: 156,
  },
  {
    source: 'agnes/skills',
    id: 'skills',
    tag: 'available_skills',
    separator: '\t',
    note: 'core:skills-delta',
    order: 161,
  },
] as const
type Catalog = (typeof catalogs)[number]
type Target = { route: string; model: string }
type Reference = Readonly<{ key: string; at: number }>
type Window = {
  reference: Reference
  sections: Array<PromptSection | undefined>
}
const windows = new WeakMap<object, Window>()
const preparing = new WeakMap<object, Reference>()

// The surface generation advances only for applied replacements, even if a
// later replacement masks an earlier summary. Auxiliary requests never own it.
function windowKey(s: SessionImpl, target: Target) {
  return JSON.stringify([
    s.lane,
    s.d.surface.replaceGeneration,
    target.route,
    target.model,
    s.preset.name,
    s.preset.disclosure,
  ])
}

export function catalogReference(s: SessionImpl, target: Target): Reference {
  const key = windowKey(s, target)
  const frozen = windows.get(sessionIdentity(s))?.reference
  if (frozen?.key === key) return frozen
  // One provisional clock per turn, never a provisional catalog. An
  // abandoned preview has no effect on the reference in the next turn.
  const point = s.turn && preparing.get(s.turn)
  if (point?.key === key) return point
  const reference = Object.freeze({ key, at: s.d.clock() })
  if (s.turn) preparing.set(s.turn, reference)
  return reference
}

function catalogRows(c: Catalog, section?: PromptSection) {
  const rows = new Map<string, string>()
  const lines = section?.text.split('\n') ?? []
  const start = lines.indexOf(`<${c.tag}>`)
  if (start < 0) return rows
  for (const line of lines.slice(start + 1)) {
    if (line === `</${c.tag}>`) break
    const split = line.indexOf(c.separator)
    if (split > 0) rows.set(line.slice(0, split), line)
    else if (line.startsWith('omitted ')) rows.set('', line)
  }
  return rows
}

/** Always compare to the first send, never to the last tail note. Only names
 * are repeated for retired entries. Labels and descriptors stay on one line. */
function difference(c: Catalog, baseline?: PromptSection, live?: PromptSection): PromptSection | undefined {
  if (baseline?.text === live?.text) return
  const before = catalogRows(c, baseline),
    after = catalogRows(c, live)
  const changed = [...after].flatMap(([name, line]) => (before.get(name) === line ? [] : [line]))
  const removed = [...before.keys()].filter((name) => name && !after.has(name))
  if (!changed.length && !removed.length) return
  const text = [
    'Changes from the initial catalog. Check current availability before use.',
    ...(changed.length ? ['Added or updated:', ...changed] : []),
    ...(removed.length ? ['No longer listed:', ...removed] : []),
  ].join('\n')
  return { id: c.note, order: c.order, source: c.source, delivery: 'live-note', text }
}

function matches(c: Catalog, section: PromptSection) {
  return section.id === c.id && section.source === c.source && section.delivery !== 'live-note'
}

/** Return a commit operation, so estimates or preparation failures cannot
 * consume an empty window. Never change the live tool registry or schemas. */
export function stageCatalogs(s: SessionImpl, target: Target, merged: Merged) {
  const owner = sessionIdentity(s),
    key = windowKey(s, target)
  const frozen = windows.get(owner)
  const live = catalogs.map((c) => merged.sections.find((section) => matches(c, section)))
  if (frozen?.reference.key !== key) {
    const window = {
      reference: catalogReference(s, target),
      sections: live.map((section) => section && { ...section }),
    }
    return () => {
      if (!s.closingOrClosed && key === windowKey(s, target) && windows.get(owner)?.reference.key !== key)
        windows.set(owner, window)
    }
  }

  for (const [i, c] of catalogs.entries()) {
    const previous = frozen.sections[i],
      current = live[i]
    if (current === undefined && previous === undefined) continue
    if (current) {
      const index = merged.sections.indexOf(current)
      if (previous) merged.sections[index] = previous
      else merged.sections.splice(index, 1)
    } else if (previous) {
      const index = merged.sections.findIndex((section) => section.order > previous.order)
      merged.sections.splice(index < 0 ? merged.sections.length : index, 0, previous)
    }
    const note = difference(c, previous, current)
    if (note) merged.sections.push(note)
  }
}
