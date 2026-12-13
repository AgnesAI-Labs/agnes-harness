import { sha256Hex } from '@agnes/core-common/request/hash'
import type { ToolDef } from '@agnes/extension-api'
import { modelVisibleTool } from '../step/model-tools.js'
import type { PromptSection } from './contribute.js'

import { sanitize } from './envelope.js'
import { liveContextNotes } from './live-context.js'

const encoder = new TextEncoder()
const MAX_BYTES = 8192
const DESCRIPTION_MAX = 250
const PREFIX =
  'Deferred tools are available by discovery. Use tool_search to find a capability, then tool_describe to load its schema for subsequent requests. Discovery grants no execution permission.\n<available_deferred_tools>\n'
const SUFFIX = '</available_deferred_tools>'
const bytes = (text: string) => encoder.encode(text).byteLength

function sentence(description: string): string {
  const flat = description.replace(/\s+/gu, ' ').trim()
  const first = flat.match(/^.*?[.!?。！？](?:\s|$)/u)?.[0].trim() ?? flat
  const chars = [...first]
  return chars.length > DESCRIPTION_MAX
    ? `${chars
        .slice(0, DESCRIPTION_MAX - 1)
        .join('')
        .trimEnd()}…`
    : first || '-'
}

/** Names shown on a group line before the rest are only counted. */
const GROUP_SAMPLE = 6

/**
 * One line per group: its label, how many tools it holds and a few of their names, which is enough
 * for the model to know what to search for without paying for every tool's line.
 */
function groupLine(label: string, names: readonly string[]): { name: string; description: string } {
  const sample = names.slice(0, GROUP_SAMPLE).join(', ')
  const more = names.length > GROUP_SAMPLE ? `, … ${names.length - GROUP_SAMPLE} more` : ''
  return {
    name: label,
    description: `${names.length} ${names.length === 1 ? 'tool' : 'tools'} (${sample}${more}); search by task or by "${label}"`,
  }
}

/** Live turn catalog, including loaded deferred tools so discovery does not churn the cached prefix. */
export function deferredToolsSection(defs: readonly ToolDef[]): PromptSection | undefined {
  const deferred = defs.filter((tool) => tool.meta.deferLoading === true && modelVisibleTool(tool, true))
  const groups = new Map<string, string[]>()
  for (const tool of deferred) {
    const label = tool.meta.discoveryGroup
    if (label === undefined) continue
    const names = groups.get(label) ?? []
    names.push(tool.name)
    groups.set(label, names)
  }
  const rows = [
    ...deferred
      .filter((tool) => tool.meta.discoveryGroup === undefined)
      .map((tool) => ({ name: tool.name, description: sentence(tool.description) })),
    ...[...groups].map(([label, names]) => groupLine(label, names.sort())),
  ].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  if (!rows.length) return undefined
  const lines: string[] = []
  let size = bytes(PREFIX + SUFFIX)
  for (const row of rows) {
    const line = `${row.name} — ${row.description}\n`
    if (size + bytes(line) > MAX_BYTES) break
    lines.push(line)
    size += bytes(line)
  }
  let note = ''
  while (lines.length < rows.length) {
    note = `omitted ${rows.length - lines.length} deferred tools; use tool_search\n`
    if (size + bytes(note) <= MAX_BYTES) break
    const removed = lines.pop()
    if (removed === undefined) throw new Error('Deferred tool catalog header exceeds its budget')
    size -= bytes(removed)
  }
  return {
    id: 'core:deferred-tools',
    order: 155,
    source: 'core',
    text: PREFIX + lines.join('') + note + SUFFIX,
  }
}

/** Each group has a durable identity independent of its membership. Live-context dedup
 * compares the latest visible revision and clears withdrawn groups, including after reopen. */
export function layeredDeferredTools(defs: readonly ToolDef[]): PromptSection[] {
  const groups = new Map<string, ToolDef[]>()
  for (const tool of defs) {
    if (tool.meta.deferLoading !== true || !modelVisibleTool(tool, true)) continue
    const label = tool.meta.discoveryGroup ?? ''
    const group = groups.get(label) ?? []
    group.push(tool)
    groups.set(label, group)
  }
  if (!groups.size) return []
  const eager = (name: string) =>
    defs.some((d) => d.name === name && d.meta.deferLoading !== true && modelVisibleTool(d, true))
  const search = eager('tool_search')
  const describe = eager('tool_describe')
  const guide = [
    'Only call tools whose schemas are offered in this request. A directory entry grants no permission.',
    ...(describe
      ? [
          'For a missing schema, call tool_describe with the exact name first. Check the next request for loaded schemas before describing another tool.',
        ]
      : []),
    ...(search ? ['Use tool_search to find an unknown name.'] : []),
  ].join(' ')
  const section = { id: 'core:deferred-tools', order: 155, source: 'core', delivery: 'live-note' as const }
  const framed = (item: PromptSection) => {
    const [note] = liveContextNotes([item], [])
    return bytes(note!.prefix + note!.text)
  }
  const omission = (count: number) =>
    'omitted ' + count + ' deferred tools' + (search ? '; use tool_search' : '')
  const rows = [...groups]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([label, group]) => {
      const tools = group.sort((a, b) => (a.name < b.name ? -1 : 1))
      const id = section.id + '-' + sha256Hex(label)
      const wrap = (body: string) => ({
        ...section,
        id,
        text:
          (sanitize(label) || 'Other deferred tools') +
          '\n<available_deferred_tools>\n' +
          body +
          '\n' +
          SUFFIX,
      })
      // Keep exact names for direct describe. Search can supply descriptions for named
      // groups or a long list of ungrouped tools without repeating every schema summary.
      const names = wrap(tools.map((t) => t.name).join(', '))
      const current =
        search && (label || tools.length > GROUP_SAMPLE)
          ? names
          : wrap(tools.map((t) => t.name + ' — ' + sanitize(sentence(t.description))).join('\n'))
      return {
        count: tools.length,
        current,
        size: framed(current),
        names,
        omitted: wrap(omission(tools.length)),
      }
    })
  const guideNote = { ...section, text: guide }
  let size = framed(guideNote) + rows.reduce((sum, row) => sum + row.size, 0)
  // Shrink the most costly groups first so small groups keep their names.
  for (const format of ['names', 'omitted'] as const) {
    for (const row of [...rows].sort((a, b) => b.size - a.size)) {
      if (size <= MAX_BYTES) break
      const next = framed(row[format])
      if (next >= row.size) continue
      size += next - row.size
      row.size = next
      row.current = row[format]
    }
  }
  let omitted = 0
  let footer = ''
  for (const row of [...rows].sort((a, b) => b.size - a.size)) {
    if (size + bytes(footer) <= MAX_BYTES) break
    size -= row.size
    row.size = 0
    omitted += row.count
    footer = '\n' + omission(omitted)
  }
  guideNote.text += footer
  return [guideNote, ...rows.filter((row) => row.size).map((row) => row.current)]
}
