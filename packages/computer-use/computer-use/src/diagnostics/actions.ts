import { randomUUID } from 'node:crypto'
import { digest } from '@agnes/cua'
import { validateOperation } from '@agnes/cua/protocol'
import type { ActionReviewCall, ActionReviewPort } from '@agnes/extension-api/action-review'
import type { JsonValue } from '@agnes/protocol'
import type { Mount } from '../platforms/index.js'
import { readOptions } from '../read-options.js'

type Ask = (prompt: string) => Promise<string>

// A terminal is a separate local principal. The visible chat routes Desktop
// approval cards only. Never inherit its grants, tool calls or handles.
export async function actionConsole(
  mount: Mount,
  integrity: string,
  session: string,
  signal: AbortSignal,
  ask: Ask,
  print: (line: string) => void,
) {
  const lane = randomUUID()
  const row = mount(
    {
      trustTier: 'third-party',
      packageId: '@agnes/computer-use',
      rowId: 'ext:agnes.computer-use/main',
      exportName: 'main',
      snapshotId: integrity,
      mountIdentity: lane,
      rowRevision: integrity,
    },
    { integrity, current: () => !signal.aborted },
  )
  if (!row) throw Error('UNVERIFIED_HELPER')
  const { review, lifecycle } = row
  const owner = {
    name: 'computer_use',
    org: 'local-cli',
    actor: 'interactive',
    session,
    lane,
    generation: review.generation,
    imageInput: false,
    definitionFingerprint: digest(review.textModelParameters?.() ?? {}),
    policyHash: digest([integrity, lane]),
  }
  let seq = 0
  let settled = false
  await lifecycle.open(signal)
  try {
    while (!signal.aborted) {
      const line = await ask('action> ')
      if (line === 'stop' || line === 'exit') break
      const call = {
        ...owner,
        toolUseId: randomUUID(),
        approvalDecisionId: randomUUID(),
        approvalRevision: 1,
        approvalExpiresAt: Date.now() + 120_000,
      }
      try {
        const op = validateOperation(JSON.parse(line), 'text', readOptions('darwin'))
        // These workflows require the original chat's private presentation.
        if (op.method === 'handoff' || op.method === 'launchApp') throw Error('DESKTOP_REQUIRED')
        const text =
          'value' in op.params && typeof op.params.value === 'string'
            ? op.params.value
            : 'text' in op.params && typeof op.params.text === 'string'
              ? op.params.text
              : line
        const result = await invoke(review, call, op, { seq: ++seq, text }, signal, ask)
        print(JSON.stringify(result))
      } catch (error) {
        signal.throwIfAborted()
        const code =
          error instanceof SyntaxError
            ? 'INVALID_REQUEST'
            : error instanceof Error && /^[A-Z_]{2,64}$/.test(error.message)
              ? error.message
              : 'FAILED'
        print(JSON.stringify({ code }))
      }
    }
  } finally {
    settled = (await lifecycle.close('exit')).state === 'settled'
  }
  if (!settled) throw Error('CLEANUP_FAILED')
}

async function invoke(
  review: ActionReviewPort,
  call: ActionReviewCall,
  input: JsonValue,
  source: { seq: number; text: string },
  signal: AbortSignal,
  ask: Ask,
) {
  let ready = await review.prepare(call, input, signal, source)
  if (ready.kind === 'access') {
    if (!(await review.requestAccess?.(call, ready, signal))) throw Error('ACCESS_CANCELLED')
    ready = await review.prepare(call, input, signal, source)
  }
  if (ready.kind === 'deny') throw Error(ready.code)
  if (ready.kind === 'access' || ready.kind === 'handoff') throw Error('DESKTOP_REQUIRED')
  let decisionId: string | undefined
  if (ready.kind === 'write' && ready.approval !== 'covered') {
    if (ready.localPreview || ready.approval !== 'human_once') throw Error('DESKTOP_REQUIRED')
    const challenge = randomUUID().slice(0, 8)
    const summary = JSON.stringify(ready.summary).replace(/[\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
    if ((await ask(`${summary} · 仅本次允许请输入 ${challenge} > `)) !== challenge)
      throw Error('ACCESS_CANCELLED')
    decisionId = randomUUID()
  }
  await review.recheck(call, ready.reviewId, signal)
  if (!review.commitCheck(call, ready)) throw Error('STALE_REVIEW')
  const token = await review.issuePermit(
    call,
    {
      ...ready,
      generation: call.generation,
      authorizationId: randomUUID(),
      effectId: randomUUID(),
      attempt: 1,
      intentSeq: String(source.seq),
      ...(decisionId && { decisionId }),
    },
    signal,
  )
  return review.invocation(token).invoke(call.toolUseId, input, signal, undefined, signal, 6144)
}
