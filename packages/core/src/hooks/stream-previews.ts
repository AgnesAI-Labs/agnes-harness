import type { ToolResult } from '@agnes/extension-api'
import { inspectJsonData, type JsonValue } from '@agnes/protocol'
import { HOOK_TOOL_RESULT_MAX_BYTES } from './returns.js'

const blocks = (r: ToolResult) => r.content.flatMap((b) => (b.type === 'text' ? [b.text] : []))

export function retainsResultContent(before: ToolResult, next: ToolResult): boolean {
  const visible = blocks(next)
  return before.content.every((block) =>
    block.type === 'text'
      ? visible.some((text) => text.includes(block.text))
      : next.content.some(
          (candidate) => candidate.type === block.type && candidate.ref.sha256 === block.ref.sha256,
        ),
  )
}

// Stream previews can be nested or chunked. Once a hook removes text, only text still visible
// in a replacement block may be mirrored in a stdout/stderr payload.
function clean(value: JsonValue, visible: readonly string[], stream = false): JsonValue | undefined {
  if (typeof value === 'string')
    return !stream || visible.some((block) => block.includes(value.trimEnd())) ? value : undefined
  if (Array.isArray(value)) return value.map((entry) => clean(entry, visible, stream) ?? null)
  if (value !== null && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) {
      const child = clean(entry, visible, stream || /^(?:stdout|stderr)$/i.test(key))
      if (child === undefined) delete value[key]
      else value[key] = child
    }
  }
  return value
}

export function reconcileStreamPreviews(before: ToolResult, next: ToolResult): ToolResult {
  if (before === next || (next.structured === undefined && next.details === undefined)) return next
  if (retainsResultContent(before, next)) return next
  const visible = blocks(next)
  const result = { ...next }
  for (const field of ['structured', 'details'] as const) {
    if (next[field] === undefined) continue
    // Use a data-only copy with the same byte and depth bounds as hook admission.
    const snapshot = inspectJsonData(next[field], HOOK_TOOL_RESULT_MAX_BYTES)
    const cleaned = snapshot.ok ? clean(snapshot.value, visible) : undefined
    if (cleaned === undefined) delete result[field]
    else result[field] = cleaned
  }
  return result
}
