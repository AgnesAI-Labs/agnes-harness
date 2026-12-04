import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import type { PresetView } from '@agnes/core-common/step/preset'
import type { SandboxSeam } from '@agnes/core-effects/effects/seams'
import type { ChildRole, ToolPolicy } from '@agnes/extension-api'
import type { Actor } from '@agnes/protocol'
import type { SessionOptions } from '../kernel.js'
import type { RegistrySnapshot } from '../registry/tools.js'
import { type McpCatalogScopeSession, freezeMcpCatalogScope } from '../runtime/mcp-catalog-scope.js'
import type { SessionImpl } from '../step/session.js'
import { roleAuthority } from './role-authority.js'

export const ROLE_DELEGATION = 'x/core/role-delegation'
export const ROLE_APPROVAL_REFUSAL =
  'Role subagents cannot approve operations or sign business actions. Return the findings and hand this action back to the main assistant.'

/** Plain backend-captured data, recorded on the child's own ledger, never accepted from tool JSON. */
export type RoleDelegation = {
  role: ChildRole
  parentKey: string
  actor: Actor
  tools: string[]
  /** Literal resource allowlists; empty means deny, unlike composition default selections. */
  resources?: { mcp: string[]; skills: string[] }
  generationLimit: number
  maxFanOut: number
  permission: 'read-only' | 'workspace-write'
  approvalPolicy: 'never'
  parentPolicy: string
  /** The application declared `delegatedFullAccess`: core tool gates follow the live parent's full access. */
  delegatedFullAccess?: true
  /** Captured before admission awaits; absent legacy evidence is conservatively tainted. */
  parentTainted?: boolean
  /** Scheduled/unattended ancestors cannot acquire an interactive human surface. */
  humanApprovals?: boolean
  commandTable?: PresetView['approval']['commandTable']
  /** Retained ancestor floors for nested roles; each table keeps its own decision order. */
  policyCeilings?: Array<{ policy: string; commandTable?: PresetView['approval']['commandTable'] }>
  sandboxRequired: boolean
  /**
   * The parent's commands ran under the Windows write restriction. The child's own workspace must
   * run under at least that restriction; it is never a reason to require full isolation.
   */
  windowsWriteRestricted?: true
  /** Opaque seam snapshot: Core persists it; the Host filesystem enforces it. */
  filesystem: ReturnType<SandboxSeam['fsPolicy']>
}

/** Host resolves an adopted application's role; Core still owns child identity and lifecycle. */
export type ResolvedChildRole = {
  role: ChildRole
  open(key: string, options: SessionOptions): Promise<SessionImpl>
}
export type ChildRolePort = {
  /** Reopen an existing child's pinned composition and captured authority; never resolve afresh. */
  reopen?(key: string, options: SessionOptions): Promise<SessionImpl>
  list(parent: SessionImpl): Promise<readonly ChildRole[]>
  resolve(parent: SessionImpl, ref: string): Promise<ResolvedChildRole>
}

/** Read only a Core-written register; user/assistant prose is never role attribution. */
export async function recordedChildRole(
  parent: SessionImpl,
  childKey: string,
): Promise<ChildRole | undefined> {
  const [row] = await parent.d.log.storage.scan(childKey, { type: ROLE_DELEGATION, limit: 1 })
  if (row?.origin !== 'system' || row.trust !== 'trusted') return undefined
  const data = row.data
  if (!data || typeof data !== 'object' || Array.isArray(data)) return undefined
  const role = data.role
  if (!role || typeof role !== 'object' || Array.isArray(role) || typeof role.ref !== 'string')
    return undefined
  const title = role.title
  if (!title || typeof title !== 'object' || Array.isArray(title) || typeof title.en !== 'string')
    return undefined
  return {
    ref: role.ref,
    title: { en: title.en, ...(typeof title['zh-CN'] === 'string' ? { 'zh-CN': title['zh-CN'] } : {}) },
  }
}

/**
 * Session-local descriptions; shared ToolDefs and their execution fingerprints stay unchanged.
 * `session` is passed only when a turn freezes its snapshot, so the mounted MCP catalog fact is
 * recorded then and kept until the first request. Callers that only rewrite role text omit it.
 */
export function roleToolSnapshot(
  snapshot: RegistrySnapshot,
  roles: readonly ChildRole[],
  session?: McpCatalogScopeSession,
): RegistrySnapshot {
  if (session) freezeMcpCatalogScope(session)
  const original = snapshot.byName.get('subagent_spawn')
  if (!original || !roles.length) return snapshot
  const heading =
    '\nAvailable application roles (choose role by exact ref). A role starts fresh with its own persona and tools. Do not combine role with model or fork. Tool effects needing approval wait for a human in the owning session; business signatures must return to the main assistant:'
  const overflow = '\nAdditional roles remain available by exact ref from the adopted application.'
  let description = original.description
  const localized = (value: ChildRole['title'] | undefined, limit: number) => {
    if (!value) return ''
    const half = value['zh-CN'] ? Math.max(0, Math.floor((limit - 3) / 2)) : limit
    return [value.en.slice(0, half), value['zh-CN']?.slice(0, half)].filter(Boolean).join(' / ')
  }
  // Bound the display, not the roster. Never truncate the original tool contract.
  if (description.length + heading.length + overflow.length <= 3800) {
    description += heading
    const limit = 3800 - overflow.length
    const room = Math.max(
      0,
      Math.floor(
        (limit - description.length - roles.reduce((size, role) => size + role.ref.length + 5, 0)) /
          roles.length,
      ),
    )
    for (const role of roles) {
      const titleLimit = Math.min(100, Math.floor(room / 2))
      const title = localized(role.title, titleLimit)
      const purpose = localized(role.description, Math.min(160, room - titleLimit))
      const line = `\n${role.ref}${title ? `: ${title}` : ''}${purpose ? `. ${purpose}` : ''}`.replace(
        /[\r\t]/g,
        ' ',
      )
      if (description.length + line.length > limit) {
        description += overflow
        break
      }
      description += line
    }
  }
  const tool = Object.freeze({
    ...original,
    description,
    meta: Object.freeze({ ...original.meta, deferLoading: false }),
  })
  const byName = new Map(snapshot.byName)
  byName.set(tool.name, tool)
  const defs = Object.freeze(snapshot.defs.map((def) => (def.name === tool.name ? tool : def)))
  return Object.freeze({
    ...snapshot,
    defs,
    byName,
    hash: sha256Hex(
      canonicalJson(defs.map(({ name, description, parameters }) => ({ name, description, parameters }))),
    ),
  })
}

/** Kept at the role contract for callers; the normalized authority owns policy composition. */
export function intersectRoleToolPolicy(
  own: ToolPolicy,
  parent: ToolPolicy,
  captured: RoleDelegation,
): ToolPolicy {
  return roleAuthority(captured).toolPolicy(own, parent)
}
