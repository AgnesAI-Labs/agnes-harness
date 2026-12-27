import { canonicalJson } from '@agnes/core-common/request/hash'
import type { ToolCall, UINode } from '@agnes/protocol'
import { clipUtf16 } from './clip.js'
import { computerIntent } from './computer-action.js'

/** Both live and rebuilt timelines use the presentation saved with this exact call. */
export function initialToolNode(id: string, seq: number, call: ToolCall): Extract<UINode, { kind: 'tool' }> {
  const base = {
    kind: 'tool' as const,
    id,
    seq,
    toolUseId: call.toolUseId,
    name: call.name,
    status: 'planned' as const,
    summary: clipUtf16(call.name, 512),
  }
  if (call.name === 'computer_use') {
    const native = call.executionDomain === undefined || call.executionDomain === 'host-native-action'
    return { ...base, computerAction: native ? computerIntent(call.args) : { action: 'unknown' } }
  }
  return {
    ...base,
    ...(call.presentation ? { presentation: structuredClone(call.presentation) } : {}),
    argsPreview: clipUtf16(canonicalJson(call.args), 2048),
  }
}
