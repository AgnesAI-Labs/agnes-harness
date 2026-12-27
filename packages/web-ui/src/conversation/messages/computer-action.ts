import type { UITurn } from '@agnes/protocol'
import type { Translate } from '../../locales/index.js'
import type { IconName } from '../../ui/icon-set.js'
import type { ActivityState } from './activity-row.js'
import type { ToolNode } from './context.js'

type Action = NonNullable<ToolNode['computerAction']>
function verb({ action, detail }: Action) {
  if (!detail) return action
  if (detail.command) return detail.command
  switch (action) {
    case 'getApp':
      return detail.open === 'open' ? 'open' : action
    case 'selectText':
      return detail.selection && detail.selection !== 'text' ? 'caret' : action
    case 'setValue':
      return detail.valueKind === 'text' ? 'fill' : action
    case 'sendKeyEvent':
    case 'toggleMouse':
      return detail.direction ? `${action}_${detail.direction}` : action
    case 'pressKey':
      return detail.key?.includes('+') ? 'shortcut' : action
    case 'click':
      if (detail.button === 'right' || detail.button === 'middle') return detail.button
      return detail.count === 2 ? 'double' : action
    default:
      return action
  }
}

function keyName(key: string) {
  return key
    .replace(/\+([nabf])$/, (chord) => chord.toUpperCase())
    .replace('alt+', '⌥')
    .replace('ctrl+', '⌃')
    .replace('shift+', '⇧')
    .replace('meta+', '⌘')
    .replace('ArrowUp', '↑')
    .replace('ArrowDown', '↓')
    .replace('ArrowLeft', '←')
    .replace('ArrowRight', '→')
}

export function computerStep(node: ToolNode, t: Translate) {
  const action = node.computerAction ?? { action: 'unknown' }
  const detail = action.detail
  const lines = (n: number) => (n === 1 ? t('computer.line') : t('computer.lines', { n }))
  let label = t(`computer.${verb(action)}`)
  if (detail?.lines) label += ` · ${lines(detail.lines)}`
  if (detail?.key && !detail.command) label += ` · ${keyName(detail.key)}`
  if (action.action === 'scroll' && detail) {
    const { deltaLinesX: x, deltaLinesY: y } = detail
    // Native scroll deltas are positive towards the left and the top.
    const axes = [
      x && `${t(x > 0 ? 'computer.leftward' : 'computer.rightward')} · ${lines(Math.abs(x))}`,
      y && `${t(y > 0 ? 'computer.up' : 'computer.down')} · ${lines(Math.abs(y))}`,
    ].filter(Boolean)
    if (axes.length) label = axes.join(' · ')
  }
  const target = action.appLabel ?? ''
  return { kind: 'tool' as const, verb: label, target, full: target }
}

type Status = { label: string; icon: IconName; state: ActivityState; reason?: string }
export function computerStatus(node: ToolNode, t: Translate, turn?: UITurn['status']): Status {
  const { outcome, phase, errorCode } = node.computerAction ?? {}
  if (node.status === 'completed' && outcome === 'sent' && errorCode === undefined)
    return { label: t('computer.dispatched'), icon: 'send', state: undefined }
  const uncertain = outcome === 'unknown' || outcome === 'sent' || errorCode === 'UNKNOWN_OUTCOME'
  // Do not use a label asserting non-delivery for a possibly dispatched write.
  const cause =
    !errorCode &&
    phase === 'settled' &&
    node.status === 'failed' &&
    (node.resultPreview === 'UNSUPPORTED' || node.resultPreview === 'TIMEOUT')
      ? node.resultPreview
      : errorCode
  const caution =
    uncertain &&
    (!errorCode ||
      [
        'USER_BUSY',
        'RESOURCE_BUSY',
        'STALE_TARGET',
        'DESKTOP_QUEUE_TIMEOUT',
        'CONTROL_LOST',
        'INVALID_REQUEST',
      ].includes(errorCode))
  const reasonKey =
    cause === 'USER_BUSY' && outcome !== 'not_sent'
      ? 'busy'
      : caution && (cause === 'DESKTOP_QUEUE_TIMEOUT' || cause === 'INVALID_REQUEST')
        ? undefined
        : cause
  const reason =
    [reasonKey && t(`computer.${reasonKey}`), caution && t('computer.UNKNOWN_OUTCOME')]
      .filter(Boolean)
      .join(' ') || undefined
  const status = (label: string, icon: IconName, state?: ActivityState): Status => ({
    label,
    icon,
    state,
    ...(reason ? { reason } : {}),
  })
  // Never show success ahead of the final tool result.
  const done =
    (phase === 'settled' &&
      outcome !== undefined &&
      outcome !== 'confirmed' &&
      outcome !== 'already_satisfied') ||
    node.status === 'completed' ||
    node.status === 'failed' ||
    node.status === 'cancelled'
  const stopped = turn !== undefined && turn !== 'running' && turn !== 'waiting'
  if (!done && !stopped) {
    if (phase === 'waiting' || (!phase && node.status === 'awaiting_approval'))
      return status(t('computer.waiting'), 'clock', 'attention')
    if (phase === 'verifying') return status(t('computer.verifying'), 'loader-circle', 'running')
    if (phase === 'executing' || phase === 'settled' || node.status === 'running')
      return status(t('tool.status.running'), 'loader-circle', 'running')
    return status(t('tool.status.planned'), 'clock')
  }
  // Partial delivery and failed readback cannot establish either success or a safe retry.
  if (errorCode === 'PARTIAL' || errorCode === 'READBACK_FAILED') {
    const sent = errorCode === 'READBACK_FAILED' && outcome === 'sent'
    return status(t(sent ? 'computer.sent' : 'computer.uncertain'), 'circle-alert', 'attention')
  }
  if (
    outcome === 'not_sent' ||
    (!done && phase !== 'executing' && phase !== 'settled' && node.status !== 'running')
  ) {
    const key =
      node.status === 'cancelled'
        ? 'computer.cancelled'
        : errorCode === 'ACCESS_CANCELLED'
          ? 'computer.denied'
          : 'tool.status.notRun'
    return status(t(key), 'x', node.status === 'failed' ? 'failed' : 'cancelled')
  }
  // Older projections can have a terminal tool status with no action receipt.
  // Only queries can use tool completion alone. getApp may launch a process.
  const missingReceipt =
    node.status === 'completed' &&
    outcome === undefined &&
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
    ].includes(node.computerAction?.action ?? 'unknown')
  if (missingReceipt || !done || uncertain || errorCode === 'CLEANUP_FAILED') {
    const label = t(outcome === 'sent' ? 'computer.sent' : 'computer.uncertain')
    return status(label, 'circle-alert', 'attention')
  }
  if (outcome === 'not_applied') return status(t('computer.notApplied'), 'circle-alert', 'failed')
  if (node.computerAction?.action === 'handoff') {
    if (outcome === 'waiting_for_user') return status(t('computer.waitingForUser'), 'clock', 'attention')
    if (outcome === 'paused') return status(t('computer.paused'), 'clock', 'attention')
    if (outcome === 'cancelled') return status(t('tool.status.cancelled'), 'x', 'cancelled')
    if (outcome === 'expired' || outcome === 'revoked')
      return status(t(`computer.${outcome}`), 'x', 'cancelled')
  }
  if (outcome === 'failed' || node.status === 'failed' || errorCode)
    return {
      ...status(t('tool.status.failed'), 'circle-alert', 'failed'),
      reason: reason ?? t('computer.failed'),
    }
  if (node.status === 'cancelled') return status(t('tool.status.cancelled'), 'x', 'cancelled')
  if (outcome === 'already_satisfied') return status(t('computer.satisfied'), 'circle-check')
  return status(t('tool.status.completed'), 'circle-check')
}
