import type { CallContext, LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import type { ManagedInputResult } from '@agnes/extension-api'
import {
  type ManagedInputCountResult,
  type ManagedInputDecideParams,
  type ManagedInputDecideResult,
  type ManagedInputGetParams,
  type ManagedInputGetResult,
  type ManagedInputListResult,
  rpcError,
  validateMethod,
} from '@agnes/protocol'
import type { OwnerInputAttention } from './managed-input-notes.js'
import type { ManagedInputRow } from './managed-session-inputs.js'
import { detached, type ManagedSessionRecord } from './managed-session-records.js'

/** What the review RPC reads and decides through: the owner input engine's `review` and `decide`. */
export interface ManagedInputReviewEngine {
  review(
    sessionId: string,
    key: string,
  ):
    | { input: ManagedInputRow; binding: { taskId: string; taskGeneration: number; startKey: string } }
    | undefined
  decide(
    sessionId: string,
    key: string,
    decision: 'deliver' | 'retain' | 'discard',
    expectVersion: number,
  ): Promise<ManagedInputResult>
  /** Across sessions: inputs waiting on the owner, and inputs held without progress. */
  attention(limit: number): OwnerInputAttention[]
}

/** The worker's `channels.receipts` command for one receipt owner, or (`parkedAll`) for every one. */
export type ReceiptCommand =
  | { op: 'parked'; owner: string }
  | { op: 'parkedAll'; limit: number }
  | { op: 'redeliver' | 'discard'; owner: string; receiptId: string }

export interface ManagedInputReviewDeps {
  engine: ManagedInputReviewEngine
  /** The durable session-owner gate (`requireSessionOwner`). */
  requireOwner(method: string, sessionId: string, context: CallContext): void
  /** The channel receipt owner of the managed service that holds this session; undefined for any other session. */
  receiptOwner(sessionId: string): string | undefined
  /** A session of the managed service a receipt owner names, through which its panel can act; undefined when it has none. */
  receiptSession(owner: string): string | undefined
  receipts(command: ReceiptCommand): Promise<unknown>
}

/** The result carries at most this many history entries (newest kept) and parked receipts. */
const LIST_LIMIT = 256

/**
 * Only the owner, at the owner's own Web page, reads or decides an owner input. The page is the
 * connection that came through the local Web listener with the local credential. A bundled app's
 * local SDK client holds the same credential but opens the Unix socket, so it is refused here, as is
 * every remote or Surface identity. Plugin backends have no client connection. Plugin browser code
 * shares the page's connection, so this check cannot see it: the page's own client refuses these
 * methods unless the call goes through the page's private owner caller (`reserveOwnerOnly` in
 * `@agnes/web-client`), which covers every plugin API built on that client. Code in the same page can
 * still patch the page's WebSocket or open its own socket; same-page code is not isolated.
 */
function requireOwnerPage(method: string, context: CallContext): void {
  const conn = context.conn
  if (conn.authKind !== 'local' || conn.credentialKind !== 'local' || conn.localListener !== 'web')
    throw rpcError('CAPABILITY_DENIED', { method, reason: 'owner web page required' })
}

function view(review: NonNullable<ReturnType<ManagedInputReviewEngine['review']>>) {
  const input = review.input
  return {
    key: input.key,
    kind: input.kind,
    state: input.state,
    reason: input.reason,
    version: input.version,
    text: input.text,
    source: input.source,
    binding: review.binding,
    ...(input.consumedTurn === null ? {} : { turn: input.consumedTurn }),
    ...(input.consumedSeq === null ? {} : { seq: input.consumedSeq }),
    history: input.history.slice(-LIST_LIMIT).map((entry) => ({
      version: entry.version,
      state: entry.state,
      reason: entry.reason,
      at: new Date(entry.at).toISOString(),
      by: entry.by,
    })),
  }
}

function parked(value: unknown): ManagedInputGetResult['parkedReceipts'] {
  const receipts = (value as { receipts?: unknown } | null)?.receipts
  if (!Array.isArray(receipts)) throw rpcError('INTERNAL_ERROR', { code: 'RECEIPTS_UNAVAILABLE' })
  return receipts.slice(0, LIST_LIMIT).map((receipt: ManagedInputGetResult['parkedReceipts'][number]) => ({
    receiptId: receipt.receiptId,
    service: receipt.service,
    kind: receipt.kind,
    text: receipt.text,
    at: receipt.at,
    attempts: receipt.attempts,
  }))
}

/** Every parked receipt, each with the session its panel can act through, or null when the service has none. */
function allParked(value: unknown, session: (owner: string) => string | null) {
  const receipts = (value as { receipts?: unknown } | null)?.receipts
  if (!Array.isArray(receipts)) throw rpcError('INTERNAL_ERROR', { code: 'RECEIPTS_UNAVAILABLE' })
  return receipts
    .slice(0, LIST_LIMIT)
    .map((receipt: ManagedInputGetResult['parkedReceipts'][number] & { owner: string }) => ({
      sessionId: session(receipt.owner),
      receiptId: receipt.receiptId,
      service: receipt.service,
      kind: receipt.kind,
      text: receipt.text,
      at: receipt.at,
      attempts: receipt.attempts,
    }))
}

function listed(item: OwnerInputAttention): ManagedInputListResult['inputs'][number] {
  const input = item.input
  return {
    sessionId: input.sessionId,
    key: input.key,
    kind: input.kind,
    state: input.state,
    reason: input.reason,
    version: input.version,
    at: new Date(input.updatedAt).toISOString(),
    ...(item.held ? { held: item.held } : {}),
  }
}

export function registerManagedInputReview(ep: LocalEndpoint, deps: ManagedInputReviewDeps): void {
  async function readList(
    method: 'managedInput.list' | 'managedInput.count',
    context: CallContext,
  ): Promise<ManagedInputListResult> {
    requireOwnerPage(method, context)
    const { principalId } = context.conn
    const selectedSessions = new Set<string>()
    const receiptSessions = new Map<string, string | null>()
    const mine = (sessionId: string) => {
      if (selectedSessions.has(sessionId)) return true
      try {
        deps.requireOwner(method, sessionId, context)
        selectedSessions.add(sessionId)
        return true
      } catch {
        return false
      }
    }
    const verify = () => {
      if (context.signal.aborted || context.conn.principalId !== principalId)
        throw rpcError('CAPABILITY_DENIED')
      try {
        requireOwnerPage(method, context)
        for (const sessionId of selectedSessions) deps.requireOwner(method, sessionId, context)
        for (const [owner, sessionId] of receiptSessions) {
          if (sessionId !== null && deps.receiptSession(owner) !== sessionId)
            throw rpcError('CAPABILITY_DENIED')
        }
      } catch {
        // A revoked read carries no session id or details from the Worker or ownership gate.
        throw rpcError('CAPABILITY_DENIED')
      }
    }
    const inputs = deps.engine
      .attention(LIST_LIMIT)
      .slice(0, LIST_LIMIT)
      .filter((item) => mine(item.input.sessionId))
      .map(listed)
    let receipts: unknown
    try {
      receipts = await deps.receipts({ op: 'parkedAll', limit: LIST_LIMIT })
    } finally {
      // Check the initial selection before using the Worker reply or reporting its failure.
      verify()
    }
    const parkedReceipts = allParked(receipts, (owner) => {
      const selected = receiptSessions.get(owner)
      if (selected !== undefined) return selected
      const sessionId = deps.receiptSession(owner)
      const mapped = sessionId !== undefined && mine(sessionId) ? sessionId : null
      receiptSessions.set(owner, mapped)
      return mapped
    })
    context.beforeRespond?.(verify)
    return { inputs, parkedReceipts }
  }

  // Both reads start from the same owner-scoped list across sessions.
  ep.register('_agnes/v1/managedInput.list', (_params, context) => readList('managedInput.list', context))
  ep.register('_agnes/v1/managedInput.count', async (_params, context): Promise<ManagedInputCountResult> => {
    const result = await readList('managedInput.count', context)
    // The endpoint checks list results on the wire. Check the same rows before discarding them.
    const validation = validateMethod('_agnes/v1/managedInput.list', 'result', result)
    if (!validation.ok)
      throw rpcError('INTERNAL_ERROR', {
        code: 'RESULT_INVALID',
        method: '_agnes/v1/managedInput.count',
        errors: validation.errors,
      })
    return { count: result.inputs.length + result.parkedReceipts.length }
  })
  ep.register('_agnes/v1/managedInput.get', async (params, context): Promise<ManagedInputGetResult> => {
    const { sessionId, key } = params as ManagedInputGetParams
    requireOwnerPage('managedInput.get', context)
    deps.requireOwner('managedInput.get', sessionId, context)
    const review = deps.engine.review(sessionId, key)
    const owner = deps.receiptOwner(sessionId)
    return {
      input: review ? view(review) : null,
      parkedReceipts: owner ? parked(await deps.receipts({ op: 'parked', owner })) : [],
    }
  })
  ep.register('_agnes/v1/managedInput.decide', async (params, context): Promise<ManagedInputDecideResult> => {
    const { sessionId, target } = params as ManagedInputDecideParams
    requireOwnerPage('managedInput.decide', context)
    deps.requireOwner('managedInput.decide', sessionId, context)
    if (target.kind === 'receipt') {
      const owner = deps.receiptOwner(sessionId)
      if (!owner) throw rpcError('SEMANTIC_REJECTED', { code: 'RECEIPT_NOT_PARKED' })
      const settled = await deps.receipts({ op: target.decision, owner, receiptId: target.receiptId })
      const receipt = (settled as { receipt?: unknown } | null)?.receipt
      if (receipt !== 'pending' && receipt !== 'discarded')
        throw rpcError('INTERNAL_ERROR', { code: 'RECEIPTS_UNAVAILABLE' })
      return { receipt }
    }
    // The decision applies to the version the owner was shown, never to one that changed since.
    const current = deps.engine.review(sessionId, target.key)?.input.version
    if (current === undefined) throw rpcError('SEMANTIC_REJECTED', { code: 'OWNER_INPUT_UNKNOWN' })
    if (current !== target.version)
      throw rpcError('SEMANTIC_REJECTED', { code: 'VERSION_CHANGED', version: current })
    // The engine's own refusals (OWNER_INPUT_STALE, _FINAL, _UNKNOWN, _NO_TEXT, _SUBMITTED) pass through as thrown.
    const result = await deps.engine.decide(sessionId, target.key, target.decision, target.version)
    if (!('version' in result)) throw rpcError('INTERNAL_ERROR', { code: 'INPUT_STATE_UNAVAILABLE' })
    return { state: result.state, version: result.version }
  })
}

/**
 * The receipt owner of a managed session: the channel receipt store keys a service's receipts by the same
 * `grantKey(packageId, row)` the session records use as owner, so a session's panel reaches only the
 * receipts of the service that holds it. A detached session (its package removed) has none.
 */
export function managedInputReceiptOwner(records: {
  get(sessionId: string): Pick<ManagedSessionRecord, 'owner'> | undefined
}): (sessionId: string) => string | undefined {
  return (sessionId) => {
    const record = records.get(sessionId)
    return record && !detached(record) ? record.owner : undefined
  }
}

/**
 * The session a parked receipt's actions go through: the newest of its service's sessions, an archived
 * one only when there is no other. A receipt owner is a `grantKey`, never a detached owner.
 */
export function managedInputReceiptSession(records: {
  list(owner: string): readonly Pick<ManagedSessionRecord, 'sessionId' | 'archived'>[]
}): (owner: string) => string | undefined {
  return (owner) => {
    const sessions = records.list(owner)
    return (sessions.findLast((record) => !record.archived) ?? sessions.at(-1))?.sessionId
  }
}

/** The daemon's wiring: the owner input engine, the session records and the shared worker's receipt command. */
export function registerOwnerInputReview(
  ep: LocalEndpoint,
  deps: {
    engine: ManagedInputReviewEngine | undefined
    records:
      | {
          get(sessionId: string): Pick<ManagedSessionRecord, 'owner'> | undefined
          list(owner: string): readonly Pick<ManagedSessionRecord, 'sessionId' | 'archived'>[]
        }
      | undefined
    requireOwner: ManagedInputReviewDeps['requireOwner']
    worker(): Promise<{
      command(method: 'channels.receipts', params: Record<string, unknown>): Promise<unknown>
    }>
  },
): void {
  if (!deps.engine || !deps.records) return
  registerManagedInputReview(ep, {
    engine: deps.engine,
    requireOwner: deps.requireOwner,
    receiptOwner: managedInputReceiptOwner(deps.records),
    receiptSession: managedInputReceiptSession(deps.records),
    receipts: async (command) => (await deps.worker()).command('channels.receipts', { ...command }),
  })
}
