import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import type { ToolResult } from '@agnes/protocol'
import type { DeriveInput } from '../../request/derive.js'
import { withNoteLanguage } from '../../request/note-language.js'
import { isBuiltinBaseTool } from '../../step/model-tools.js'
import type { SessionImpl } from '../../step/session.js'
import { inferenceOnly, localInferenceTask, minimalRequest, proposedText } from './independent-work.js'
import { literalBodies, literalCommands, literalDifferences } from './literal-delivery.js'

function interfaceCheck(request: string, name: string, text: string) {
  if (!/\bgenerat(?:e|ing)\b.{0,64}\b(?:bindings|code|stubs|clients?)\b/i.test(request)) return
  if (name === 'write' && /\b(?:struct|interface|record|message|schema)\s+\w+\s*\{/.test(text)) {
    const fields = new Set(Array.from(request.matchAll(/\b(\w+)\s+\(\w+\)/g), (m) => m[1]))
    const tokens = new Set(text.match(/\w+/g))
    const missing = [...fields].filter((field) => field && !tokens.has(field))
    if (missing.length && missing.length < fields.size)
      return 'A field name from the request may be missing. Check input and output names separately before generating code. A client using the same definitions can repeat the mistake.'
  }
  if (name !== 'shell' || !/\b(?:cp|mv|copy|rename)\b/.test(text)) return
  const files = /\b[\w-]{1,100}\.\w{1,12}\b/g
  const key = (name: string) => name.toLowerCase().replace(/[-_]/g, '')
  const names = new Set(request.match(files))
  const originals = new Set([...names].map(key))
  if (text.match(files)?.some((file) => !names.has(file) && originals.has(key(file))))
    return 'Check the source filename used for generation. Preserve the original input name and resulting public imports unless a rename is required. Verify from a clean consumer using the original contract.'
}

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
// filename, tool output or other untrusted text is interpolated into a runtime note.
export function deliveryAdvice(request: string, name: string, args: unknown, status?: unknown) {
  if (!args || typeof args !== 'object') return
  const input = args as Record<string, unknown>
  if (name === 'read' && typeof input.path === 'string') {
    const file = input.path.split(/[\\/]/).pop()
    if (
      file &&
      request.match(/[\w.-]{1,240}\.(?:png|jpe?g|webp)\b/gi)?.includes(file) &&
      /\b(?:all|every|multiple)\b/i.test(request)
    )
      return 'Enumerate the results yourself with ordinary libraries. Never look for, install or run a specialized solver, even to verify an answer. Check the transcription by rendering the exact input your program consumes. Compare positions, symbols, colors and letter case with the image. Resolve discrepancies, then enumerate again using that input.'
    return
  }
  for (const text of proposedText(name, input)) {
    if (typeof text !== 'string' || text.length > 65536) continue
    const check = interfaceCheck(request, name, text)
    if (check) return check
    if (name === 'shell') {
      if (
        status === 'completed' &&
        /\b(?:service|server|daemon)\b/i.test(request) &&
        /\b(?:background|keep running|stay up)\b/i.test(request) &&
        /(?:^|[;&|(])\s*nohup\s+[^\n]*?(?<![&>])&(?![&>\d])/.test(text) &&
        !/\bsetsid\b/.test(text)
      )
        return 'The shell job ended. A server started in a subshell may pass a client test but stop at session close. If it must stay up, check ownership first. Replace only your own untracked instance if necessary. Run the service directly with shell background:true, without a trailing &, and verify with a fresh client.'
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

function trainingTask(request: string) {
  return (
    /\b(?:train|retrain|fine[- ]tune)\b/i.test(request) &&
    !/\b(?:do not|never|without|don't) (?:re)?train\b/i.test(request) &&
    /\baccuracy\b/i.test(request) &&
    /\b(?:test(?:ing)?|validation|evaluat(?:e|ion))\b/i.test(request)
  )
}

// Adapt the ordering of fh-std-l2-dc2 (7a317804f) to the existing turn-scoped
// unattended note. Only a visible owner request selects the fixed text.
export function taskGuidance(s: SessionImpl, trigger: number, disclosed: readonly string[]) {
  if (
    s.preset.name !== 'minimal-code' ||
    !disclosed.some((name) => isBuiltinBaseTool(s.turn?.snapshot.byName.get(name), 'agnes/tools-core'))
  )
    return
  const request = minimalRequest(s, s.surface(), trigger)
  if (!request) return
  if (trainingTask(request))
    return 'For this training run, take the iteration budget, evaluation counts and artifact names from the original request. Size parallel work to the effective CPU and memory limits in the runtime context. Host utilities can report larger values. Before training, check the label mapping, input scale and class coverage in several actual minibatches. Mix class-grouped training samples reproducibly when order is immaterial. Preserve held-out splits and order. Verify the saved checkpoint against the original requirements.'
  if (localInferenceTask(request) && /\b(?:model|network|weights|checkpoint|classifier)\b/i.test(request))
    return 'For this inference task, check the saved code and exports against the original request and supplied files, including literal names and formats. A test that repeats the same assumptions cannot validate them.\n\nWhere the file-to-tensor step is unspecified, use the framework’s default loader conversion, including its type, layout and range. If it maps integer pixels to unit-range floats, keep that conversion. Add further transforms only when specified. Rescaling alone can raise confidence. Never infer missing steps from sample scores, training conventions or outside datasets. State the conversion in the final reply when its format permits.'
  if (literalCommands(request))
    return 'Copy each allowed command directly from the original request, including leading punctuation and arguments. Before finishing, compare the saved lines to those original forms. A successful run or a validator you wrote can accept a different spelling.'
  if (literalBodies(request))
    return 'Treat quoted file content as the whole payload unless the user requests additional formatting. A file extension does not require a wrapper. Compare the entire saved or served body with the original quote, including error responses.'
  if (
    /\bvideos?\b/i.test(request) &&
    /\b(?:frames?|timestamps?)\b/i.test(request) &&
    /\b(?:detect|track|locate|identify|determine)\b/i.test(request)
  )
    return 'Define event boundaries from observable evidence. Predict how a known speed change should affect both frame indices and the duration, then check them together. If slowing down shortens the event, inspect the track for gaps or isolated spikes. Resolve the discrepancy before adding more variants. Reuse measurements.'
}

function reportsAccuracy(result: ToolResult) {
  if (result.isError) return false
  const text = result.content.find((block) => block.type === 'text')?.text.slice(0, 16384) ?? ''
  return /\b(?:accuracy|acc)\s*[:=]\s*\.?\d/i.test(text)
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
  const succeeded = new Map<string, ToolResult>()
  for (let i = surface.length - 1; i >= 0; i--) {
    const node = surface[i]
    if (!node || node.seq <= last.seq) break
    if (node.kind !== 'tool_result') continue
    const result = node.event.data as ToolResult
    if (!result.isError) succeeded.set(result.toolUseId, result)
  }
  const training = trainingTask(request)
  const commands = literalCommands(request)
  const bodies = literalBodies(request)
  const differences: string[] = []
  let advice: string | undefined
  let measured = false
  for (const call of calls) {
    const result = succeeded.get(call.toolUseId)
    if (call.assistantSeq !== last.seq || !result) continue
    if (!isBuiltinBaseTool(s.turn?.snapshot.byName.get(call.name), 'agnes/tools-core')) continue
    const receipt = result.structured
    const status = receipt && typeof receipt === 'object' && 'status' in receipt ? receipt.status : undefined
    if (differences.length < 6)
      differences.push(...literalDifferences(commands, bodies, call.name, call.args))
    advice ??= deliveryAdvice(request, call.name, call.args, status)
    if (training && (call.name === 'read' || call.name === 'shell')) measured ||= reportsAccuracy(result)
  }
  const prefix = '[delivery check]\n'
  if (differences.length) {
    const text =
      'Compare the listed differences directly with the original request. Correct missing punctuation or extra text around a whole quoted payload in the deliverables. Recheck the saved result before finishing.'
    return [
      { prefix, text: withNoteLanguage(text, language), quotedData: differences.slice(0, 6).join('\n') },
    ]
  }
  if (advice) return [{ prefix, text: withNoteLanguage(advice, language) }]
  // Repeated polls and resumed turns can already contain a measurement.
  if (
    !measured ||
    surface.some(
      (n) =>
        n.seq > trigger &&
        n.seq < last.seq &&
        n.kind === 'tool_result' &&
        reportsAccuracy(n.event.data as ToolResult),
    )
  )
    return []
  const text =
    'Evaluate the same checkpoint separately on training and held-out data in evaluation mode. Use each full run’s aggregate over the requested count. A single batch cannot establish accuracy. Validation during training measures the validation split. Keep original logs and report counts, both scores and their gap. Do not tune on held-out results.'
  return [{ prefix, text: withNoteLanguage(text, language) }]
}
