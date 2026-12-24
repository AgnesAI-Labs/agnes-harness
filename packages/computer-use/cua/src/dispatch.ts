import { randomUUID } from 'node:crypto'
import type { Connection, Lease } from '@agnes/cua-contract'
import { readsPixels } from './capabilities.js'
import { accessFor, verifySend } from './policy.js'
import { validateActionResult } from './protocol.js'
import { type Commit, check, isCatalog, type Pending, type RuntimePorts } from './review.js'

const recovery = {
  STALE_TARGET: 'reobserve',
  STALE_REVIEW: 'review',
  PERMISSION_REQUIRED: 'request_access',
  RESOURCE_BUSY: 'wait_user',
  DESKTOP_QUEUE_TIMEOUT: 'wait_user',
  USER_BUSY: 'wait_user',
  AMBIGUOUS: 'handoff',
  WINDOW_NOT_EXPOSED: 'reobserve',
  CONTROL_LOST: 'handoff',
  SENSITIVE: 'handoff',
  LOGIN_REQUIRED: 'handoff',
  UNVERIFIED: 'handoff',
  CLEANUP_FAILED: 'handoff',
  UNKNOWN_OUTCOME: 'verify',
  PARTIAL: 'verify',
  READBACK_FAILED: 'verify',
  VERIFY_REQUIRED: 'verify',
  BLOCKED: 'stop',
  DENIED: 'stop',
  CANCELLED: 'stop',
  INVALID_REQUEST: 'stop',
  INVALID_RESULT: 'stop',
  NOT_RUNNING: 'stop',
  UNAVAILABLE: 'stop',
  UNSUPPORTED: 'stop',
  TIMEOUT: 'stop',
} as const

type Failure = keyof typeof recovery
export class MethodError extends Error {
  constructor(
    readonly code: Failure,
    readonly next: (typeof recovery)[Failure] = recovery[code],
  ) {
    super(code)
  }
}

export function failure(error: unknown, signal: AbortSignal): MethodError {
  if (error instanceof MethodError) return error
  const message = error instanceof Error ? error.message : undefined
  if (message === 'CLEANUP_FAILED') return new MethodError(message)
  if (signal.aborted) return new MethodError('CANCELLED')
  return new MethodError(message && Object.hasOwn(recovery, message) ? (message as Failure) : 'UNAVAILABLE')
}

async function park({ call, op, ready, facts }: Pending, ports: RuntimePorts, signal: AbortSignal) {
  check(op.method === 'handoff' && facts.identity)
  const { actor, profile, session, lane, generation } = call
  const { handoffId } = await ports.park(
    call,
    {
      id: randomUUID(),
      owner: { actor, profile, session, lane, generation },
      operationId: ready.operationId,
      appIdentity: facts.identity,
      targetDigest: facts.targetDigest,
      continuationRef: randomUUID(),
      reason: op.params.reason,
      expiresAt: new Date(Date.now() + 900000).toISOString(),
      cancelEpoch: call.cancelEpoch,
      revision: 1,
      state: 'waiting_for_user',
    },
    signal,
  )
  return { handoffId, state: 'waiting_for_user' }
}

async function permitted(p: Pending, ports: RuntimePorts, signal: AbortSignal) {
  signal.throwIfAborted()
  const { call, facts } = p
  if (!facts.identity) return
  const grant = await ports.readGrant(call, facts.identity, signal)
  check(
    accessFor(call.permissionMode, facts.identity, grant, call.session) === 'granted' &&
      grant.revision === p.grantRevision,
    'DENIED',
  )
  signal.throwIfAborted()
}

export async function dispatch(
  p: Pending,
  commit: Commit,
  conn: Connection,
  ports: RuntimePorts,
  signal: AbortSignal,
  open: () => Promise<Lease>,
  recheck: () => Promise<void>,
) {
  const { call, op, ready, grantRevision } = p
  const { operationId } = ready
  check(
    commit.attempt === 1 &&
      commit.permit &&
      commit.intentSeq &&
      commit.effectId &&
      commit.actionId &&
      commit.subjectRevision === ready.subjectRevision &&
      commit.cancelEpoch === call.cancelEpoch &&
      commit.generation === call.generation &&
      commit.operationId === operationId &&
      (ready.kind !== 'write' || ready.approval === 'covered' || commit.decisionId),
  )
  await ports.verifyCommit(call, commit, signal)
  await recheck()
  if (isCatalog(op)) {
    const value = op.method === 'getCapabilities' ? p.device.summary : await ports.catalog(call, op, signal)
    await permitted(p, ports, signal)
    return validateActionResult(op, value)
  }
  if (op.method === 'handoff') {
    const value = await park(p, ports, signal)
    await permitted(p, ports, signal)
    return validateActionResult(op, value)
  }

  const lease = await open()
  check(
    p.device.status.kind === 'execution' &&
      lease.connection === p.device.status.connection &&
      lease.epoch === call.cancelEpoch,
    'CONTROL_LOST',
  )
  const record = async (phase: 'before' | 'after') => {
    if (!ports.record || ready.kind !== 'write' || ready.subject.risk !== 'ordinary') return
    try {
      signal.throwIfAborted()
      await ports.record(call, operationId, phase, signal)
    } catch {
      // Optional Host history must never trigger another dispatch.
    }
  }
  await record('before')
  await recheck()
  check(conn.peer && !conn.peer.closed.aborted && conn.peer.connection === lease.connection, 'CONTROL_LOST')
  if (ready.kind === 'write') check(!conn.peer.inputIsolation?.aborted, 'CLEANUP_FAILED')
  const method = {
    toolUseId: call.toolUseId,
    request: JSON.stringify(op),
    grantRevision,
    cancelEpoch: call.cancelEpoch,
    operationId,
    permit: commit.permit,
  }
  let raw: unknown
  try {
    raw = await conn.operate(lease, method, signal)
  } catch (error) {
    const refusal = failure(error, signal)
    if (ready.kind !== 'write' || refusal.code === 'CLEANUP_FAILED') throw refusal
    // A failed exchange, interrupted write or malformed reply is never proof of non-dispatch.
    if (['CONTROL_LOST', 'UNAVAILABLE', 'INVALID_RESULT', 'TIMEOUT', 'CANCELLED'].includes(refusal.code))
      throw new MethodError('UNKNOWN_OUTCOME')
    throw refusal
  }
  try {
    const result = validateActionResult(op, raw)
    await permitted(p, ports, signal)
    if (readsPixels(op)) await recheck()
    if (ready.kind === 'write') {
      const { subject } = ready
      if (subject.risk === 'outward' && 'dispatched' in result && result.dispatched) {
        const evidence = await ports.verifySubmission?.(call, subject.evidence, operationId, signal)
        await permitted(p, ports, signal)
        if (!evidence || verifySend(evidence) !== 'confirmed') throw new MethodError('VERIFY_REQUIRED')
      }
      await record('after')
      await permitted(p, ports, signal)
    }
    return result
  } catch (error) {
    const err = failure(error, signal)
    if (ready.kind !== 'write' || err.code === 'CLEANUP_FAILED') throw err
    if (err.code === 'INVALID_RESULT') throw new MethodError('UNKNOWN_OUTCOME')
    throw new MethodError(err.code, 'verify')
  }
}
