import { hasChildControl, requireChildControl } from '@agnes/core-child-control/child/store'
import type { ChildTaskRecord } from '@agnes/core-child-control/child/types'
import { isTerminalChildState } from '@agnes/core-child-control/child/types'
import { sha256Hex } from '@agnes/core-common/request/hash'
import { scanPages } from '@agnes/core-ledger/log/scan-pages'
import type { Inbox } from '@agnes/core-ledger/reduce/shapes'
import type { SystemInput } from '@agnes/protocol'
import { bestEffort } from '../best-effort.js'
import type { SessionImpl } from '../step/session.js'
import { sessionUnattended } from '../step/turn-restore.js'
import { reconcileChildCost, settlementAcknowledgements } from './child-cost-summary.js'
import { childResultCollected, childResultSequence } from './collected-result.js'
import { childDispatch } from './creation.js'
import { type ChildEnd, childEnd, childFailureSuffix, clipText as clip, latestChildTurn } from './failure.js'
import { retiredCompletionIdentity } from './idle-retirement-fact.js'
import { childBatchCounts } from './recap-snapshot.js'
import { hasStateObserved } from './receipts.js'
import { recordedChildRole } from './roles.js'

export const CHILD_COMPLETION_SOURCE = 'agnes/child'
export const CHILD_COMPLETED = 'child-completed'

const MAX_RESULT_CHARS = 4000
const MAX_SUMMARY_RESULT_CHARS = 1200
const MAX_LABEL_CHARS = 120
/** `SystemInput.summary` in the session schema. */
const MAX_SUMMARY_CHARS = 2048

type ChildOutcome = 'completed' | 'failed' | 'cancelled'

export function childCompletionId(childKey: string, outcome: ChildOutcome, endSeq?: number): string {
  const identity = endSeq === undefined ? `terminal:${outcome}` : `${endSeq}:${outcome}`
  const id = `${CHILD_COMPLETED}:${childKey}:${identity}`
  return id.length <= 128 ? id : `${CHILD_COMPLETED}:${sha256Hex(id)}`
}

/** The child's last assistant text and why its last turn ended, read from durable rows. */
async function childOutcome(
  parent: SessionImpl,
  record: ChildTaskRecord,
): Promise<{ text: string; endReason?: string; stepsUsed?: number; endSeq: number; end: ChildEnd }> {
  const { fromSeq, stepsUsed } = await latestChildTurn(parent, record)
  const [message, end] = await Promise.all([
    parent.d.log.storage.scan(record.childKey, {
      type: 'assistant/message',
      fromSeq,
      order: 'desc',
      limit: 1,
    }),
    parent.d.log.storage.scan(record.childKey, { type: 'turn/end', fromSeq, order: 'desc', limit: 1 }),
  ])
  const endReason = (end[0]?.data as { reason?: string } | undefined)?.reason
  const content = (message[0]?.data as { content?: Array<{ type?: string; text?: string }> } | undefined)
    ?.content
  return {
    endSeq: end[0]?.seq ?? 0,
    ...(stepsUsed === undefined ? {} : { stepsUsed }),
    text: (content ?? [])
      .filter((block) => block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join(''),
    ...(endReason ? { endReason } : {}),
    end: childEnd(end[0]?.data),
  }
}

/**
 * Background children are the ones a tool started for the parent to read later. Awaited forks and
 * loop-owned children report through their caller, so the effect id of their creation says no.
 */
export function isBackgroundChild(parent: SessionImpl, record: ChildTaskRecord): boolean {
  const prefix = `${parent.key}:${parent.lane}:`
  if (record.parentKey !== parent.key || !record.creationId.startsWith(prefix)) return false
  const effect = record.creationId.slice(prefix.length)
  return effect.length > 0 && !effect.startsWith('direct:') && !effect.startsWith('loop-child-')
}

export type ChildCompletionOptions = {
  credits?: number
  /** The child went idle after a turn and still accepts messages; it has not ended. */
  continuable?: boolean
  /** What the factory kept of the failed last turn; without it the child's ledger is read. */
  end?: ChildEnd | undefined
}

async function batchFacts(parent: SessionImpl) {
  const { idle, hasIncompleteWork, ...counts } = await childBatchCounts(parent)
  const { completed, total, waitingApproval, running, paused, disconnected, failed } = counts
  const settled = completed + idle
  const line = `[Batch State: completed=${settled}/${total}, waiting_approval=${waitingApproval}, running=${running}, paused=${paused}, disconnected=${disconnected}, failed=${failed}]`
  const warning = 'DO NOT report overall batch completion; unresolved subtasks remain.'
  return {
    suffix: hasIncompleteWork ? `\n${line}\n${warning}` : `\n${line}`,
    data: {
      batchState: { ...counts, completed: settled, hasIncompleteWork },
      pendingApprovalsCount: waitingApproval,
      activeSiblingsCount: running,
      pausedCount: paused,
      disconnectedCount: disconnected,
    },
  }
}

/**
 * A parent on the lean tool set has `agent` and no collect tool: the notice is its only reading of a
 * child's result, so it carries the result as the child wrote it, and a parent still working gets it
 * before its next step.
 */
export const readsResultInNotice = (parent: SessionImpl): boolean =>
  parent.currentTools().resolve('agent') !== undefined

/** The queue a child notice goes to: a working lean parent reads it before its next step. */
export const childNoticeTarget = (parent: SessionImpl): 'next-step' | 'next-turn' =>
  readsResultInNotice(parent) && parent.op() ? 'next-step' : 'next-turn'

/** What the lean parent is sent: the child's own text, up to what one tool result may hold. */
function fullResult(parent: SessionImpl, head: string, result: string): string {
  const limit = parent.preset.tools.outputMaxBytes
  const cut = result.length > limit
  return `${head}\n${cut ? clip(result, limit) : result}${
    cut
      ? '\n[The result was shortened. Send the child a follow-up for the rest, or have it write the result to a file.]'
      : ''
  }`
}

export async function childCompletionInput(
  parent: SessionImpl,
  record: ChildTaskRecord,
  outcome: ChildOutcome,
  options: ChildCompletionOptions = {},
): Promise<{
  system: SystemInput
  commandId: string
  resultSeq: number
  handoffOnly?: boolean
  /** The message the model reads when it differs from `system.summary`. */
  text?: string
}> {
  const { text, endReason, endSeq, end, stepsUsed } = await childOutcome(parent, record)
  const status =
    outcome === 'failed' && (endReason === 'budget' || endReason === 'max_steps')
      ? ('budget_stopped' as const)
      : outcome
  const error = status === 'failed' ? (options.end ?? end).error : undefined
  // A terminal notice is keyed by the durable outcome alone: the child's last turn/end may still land
  // after a cancel, so a ledger-derived sequence would differ between live delivery and recovery.
  const resultSeq = await childResultSequence(parent, record)
  const retiredId =
    outcome === 'completed' && !options.continuable
      ? await retiredCompletionIdentity(parent, record, resultSeq)
      : undefined
  const receipt = {
    resultSeq,
    commandId:
      retiredId ?? childCompletionId(record.childKey, outcome, options.continuable ? endSeq : undefined),
  }
  const binding = await childDispatch(parent, record)
  const result = text.trim()
  const full = readsResultInNotice(parent)
  const trigger = parent.op()?.meta.triggerSeq
  if (
    outcome === 'completed' &&
    result &&
    sessionUnattended(parent) &&
    trigger !== undefined &&
    record.admissionSeq !== undefined &&
    record.admissionSeq >= trigger
  ) {
    const handoff = clip(result, MAX_RESULT_CHARS)
    return {
      ...receipt,
      handoffOnly: true,
      ...(full ? { text: fullResult(parent, `Child ${record.childKey} (${status}):`, result) } : {}),
      system: {
        source: CHILD_COMPLETION_SOURCE,
        type: CHILD_COMPLETED,
        data: {
          childKey: record.childKey,
          ...binding,
          status,
          result: handoff,
          ...(result.length > MAX_RESULT_CHARS ? { truncated: true } : {}),
        },
        summary: clip(`Child ${record.childKey} (${status}):\n${handoff}`, MAX_SUMMARY_CHARS),
        presentation: { kind: 'child-completed', status, label: clip(record.childKey, MAX_LABEL_CHARS) },
      },
    }
  }
  const role = await recordedChildRole(parent, record.childKey)
  const label = clip(
    role
      ? (role.title['zh-CN'] ?? role.title.en)
      : record.inputText.trim().split('\n', 1)[0] || record.childKey,
    MAX_LABEL_CHARS,
  )
  const batch = await batchFacts(parent)
  const summaryLimit = MAX_SUMMARY_CHARS - batch.suffix.length
  // A parent on the lean tool set has `agent` and no collect tool; every other parent keeps the
  // wording it always had.
  const collect = !full
  const shortfall =
    !result || outcome !== 'completed'
      ? {
          isShortfall: true,
          stopReason:
            outcome === 'completed' ? 'empty_output' : (options.end?.stopReason ?? endReason ?? outcome),
          stepsUsed: stepsUsed ?? null,
          lastError: error ?? null,
          recoveryHint: collect
            ? 'Call subagent_collect for the child session details or report the missing evidence.'
            : 'Send the child a follow-up for the details or report the missing evidence.',
        }
      : undefined
  const truncated = result.length > MAX_RESULT_CHARS
  const handled = role ? `Handled by ${clip(role.title.en, MAX_LABEL_CHARS)} / 由 ${label} 处理. ` : ''
  const lead = options.continuable
    ? `Background child ${record.childKey} (${label}) finished its turn and is idle; it still accepts messages.`
    : `Background child ${record.childKey} (${label}) ${status.replace('_', ' ')}${childFailureSuffix(error ? { error } : {})}.`
  // The result gives way first: who ended and why must fit the summary limit whole.
  const more = collect
    ? ' Call subagent_collect with its childKey for the full output.'
    : ' The result was shortened; send the child a follow-up for the rest.'
  const head = `${handled}${lead} Result:\n`
  const room = Math.min(MAX_SUMMARY_RESULT_CHARS, summaryLimit - head.length - more.length)
  const summary =
    clip(
      !result
        ? `${handled}${lead} ${shortfall?.recoveryHint ?? more}`
        : room < 1
          ? `${handled}${lead}${more}`
          : `${head}${clip(result, room)}${result.length > room ? more : ''}`,
      summaryLimit,
    ) + batch.suffix
  const system: SystemInput = {
    source: CHILD_COMPLETION_SOURCE,
    type: CHILD_COMPLETED,
    data: {
      ...batch.data,
      ...binding,
      childKey: record.childKey,
      ...(role ? { role } : {}),
      ...shortfall,
      status,
      ...(options.continuable ? { continuable: true } : {}),
      ...(error ? { error } : {}),
      ...(result ? { result: clip(result, MAX_RESULT_CHARS), truncated } : {}),
      ...(options.credits === undefined ? {} : { credits: options.credits }),
    },
    summary,
    presentation: { kind: 'child-completed', status, label },
  }
  return {
    system,
    ...receipt,
    ...(full && result
      ? { text: fullResult(parent, `${handled}${lead} Result:`, result) + batch.suffix }
      : {}),
  }
}

/** True when `commandId` was already queued either standalone or inside a coalesced `child-batch-completed` item. */
async function childCompletionDelivered(parent: SessionImpl, commandId: string): Promise<boolean> {
  for await (const rows of scanPages((query) => parent.scan(query), {
    type: 'inbox',
    lane: parent.lane,
    toSeq: parent.lastSeq,
  })) {
    for (const row of rows) {
      if (row.origin !== 'system' || row.trust !== 'trusted') continue
      for (const item of (row.data as Inbox | null)?.items ?? []) {
        if (item.origin !== 'system' || item.system?.source !== CHILD_COMPLETION_SOURCE) continue
        if (item.commandId === commandId) return true
        if (item.system.type !== 'child-batch-completed') continue
        const children = (item.system.data as { children?: { commandId?: string }[] } | null)?.children
        if (children?.some((child) => child.commandId === commandId)) return true
      }
    }
  }
  return false
}

// A child admitted during a one-turn permission scope can be collected explicitly.
// Queuing an autonomous parent turn would outlive that scope, including after process recovery.
export async function scopedChild(parent: SessionImpl, record: ChildTaskRecord) {
  if (record.admissionSeq === undefined) {
    // Legacy children may have forked from earlier history. Without an admission marker,
    // a later scope cannot be ruled out. Their result remains available to explicit collection.
    const [latest] = await parent.scan({ type: 'x/core/permission-resume', order: 'desc', limit: 1 })
    if (!latest) return false
    if (latest.seq >= record.boundarySeq) return true
  }
  const [scope] = await parent.scan({
    type: ['x/core/permission-resume', 'x/core/permission-resume-ended'],
    toSeq: record.admissionSeq ?? record.boundarySeq,
    order: 'desc',
    limit: 1,
  })
  return (
    !!scope &&
    (scope.type === 'x/core/permission-resume' || scope.origin !== 'system' || scope.trust !== 'trusted')
  )
}

/**
 * Exactly one wakeup per uncollected result: the commandId dedupes against the parent's inbox history, so the live
 * path, a retried close and the recovery scan converge. A closed parent cannot take it; recovery
 * delivers it the next time the parent opens.
 */
export async function deliverChildCompletion(
  parent: SessionImpl,
  record: ChildTaskRecord,
  outcome: ChildOutcome,
  options: ChildCompletionOptions = {},
): Promise<void> {
  if (parent.closingOrClosed || !isBackgroundChild(parent, record) || (await scopedChild(parent, record)))
    return
  const { system, commandId, resultSeq, text } = await childCompletionInput(parent, record, outcome, options)
  await parent.enqueue(
    childNoticeTarget(parent),
    {
      content: [{ type: 'text', text: text ?? system.summary }],
      system,
      actor: parent.d.actor,
      commandId,
      kind: 'follow_up',
      trust: 'untrusted',
      origin: 'system',
    },
    {
      dedupeByCommandId: true,
      skipIf: async () =>
        (await childResultCollected(parent, record.childKey, commandId, resultSeq)) ||
        (await childCompletionDelivered(parent, commandId)),
    },
  )
}

/** A revision identifies one occurrence. Retried delivery dedupes, a later recurrence can wake the parent. */
export async function deliverChildStateNotice(
  parent: SessionImpl,
  record: ChildTaskRecord,
  state: 'waiting_approval' | 'disconnected' | 'paused',
  detail?: string,
): Promise<void> {
  if (parent.closingOrClosed || !isBackgroundChild(parent, record) || (await scopedChild(parent, record)))
    return
  const { childKey, stateRevision } = record
  const batch = await batchFacts(parent)
  const text = detail ? clip(detail, MAX_SUMMARY_RESULT_CHARS) : ''
  const lead = `Background child ${childKey} is ${state}.${text ? ` ${text}` : ''}`
  const recoveryHint =
    state === 'waiting_approval'
      ? 'Resolve the pending approval before collecting again.'
      : 'Inspect the child state before resuming or collecting it.'
  const summary = clip(`${lead} ${recoveryHint}`, MAX_SUMMARY_CHARS - batch.suffix.length) + batch.suffix
  const commandId = `child-state:${sha256Hex(JSON.stringify([childKey, stateRevision, state]))}`
  const system: SystemInput = {
    source: CHILD_COMPLETION_SOURCE,
    type: 'child-state',
    summary,
    data: {
      ...batch.data,
      ...(await childDispatch(parent, record)),
      childKey,
      state,
      stateRevision,
      isShortfall: true,
      stopReason: state,
      stepsUsed: (await latestChildTurn(parent, record)).stepsUsed,
      lastError: null,
      recoveryHint,
      ...(text ? { detail: text } : {}),
    },
  }
  await parent.enqueue(
    'next-turn',
    {
      content: [{ type: 'text', text: summary }],
      system,
      actor: parent.d.actor,
      commandId,
      kind: 'follow_up',
      trust: 'untrusted',
      origin: 'system',
    },
    {
      dedupeByCommandId: true,
      skipIf: async () => {
        const current = await requireChildControl(parent.d.log.storage).lookupByKey(childKey)
        return (
          current?.state !== state ||
          current.stateRevision !== stateRevision ||
          (await hasStateObserved(parent, childKey, state, stateRevision))
        )
      },
    },
  )
}

type ParentCompletionIndex = {
  deliveredIds: Set<string>
  collectedByChild: Map<string, { commandIds: Set<string>; resultSeqs: Set<number> }>
}

/** Single-pass index of parent delivery & collection receipts, avoiding O(N^2) work during recovery. */
async function parentCompletionIndex(parent: SessionImpl): Promise<ParentCompletionIndex> {
  const deliveredIds = new Set<string>()
  const collectedByChild = new Map<string, { commandIds: Set<string>; resultSeqs: Set<number> }>()
  for await (const rows of scanPages((query) => parent.scan(query), {
    type: ['x/core/child-result-collected', 'inbox'],
    lane: parent.lane,
    toSeq: parent.lastSeq,
  })) {
    for (const row of rows) {
      if (row.origin !== 'system' || row.trust !== 'trusted') continue
      if (row.type === 'x/core/child-result-collected') {
        const value = row.data as { childKey?: string; commandId?: string; resultSeq?: number } | undefined
        if (!value?.childKey) continue
        let entry = collectedByChild.get(value.childKey)
        if (!entry) {
          entry = { commandIds: new Set(), resultSeqs: new Set() }
          collectedByChild.set(value.childKey, entry)
        }
        if (typeof value.commandId === 'string' && value.commandId) entry.commandIds.add(value.commandId)
        if (typeof value.resultSeq === 'number' && value.resultSeq > 0) entry.resultSeqs.add(value.resultSeq)
        continue
      }
      for (const item of (row.data as Inbox | null)?.items ?? []) {
        if (item.origin !== 'system' || item.system?.source !== CHILD_COMPLETION_SOURCE) continue
        if (typeof item.commandId === 'string' && item.commandId) deliveredIds.add(item.commandId)
        if (item.system.type !== 'child-batch-completed') continue
        const children = (item.system.data as { children?: { commandId?: string }[] } | null)?.children
        for (const child of children ?? []) {
          if (typeof child.commandId === 'string' && child.commandId) deliveredIds.add(child.commandId)
        }
      }
    }
  }
  return { deliveredIds, collectedByChild }
}

function indexedSettled(
  index: ParentCompletionIndex,
  childKey: string,
  commandId: string,
  resultSeq = 0,
): boolean {
  if (index.deliveredIds.has(commandId)) return true
  const collected = index.collectedByChild.get(childKey)
  if (!collected) return false
  return collected.commandIds.has(commandId) || (resultSeq > 0 && collected.resultSeqs.has(resultSeq))
}

async function isTerminalRecoverySettled(
  parent: SessionImpl,
  record: ChildTaskRecord,
  outcome: ChildOutcome,
  index: ParentCompletionIndex,
): Promise<boolean> {
  const terminalId = childCompletionId(record.childKey, outcome)
  if (indexedSettled(index, record.childKey, terminalId)) return true
  const collected = index.collectedByChild.get(record.childKey)
  const mayHaveRetiredId = outcome === 'completed' && (collected !== undefined || index.deliveredIds.size > 0)
  const mayMatchSeq = (collected?.resultSeqs.size ?? 0) > 0
  if (!mayHaveRetiredId && !mayMatchSeq) return false
  const resultSeq = await childResultSequence(parent, record)
  if (resultSeq > 0 && collected?.resultSeqs.has(resultSeq)) return true
  if (!mayHaveRetiredId) return false
  const retiredId = await retiredCompletionIdentity(parent, record, resultSeq)
  return retiredId !== undefined && indexedSettled(index, record.childKey, retiredId, resultSeq)
}

async function recoverIdleChildCompletion(
  parent: SessionImpl,
  record: ChildTaskRecord,
  index: ParentCompletionIndex,
): Promise<void> {
  if (parent.closingOrClosed || !isBackgroundChild(parent, record) || (await scopedChild(parent, record)))
    return
  const fromSeq = (record.boundarySeq + 1) as typeof record.boundarySeq
  const [[end], [start]] = await Promise.all([
    parent.d.log.storage.scan(record.childKey, {
      type: 'turn/end',
      fromSeq,
      order: 'desc',
      limit: 1,
    }),
    parent.d.log.storage.scan(record.childKey, {
      type: 'turn/start',
      fromSeq,
      order: 'desc',
      limit: 1,
    }),
  ])
  const endReason = (end?.data as { reason?: string } | undefined)?.reason
  if (!end || end.seq <= 0 || endReason !== 'completed') return
  const resultSeq = Math.max(start?.seq ?? 0, end.seq)
  if (resultSeq !== end.seq) return
  const commandId = childCompletionId(record.childKey, 'completed', end.seq)
  if (indexedSettled(index, record.childKey, commandId, resultSeq)) return
  await deliverChildCompletion(parent, record, 'completed', { continuable: true })
}

/** Delivers the notices a crash or a closed parent left undelivered. */
export async function recoverChildCompletions(
  parent: SessionImpl,
  skip?: (childKey: string) => boolean,
  knownRows?: readonly ChildTaskRecord[],
): Promise<void> {
  if (parent.closingOrClosed) return
  const storage = parent.d.log.storage
  if (!hasChildControl(storage)) return
  const rows = knownRows ?? (await storage.listByParent(parent.key).catch(() => []))
  const terminal = rows.filter(
    (row) => row.creationPhase === 'committed' && isTerminalChildState(row.state) && !skip?.(row.childKey),
  )
  if (terminal.length) {
    const acknowledged = await settlementAcknowledgements(parent).catch(() => undefined)
    for (const row of terminal)
      await reconcileChildCost(parent, row, acknowledged?.get(row.childKey)).catch(
        bestEffort(parent.d.logger, 'child-cost-recovery'),
      )
  }
  const candidates = rows.filter(
    (row) =>
      row.creationPhase === 'committed' &&
      !skip?.(row.childKey) &&
      isBackgroundChild(parent, row) &&
      (isTerminalChildState(row.state) || row.state === 'idle'),
  )
  if (candidates.length === 0) return
  const index = await parentCompletionIndex(parent)
  for (const row of candidates) {
    if (isTerminalChildState(row.state)) {
      const outcome = row.state as ChildOutcome
      if (await isTerminalRecoverySettled(parent, row, outcome, index).catch(() => false)) continue
      await deliverChildCompletion(parent, row, outcome).catch(
        bestEffort(parent.d.logger, 'child-completion-recovery'),
      )
      continue
    }
    if (row.state === 'idle') {
      await recoverIdleChildCompletion(parent, row, index).catch(
        bestEffort(parent.d.logger, 'child-completion-recovery'),
      )
    }
  }
}
