import { digest, selectedTerm } from '@agnes/cua'
import {
  type Call,
  type GrantOptions,
  type GrantScope,
  type GrantState,
  type GrantTerm,
  policyVersion,
} from '@agnes/cua-contract'
import type { PersistenceMetadataNamespace } from '@agnes/extension-api'

type Access = {
  kind: 'access'
  identity: string
  grantRevision: number
  subjectRevision: string
  scope: GrantScope
  options: GrantOptions
}
type Choice = { decisionId: string; lifetime: GrantTerm['lifetime'] | 'deny' }
type RecordEntry = {
  term: GrantTerm
  decisionId: string
  scope: GrantScope
  policyVersion: string
  epoch: number
}
type Bucket = { revision: number; entries: RecordEntry[] }
export interface DesktopGrantAuthority {
  /** Monotonic across mode changes, even when switching back. Reject stale callers. */
  epoch(call: Call): number
  /** Trusted UI response bound to this exact card, including selected lifetime. */
  decide(call: Call, card: Access, signal: AbortSignal): Promise<Choice>
  /** Recheck current identity, persistence eligibility and decision before committing. */
  current(call: Call, card: Access, choice: Choice): boolean
  drain(call: Call, identity: string, revision: number): Promise<void>
}
function requireValid(value: unknown): asserts value {
  if (!value) throw new Error('STALE_GRANT')
}
function key({ actor, profile, device, desktop }: Call, identity: string) {
  requireValid(actor && profile && device && desktop && identity)
  return digest({ actor, profile, device, desktop, identity })
}
function load(store: PersistenceMetadataNamespace, id: string): Bucket {
  const raw = store.get(id)
  if (raw === undefined) return { revision: 0, entries: [] }
  const b = raw as Bucket
  requireValid(b && Number.isSafeInteger(b.revision) && b.revision > 0 && Array.isArray(b.entries))
  return b
}
function save(store: PersistenceMetadataNamespace, id: string, b: Bucket, entries: RecordEntry[]) {
  const revision = b.revision + 1
  requireValid(Number.isSafeInteger(revision))
  store.set(id, { revision, entries })
  return revision
}

/** Use a Host-private namespace. The plugin and model never receive this handle. */
export function createDesktopGrants(store: PersistenceMetadataNamespace, authority: DesktopGrantAuthority) {
  function epoch(call: Call) {
    const value = authority.epoch(call)
    requireValid(
      Number.isSafeInteger(value) &&
        value >= 0 &&
        call.session &&
        (call.permissionMode === 'step' || call.permissionMode === 'app'),
    )
    return value
  }
  return {
    async readGrant(call: Call, identity: string, signal: AbortSignal): Promise<GrantState> {
      signal.throwIfAborted()
      const active = epoch(call)
      const { entries, revision } = load(store, key(call, identity))
      const row = entries.find(
        (e) =>
          e.epoch === active &&
          e.scope.mode === call.permissionMode &&
          e.policyVersion === policyVersion &&
          (e.term.lifetime === 'persistent' ||
            (e.term.lifetime === 'session' && e.term.session === call.session)),
      )
      if (!row) return { access: 'missing', revision }
      requireValid(
        row.decisionId &&
          Array.isArray(row.scope.destinations) &&
          Array.isArray(row.scope.readModes) &&
          row.scope.operations === (call.permissionMode === 'app' ? 'all' : 'ordinary'),
      )
      return { access: 'granted', identity, revision, scope: row.scope, term: row.term }
    },
    async requestAccess(ctx: Call, review: Access, signal: AbortSignal) {
      signal.throwIfAborted()
      const call = structuredClone(ctx)
      const card = structuredClone(review)
      const active = epoch(call)
      const id = key(call, card.identity)
      requireValid(
        card.subjectRevision &&
          card.scope.mode === call.permissionMode &&
          card.scope.operations === (call.permissionMode === 'app' ? 'all' : 'ordinary') &&
          load(store, id).revision === card.grantRevision,
      )
      requireValid(![...card.scope.destinations, ...card.scope.readModes].includes('historyScreenshots'))
      const choice = await authority.decide(call, structuredClone(card), signal)
      const term = selectedTerm(card.options, choice.lifetime, call.session)
      if (!term) return false
      return store.transaction(() => {
        signal.throwIfAborted()
        const b = load(store, id)
        requireValid(
          choice.decisionId &&
            b.revision === card.grantRevision &&
            epoch(call) === active &&
            authority.current(call, card, choice),
        )
        const retained =
          term.lifetime === 'persistent'
            ? []
            : b.entries.filter(
                (e) => e.epoch === active && e.term.lifetime === 'session' && e.term.session !== call.session,
              )
        save(store, id, b, [
          ...retained,
          { term, epoch: active, policyVersion, scope: card.scope, decisionId: choice.decisionId },
        ])
        return true
      })
    },
    async revoke(call: Call, identity: string, expected: number) {
      const id = key(call, identity)
      const revision = store.transaction(() => {
        const b = load(store, id)
        requireValid(b.revision === expected)
        return save(store, id, b, [])
      })
      await authority.drain(call, identity, revision)
      return revision
    },
    endSession(session: string) {
      requireValid(session)
      store.transaction(() => {
        for (const { key: id } of store.entries()) {
          const b = load(store, id)
          const kept = b.entries.filter((e) => e.term.lifetime !== 'session' || e.term.session !== session)
          if (kept.length !== b.entries.length) save(store, id, b, kept)
        }
      })
    },
  }
}
