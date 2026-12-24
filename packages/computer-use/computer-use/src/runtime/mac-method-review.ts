import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual as equal } from 'node:util'
import { digest } from '@agnes/cua'
import {
  actionDescription,
  actionSchema,
  type CuaOperation,
  operationKind,
  validateActionResult,
  validateOperation,
} from '@agnes/cua/protocol'
import type { ActionReady, ActionReviewCall, ActionReviewPort } from '@agnes/extension-api/action-review'
import type { JsonValue } from '@agnes/protocol'
import { approvedBody, type macWriteGuard, submissionRequest } from './mac-input.js'
import type { sampleReview } from './mac-sample.js'

type Report = Parameters<ActionReviewPort['prepare']>[4]
type Stage = Parameters<ReturnType<ActionReviewPort['invocation']>['invoke']>[3]
export interface MethodDevice {
  mode: 'app' | 'step'
  selected?: boolean
  sample?: ReturnType<typeof sampleReview>
  epoch: number
  revision(): number
  current(): boolean
  label: string
  authorize(op: CuaOperation, id: ActionReviewCall, signal: AbortSignal): Promise<void>
  invoke(
    op: CuaOperation,
    id: ActionReviewCall,
    operationId: string,
    signal: AbortSignal,
    stage: Stage,
    turnSignal?: AbortSignal,
  ): Promise<unknown>
}
type Review = {
  sample?: ReturnType<ReturnType<typeof sampleReview>['prepare']>
  ready: ActionReady
  device: MethodDevice
  revision: number
  request: string
  issued: boolean
  seq: number
  generation: number
}

function check(value: unknown): asserts value {
  if (!value) throw Error('STALE_REVIEW')
}

export function methodReview(
  identity: Pick<ActionReviewPort, 'instanceId' | 'integrity' | 'generation'>,
  writes: ReturnType<typeof macWriteGuard>,
  open: (
    id: ActionReviewCall,
    op: CuaOperation,
    signal: AbortSignal,
    report: Report,
    sourceSeq: number,
  ) => Promise<MethodDevice>,
  current: () => boolean,
): ActionReviewPort {
  const reviews = new WeakMap<ActionReviewCall, Review>()
  const permits = new Map<string, ActionReviewCall>()
  // A later review may change the implicit snapshot, focus or delivered frame.
  let generation = 0
  let busy = false
  function requireLive(id: ActionReviewCall) {
    const r = reviews.get(id)
    check(
      current() &&
        r &&
        r.generation === generation &&
        r.device.current() &&
        r.revision === r.device.revision() &&
        Date.parse(r.ready.expiresAt) > Date.now(),
    )
    return r
  }
  return {
    ...identity,
    textModelDescription: () => actionDescription('text'),
    textModelParameters: () => actionSchema('text'),
    async prepare(id, input, signal, source, report) {
      if (
        !current() ||
        busy ||
        id.generation !== identity.generation ||
        id.name !== 'computer_use' ||
        !source
      )
        return { kind: 'deny', code: 'NOT_CURRENT' }
      busy = true
      try {
        signal.throwIfAborted()
        const op = structuredClone(validateOperation(input, id.imageInput ? 'vision' : 'text'))
        const submission =
          submissionRequest(source) &&
          !['listApps', 'findApps', 'listWindows', 'getCapabilities', 'handoff'].includes(op.method)
        if (submission && !['getApp', 'getState', 'invoke', 'performAction', 'click'].includes(op.method))
          return { kind: 'deny', code: 'UNVERIFIED' }
        if (submission && op.method === 'getApp' && op.params.selector !== 'selected')
          return { kind: 'deny', code: 'UNVERIFIED' }
        const kind = operationKind(op.method)
        const releasing =
          (op.method === 'toggleMouse' || op.method === 'sendKeyEvent') && op.params.direction === 'up'
        if (kind === 'write' && !writes.allowed(id.session, source.seq))
          return { kind: 'deny', code: 'VERIFY_REQUIRED' }
        if (
          op.method === 'paste' ||
          op.method === 'typeText' ||
          (op.method === 'setValue' && typeof op.params.value === 'string')
        ) {
          const content = approvedBody(source)
          if (
            !content ||
            content.paste !== (op.method === 'paste') ||
            content.value !== (op.method === 'setValue' ? op.params.value : op.params.text)
          )
            return { kind: 'deny', code: 'NO_DRAFT' }
        }
        generation++
        const device = await open(id, op, signal, report, source.seq)
        const sample = submission && device.mode === 'step' ? device.sample?.prepare(op, source) : undefined
        if (submission && !sample && !(op.method === 'getApp' && device.sample && device.selected))
          return { kind: 'deny', code: 'UNVERIFIED' }
        if (op.method === 'launchApp') await report?.('waiting', device.label, true)
        const ordinary = releasing || (op.method === 'getApp' && device.selected === true)
        const revision = device.revision()
        await device.authorize(op, id, signal)
        signal.throwIfAborted()
        check(current() && device.current() && device.revision() === revision)
        const common = {
          reviewId: randomUUID(),
          operationId: randomUUID(),
          actionId: randomUUID(),
          cancelEpoch: device.epoch,
          subjectRevision: digest({ id, op, revision, epoch: device.epoch }),
          expiresAt: new Date(Date.now() + 12000).toISOString(),
        }
        const ready: ActionReady =
          kind === 'write'
            ? {
                ...common,
                kind,
                mode: device.mode,
                planRevision: common.subjectRevision,
                risk: sample?.present ? 'outward' : ordinary ? 'ordinary' : 'critical',
                approval: sample?.present
                  ? 'outward_once'
                  : (device.mode === 'step' && !ordinary) ||
                      op.method === 'paste' ||
                      op.method === 'closeWindow'
                    ? 'human_once'
                    : 'covered',
                summary: sample?.present
                  ? 'Mac · 外发消息 · 仅可在本机核对后提交一次 · ' + common.subjectRevision
                  : [
                      device.label,
                      op.method,
                      'windowId' in op.params ? op.params.windowId : undefined,
                      op.method === 'moveWindow'
                        ? `(${op.params.x}, ${op.params.y})`
                        : op.method === 'resizeWindow'
                          ? `${op.params.width} × ${op.params.height}`
                          : undefined,
                    ]
                      .filter(Boolean)
                      .join(' · ')
                      .slice(0, 512),
              }
            : { ...common, kind }
        reviews.set(id, {
          sample,
          ready,
          device,
          revision,
          request: digest(op),
          issued: false,
          seq: source.seq,
          generation,
        })
        return structuredClone(ready)
      } finally {
        busy = false
      }
    },
    async present(id, ready, decision, signal) {
      const r = requireLive(id)
      check(equal(ready, r.ready) && r.sample?.present)
      const clicked = await r.sample.present(id, ready, decision, signal)
      return async () => requireLive(id) === r && (await clicked()) && requireLive(id) === r
    },
    async recheck(id, key, signal) {
      signal.throwIfAborted()
      const { ready } = requireLive(id)
      check(key === ready.reviewId)
      return structuredClone(ready)
    },
    commitCheck(id, ready) {
      try {
        return equal(requireLive(id).ready, ready)
      } catch {
        return false
      }
    },
    async issuePermit(id, proof, signal) {
      signal.throwIfAborted()
      const review = requireLive(id)
      check(
        !review.issued &&
          proof.attempt === 1 &&
          proof.generation === identity.generation &&
          proof.authorizationId &&
          proof.intentSeq &&
          proof.effectId &&
          Object.entries(review.ready).every(([k, v]) => Reflect.get(proof, k) === v) &&
          (proof.kind !== 'write' || proof.approval === 'covered' || proof.decisionId),
      )
      review.issued = true
      if (review.sample?.approve) {
        await review.sample.approve(proof.decisionId, signal)
        check(requireLive(id) === review)
      }
      const key = randomUUID()
      permits.set(key, id)
      setTimeout(() => permits.delete(key), 12000).unref()
      return key
    },
    invocation(token) {
      const id = permits.get(token)
      permits.delete(token)
      check(id)
      const review = requireLive(id)
      let used = false
      return {
        async invoke(toolUseId, input, signal, stage, turnSignal) {
          check(
            !busy &&
              !used &&
              id.toolUseId === toolUseId &&
              requireLive(id) === review &&
              review.request === digest(input),
          )
          used = true
          reviews.delete(id)
          signal.throwIfAborted()
          const op = structuredClone(validateOperation(input, id.imageInput ? 'vision' : 'text'))
          busy = true
          try {
            let finish: (() => void) | undefined
            if (review.ready.kind === 'write') {
              check(writes.prepare(id.session, review.seq, toolUseId))
              finish = writes.begin(toolUseId)
            }
            const value = validateActionResult(
              op,
              review.sample
                ? await review.sample.invoke(toolUseId, review.ready.operationId, signal)
                : await review.device.invoke(op, id, review.ready.operationId, signal, stage, turnSignal),
            )
            signal.throwIfAborted()
            check(current() && review.device.current() && review.revision === review.device.revision())
            if (!review.sample?.approve) finish?.()
            return value as JsonValue
          } finally {
            busy = false
          }
        },
      }
    },
  }
}
