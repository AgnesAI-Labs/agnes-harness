import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import type { ContextHistory } from '../request/context-history.js'
import { usesLayeredAssembly } from '../request/context-layers.js'
import { modelSchemaBytes } from '../request/tool-schema.js'
import type { SessionImpl } from '../step/session.js'
import type { RegisteredTool } from './tools.js'

type Member = { definition: string; issue: string | null }
const definitions = new WeakMap<RegisteredTool, string>()
const catalogs = new WeakMap<ContextHistory, { id?: string; members: Map<string, Member> }>()
function priorCatalog(history?: ContextHistory) {
  if (!history) return
  const cached = catalogs.get(history)
  if (cached) return cached
  let prior: { id?: string; members: Map<string, Member> } = { members: new Map() }
  const withdrawn = new Map<string, number>()
  for (const { origin, event } of history.rows.values()) {
    if (origin.incarnation !== history.incarnation || event.trust !== 'trusted' || event.origin !== 'system')
      continue
    if (event.type === 'x/core/tool-withdrawal') {
      for (const name of (event.data as { names: string[] }).names) {
        prior.members.delete(name)
        withdrawn.set(name, event.seq)
      }
      prior.id = event.id
    } else if (event.type === 'x/core/tool-membership') {
      const data = event.data as { members: [string, Member][]; cut: number }
      prior = {
        id: event.id,
        members: new Map(data.members.filter(([name]) => (withdrawn.get(name) ?? 0) <= data.cut)),
      }
    }
  }
  catalogs.set(history, prior)
  return prior
}
function member(tool: RegisteredTool, history?: ContextHistory): Member {
  let definition = definitions.get(tool)
  if (!definition) {
    definition = sha256Hex(
      canonicalJson([
        tool.name,
        tool.definitionFingerprint,
        null,
        sha256Hex(modelSchemaBytes(tool)),
        tool.meta.outward ?? false,
        tool.source.trust,
        tool.source.action ?? null,
        ...(tool.delegation ? [tool.delegation] : []),
      ]),
    )
    definitions.set(tool, definition)
  }
  const prior = priorCatalog(history)
  const saved = prior?.members.get(tool.name)
  const issue =
    tool.disclosureIssue ??
    (saved?.definition === definition
      ? saved.issue
      : prior?.id
        ? sha256Hex(canonicalJson([prior.id, tool.name, definition]))
        : null)
  return { definition, issue }
}
export function disclosureIdentity(tool?: RegisteredTool, history?: ContextHistory) {
  if (!tool) return
  const identity = member(tool, history)
  return identity.issue === null ? identity.definition : sha256Hex(canonicalJson(identity))
}
export function membershipRecord(s: SessionImpl, history: ContextHistory) {
  const journal = journals.get(s)
  if (journal?.failure) throw journal.failure
  const members = s
    .currentTools()
    .list()
    .map(({ name }) => [name, member(s.currentTools().resolve(name)!, history)] as const)
    .sort(([a], [b]) => a.localeCompare(b))
  const prior = priorCatalog(history)!
  if (prior.id && canonicalJson([...prior.members]) === canonicalJson(members)) return
  return s.ev('x/core/tool-membership', { members, cut: history.cut }, { ignorable: true })
}

// A removal can happen between requests and immediately before shutdown. Journal it
// at registration time so a fresh JS registry cannot resurrect a previously loaded member.
const journals = new WeakMap<
  SessionImpl,
  { pending: Set<Promise<void>>; failure?: unknown; detach(): void }
>()
export function watchToolMembership(s: SessionImpl) {
  if (!usesLayeredAssembly(s)) return
  const registry = s.d.currentRuntime?.current(s.key)?.tools ?? s.d.registry
  const snapshot = () => new Map(registry.list().map((tool) => [tool.name, registry.resolve(tool.name)!]))
  let previous = snapshot()
  const journal = { pending: new Set<Promise<void>>(), failure: undefined as unknown, detach: () => {} }
  journal.detach = registry.onChange(() => {
    if (s.closingOrClosed) return
    const next = snapshot()
    const names = [...previous]
      .filter(([name, old]) => {
        const replacement = next.get(name)
        return (
          !replacement || (old !== replacement && disclosureIdentity(old) !== disclosureIdentity(replacement))
        )
      })
      .map(([name]) => name)
    previous = next
    if (!names.length) return
    const pending = s.d.log
      .append([s.ev('x/core/tool-withdrawal', { names }, { ignorable: true })])
      .then(
        () => {},
        (error: unknown) => {
          journal.failure = error
        },
      )
      .finally(() => journal.pending.delete(pending))
    journal.pending.add(pending)
  })
  journals.set(s, journal)
}
export async function closeToolMembership(s: SessionImpl) {
  const journal = journals.get(s)
  if (!journal) return
  journal.detach()
  await Promise.all(journal.pending)
  if (journal.failure) throw journal.failure
}
