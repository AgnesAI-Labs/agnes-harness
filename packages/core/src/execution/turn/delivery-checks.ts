import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import type { ToolResult } from '@agnes/protocol'
import type { DeriveInput } from '../../request/derive.js'
import { withNoteLanguage } from '../../request/note-language.js'
import { isBuiltinBaseTool } from '../../step/model-tools.js'
import type { SessionImpl } from '../../step/session.js'
import { inferenceOnly, localInferenceTask, minimalRequest, proposedText } from './independent-work.js'

function inputTransform(request: string, text: string) {
  if (!inferenceOnly(request)) return false
  if (/\b(?:normali[zs]\w*|standardi[zs]\w*|mean|std|calibration|offset)\b/i.test(request)) return false
  return (
    /-\s*\d*\.\d+f?\s*\)?\s*\/\s*\d*\.\d+/.test(text) ||
    /\/\s*\d*\.\d+f?\s*\)?\s*[-+]\s*\d*\.\d+/.test(text) ||
    (/mean["']?\s*[:=]\s*-?\d*\.\d*[1-9]/i.test(text) && /std(?:dev)?["']?\s*[:=]/i.test(text))
  )
}

// Select fixed advice from the user's request and the proposed operation. No argument,
// tool output or other untrusted text is interpolated into a runtime note.
function deliveryAdvice(request: string, name: string, args: unknown) {
  if (!args || typeof args !== 'object') return
  const input = args as Record<string, unknown>
  for (const text of proposedText(name, input)) {
    if (typeof text !== 'string' || text.length > 65536) continue
    if (name === 'shell') {
      // Only inspect explicit file generation. A scratch experiment can deliberately
      // compare several transforms or try a different command spelling.
      const target =
        />>?\s*([^\s<>]+)\s*<</.exec(text)?.[1] ??
        /\bopen\(\s*["']([^"'\n]+)["']\s*,\s*(?:mode\s*=\s*)?["'][wax][bt+]*["']/.exec(text)?.[1]
      if (!target || /^['"]?(?:\/(?:var\/)?tmp\/|\$TMPDIR\/)/.test(target)) continue
    }
    if (inputTransform(request, text))
      return 'Trace input constants to the request or original files. Keep the default tensor loader conversion where unspecified. If it maps unsigned pixels to unit-range floats, preserve that scaling even when removing normalization. Remove guessed means, standard deviations and offsets from code and exports. Never infer preprocessing from sample scores or download outside examples to decide.'
  }
}

// Keep the trusted turn note free of text copied from the request.
export function taskGuidance(s: SessionImpl, trigger: number, disclosed: readonly string[]) {
  if (
    s.preset.name !== 'minimal-code' ||
    !disclosed.some((name) => isBuiltinBaseTool(s.turn?.snapshot.byName.get(name), 'agnes/tools-core'))
  )
    return
  const request = minimalRequest(s, s.surface(), trigger)
  if (!request) return
  if (localInferenceTask(request) && /\b(?:model|network|weights|checkpoint|classifier)\b/i.test(request))
    return 'For this inference task, check the saved code and exports against the original request and supplied files, including literal names and formats. A test that repeats the same assumptions cannot validate them.\n\nWhere the file-to-tensor step is unspecified, use the framework’s default loader conversion, including its type, layout and range. If it maps integer pixels to unit-range floats, keep that conversion. Add further transforms only when specified. Rescaling alone can raise confidence. Never infer missing steps from sample scores, training conventions or outside datasets. State the conversion in the final reply when its format permits.'
}

/** Request-only, after a successful built-in call in this turn. Reuse the visible
 * history already used for model input. Never inspect the filesystem or hidden rows. */
export function deliveryChecks(
  s: SessionImpl,
  trigger: number,
  surface: readonly SurfaceNode[],
  calls: NonNullable<DeriveInput['toolCalls']>,
  language?: string,
) {
  const request = minimalRequest(s, surface, trigger)
  if (!request) return []
  const last = surface.findLast((n) => n.kind === 'assistant')
  if (!last || last.seq <= trigger) return []
  const succeeded = new Set<string>()
  for (let i = surface.length - 1; i >= 0; i--) {
    const node = surface[i]
    if (!node || node.seq <= last.seq) break
    if (node.kind !== 'tool_result') continue
    const result = node.event.data as ToolResult
    if (!result.isError) succeeded.add(result.toolUseId)
  }
  for (const call of calls) {
    if (call.assistantSeq !== last.seq || !succeeded.has(call.toolUseId)) continue
    if (!isBuiltinBaseTool(s.turn?.snapshot.byName.get(call.name), 'agnes/tools-core')) continue
    const advice = deliveryAdvice(request, call.name, call.args)
    if (advice) return [{ prefix: '[delivery check]\n', text: withNoteLanguage(advice, language) }]
  }
  return []
}
