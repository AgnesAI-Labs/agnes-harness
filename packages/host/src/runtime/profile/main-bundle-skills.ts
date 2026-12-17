import { AsyncLocalStorage } from 'node:async_hooks'
import { type SessionImpl, sha256Hex, type ToolRegistry, ToolRegistryView } from '@agnes/core'
import { expandBundles } from '@agnes/host-common/profile/composition'
import { normalizeSkillName } from '@agnes/host-extensions/resources/skill-preload'
import type { SkillActual, SkillRuntimeInput } from '@agnes/host-extensions/resources/skills'
import { CompositionSessionStore } from '@agnes/host-providers/profile/composition-state'
import { RELEASE_DEFAULTS } from '@agnes/package-manager'
import type { AssemblyContext } from '../assemble/context.js'
import { capabilityEnabled, resolveSessionCapabilities } from './session-capabilities.js'

const skillRead = 'skill_read'
const nameKey = (name: string) => normalizeSkillName(name)
const notFound = Object.freeze({ ok: false as const, code: 'NOT_FOUND' as const })
const shadowed = Object.freeze({ ok: false as const, code: 'SHADOWED' as const })
const noSkills: readonly SkillActual[] = Object.freeze([])

type Candidate = Readonly<{ skill: SkillActual; packageId: string; body: string }>

function bundleCandidates(ctx: AssemblyContext): readonly Candidate[] {
  const { deps, profile } = ctx
  const pin = deps.compositionPin
  const catalog = profile.bundleCatalog
  if (
    !pin?.bundles.length ||
    !catalog ||
    deps.compositionProfileHash === undefined ||
    !Object.values(catalog).some((entry) => entry.mainSkills?.length)
  )
    return []
  const candidates = expandBundles(pin.bundles, catalog).flatMap((entry) => {
    if (catalog[entry.id] !== entry || !entry.id.startsWith(`${entry.sourcePackage}#`)) return []
    return (entry.mainSkills ?? []).flatMap(({ name, description, body }): Candidate[] => {
      if (!entry.document.mainSkills?.includes(name)) return []
      const sourceId = sha256Hex(`main-bundle-skill\0${entry.id}\0${name}`)
      const skill: SkillActual = {
        kind: 'skill',
        resourceId: `skill/package/package/${sourceId}`,
        name,
        description,
        revision: sha256Hex(body),
        sourceIdentity: { scope: 'package', rootKey: 'package', sourceId },
        priority: 50,
        resolution: { winner: true, shadowed: [] },
        trust: 'trusted',
        desired: 'enabled',
        actual: 'ready',
        stale: false,
      }
      return [{ skill, packageId: entry.sourcePackage, body }]
    })
  })
  if (!candidates.length) return candidates
  const capabilities = resolveSessionCapabilities({
    composition: pin,
    installed: { tools: [{ name: skillRead, readOnly: true, packageId: RELEASE_DEFAULTS.extensionOwner }] },
    live: {
      skills: candidates.map(({ skill, packageId }) => ({
        id: skill.resourceId,
        name: skill.name,
        packageId,
      })),
    },
  })
  return capabilityEnabled(capabilities.tools, skillRead)
    ? candidates.filter(({ skill }) => capabilityEnabled(capabilities.skills, skill.resourceId))
    : []
}

function pinnedRoot(ctx: AssemblyContext) {
  const { profileDir, compositionPin, compositionProfileHash } = ctx.deps
  const store = new CompositionSessionStore(profileDir)
  const checked = new WeakMap<SessionImpl, boolean>()
  return (key: string): SessionImpl | undefined => {
    const session = ctx.live.kernel.peek()?.get(key)
    const start = session?.state.session
    if (
      !session ||
      !start ||
      start.key !== key ||
      session.closingOrClosed ||
      start.delegation !== undefined ||
      start.imported !== undefined ||
      (start as { fork?: unknown }).fork !== undefined ||
      session.d.delegation !== undefined ||
      session.d.roleDelegation !== undefined ||
      ((start.parent !== undefined || session.d.log.parent !== undefined) && session.state.humanFork !== true)
    )
      return undefined
    let matches = checked.get(session)
    if (matches === undefined) {
      // A live session's composition intent is immutable; check it once, not on every discover/read.
      const binding = store.readIfValid(key)
      matches =
        !!binding &&
        !binding.legacy &&
        binding.tree.hash === compositionPin?.hash &&
        binding.profile.hash === compositionProfileHash
      checked.set(session, matches)
    }
    return matches ? session : undefined
  }
}

/** A body-only native Skill view: no global registration, persisted Skill resource, or file fence. */
export function createMainBundleSkills(ctx: AssemblyContext) {
  const candidates = bundleCandidates(ctx)
  if (!candidates.length) return undefined
  const owners = new Map(candidates.map(({ skill, packageId }) => [skill.resourceId, packageId]))
  const names = new Map<string, Candidate | null>()
  for (const candidate of candidates) {
    const key = nameKey(candidate.skill.name)
    names.set(key, names.has(key) ? null : candidate)
  }
  // Ambiguous trusted declarations are not readable. In this scope, the reserved name cannot fall
  // through to ambient workspace content even when two selected bundles claim it.
  const winners = [...names.values()].filter((candidate) => candidate !== null)
  const listed = Object.freeze(winners.map(({ skill }) => Object.freeze(skill)))
  const bodies = new Map(
    winners.map(({ skill, body }) => [
      skill.resourceId,
      Object.freeze({ ok: true as const, content: body, revision: skill.revision }),
    ]),
  )
  const root = pinnedRoot(ctx)
  const readable = (key: string) => {
    const session = root(key)
    if (!session) return false
    const allow = session.preset.tools.allow
    const filter = session.toolFilter
    return (
      (allow === undefined || allow.includes(skillRead)) &&
      (filter.allow === undefined || filter.allow.includes(skillRead)) &&
      !filter.deny?.includes(skillRead) &&
      session.d.registry.resolve(skillRead)?.source.source === RELEASE_DEFAULTS.skillExtension
    )
  }

  const augment = (base: SkillRuntimeInput | undefined): SkillRuntimeInput => {
    // Keep the exact lease identity, not just an ambient session id whose async work might escape.
    const workspace = new AsyncLocalStorage<{ key: string; active: boolean }>()
    const applies = (key?: string) => {
      const call = workspace.getStore()
      return !!call?.active && (key === undefined || key === call.key) && readable(call.key)
    }
    const shadows = (id: string, key: string) =>
      applies(key) && base?.list().some((skill) => skill.resourceId === id && names.has(nameKey(skill.name)))
    return Object.freeze<SkillRuntimeInput>({
      ...base,
      list: () => {
        const ordinary = base?.list() ?? noSkills
        if (!applies()) return ordinary
        return ordinary.length
          ? [...ordinary.filter((skill) => !names.has(nameKey(skill.name))), ...listed]
          : listed
      },
      read: (id, session) => {
        if (owners.has(id)) return (applies(session.sessionKey) ? bodies.get(id) : undefined) ?? notFound
        return shadows(id, session.sessionKey) ? shadowed : (base?.read(id, session) ?? notFound)
      },
      readFile: (id, revision, path, session) => {
        if (owners.has(id)) return notFound
        return shadows(id, session.sessionKey)
          ? shadowed
          : (base?.readFile(id, revision, path, session) ?? notFound)
      },
      scopeWorkspace: (workspaceRoot, key, invoke) => {
        const call = { key, active: true }
        const run = async () => {
          try {
            return await workspace.run(call, invoke)
          } finally {
            call.active = false
          }
        }
        return base?.scopeWorkspace ? base.scopeWorkspace(workspaceRoot, key, run) : run()
      },
    })
  }
  const maskedTools = new WeakMap<ToolRegistry, ToolRegistry>()
  return {
    owners,
    augment,
    readable,
    scopeTools(key: string, tools: ToolRegistry): ToolRegistry {
      if (root(key)) return tools
      let view = maskedTools.get(tools)
      if (!view) {
        view = new ToolRegistryView(tools, () =>
          tools
            .list()
            .filter(({ name }) => name !== skillRead && name !== 'skill_read_file')
            .map(({ name }) => name),
        )
        maskedTools.set(tools, view)
      }
      return view
    },
  }
}
