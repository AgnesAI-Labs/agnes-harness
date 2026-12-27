import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual as equal } from 'node:util'
import type { Commit, ComputerUseService, Ready, Review } from '@agnes/cua'
import { digest } from '@agnes/cua'
import { snapshotOperation } from '@agnes/cua/protocol'
import type { Call, LaunchSpec } from '@agnes/cua-contract'
import type {
  ActionPermitProof,
  ActionReady,
  ActionReviewCall,
  ActionReviewPort,
} from '@agnes/extension-api/action-review'
import type { JsonValue } from '@agnes/protocol'
import { readOptions } from '../read-options.js'
import type { ViewBinding } from '../service.js'

export interface DesktopAdmissionOptions {
  target: LaunchSpec
  integrity: string
  generation: string
  instanceId: string
  service: ComputerUseService
  published(view: ViewBinding): boolean
  bind(identity: ActionReviewCall): { call: Call; view: ViewBinding }
  requestAccess(
    call: Call,
    review: Extract<Review, { kind: 'access' }>,
    signal: AbortSignal,
  ): Promise<boolean>
  summary(call: Call, review: Extract<Ready, { kind: 'write' }>): string
  current(call: Call, review: Ready): boolean
  issue(call: Call, proof: ActionPermitProof, signal: AbortSignal): Promise<string>
}
type Entry = {
  call: Call
  identity: string
  ready: ActionReady
  review: Ready
  input: string
  issued: boolean
}
function requireCurrent(ok: unknown): asserts ok {
  if (!ok) throw new Error('STALE_REVIEW')
}

/** Per published profile instance. Core's opaque handle never crosses the plugin boundary. */
export function createDesktopAdmission(
  options: Omit<DesktopAdmissionOptions, 'target'> & { target: Pick<LaunchSpec, 'platform'> },
): ActionReviewPort {
  const { generation, instanceId } = options
  function binding(id: ActionReviewCall) {
    const { call, view } = options.bind(id)
    requireCurrent(
      id.name === 'computer_use' &&
        generation === id.generation &&
        id.session === call.session &&
        id.lane === call.lane &&
        id.actor === call.actor &&
        id.definitionFingerprint === call.definitionFingerprint &&
        id.toolUseId === call.toolUseId &&
        call.generation === generation &&
        view.incarnation === instanceId &&
        view.fingerprint === id.definitionFingerprint &&
        view.profile === call.profile &&
        view.actor === id.actor &&
        view.session === id.session &&
        view.lane === id.lane &&
        view.generation === generation &&
        options.published(view),
    )
    return structuredClone({ call, view })
  }
  const { integrity, service } = options
  const reviews = new WeakMap<ActionReviewCall, Entry>()
  // An application grant may span calls, but resuming a paused call must
  // preserve the exact operation. Retain only digests and the pending card.
  type Access = {
    identity: string
    operation: string
    review: Extract<Review, { kind: 'access' }>
    state: 'waiting' | 'asking' | 'approved'
    clear(): void
  }
  const accesses = new Map<string, Access>()
  const permits = new Map<string, { identity: ActionReviewCall; entry: Entry; commit: Commit }>()
  function get(id: ActionReviewCall) {
    const entry = reviews.get(id)
    requireCurrent(entry && Date.parse(entry.ready.expiresAt) > Date.now())
    const { call, view } = binding(id)
    requireCurrent(entry.identity === digest({ id, call, view }) && options.current(call, entry.review))
    return entry
  }
  return {
    integrity,
    generation,
    instanceId,
    async prepare(id, input, signal) {
      reviews.delete(id)
      const { call, view } = binding(id)
      const request = snapshotOperation(
        input,
        id.imageInput ? 'vision' : 'text',
        readOptions(options.target.platform),
      )
      signal.throwIfAborted()
      const key = call.toolUseId
      const identity = digest({ id, call, view })
      const operation = digest(request)
      const pending = accesses.get(key)
      if (pending) {
        requireCurrent(
          pending.state === 'approved' && pending.identity === identity && pending.operation === operation,
        )
        pending.clear()
      }
      const review = await service.prepare(call, request, signal)
      if (review.kind === 'deny') return review
      // A delayed review must never sign the caller's newer text or purpose.
      requireCurrent(operation === digest(input) && identity === digest({ id, call, view }))
      if (review.kind === 'access') {
        signal.throwIfAborted()
        requireCurrent(!pending && !accesses.has(key) && accesses.size < 1024)
        const clear = () => {
          if (accesses.get(key) === entry) accesses.delete(key)
          signal.removeEventListener('abort', clear)
        }
        const entry: Access = { identity, operation, review, state: 'waiting', clear }
        accesses.set(key, entry)
        signal.addEventListener('abort', clear, { once: true })
        return { kind: 'access', subjectRevision: review.subjectRevision }
      }
      const common = {
        reviewId: review.reviewId,
        subjectRevision: review.subjectRevision,
        actionId: randomUUID(),
        cancelEpoch: call.cancelEpoch,
        expiresAt: review.expiresAt,
      }
      const ready: ActionReady =
        review.kind === 'write'
          ? {
              ...common,
              kind: 'write',
              planRevision: review.subjectRevision,
              operationId: review.operationId,
              risk: review.subject.risk,
              mode: call.permissionMode,
              approval: review.approval,
              ...(review.approval === 'human_once' &&
                review.subject.localPreview && {
                  localPreview: true as const,
                }),
              summary: options.summary(call, structuredClone(review)),
            }
          : { ...common, kind: review.kind, operationId: review.operationId }
      reviews.set(id, { call, identity, review, ready, input: operation, issued: false })
      get(id)
      return structuredClone(ready)
    },
    async requestAccess(id, access, signal) {
      const { call, view } = binding(id)
      const entry = accesses.get(call.toolUseId)
      requireCurrent(
        entry &&
          entry.state === 'waiting' &&
          entry.identity === digest({ id, call, view }) &&
          entry.review.subjectRevision === access.subjectRevision,
      )
      entry.state = 'asking'
      try {
        signal.throwIfAborted()
        const allowed = await options.requestAccess(call, entry.review, signal)
        signal.throwIfAborted()
        requireCurrent(accesses.get(call.toolUseId) === entry)
        if (allowed) entry.state = 'approved'
        return allowed
      } finally {
        if (entry.state === 'asking') entry.clear()
      }
    },
    async recheck(id, reviewId, signal) {
      const entry = get(id)
      requireCurrent(
        entry.ready.reviewId === reviewId &&
          equal(await service.recheck(entry.call, reviewId, signal), entry.review),
      )
      requireCurrent(get(id) === entry)
      return structuredClone(entry.ready)
    },
    commitCheck(id, ready) {
      try {
        return equal(get(id).ready, ready)
      } catch {
        return false
      }
    },
    async issuePermit(id, supplied, signal) {
      signal.throwIfAborted()
      const proof = Object.freeze({ ...supplied })
      const entry = get(id)
      requireCurrent(
        !entry.issued &&
          proof.attempt === 1 &&
          proof.generation === generation &&
          proof.authorizationId &&
          proof.effectId &&
          proof.intentSeq &&
          Object.entries(entry.ready).every(([k, v]) => Reflect.get(proof, k) === v) &&
          (proof.kind !== 'write' || proof.approval === 'covered' || proof.decisionId),
      )
      entry.issued = true
      const token = await options.issue(entry.call, proof, signal)
      requireCurrent(token && !signal.aborted && equal(supplied, proof) && get(id) === entry)
      const { actionId, effectId, operationId, subjectRevision, reviewId, cancelEpoch, intentSeq, attempt } =
        proof
      const commit: Commit = {
        actionId,
        effectId,
        operationId,
        subjectRevision,
        reviewId,
        cancelEpoch,
        intentSeq,
        attempt,
        generation,
        permit: token,
        ...(proof.decisionId ? { decisionId: proof.decisionId } : {}),
      }
      const handle = randomUUID()
      permits.set(handle, { identity: id, entry, commit })
      setTimeout(
        () => permits.delete(handle),
        Math.max(1, Date.parse(entry.ready.expiresAt) - Date.now()),
      ).unref()
      return handle
    },
    invocation(handle) {
      const permit = permits.get(handle)
      permits.delete(handle)
      requireCurrent(permit)
      let live = true
      const { identity, entry, commit } = permit
      return {
        async invoke(toolUseId, input, signal) {
          requireCurrent(live)
          live = false
          requireCurrent(
            entry === get(identity) && entry.input === digest(input) && entry.call.toolUseId === toolUseId,
          )
          reviews.delete(identity)
          const result = await service.invokeOnce(entry.call, commit, signal)
          return JSON.parse(JSON.stringify(result)) as JsonValue
        },
      }
    },
  }
}
