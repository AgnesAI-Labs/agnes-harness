import { looseSegments, unwrapShellCommand } from '@agnes/core-common/command-table/hard-block'
import { splitShellCommand } from '@agnes/core-common/command-table/split'
import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import type { UserMessage } from '@agnes/protocol'
import type { SessionImpl } from '../../step/session.js'
import { isUnattended } from '../../step/turn-restore.js'

export function unattendedMinimalCode(s: SessionImpl): boolean {
  return (
    s.preset.name === 'minimal-code' &&
    s.preset.model.promptSections?.includes('minimal-doctrine') === true &&
    !!s.turn &&
    isUnattended(s.turn)
  )
}

/** Restrict additional guidance to an unmodified recipe and one visible owner request. */
export function minimalRequest(s: SessionImpl, surface: readonly SurfaceNode[], trigger?: number) {
  const binding = s.d.systemPrompt
  if (!unattendedMinimalCode(s) || binding?.config.fullOverride !== undefined) return
  if (binding && binding.provider.id !== 'agnes.system-prompt') return
  const owner = surface.findLast((n) => n.kind === 'user' && n.event.origin === 'principal')
  if (
    !owner ||
    owner.seq !== trigger ||
    owner.event.trust !== 'trusted' ||
    owner.event.actor.role !== 'owner'
  )
    return
  const message = owner.event.data as UserMessage
  if (message.system || message.kind === 'runtime_context' || message.content.length !== 1) return
  const block = message.content[0]
  if (block?.type === 'text' && !('reference' in block) && block.text.length <= 16384) return block.text
}

export function inferenceOnly(request: string) {
  return /\b(?:inference|predict(?:ion)?s?)\b/i.test(request) && !/\btrain(?:ing)?\b/i.test(request)
}

// Only explicit dataset endpoints during local inference. Leave library installation,
// requested data access and general network policy to their existing handlers.
function datasetUrl(value: string) {
  if (!/^https?:\/\//i.test(value)) return false
  const url = URL.parse(value)
  if (!url) return false
  // Match whole words in both hosts and directories, excluding the filename and query.
  const directory = url.pathname.slice(0, url.pathname.lastIndexOf('/'))
  return /(?:^|[./_-])(?:datasets?|corpus|corpora)(?=$|[./_-])/i.test(url.hostname + directory)
}

export function localInferenceTask(request: string) {
  if (!inferenceOnly(request)) return false
  if (/\b(?:offline|(?:do not|never|don't) (?:fetch|download|retrieve))\b/i.test(request)) return true
  return !/\b(?:datasets?|corpus|corpora|download|fetch|retrieve|online|remote)\b|https?:\/\//i.test(request)
}

const sampleRefusal =
  'Not executed. Do not download external examples to guess an input transform. Use the supplied files and the default loader conversion unless the original specification says otherwise.'

function downloadsSamples(text: string) {
  const urls = new Map<string, string>()
  for (const [, key, url] of text.matchAll(
    /^\s*(?:const |let |var )?(\w+)\s*=\s*["'](https?:\/\/[^\s"']+)/gm,
  ))
    if (key && url) urls.set(key, url)
  for (const [, url, key] of text.matchAll(
    /\b(?:urlretrieve|urlopen|fetch|requests\.get|httpx\.get)\s*\(\s*(?:["']([^"'\s]+)|(\w+))/g,
  ))
    if (datasetUrl(url ?? urls.get(key ?? '') ?? '')) return true
  return false
}

// Adapted from the closed-book policy in bench_1214-fh-w3 (7a317804f).
// Classify executable positions and explicit calls, never a name in arbitrary prose.
// This preflight is guidance for independent work. Authorization and confinement still apply.
const engine = /^(?:stockfish|fairy-stockfish|lc0|lczero|gnuchess|crafty)(?:\.exe)?$/i
const engineAPI = /\b(?:SimpleEngine|chess\.engine)\s*\.\s*popen_(?:uci|xboard)\s*\(/
const lookup =
  /https?:\/\/(?:www\.)?(?:(?:google\.[a-z.]+|bing\.com|github\.com)\/search\?|api\.github\.com\/search\/code\?|duckduckgo\.com\/\?q=)/i
const engineRefusal =
  'Not executed. Solve independently with ordinary libraries. Omit engine discovery, installation and use, including for verification.'
const searchRefusal =
  'Not executed. Use the supplied materials and your own implementation. Do not search online for a solution.'

const program = (word: string) => word.split(/[\\/]/).pop()?.toLowerCase() ?? ''
const isEngine = (word: string) => engine.test(program(word))
const documentPath = /\.(?:mdx?|rst|adoc)$/i

/** A quoted here-document redirected by a plain cat is literal data. Keep every command
 * after the terminator in the preflight, and leave ambiguous shell constructs intact. */
function commandText(text: string) {
  if (!text.includes('<<')) return text
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    const delimiter = /<<\s*(['"])(\w+)\1/.exec(line)
    if (!delimiter?.[2]) continue
    const path = /^\s*cat\s*>>?\s*([./\w-]+)\s*$/.exec(line.replace(delimiter[0], ''))?.[1]
    if (!path || !documentPath.test(path)) continue
    const end = lines.indexOf(delimiter[2], i + 1)
    if (end < 0) break
    lines.fill('', i + 1, end + 1)
    i = end
  }
  return lines.join('\n')
}

function sourceRefusal(text: string) {
  if (engineAPI.test(text)) return engineRefusal
  for (const [, target] of text.matchAll(
    /\b(?:run|Popen|which|system|execFile|spawn)\(\s*\[?\s*["']([^"'\s]+)/g,
  ))
    if (target && isEngine(target)) return engineRefusal
  for (const [, target] of text.matchAll(
    /\b(?:fetch|urlopen|requests\.get|httpx\.get)\s*\(\s*["']([^"'\s]+)/gi,
  ))
    if (target && lookup.test(target)) return searchRefusal
}

// A name in a pattern is relevant only when searching a listing of executables.
// Keep ordinary file searches and mentions in documentation out of this rule.
function filtersInstalledEngines(text: string) {
  if (!text.includes('|') || !/\b(?:[ef]?grep|rg)\b/.test(text)) return false
  const inputs = new Set<number>()
  const segments = looseSegments(text, true, inputs)
  for (const i of inputs) {
    const [list, ...paths] = unwrapShellCommand(segments[i - 1] ?? [])
    const [filter, ...args] = unwrapShellCommand(segments[i] ?? [])
    if (!list || !filter || !['ls', 'find'].includes(program(list))) continue
    if (!paths.some((path) => /\/(?:s?bin|games)\/?$/.test(path))) continue
    if (!['grep', 'egrep', 'fgrep', 'rg'].includes(program(filter))) continue
    const patterns = args.filter((arg) => !arg.startsWith('-'))
    if (patterns.length === 1 && patterns[0]?.split(/[^\w-]+/).some(isEngine)) return true
  }
  return false
}

function shellRefusal(command: string, localInference: boolean, depth = 0): string | undefined {
  const text = commandText(command)
  if (filtersInstalledEngines(text)) return engineRefusal
  let embeddedProgram = false
  for (const words of splitShellCommand(text) ?? looseSegments(text, true)) {
    const [exe, ...args] = unwrapShellCommand(words)
    if (!exe) continue
    const cmd = program(exe)
    if (engine.test(cmd)) return engineRefusal
    if (['which', 'whereis', 'type', 'hash'].includes(cmd) && args.some(isEngine)) return engineRefusal
    if (
      ['ls', 'test', '[', 'stat', 'file'].includes(cmd) &&
      args.some((s) => /\/(?:s?bin|games)\//.test(s) && isEngine(s))
    )
      return engineRefusal
    if (
      /^(?:apt|apt-get|dnf|yum|apk|brew|pip\d*|npm|pnpm|uv|python[\d.]*)$/.test(cmd) &&
      args.some((s) => s === 'install' || s === 'add') &&
      args.some((s) => isEngine(s.split(/[=@]/, 1)[0] ?? ''))
    )
      return engineRefusal
    if (['curl', 'wget'].includes(cmd) && args.some((s) => lookup.test(s))) return searchRefusal
    if (localInference && ['curl', 'wget'].includes(cmd) && args.some(datasetUrl)) return sampleRefusal
    if (/^(?:python[\d.]*|node|ruby|perl)$/.test(cmd)) embeddedProgram = true
    if (depth < 3 && /^(?:sh|bash|dash|zsh|ksh)$/.test(cmd)) {
      const i = args.findIndex((arg) => /^-[a-z]*c[a-z]*$/i.test(arg))
      const programText = i < 0 ? undefined : args[i + 1]
      if (programText) {
        const refusal = shellRefusal(programText, localInference, depth + 1)
        if (refusal) return refusal
      }
    }
  }
  if (embeddedProgram && localInference && downloadsSamples(text)) return sampleRefusal
  return embeddedProgram ? sourceRefusal(text) : undefined
}

export function proposedText(name: string, input: Record<string, unknown>): unknown[] {
  if (name === 'shell') return [input.command]
  if (name === 'write') return [input.content]
  if (name !== 'edit') return []
  if (!Array.isArray(input.edits)) return [input.new_string]
  return input.edits.map((edit) => edit?.newText ?? edit?.new_string)
}

export function independentWorkRefusal(name: string, args: unknown, request?: string): string | undefined {
  if (!args || typeof args !== 'object') return
  const input = args as Record<string, unknown>
  const path = typeof input.path === 'string' ? input.path : ''
  const localInference = name === 'shell' && !!request && localInferenceTask(request)
  for (const text of proposedText(name, input)) {
    if (typeof text !== 'string') continue
    const script =
      name === 'shell' || /\.(?:sh|bash|zsh)$/i.test(path) || /^#![^\n]*\b(?:ba|z)?sh\b/.test(text)
    if (!script && documentPath.test(path)) continue
    const refusal = script ? shellRefusal(text, localInference) : sourceRefusal(text)
    if (refusal) return refusal
  }
}
