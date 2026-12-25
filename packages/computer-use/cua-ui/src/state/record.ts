import type { UINode } from '@agnes/protocol'
import type { ToolCardInlinePayload } from '@agnes/protocol/gen/slots'
import { count, member, object, text } from './public-state.js'

export const desktopRow = 'ext:agnes.computer-use/main'
export type Selection = Pick<
  Extract<UINode, { kind: 'tool' }>,
  'seq' | 'toolUseId' | 'resultSeq' | 'status'
> &
  Pick<ToolCardInlinePayload, 'title'> & { ref: string; revision: number; warning: boolean }

export function desktopRecord(data: unknown): Selection | undefined {
  if (!object(data) || data.extId !== desktopRow) return
  const { node, payload } = data
  if (
    !object(node) ||
    node.kind !== 'tool' ||
    node.name !== 'computer_use' ||
    !text(node.toolUseId, 512) ||
    !count(node.seq) ||
    node.seq < 1 ||
    !member(node.status, ['planned', 'awaiting_approval', 'running', 'completed', 'failed', 'cancelled']) ||
    (node.resultSeq !== undefined && (!count(node.resultSeq) || node.resultSeq <= node.seq))
  )
    return
  if (
    !object(payload) ||
    !text(payload.title, 256) ||
    Object.keys(payload).some((k) => k !== 'title' && k !== 'desktopRecord')
  )
    return
  const r = payload.desktopRecord
  if (
    !object(r) ||
    Object.keys(r).length !== 3 ||
    r.v !== 1 ||
    !text(r.ref) ||
    !/^[a-zA-Z0-9_-]+$/.test(r.ref) ||
    !count(r.revision) ||
    r.revision < 1
  )
    return
  return {
    title: payload.title,
    ref: r.ref,
    revision: r.revision,
    seq: node.seq,
    toolUseId: node.toolUseId,
    status: node.status,
    // A projected error can require a warning. Only the bound viewer can establish dispatch.
    warning:
      node.status !== 'completed' ||
      (object(node.computerAction) &&
        (node.computerAction.errorCode !== undefined || node.computerAction.outcome === 'unknown')),
    ...(node.resultSeq === undefined ? {} : { resultSeq: node.resultSeq }),
  }
}
export function isDesktopRecord(data: unknown) {
  return !!desktopRecord(data)
}
