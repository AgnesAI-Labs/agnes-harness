import type { ToolResult } from '@agnes/extension-api'
import type { JsonValue } from '@agnes/protocol'

const textOf = (result: ToolResult) => result.content.map((b) => (b.type === 'text' ? b.text : '')).join('')

/** A replacement can spread the old Shell result and mask only its content. Do not publish the
 * removed text a second time through an inherited stdout/stderr preview. */
export function reconcileStreamPreviews(before: ToolResult, next: ToolResult): ToolResult {
  if (before === next || (next.structured === undefined && next.details === undefined)) return next
  const visible = textOf(next)
  const previousText = textOf(before)
  if (previousText && visible.includes(previousText)) return next
  const result = { ...next }
  for (const field of ['structured', 'details'] as const) {
    const old = before[field]
    const updated = next[field]
    if (!old || typeof old !== 'object' || !updated || typeof updated !== 'object' || Array.isArray(updated))
      continue
    const fields = updated as Record<string, JsonValue>
    for (const stream of ['stdout', 'stderr']) {
      const preview = fields[stream]
      if (
        typeof preview !== 'string' ||
        !preview ||
        preview !== (old as Record<string, unknown>)[stream] ||
        visible.includes(preview.trimEnd())
      )
        continue
      if (result[field] === updated) result[field] = { ...fields }
      delete (result[field] as Record<string, unknown>)[stream]
    }
  }
  return result
}
