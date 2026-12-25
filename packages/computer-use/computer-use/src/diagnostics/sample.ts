import { isDeepStrictEqual as equal } from 'node:util'
import { digest } from '@agnes/cua'
import type { CuaMethod, CuaOperation, CuaResult } from '@agnes/cua/protocol'
import type { ActionReviewPort } from '@agnes/extension-api/action-review'
import type { desktopApproval } from '../runtime/desktop-approval.js'
import { submissionIntent } from '../runtime/input.js'
import type { SampleReview } from '../runtime/method-review.js'

type Route = Pick<ReturnType<typeof desktopApproval>, 'presentSample' | 'takeSampleClick' | 'current'>
type Operate = () => Promise<CuaResult<CuaMethod>>
type Source = NonNullable<Parameters<ActionReviewPort['prepare']>[3]>
type Present = NonNullable<ActionReviewPort['present']>
// The isolated AppKit fixture has one immutable message. The Helper independently
// verifies the exact envelope, original AX object, event count and inbox sequence.
const fixture = {
  account: 'sender',
  recipient: 'recipient-42',
  recipientKind: 'person',
  content: 'Hello',
  contentRevision: 1,
} as const

export function sampleReview(route: Route) {
  let observed: { seq: number; windowId: string; snapshotId: string; elementId: string } | undefined
  function prepare(op: CuaOperation, source: Source) {
    if (!route.current() || !equal(submissionIntent(source), fixture)) return
    const { seq } = source
    if (op.method === 'getState' && op.params.windowId) {
      const windowId = op.params.windowId
      return {
        async invoke(send: Operate) {
          observed = undefined
          const result = await send()
          if (!('tree' in result) || result.windowId !== windowId || result.truncated || !route.current())
            throw Error('UNVERIFIED')
          const buttons = result.tree
            .split('\n')
            .map((row) => JSON.parse(row))
            .filter(
              (node) =>
                node.role === 'AXButton' &&
                node.enabled === true &&
                node.label === 'Submit Hello' &&
                equal(node.actions, ['AXPress']),
            )
          if (buttons.length !== 1 || typeof buttons[0].elementId !== 'string') throw Error('UNVERIFIED')
          observed = { seq, windowId, snapshotId: result.snapshotId, elementId: buttons[0].elementId }
          return result
        },
      }
    }
    const snapshot = observed
    if (
      !snapshot ||
      snapshot.seq !== seq ||
      !('elementId' in op.params) ||
      snapshot.windowId !== op.params.windowId ||
      snapshot.snapshotId !== op.params.snapshotId ||
      snapshot.elementId !== op.params.elementId
    )
      return
    if (
      !(
        op.method === 'invoke' ||
        (op.method === 'performAction' && op.params.action === 'AXPress' && !('argument' in op.params)) ||
        (op.method === 'click' &&
          (op.params.clickCount ?? 1) === 1 &&
          (op.params.mouseButton ?? 'left') === 'left' &&
          op.params.holdMs === undefined &&
          !op.params.modifiers?.length)
      )
    )
      return
    const action = op.method
    let decisionId: string | undefined
    let expires = 0
    let approved = false
    const current = () => route.current() && observed === snapshot && Date.now() < expires
    const present: Present = async (_, ready, decision, signal) => {
      if (
        decisionId ||
        ready.kind !== 'write' ||
        ready.approval !== 'outward_once' ||
        decision.revision !== 1 ||
        !decision.id ||
        decision.expires <= Date.now() ||
        decision.expires > Date.parse(ready.expiresAt)
      )
        throw Error('STALE_REVIEW')
      decisionId = decision.id
      expires = decision.expires
      await route.presentSample(
        {
          ...decision,
          summary: ready.summary,
          fields: {
            app: 'AGH Computer Use',
            action,
            account: fixture.account,
            recipient: fixture.recipient,
            kind: fixture.recipientKind,
            content: fixture.content,
            version: fixture.contentRevision,
            attachments: 0,
          },
        },
        signal,
      )
      return async () => current() && (await route.takeSampleClick(decision.id, signal, true)) && current()
    }
    return {
      present,
      summary: (revision: string) => `Mac · 外发消息 · 仅可在本机核对后提交一次 · ${revision}`,
      evidence: {
        account: fixture.account,
        submit: snapshot.elementId,
        destinationDigest: digest([fixture.recipientKind, fixture.recipient]),
        contentDigest: digest(fixture.content),
        contentRevision: fixture.contentRevision,
        fieldsDigest: digest(fixture),
        baseline: snapshot.snapshotId,
      },
      async approve(id: string | undefined, signal: AbortSignal) {
        if (
          !id ||
          decisionId !== id ||
          approved ||
          !current() ||
          !(await route.takeSampleClick(id, signal)) ||
          !current()
        )
          throw Error('STALE_REVIEW')
        approved = true
      },
      async invoke(send: Operate) {
        if (!approved || !current()) throw Error('STALE_REVIEW')
        observed = undefined
        const result = await send()
        if (!('dispatched' in result) || result.dispatched !== true || !route.current())
          throw Error('UNVERIFIED')
        return result
      },
    }
  }
  return {
    prepare,
    isStandaloneProbe(id, source) {
      return (
        Number.isSafeInteger(source.seq) &&
        !source.draft &&
        id.approvalDecisionId === undefined &&
        id.approvalRevision === undefined &&
        id.approvalExpiresAt === undefined
      )
    },
  } satisfies SampleReview
}
