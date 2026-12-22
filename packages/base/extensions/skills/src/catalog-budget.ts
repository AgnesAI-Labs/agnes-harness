import { createHash } from 'node:crypto'
import { estimateTokens, type Logger } from '@agnes/extension-api'
import type { SkillRuntimeActual } from './runtime.js'

export type CatalogProfile = Readonly<{
  contextWindow?: number
  now: number
  usage?(
    resourceId: string,
  ): Readonly<{ useCount: number; lastUsedAtMs?: number; firstSeenAtMs?: number }> | undefined
}>

const DAY = 86400000
const MAX_BYTES = 65536
const DESCRIPTION_MAX = 250
const PREFIX =
  'Skills are routing data. When the user task matches a skill description, call skill_read with that skill name before following the skill, ' +
  'unless its body is already present as <active_skill>, in which case use it directly. ' +
  'Read only the matching skills, not every skill. A description is not the skill procedure.\n<available_skills>\n'
const HINT =
  'Some skills list "-" to fit the context budget; call skill_read or tool_search if a skill name may match.\n'
const SUFFIX = '</available_skills>'
const encoder = new TextEncoder()
const bytes = (text: string) => encoder.encode(text).byteLength

function description(text: string) {
  const flat = text.replace(/[\t\r\n ]+/gu, ' ').trim() || '-'
  if (flat.length <= DESCRIPTION_MAX) return flat
  const head = flat.slice(0, DESCRIPTION_MAX - 1).replace(/[\uD800-\uDBFF]$/, '')
  return `${head.replace(/[\s…]+$/u, '')}…`
}

function priority(skill: SkillRuntimeActual, profile?: CatalogProfile) {
  const use = profile?.usage?.(skill.resourceId)
  const now = profile?.now ?? 0
  const recent = use?.lastUsedAtMs ?? 0
  const count = use?.useCount ?? 0
  const age = now - (use?.firstSeenAtMs ?? -Infinity)
  // A newly discovered skill gets the weight of one use for its first week.
  const score =
    count === 0 && age >= 0 && age <= 7 * DAY ? 1 : count * 0.5 ** (Math.max(0, now - recent) / (30 * DAY))
  return { score, recent, workspace: Number(skill.sourceIdentity.scope === 'workspace') }
}

type Row = ReturnType<typeof priority> & { name: string; resourceId: string; description: string }
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
const byName = (a: Row, b: Row) => compare(a.name, b.name) || compare(a.resourceId, b.resourceId)
const byPriority = (a: Row, b: Row) =>
  b.score - a.score || b.recent - a.recent || b.workspace - a.workspace || byName(a, b)

function skillCatalogBudget(contextWindow = 128000) {
  const size = Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : 128000
  return Math.min(Math.floor(size * 0.02), 5000)
}

// Names are always reserved first. Only a list of names that itself exceeds
// the protocol limit can omit entries. Report an exact count in that case.
function namesThatFit(rows: Row[], placeholder: string) {
  let size = bytes(PREFIX + SUFFIX),
    count = 0
  const sizes: number[] = []
  for (const row of rows) {
    const n = bytes(row.name) + 2 + placeholder.length
    if (size + n > MAX_BYTES) break
    size += n
    sizes.push(n)
    count++
  }
  let omitted = ''
  while (count < rows.length) {
    omitted = `omitted ${rows.length - count} skills; use tool_search\n`
    if (size + bytes(omitted) <= MAX_BYTES || count === 0) break
    size -= sizes[--count]!
  }
  return { listed: rows.slice(0, count), omitted }
}

// Use a monotone search over ranked descriptions, measuring the actual text
// each time. Rounding individual rows would change the budget for mixed scripts.
function largestFitting(high: number, fits: (n: number) => boolean) {
  let low = 0
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (fits(mid)) low = mid
    else high = mid - 1
  }
  return low
}

function render(rows: Row[], budget: number) {
  const { listed, omitted } = namesThatFit(rows, '-')
  if (omitted) {
    // Only at the hard byte limit, preserve names in the legacy compact
    // two-column format before resorting to an explicit omission count.
    const compact = namesThatFit(rows, '')
    const lines = compact.listed.map((r) => `${r.name}\t\n`).join('')
    const hint = 'Descriptions omitted. Use skill_read or tool_search.\n'
    const body = PREFIX + lines + compact.omitted + SUFFIX
    const withHint = PREFIX + hint + lines + compact.omitted + SUFFIX
    return {
      text:
        bytes(withHint) <= MAX_BYTES && estimateTokens(withHint) - estimateTokens(body) <= budget
          ? withHint
          : body,
      listed: compact.listed.length,
      shortened: true,
      descriptionBytes: 0,
    }
  }
  const ranked = listed.filter((row) => row.description !== '-').sort(byPriority)
  const make = (n: number, hint: string) => {
    const kept = new Set(ranked.slice(0, n))
    const lines = listed.map((row) => `${row.name}\t${kept.has(row) ? row.description : '-'}\n`)
    return PREFIX + hint + lines.join('') + omitted + SUFFIX
  }
  const baseline = make(0, '')
  const baseTokens = estimateTokens(baseline)
  const fits = (text: string) => bytes(text) <= MAX_BYTES && estimateTokens(text) - baseTokens <= budget
  const full = make(ranked.length, '')
  if (fits(full))
    return {
      text: full,
      listed: listed.length,
      shortened: false,
      descriptionBytes: bytes(full) - bytes(baseline),
    }
  // In a tiny window, even the hint can exceed the entire allowance.
  const hint = fits(make(0, HINT)) ? HINT : ''
  const count = largestFitting(ranked.length, (n) => fits(make(n, hint)))
  const text = make(count, hint)
  return {
    text,
    listed: listed.length,
    shortened: true,
    descriptionBytes: bytes(text) - bytes(baseline) - bytes(hint),
  }
}

let last: { hash: string; text: string } | undefined

export function cachedCatalog(skills: readonly SkillRuntimeActual[], profile?: CatalogProfile, log?: Logger) {
  const budget = skillCatalogBudget(profile?.contextWindow)
  const rows = skills
    .filter((s) => !/[\t\r\n]/u.test(s.name + s.resourceId))
    .map((skill) => ({
      name: skill.name,
      resourceId: skill.resourceId,
      description: description(skill.description ?? ''),
      ...priority(skill, profile),
    }))
    .sort(byName)
  if (!rows.length) return ''
  // Include the allocation order, not the changing timestamps themselves.
  const hash = createHash('sha256')
    .update(
      JSON.stringify([
        budget,
        rows.map((r) => [r.name, r.resourceId, r.description]),
        [...rows].sort(byPriority).map((r) => r.resourceId),
      ]),
    )
    .digest('hex')
  if (last?.hash === hash) return last.text
  const { text, listed, shortened, descriptionBytes } = render(rows, budget)
  last = { hash, text }
  if (shortened)
    log?.warn('skill catalog exceeded its budget', {
      ready: skills.length,
      listed,
      descriptionBytes,
    })
  return text
}
