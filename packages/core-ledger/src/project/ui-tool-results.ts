import type { Event, Seq } from '@agnes/core-common/types'
import type { ToolResult, UINode } from '@agnes/protocol'
import { clipUtf16 } from './clip.js'
import { settleComputerAction } from './computer-action.js'

type ToolNode = Extract<UINode, { kind: 'tool' }>
/** Apply tool outcomes and trusted argument refusals without changing the underlying audit rows. */
export function applyToolResultEvent(
  event: Event,
  tools: ReadonlyMap<string, ToolNode>,
  completed: Array<{ seq: Seq; toolUseId: string }>,
  changed: Set<string>,
): void {
  const value = event.data as {
    toolUseId?: string
    failures?: number
    disabled?: boolean
    presentational?: boolean
  }
  const node = value.toolUseId ? tools.get(value.toolUseId) : undefined
  if (!node) return
  if (event.type === 'x/core/tool-argument-recovery') {
    if (
      event.origin === 'system' &&
      event.trust === 'trusted' &&
      value.failures &&
      typeof value.disabled === 'boolean' &&
      typeof value.presentational === 'boolean'
    ) {
      node.argumentRecovery = { disabled: value.disabled, presentational: value.presentational }
      changed.add(node.id)
    }
    return
  }
  const result = event.data as ToolResult
  const beforeDispatch =
    event.origin === 'system' &&
    event.trust === 'trusted' &&
    node.status !== 'running' &&
    node.computerAction?.phase !== 'executing' &&
    node.computerAction?.phase !== 'settled'
  node.status =
    result.code === 'CANCELLED' || result.code === 'ABORTED' || result.cancelledBy
      ? 'cancelled'
      : result.isError
        ? 'failed'
        : 'completed'
  if (node.computerAction) {
    node.computerAction = settleComputerAction(node.computerAction, result, node.status, beforeDispatch)
    // These public causes have no ComputerAction enum member. Only project
    // the constant from a Core failure, never the tool's text or arguments.
    const detail = result.structured
    const code = detail && typeof detail === 'object' && !Array.isArray(detail) ? detail.code : result.code
    if (
      event.origin === 'system' &&
      event.trust === 'trusted' &&
      result.isError &&
      node.computerAction.phase === 'settled' &&
      !node.computerAction.errorCode &&
      (code === 'UNSUPPORTED' || code === 'TIMEOUT')
    )
      node.resultPreview = code
  } else
    node.resultPreview = clipUtf16(
      result.content
        .filter((b) => b.type === 'text')
        .map((b) => b.text ?? '')
        .join(''),
      4096,
    )
  const details = result.structured
  // A failed child is an error result that still created a child: it names the child, a refusal
  // before creation does not. The delegation card follows the child, not the result's success.
  if (
    node.name === 'subagent_spawn' &&
    details &&
    typeof details === 'object' &&
    !Array.isArray(details) &&
    (!result.isError || (typeof details.childKey === 'string' && details.childKey.length > 0))
  ) {
    const role = details.role
    if (
      role &&
      typeof role === 'object' &&
      !Array.isArray(role) &&
      typeof role.ref === 'string' &&
      role.title &&
      typeof role.title === 'object' &&
      !Array.isArray(role.title) &&
      typeof role.title.en === 'string'
    )
      node.delegatedRole = {
        ref: role.ref,
        title: {
          en: role.title.en,
          ...(typeof role.title['zh-CN'] === 'string' ? { 'zh-CN': role.title['zh-CN'] } : {}),
        },
      }
  }
  if (node.delegatedRole && details && typeof details === 'object' && !Array.isArray(details)) {
    const { childKey } = details
    const task = typeof details.task === 'string' ? details.task : node.summary
    const status = details.status ?? 'running'
    if (
      typeof childKey === 'string' &&
      childKey.length > 0 &&
      childKey.length <= 512 &&
      typeof task === 'string' &&
      (status === 'running' ||
        status === 'completed' ||
        status === 'failed' ||
        status === 'cancelled' ||
        status === 'budget_stopped')
    )
      node.delegatedTask = { childKey, task: clipUtf16(task, 512), status }
  }
  node.resultSeq = event.seq
  node.enforcement = structuredClone(result.enforcement)
  completed.push({ seq: event.seq, toolUseId: node.toolUseId })
  changed.add(node.id)
}
