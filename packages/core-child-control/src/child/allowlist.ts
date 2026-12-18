import { CoreError } from '@agnes/core-common/types'
import type { ChildAgentAllowlist, ChildAgentAllowlistConfig } from '@agnes/extension-api'

type LiveSession = Readonly<{
  key: string
  closingOrClosed: boolean
  onClosed(listener: () => void): () => void
}>
type LivePolicy = {
  inherited?: ChildAgentAllowlist
  inheritedExactModels?: boolean
  owners?: Map<string, ChildAgentAllowlist>
}

type OpeningPolicy = {
  policy: ChildAgentAllowlist
  exactModels: boolean
}

const sessions = new Map<string, ChildAgentAllowlist>()
const liveSessions = new Map<string, Map<LiveSession, LivePolicy>>()
const openingPolicies = new Map<string, OpeningPolicy[]>()
let fallback: ChildAgentAllowlist | undefined

function livePolicy(session: LiveSession): LivePolicy {
  const key = session.key
  let entries = liveSessions.get(key)
  if (!entries) {
    entries = new Map()
    liveSessions.set(key, entries)
  }
  let entry = entries.get(session)
  if (!entry) {
    entry = {}
    entries.set(session, entry)
    const binding = entries
    session.onClosed(() => {
      if (liveSessions.get(key) !== binding) return
      binding.delete(session)
      if (binding.size === 0) liveSessions.delete(key)
    })
  }
  return entry
}

function matchesModelRule(rule: string, candidate: string): boolean {
  if (rule === candidate) return true
  if (rule.includes('/')) return false
  const slash = candidate.indexOf('/')
  return slash > 0 && candidate.slice(slash + 1) === rule
}

function intersectModels(left?: readonly string[], right?: readonly string[]): readonly string[] | undefined {
  if (!left || !right) return left ?? right
  const out: string[] = []
  for (const l of left) if (right.some((r) => matchesModelRule(r, l)) && !out.includes(l)) out.push(l)
  for (const r of right) if (left.some((l) => matchesModelRule(l, r)) && !out.includes(r)) out.push(r)
  return Object.freeze(out)
}

function narrow(
  base: ChildAgentAllowlist | undefined,
  limit: ChildAgentAllowlist | undefined,
): ChildAgentAllowlist | undefined {
  if (!base || !limit) return base ?? limit
  const intersect = (left?: readonly string[], right?: readonly string[]) =>
    left && right ? Object.freeze(left.filter((item) => right.includes(item))) : (left ?? right)
  const models = intersectModels(base.models, limit.models)
  const providers = intersect(base.providers, limit.providers)
  return Object.freeze({
    ...(models === undefined ? {} : { models }),
    ...(providers === undefined ? {} : { providers }),
  })
}

function copyList(value: readonly string[], label: string): readonly string[] {
  if (value.some((item) => typeof item !== 'string' || item.length === 0))
    throw new CoreError('E_ENVELOPE', `${label} must be an array of non-empty strings`)
  return Object.freeze([...value])
}

export function normalizeChildAgentAllowlist(value: ChildAgentAllowlist): ChildAgentAllowlist {
  const allowlist: { models?: readonly string[]; providers?: readonly string[] } = {}
  if (value.models !== undefined) allowlist.models = copyList(value.models, 'allow.models')
  if (value.providers !== undefined) allowlist.providers = copyList(value.providers, 'allow.providers')
  return Object.freeze(allowlist)
}

/** Replace the deployment default and any named session lists. Other session overrides stay. */
export function applyChildAgentConfig(config: ChildAgentAllowlistConfig | undefined): void {
  if (!config) return
  if (config.allow) fallback = normalizeChildAgentAllowlist(config.allow)
  for (const [sessionKey, allowlist] of Object.entries(config.sessions ?? {}))
    sessions.set(sessionKey, normalizeChildAgentAllowlist(allowlist))
}

/** A live owner can only narrow the deployment policy, and can only remove its own restriction. */
export function setChildAgentAllowlist(
  sessionKey: string,
  allowlist: ChildAgentAllowlist | undefined,
  scope?: { session: LiveSession; owner: string },
): void {
  if (!sessionKey) throw new CoreError('E_ENVELOPE', 'session key is required')
  if (!scope) {
    if (allowlist === undefined) sessions.delete(sessionKey)
    else sessions.set(sessionKey, normalizeChildAgentAllowlist(allowlist))
    return
  }
  if (scope.session.key !== sessionKey || scope.session.closingOrClosed)
    throw new CoreError('E_CLOSED', 'child allowlist session is not active')
  const binding = livePolicy(scope.session)
  if (allowlist === undefined) binding.owners?.delete(scope.owner)
  else {
    binding.owners ??= new Map()
    binding.owners.set(scope.owner, normalizeChildAgentAllowlist(allowlist))
  }
}

export function childAgentAllowlist(
  sessionKey: string,
  session?: LiveSession,
): ChildAgentAllowlist | undefined {
  const entries = liveSessions.get(sessionKey)
  // The legacy key-only reader can see a unique live session, never a different live session's
  // restrictions when more than one Host has opened the same default key.
  const owner = session ?? (entries?.size === 1 ? entries.keys().next().value : undefined)
  const entry = owner && !owner.closingOrClosed ? entries?.get(owner) : undefined
  const opening = openingPolicies.get(sessionKey)?.at(-1)
  const inherited = entry?.inherited ?? opening?.policy
  // The captured parent policy already includes its deployment default or named override. Only a
  // policy explicitly named for the child can narrow that inheritance further.
  let allowlist = narrow(sessions.get(sessionKey), inherited) ?? fallback
  if (entry?.owners) for (const policy of entry.owners.values()) allowlist = narrow(allowlist, policy)
  return allowlist
}

export function isExactChildModelPolicy(sessionKey: string, session?: LiveSession): boolean {
  const entries = liveSessions.get(sessionKey)
  const owner = session ?? (entries?.size === 1 ? entries.keys().next().value : undefined)
  const entry = owner && !owner.closingOrClosed ? entries?.get(owner) : undefined
  const opening = openingPolicies.get(sessionKey)?.at(-1)
  const inheritedExact = entry?.inheritedExactModels ?? opening?.exactModels ?? false
  const ownExact = entry?.owners ? [...entry.owners.values()].some((p) => p.models !== undefined) : false
  return Boolean(inheritedExact || ownExact)
}

/** A child captures its parent's restrictions, including while its startup hooks are running. */
export function withInheritedChildAllowlist<T extends LiveSession>(
  parent: LiveSession,
  childKey: string,
  open: () => Promise<T>,
): Promise<T> {
  const policy = childAgentAllowlist(parent.key, parent)
  if (!policy) return open()
  const exactModels = isExactChildModelPolicy(parent.key, parent)
  const opening: OpeningPolicy = { policy, exactModels }
  let stack = openingPolicies.get(childKey)
  if (!stack) {
    stack = []
    openingPolicies.set(childKey, stack)
  }
  stack.push(opening)
  return (async () => {
    try {
      const child = await open()
      if (!child.closingOrClosed) {
        const binding = livePolicy(child)
        binding.inherited = policy
        binding.inheritedExactModels = exactModels
      }
      return child
    } finally {
      const current = openingPolicies.get(childKey)
      if (current) {
        const idx = current.lastIndexOf(opening)
        if (idx >= 0) current.splice(idx, 1)
        if (current.length === 0) openingPolicies.delete(childKey)
      }
    }
  })()
}

export function resetChildAgentAllowlists(): void {
  sessions.clear()
  liveSessions.clear()
  openingPolicies.clear()
  fallback = undefined
}

/**
 * Refuse a start the session's allowlist does not name.
 * A set model list also requires the caller to name the model, so an inherited model cannot bypass it.
 */
export function assertChildAgentAllowed(
  sessionKey: string,
  request: { providerId?: string; model?: string },
): void {
  const refusal = childAgentRefusal(childAgentAllowlist(sessionKey), request)
  if (refusal) throw new CoreError(refusal.code, refusal.message, refusal.detail)
}

/** Pure authorization rule, also used by Host capability resolution. */
export function childAgentRefusal(
  allowlist: ChildAgentAllowlist | undefined,
  request: { providerId?: string; model?: string },
):
  | { code: 'E_UNSUPPORTED' | 'E_MODEL_UNKNOWN'; message: string; detail?: Record<string, unknown> }
  | undefined {
  if (
    request.providerId !== undefined &&
    allowlist?.providers &&
    !allowlist.providers.includes(request.providerId)
  )
    return {
      code: 'E_UNSUPPORTED',
      message: `child provider ${request.providerId} is not allowed for this session`,
      detail: { providerId: request.providerId },
    }
  if (allowlist?.models) {
    if (!request.model)
      return {
        code: 'E_MODEL_UNKNOWN',
        message: 'child model must be named when a session model allowlist is set',
      }
    if (!allowlist.models.includes(request.model))
      return {
        code: 'E_MODEL_UNKNOWN',
        message: `child model ${request.model} is not allowed for this session`,
        detail: { model: request.model },
      }
  }
}
