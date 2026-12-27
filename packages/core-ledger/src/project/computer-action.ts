import type { Event } from '@agnes/core-common/types'
import { type ToolCall, type ToolResult, type UINode, validateAgainst } from '@agnes/protocol'
import { ComputerAction } from '@agnes/protocol/gen/agnes-v1'

type ToolNode = Extract<UINode, { kind: 'tool' }>
const startedAt = new WeakMap<ToolNode, number>()
type Detail = NonNullable<ComputerAction['detail']>
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

function chord(request: Record<string, unknown>) {
  const { key, modifiers } = request
  if (typeof key !== 'string' || key.includes('+') || !Array.isArray(modifiers) || modifiers.length > 2)
    return
  const ordered = ['meta', 'ctrl', 'alt', 'shift'].filter((m) => modifiers.includes(m))
  if (ordered.length !== modifiers.length) return
  return [...ordered, key].join('+')
}

// Request facts describe intent only. Never copy arbitrary request fields, even for an unknown action.
export function computerIntent(args: ToolCall['args']): ComputerAction {
  if (
    !record(args) ||
    typeof args.method !== 'string' ||
    !record(args.params) ||
    Object.keys(args).length !== 2
  )
    return { action: 'unknown' }
  const { method: action, params } = args
  if (!validateAgainst(ComputerAction, { action }).ok) return { action: 'unknown' }
  const detail: Record<string, unknown> = {}
  switch (action) {
    case 'selectText':
      detail.selection = params.selectionType
      break
    case 'setValue':
      if (typeof params.value === 'string') detail.valueKind = 'text'
      break
    case 'pressKey':
      detail.key = chord(params) ?? (params.modifiers === undefined ? params.key : undefined)
      break
    case 'sendKeyEvent':
    case 'toggleMouse':
      detail.direction = params.direction
      if (action === 'sendKeyEvent') detail.key = params.key
      else detail.button = params.mouseButton
      break
    case 'scroll': {
      detail.deltaLinesX = params.deltaLinesX
      detail.deltaLinesY = params.deltaLinesY
      break
    }
    case 'click':
      detail.count = params.clickCount
      detail.button = params.mouseButton
      break
  }
  for (const key of Object.keys(detail)) if (detail[key] === undefined) delete detail[key]
  const intent: ComputerAction = { action: action as ComputerAction['action'] }
  if (Object.keys(detail).length && validateAgainst(ComputerAction, { action, detail }).ok)
    intent.detail = detail as Detail
  return intent
}

function verifiedLabel(value: unknown) {
  if (typeof value !== 'string' || value.length > 160) return
  const label = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '').trim()
  if (
    label.length <= 80 &&
    /^[\p{L}\p{N}][\p{L}\p{M}\p{N} .&'’()+_-]*$/u.test(label) &&
    !/\.\p{L}{2,}$/u.test(label)
  )
    return label
}

function verifiedDetail(current: ComputerAction, value: unknown, settled: boolean): Detail {
  const detail = { ...current.detail }
  if (!record(value)) return detail
  switch (current.action) {
    case 'getApp':
      if (!settled && value.open === 'open') detail.open = 'open'
      break
    case 'pressKey':
    case 'invoke':
    case 'click':
    case 'performAction':
      if (value.command === 'new_note' || value.command === 'new_document') detail.command = value.command
      break
    case 'typeText':
    case 'setValue':
    case 'paste':
      if (
        typeof value.lines === 'number' &&
        Number.isSafeInteger(value.lines) &&
        value.lines > 0 &&
        value.lines <= 1000000
      )
        detail.lines = value.lines
      break
  }
  return detail
}

// A cell belongs to one session and one lane. The id and call sequence bind this revision
// to the invocation in that cell, including when the same tool name is registered elsewhere.
export function applyComputerPhase(
  event: Event,
  tools: ReadonlyMap<string, ToolNode>,
  changed: Set<string>,
): void {
  const fact = event.data
  if (
    event.origin !== 'system' ||
    event.trust !== 'trusted' ||
    !record(fact) ||
    fact.v !== 1 ||
    typeof fact.toolUseId !== 'string'
  )
    return
  const node = tools.get(fact.toolUseId)
  const current = node?.computerAction
  if (
    !node ||
    !current ||
    current.action === 'unknown' ||
    node.resultSeq !== undefined ||
    node.seq !== fact.callSeq ||
    fact.action !== current.action ||
    current.phase === 'settled' ||
    typeof fact.revision !== 'number' ||
    fact.revision <= (current.revision ?? 0)
  )
    return
  const { phase, revision } = fact
  const settled = phase === 'settled'
  const detail = verifiedDetail(current, fact.detail, settled)
  const appLabel = ['findApps', 'listApps', 'getCapabilities'].includes(current.action)
    ? undefined
    : fact.appLabel === undefined
      ? current.appLabel
      : verifiedLabel(fact.appLabel)
  const next = {
    action: current.action,
    phase,
    revision,
    ...(appLabel ? { appLabel } : {}),
    ...(Object.keys(detail).length ? { detail } : {}),
    ...(settled && fact.outcome !== undefined ? { outcome: fact.outcome } : {}),
    ...(settled && fact.errorCode !== undefined ? { errorCode: fact.errorCode } : {}),
  }
  if (!phase || !validateAgainst(ComputerAction, next).ok) return
  const action = next as ComputerAction
  // Only measure a continuous execution interval bracketed by trusted phase events.
  const time = Date.parse(event.ts)
  const start = startedAt.get(node)
  if (phase === 'executing') {
    if (start === undefined && Number.isFinite(time)) startedAt.set(node, time)
  } else {
    if (settled && start !== undefined && time >= start && Number.isSafeInteger(time - start))
      action.durationMs = time - start
    startedAt.delete(node)
  }
  node.computerAction = action
  changed.add(node.id)
}

// A successful tool return alone is not proof that a write took effect.
export function settleComputerAction(
  current: ComputerAction,
  result: ToolResult,
  status: ToolNode['status'],
  refusedBeforeDispatch: boolean,
): ComputerAction {
  const next = { ...current }
  if (current.phase !== 'settled' && current.detail?.open) {
    next.detail = { ...current.detail }
    delete next.detail.open
  }
  if (result.isError && result.code === 'READ_FAILED' && !next.outcome) {
    next.outcome = 'failed'
    next.errorCode = 'READ_FAILED'
  } else if (result.dispatchPhase === 'may_have_sent' && next.outcome !== 'failed') next.outcome = 'unknown'
  else if (result.dispatchPhase === 'not_sent') next.outcome = 'not_sent'
  else if (
    refusedBeforeDispatch &&
    !next.outcome &&
    !result.dispatchPhase &&
    result.isError &&
    result.code &&
    [
      'APPROVAL_REJECTED',
      'AUTHZ_DENIED',
      'POLICY_DENIED',
      'ACTION_REVIEW_DENIED',
      'ACTION_PREPARE_FAILED',
      'TOOL_ARGS_INVALID',
      'CANCELLED',
      'ABORTED',
    ].includes(result.code)
  ) {
    next.outcome = 'not_sent'
    if (result.code === 'APPROVAL_REJECTED') next.errorCode = 'ACCESS_CANCELLED'
  }
  if (status !== 'completed' && (next.outcome === 'confirmed' || next.outcome === 'already_satisfied'))
    delete next.outcome
  if (status === 'cancelled' && !next.outcome) next.outcome = 'unknown'
  if (
    status === 'completed' &&
    !next.outcome &&
    ![
      'getCapabilities',
      'findApps',
      'listApps',
      'listWindows',
      'getState',
      'screenshot',
      'listActions',
      'getActionSchema',
      'wait',
    ].includes(current.action)
  )
    next.outcome = 'unknown'
  return next
}
