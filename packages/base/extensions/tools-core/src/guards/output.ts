import { constants } from 'node:os'
import {
  type ArtifactRef,
  DEFAULT_OUTPUT_MAX_BYTES,
  type ToolContext,
  type ToolResult,
} from '@agnes/extension-api'
import { deliveryMode } from '../delivery-mode.js'
import { collapseRepeatedLines } from './repeated-output.js'

// The bound on how much a tool result may put into the model's context. Whatever a tool produces
// passes through here: over either limit, the whole text goes to the artifact store and the result
// keeps only a head and a tail, so the cost of a tool call stays bounded no matter what the file,
// the command or the match count turns out to be.
//
// Counted in UTF-8 bytes rather than UTF-16 code units. A code-unit budget is not the same budget
// for every script -- a CJK character costs three bytes and an ASCII one costs one, so counting
// units let a Chinese result through at roughly three times the payload an English one got. Bytes
// are also the closer stand-in for what this is really protecting, which is tokens: characters per
// token swings widely by script while bytes per token barely moves. The limit on one piece of
// content is in bytes, like the other single-item limits (memory, project rules, the skill catalog);
// totals such as the context window and the compaction threshold are counted in estimated tokens.
//
// The byte limit is a deployment setting (preset `tools.output_max_bytes`, handed to a tool as
// `ctx.outputMaxBytes`). The head and tail kept when a result is cut follow it, so one number moves all
// three together: a cut keeps five eighths of the limit, split evenly, because a command's error or a
// test run's summary is usually at the end of its output.
export type OutputLimits = { maxBytes: number; maxLines: number; headBytes: number; tailBytes: number }

export function outputLimits(maxBytes: number): OutputLimits {
  const kept = Math.floor((maxBytes * 5) / 16)
  return { maxBytes, maxLines: 2000, headBytes: kept, tailBytes: kept }
}

/** The limits of a deployment that set nothing. */
export const OUTPUT_LIMITS = outputLimits(DEFAULT_OUTPUT_MAX_BYTES)

/** Producer limits on original output, before the tool adds headings or applies the display guard. */
export type CaptureBounds =
  | { kind: 'prefix-tail'; stdoutLimitBytes?: number; stderrLimitBytes?: number }
  | { kind: 'child-transcript'; limitCodeUnits: number }

type CursorSlice = { stdoutBytes: number; stderrBytes: number }
type CaptureScope = {
  capture?: CaptureBounds | undefined
  cursorSlice?: CursorSlice | undefined
}

/**
 * What a cut left out, for machine readers: a tool result carries it as `structured.truncation`.
 * `totalBytes` and `totalLines` are the figures the truncation notice gives; `shownBytes` and
 * `shownLines` count the text on either side of the note (a cut line counts as one).
 * `storedBytes` is the stored copy's size and `uri` its locator, absent-or-zero on storage failure.
 * `captureLimitBytes` sums the byte limits of the process streams that overflowed.
 */
export type OutputTruncation = {
  totalBytes: number
  totalLines: number
  shownBytes: number
  shownLines: number
  storedBytes: number
  uri?: string
  captureLimitBytes?: number
  capture?: CaptureBounds
  cursorSlice?: CursorSlice
}

export type GuardedOutput = {
  text: string
  blocks?: ToolResult['content']
  ref?: ArtifactRef
  page?: {
    total_bytes: number
    offset: number
    length: number
    next_cursor: number | null
    artifact_uri: string
  }
  truncated: boolean
  /** When the text was cut: how many UTF-16 code units of it are kept from its start and from its end. */
  kept?: { head: number; tail: number }
  /** When the text was cut: what was left out and where the stored copy is. */
  truncation?: OutputTruncation
}

/**
 * Options for a guarded output. `captureLimitBytes` is set by a producer whose capture stopped at
 * that many bytes (a job's capture limit), so the notice does not call the stored copy the full output.
 */
export type GuardOptions = CaptureScope & {
  mime?: string
  collapse?: boolean
  stderr?: string
  pagedSource?: boolean
  captureOpen?: boolean
  captureTailComplete?: boolean
  captureLimitBytes?: number
}

// The message in a store-failure note comes from outside this package — an artifact backend can
// hand back a whole HTTP response body or a stack trace — and the note is the one part of a guarded
// result that no limit applies to. Uncut, a large enough message puts more text into the context
// than this guard exists to allow, on the exact path taken when storage is already failing.
const MAX_STORE_ERROR_BYTES = 200

const encoder = new TextEncoder()
// ignoreBOM keeps a leading EF BB BF as the U+FEFF character it is. The default strips it from
// every decode call, not just from a document's first bytes, and both cuts below decode from index
// zero of their own subarray -- so without this a truncated Windows-authored file or a CSV export
// would quietly lose its first character, and a mark sitting where the tail cut begins would
// vanish from the middle. Silently rewriting content is the failure this guard exists to avoid.
const decoder = new TextDecoder('utf-8', { ignoreBOM: true })

/** What `text` weighs on the wire, which is what every limit here is stated in. */
export function byteLength(text: string): number {
  return encoder.encode(text).length
}

// Cutting at a byte offset can land inside a multi-byte character. Decoding the halves back would
// silently substitute U+FFFD, turning a truncation into corruption the reader cannot tell from
// content, so both cuts walk to the nearest character boundary instead. A UTF-8 continuation byte
// is 10xxxxxx; stepping off those reaches the start of whatever character the offset fell inside.
const isContinuation = (byte: number): boolean => (byte & 0b1100_0000) === 0b1000_0000

// Cutting by UTF-16 code unit can land in the middle of a surrogate pair and leave a lone half,
// which is not valid text any more. Trimming the orphan costs at most one code unit per cut.
// Both cuts round-trip through the encoder even when nothing needs removing. Encoding is what
// replaces a lone surrogate with U+FFFD, and a lone surrogate is exactly what arrives when the
// text came from outside this process -- an artifact backend's error message, a tool that built a
// string by slicing bytes of its own. Returning early on the short path would let that half
// through untouched, which is the one case this trimming exists for.
export function cutHead(text: string, endBytes: number): string {
  const bytes = encoder.encode(text)
  if (bytes.length <= endBytes) return decoder.decode(bytes)
  let end = endBytes
  while (end > 0 && isContinuation(bytes[end] as number)) end--
  return decoder.decode(bytes.subarray(0, end))
}

function cutTail(text: string, startBytes: number): string {
  const bytes = encoder.encode(text)
  if (startBytes <= 0) return decoder.decode(bytes)
  let start = Math.min(startBytes, bytes.length)
  while (start < bytes.length && isContinuation(bytes[start] as number)) start++
  return decoder.decode(bytes.subarray(start))
}

// What an artifact backend rejects with is an arbitrary value, not necessarily an `Error`: a
// null-prototype object, a value whose `toString` or `Symbol.toPrimitive` throws, a proxy that
// throws on every get. Converting one of those to text throws, and this runs inside a `catch` that
// the tools call outside their own `try`, so a throw here would leave the tool's `execute` and end
// the turn — on the exact path taken when storage is already broken. The conversion is therefore
// guarded, and the result is cut with the same two trims the head and the tail get: a cut at a
// fixed code-unit count can leave a lone surrogate half. `cutTail` is applied at offset 0 rather
// than to a cut, because the message arrives from outside and may already start with an orphan;
// the note is text this guard writes, so it is well-formed whatever it is handed.
export function describeFailure(e: unknown): string {
  try {
    return cutTail(cutHead(String((e as Error)?.message ?? e), MAX_STORE_ERROR_BYTES), 0)
  } catch {
    return 'unprintable error'
  }
}

// What the model is given to get back to text the guard cut. `size` is part of the locator because
// the artifact store checks the stored size against the one asked for, so a digest alone cannot be
// turned back into a reference. Digest and size travel together, exactly as the note writes them.
const SPILL_LOCATOR = /^artifact:\/\/([0-9a-f]{64})\?size=(\d{1,16})$/

export function spillLocator(ref: ArtifactRef): string {
  return `artifact://${ref.sha256}?size=${ref.size}`
}

/** The reference a locator names, or `undefined` for anything that is not exactly one. */
export function parseSpillLocator(path: string): ArtifactRef | undefined {
  const m = SPILL_LOCATOR.exec(path)
  if (m === null) return undefined
  const size = Number(m[2])
  return Number.isSafeInteger(size) ? { sha256: m[1] as string, size, mime: 'text/plain' } : undefined
}

/**
 * Splits `text` into pieces of at most `maxBytes` UTF-8 bytes. Every cut is moved back to a
 * character boundary, so no piece starts or ends inside a multi-byte character.
 */
export function splitByBytes(text: string, maxBytes: number): string[] {
  const bytes = encoder.encode(text)
  if (bytes.length <= maxBytes) return [text]
  const pieces: string[] = []
  let start = 0
  while (start < bytes.length) {
    let end = Math.min(start + maxBytes, bytes.length)
    while (end < bytes.length && end > start && isContinuation(bytes[end] as number)) end--
    // A budget smaller than one character still has to make progress.
    if (end === start) {
      end++
      while (end < bytes.length && isContinuation(bytes[end]!)) end++
    }
    pieces.push(decoder.decode(bytes.subarray(start, end)))
    start = end
  }
  return pieces
}

function reason(bytes: number, lines: number, limits: OutputLimits): string {
  const over: string[] = []
  if (bytes > limits.maxBytes) over.push(`${limits.maxBytes}-byte`)
  if (lines > limits.maxLines) over.push(`${limits.maxLines}-line`)
  return over.length === 2 ? `${over.join(' and ')} limits` : `${over[0]} limit`
}

const ARTIFACT_MAX = 16 * 1024 * 1024
const ARTIFACT_HEAD = 3 * 1024 * 1024
const gap = '\n[artifact size limit reached; middle omitted]\n'
function storeText(ctx: ToolContext, text: string, mime: string) {
  const bytes = encoder.encode(text)
  if (bytes.length <= ARTIFACT_MAX) return ctx.artifacts.put(bytes, { mime })
  const marker = encoder.encode(gap)
  let head = ARTIFACT_HEAD
  while (isContinuation(bytes[head]!)) head--
  let tail = bytes.length - (ARTIFACT_MAX - head - marker.length)
  while (isContinuation(bytes[tail]!)) tail++
  const retained = new Uint8Array(head + marker.length + bytes.length - tail)
  retained.set(bytes.subarray(0, head))
  retained.set(marker, head)
  retained.set(bytes.subarray(tail), head + marker.length)
  return ctx.artifacts.put(retained, { mime })
}

export function streamPreview(text: string, budget: number) {
  const bytes = byteLength(text)
  if (bytes <= budget) return text
  if (budget < 5) return cutHead(text, budget)
  const half = Math.max(0, Math.floor((budget - 5) / 2))
  return cutHead(text, half) + '\n…\n' + cutTail(text, bytes - half)
}

export function processStatus(exitCode: number | null, reportedSignal?: string) {
  const signals: Record<string, number> = constants.signals
  // -1 is the process port's unknown-status sentinel. An explicit signal is authoritative.
  const rawCode = exitCode
  const signal =
    reportedSignal ??
    (rawCode !== null && rawCode < -1
      ? Object.keys(signals).find((name) => signals[name] === -rawCode)
      : undefined)
  const number = signal ? signals[signal] : undefined
  const normalized = number ? 128 + number : exitCode
  return { exitCode: normalized !== null && normalized < 0 ? null : normalized, signal: signal ?? null }
}

export function shellFields(
  ctx: ToolContext,
  streams: {
    stdout: string
    stderr: string
    truncated: boolean
    sandboxDenial?: string
    signal?: string
    shellStateResetReason?: string
  },
  exitCode: number | null,
  timedOut: boolean,
) {
  const status = processStatus(exitCode, streams.signal)
  const signal = status.signal
  exitCode = timedOut ? 124 : status.exitCode
  const budget = Math.max(0, Math.floor(ctx.outputMaxBytes / 4))
  return {
    ...(streams.sandboxDenial ? { sandbox_denial: streams.sandboxDenial } : {}),
    exitCode,
    exit_code: exitCode,
    providerExecuted: true as const,
    timedOut,
    signal: signal ?? null,
    terminatedBySignal: Boolean(signal),
    ...(streams.shellStateResetReason
      ? { shellStateReset: true, shellStateResetReason: streams.shellStateResetReason }
      : {}),

    timed_out: timedOut,
    stdout: streamPreview(streams.stdout, budget),
    stderr: streamPreview(streams.stderr, budget),
    truncated:
      streams.truncated || byteLength(streams.stdout) > budget || byteLength(streams.stderr) > budget,
  }
}

/**
 * How a stored output can be reached with `name` in this request. Only a definite exclusion (not
 * selected, policy, outside the catalog, model capability) rules a tool out: a code-mode preset
 * reports read and grep as `mode`-unavailable to the model though run_code calls them, and a
 * runtime with no request snapshot (`unknown`), or none at all, cannot say.
 */
export function toolReach(ctx: Pick<ToolContext, 'tools'>, name: string): 'callable' | 'deferred' | 'absent' {
  const state = ctx.tools?.availability?.(name)
  if (!state || state.status === 'offered') return 'callable'
  if (state.status === 'deferred') return 'deferred'
  return state.reason === 'mode' || state.reason === 'unknown' ? 'callable' : 'absent'
}

/**
 * How to read a stored full output, naming only tools that can reach it: a subagent may have
 * neither read nor grep, and a tool named here that is not offered is called and fails. A deferred
 * tool is loaded with tool_describe first. A shell cannot open an artifact:// path.
 */
function storedOutputHint(ctx: Pick<ToolContext, 'tools'>, what: 'it' | 'the rest', paged: boolean): string {
  const read = toolReach(ctx, 'read'),
    grep = toolReach(ctx, 'grep')
  const readWith = `with that full path, ?size= included${paged ? ', and an offset/limit' : ''}`
  if (read === 'callable')
    return `To read ${what}, call read ${readWith}${paged && grep === 'callable' ? ', or grep that full path to search it' : ''}`
  if (grep === 'callable') return 'To search it, grep that full path, ?size= included'
  if (read === 'deferred') return `To read ${what}, load read with tool_describe, then call it ${readWith}`
  if (grep === 'deferred')
    return 'To search it, load grep with tool_describe, then grep that full path, ?size= included'
  return 'No tool offered in this request can read it: work from what is shown here, and say what was left out if it matters'
}

function captureDescription({ capture, cursorSlice }: CaptureScope): string {
  const parts: string[] = []
  if (capture?.kind === 'prefix-tail') {
    const limits: string[] = []
    if (capture.stdoutLimitBytes) limits.push(`stdout ${capture.stdoutLimitBytes} bytes`)
    if (capture.stderrLimitBytes) limits.push(`stderr ${capture.stderrLimitBytes} bytes`)
    parts.push(`prefix and rolling tail capture limits: ${limits.join(', ')}`)
  }
  if (capture?.kind === 'child-transcript')
    parts.push(`child transcript tail limited to ${capture.limitCodeUnits} UTF-16 code units`)
  if (cursorSlice)
    parts.push(
      `cursor slice contains ${cursorSlice.stdoutBytes} stdout bytes and ${cursorSlice.stderrBytes} stderr bytes`,
    )
  return parts.join('; ')
}

const storedWhat = (ref: ArtifactRef, scope: string, bounded = false) =>
  scope
    ? `retained output stored at ${spillLocator(ref)} (${scope})`
    : `${bounded ? 'bounded' : 'full'} output stored at ${spillLocator(ref)}`

const collapseNotice = (ctx: Pick<ToolContext, 'tools'>, ref: ArtifactRef, scope: string) =>
  `[repeated output collapsed; ${storedWhat(ref, scope)}. ${storedOutputHint(ctx, 'it', false)}]\n`

const lineCount = (text: string): number => (text === '' ? 0 : text.split('\n').length)

// The trusted invocation owns the budget and policy. A source guard can request a bounded
// view, but receives neither a quarantine handle nor a capability to publish the observation.
const resultGuard = Symbol.for('agnes.context.resultGuard.v1')
type SourceGuard = ((
  content: ToolResult['content'],
  force?: boolean,
  transport?: {
    media?: [string, number][]
    original?: ToolResult['content']
    captureOnly?: boolean
    captureLimitBytes?: number
    captureOpen?: boolean
    captureTailComplete?: boolean
    notice?: string
  },
) => Promise<{
  content: ToolResult['content']
  cut: boolean
  omitted?: number
}>) & { readonly evidenceFields?: readonly string[] }
export const typedGuard = (ctx: ToolContext) =>
  (ctx as ToolContext & { [resultGuard]?: SourceGuard })[resultGuard]

async function typedText(guard: SourceGuard, text: string, opts: GuardOptions): Promise<GuardedOutput> {
  const lines = lineCount(text)
  const collapsed = opts.collapse ? collapseRepeatedLines(text, new Set(guard.evidenceFields)) : text
  const result = await guard([{ type: 'text', text: collapsed }], lines > OUTPUT_LIMITS.maxLines, {
    ...(opts.captureOpen ? { captureOpen: true } : {}),
    ...(opts.captureLimitBytes === undefined
      ? {}
      : {
          captureLimitBytes: opts.captureLimitBytes,
          captureTailComplete: opts.captureTailComplete === true,
        }),
    ...(collapsed !== text
      ? { original: [{ type: 'text', text }], notice: '[Repeated output collapsed.]' }
      : {}),
  })
  if (!result.cut && opts.captureLimitBytes === undefined && collapsed === text)
    return {
      text: result.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n'),
      blocks: result.content,
      truncated: false,
    }
  const parts = result.content.flatMap((b) => (b.type === 'text' ? [b.text] : []))
  const body = parts.join('\n')
  let head = 0,
    tail = 0
  while (head < body.length && body[head] === text[head]) head++
  while (tail < body.length - head && body[body.length - 1 - tail] === text[text.length - 1 - tail]) tail++
  return {
    blocks: result.content,
    text: body,
    truncated: true,
    kept: { head, tail },
    truncation: {
      totalBytes: byteLength(text),
      totalLines: lines,
      shownBytes: byteLength(text.slice(0, head)) + byteLength(text.slice(text.length - tail)),
      shownLines: lineCount(text.slice(0, head)) + lineCount(text.slice(text.length - tail)),
      storedBytes: 0,
      ...(opts.capture ? { capture: opts.capture } : {}),
      ...(opts.captureLimitBytes === undefined ? {} : { captureLimitBytes: opts.captureLimitBytes }),
      ...(opts.cursorSlice ? { cursorSlice: opts.cursorSlice } : {}),
    },
  }
}

export async function guardOutput(
  ctx: ToolContext,
  text: string,
  opts: GuardOptions = {},
): Promise<GuardedOutput> {
  const guard = typedGuard(ctx)
  if (guard)
    return typedText(guard, text, {
      ...opts,
      collapse: !!opts.collapse && ctx.collapseRepeatedOutput === true,
    })
  const original = text
  const scope = captureDescription(opts)
  let collapseRef: ArtifactRef | undefined
  if (!opts.pagedSource && opts.collapse && ctx.collapseRepeatedOutput) {
    const collapsed = collapseRepeatedLines(text)
    const locatorSize = byteLength(
      collapseNotice(ctx, { sha256: '0'.repeat(64), size: byteLength(text), mime: 'text/plain' }, scope),
    )
    // A recovery locator can outweigh a short run. Never pay more context to announce a saving.
    if (byteLength(collapsed) + locatorSize < byteLength(text)) {
      try {
        collapseRef = await storeText(ctx, original, opts.mime ?? 'text/plain')
        text = collapsed
      } catch {
        // Collapse is optional and must be recoverable. Fall back to the existing guard on failure.
      }
    }
  }
  const limits = outputLimits(ctx.outputMaxBytes)
  const lines = text.split('\n').length
  const bytes = byteLength(text)
  const viewBytes = bytes + (collapseRef ? byteLength(collapseNotice(ctx, collapseRef, scope)) : 0)
  if (viewBytes <= limits.maxBytes && lines <= limits.maxLines) {
    if (!collapseRef) return { text, truncated: false }
    return {
      text: collapseNotice(ctx, collapseRef, scope) + text,
      ref: collapseRef,
      truncated: false,
      page: {
        total_bytes: collapseRef.size,
        offset: 0,
        length: 0,
        next_cursor: 0,
        artifact_uri: spillLocator(collapseRef),
      },
    }
  }
  const mime = opts.mime ?? 'text/plain'
  let ref: ArtifactRef | undefined
  let stored: string
  try {
    if (opts.pagedSource) return { text: streamPreview(text, limits.maxBytes), truncated: true }
    ref = collapseRef ?? (await storeText(ctx, original, mime))
    stored = `${storedWhat(ref, scope, byteLength(original) > ARTIFACT_MAX)}. ${storedOutputHint(ctx, 'the rest', true)}`
  } catch (e) {
    // Truncate anyway. Handing back the untruncated text because the store is unavailable would
    // turn a storage failure into an unbounded context, which is the failure this guard exists to
    // prevent; the model is told the middle is gone for good.
    stored = `${scope ? `retained output (${scope})` : 'full output'} could not be stored: ${describeFailure(e)}`
  }
  const head = cutHead(text, limits.headBytes)
  // Start of the tail is clamped past the head, so the two never overlap. Without the clamp a text
  // that is over the line limit but shorter than head+tail would come back with its middle
  // duplicated — longer than what it replaced.
  const tail = cutTail(text, Math.max(limits.headBytes, bytes - limits.tailBytes))
  let stderrHead = ''
  if (
    opts.stderr &&
    !(head.includes('[stderr]\n' + opts.stderr) || tail.includes('[stderr]\n' + opts.stderr))
  ) {
    stderrHead = '[stderr]\n' + streamPreview(opts.stderr, Math.floor(limits.headBytes / 2)) + '\n'
  }
  const prefix = stderrHead ? cutHead(head, Math.max(0, limits.headBytes - byteLength(stderrHead))) : head
  const note = `\n[truncated: ${bytes} bytes, ${lines} lines; over the ${reason(viewBytes, lines, limits)}; ${stored}]\n`
  // Decoding keeps the length in code units, a lone surrogate included, so these are offsets into `text`.
  const kept = { head: prefix.length, tail: tail.length }
  const suffix = stderrHead + tail
  const truncation: OutputTruncation = {
    totalBytes: bytes,
    totalLines: lines,
    shownBytes: byteLength(prefix) + byteLength(suffix),
    shownLines: lineCount(prefix) + lineCount(suffix),
    storedBytes: ref?.size ?? 0,
    ...(ref ? { uri: spillLocator(ref) } : {}),
    ...(opts.capture ? { capture: opts.capture } : {}),
    ...(opts.capture?.kind === 'prefix-tail'
      ? { captureLimitBytes: (opts.capture.stdoutLimitBytes ?? 0) + (opts.capture.stderrLimitBytes ?? 0) }
      : {}),
    ...(opts.cursorSlice ? { cursorSlice: opts.cursorSlice } : {}),
  }
  return ref === undefined
    ? { text: prefix + note + suffix, truncated: true, kept, truncation }
    : {
        text: prefix + note + suffix,
        ref,
        truncated: true,
        kept,
        truncation,
        page: {
          total_bytes: ref.size,
          offset: 0,
          length: collapseRef ? 0 : byteLength(prefix),
          next_cursor: collapseRef ? 0 : byteLength(prefix),
          artifact_uri: spillLocator(ref),
        },
      }
}

/**
 * A tool's own structured fields, plus `page`/`truncation` when the guard cut its text. The tool's
 * fields are kept as they are; with nothing to add the result has no `structured` at all.
 */
export function withTruncation(
  structured: Record<string, unknown> | undefined,
  g: Pick<GuardedOutput, 'page' | 'truncation'>,
): { structured?: Record<string, unknown> } {
  if (!g.page && !g.truncation) return structured ? { structured } : {}
  return {
    structured: {
      ...g.page,
      ...structured,
      ...(g.truncation ? { truncation: g.truncation } : {}),
    },
  }
}

export function refBlock(ref: ArtifactRef, mime?: string): { type: 'ref'; ref: ArtifactRef; mime: string } {
  return { type: 'ref', ref, mime: mime ?? ref.mime }
}

// The total one tool call may put into the model's context across every content block it returns,
// once each block has already passed its own single-block guard above. It is the same one
// `output_max_bytes`, because Core cuts every tool result at exactly that total: a larger limit
// here let blocks through that Core then cut with no note and no stored copy. At this limit the
// tool's own omission note and stored full set take effect, provided the note is paid for out of
// the same limit (the MCP adapter reserves room for it before admitting any block).
export const callOutputLimitBytes = (ctx: Pick<ToolContext, 'outputMaxBytes'>): number => ctx.outputMaxBytes

// One block of a tool call's result, described so guardOutputSet can charge it against the call's
// shared budget. A `text` block still gets guardOutput's own head/tail guard below, and it is the
// post-truncation size that the aggregate budget is charged for -- a block already cut down to a few
// KB by its own guard should not also spend the aggregate budget as if it were still the original
// size. A `passthrough` block is one the caller already turned into whatever it will appear as in the
// result -- an MCP image already converted to an artifact ref, say -- and only declares the byte
// weight the aggregate budget should charge for it.
//
// Every member of this union must carry a real cost. A passthrough block that cost nothing would be
// free budget, which is the specific gap a text-only aggregate cap leaves open: codex bounds its text
// items this way but lets image and encrypted blocks through uncharged, with no comment admitting it.
// A hundred free blocks defeat a cap exactly as well as having no cap at all.
export type GuardedBlock =
  | { kind: 'text'; text: string }
  | { kind: 'passthrough'; bytes: number; content: ToolResult['content'][number] }

export type GuardedSet = {
  /** The content a tool call's result should carry, already within the call's aggregate budget. */
  blocks: ToolResult['content']
  /** How many trailing input blocks the budget could not afford, and so dropped entirely. */
  omitted: number
  /** Where the full, unbounded set of blocks was stored -- present whenever anything was omitted. */
  ref?: ArtifactRef
}

// Guards a whole tool call rather than one block of it. A server returning a hundred blocks that each
// individually pass guardOutput can still put all hundred into the context, because the per-block
// check never sees the other ninety-nine; this is that check, run once per call instead of once per
// block. Blocks are admitted in the order given while the running budget allows it. Once a block
// cannot be afforded, it and every block after it are dropped and counted in `omitted`, rather than
// skipping ahead to let a later, smaller block take its place -- a call's blocks keep the order the
// server sent them in even where the budget cuts them off, the same way guardOutput keeps a single
// block's head before its tail rather than picking whichever half is cheaper.
export async function guardOutputSet(
  ctx: ToolContext,
  input: readonly GuardedBlock[],
  opts: { mime?: string } = {},
): Promise<GuardedSet> {
  const guard = typedGuard(ctx)
  if (guard) {
    const blocks: ToolResult['content'] = []
    const original = input.map((block) =>
      block.kind === 'text' ? { type: 'text' as const, text: block.text } : block.content,
    )
    let omitted = 0,
      physical = 0
    const media: [string, number][] = []
    for (const [i, block] of input.entries()) {
      if (block.kind === 'passthrough') {
        if (
          !Number.isSafeInteger(block.bytes) ||
          block.bytes < 0 ||
          physical + block.bytes > ctx.outputMaxBytes
        ) {
          omitted++
          continue
        }
        physical += block.bytes
        // The private guard already charges the block's JSON representation.
        if (block.content.type !== 'text') media.push([block.content.ref.sha256, block.bytes])
      }
      blocks.push(original[i]!)
    }
    const result = await guard(blocks, omitted > 0, {
      media,
      ...(omitted ? { original, notice: `[Omitted ${omitted} media blocks.]` } : {}),
    })
    return { blocks: result.content, omitted: omitted + (result.omitted ?? 0) }
  }
  const blocks: ToolResult['content'] = []
  const callLimit = callOutputLimitBytes(ctx)
  let remaining = callLimit
  let omitted = 0
  let exhausted = false
  for (const block of input) {
    if (exhausted) {
      omitted++
      continue
    }
    if (block.kind === 'text') {
      const guarded = await guardOutput(ctx, block.text, opts)
      const cost = byteLength(guarded.text)
      if (cost > remaining) {
        exhausted = true
        omitted++
        continue
      }
      blocks.push({ type: 'text', text: guarded.text })
      if (guarded.ref) blocks.push(refBlock(guarded.ref))
      remaining -= cost
    } else {
      if (block.bytes > remaining) {
        exhausted = true
        omitted++
        continue
      }
      blocks.push(block.content)
      remaining -= block.bytes
    }
  }
  if (omitted === 0) return { blocks, omitted }
  // The call's full input, not only the dropped tail, is stored as one artifact -- the same
  // "truncate but keep a pointer to the whole thing" contract guardOutput keeps for a single
  // oversized block, so hitting the aggregate cap loses nothing but the inline view.
  const manifest = JSON.stringify(
    input.map((block) =>
      block.kind === 'text'
        ? { kind: 'text', text: block.text }
        : { kind: 'passthrough', bytes: block.bytes, content: block.content },
    ),
  )
  let ref: ArtifactRef | undefined
  let stored: string
  try {
    if (byteLength(manifest) <= ARTIFACT_MAX) {
      ref = await ctx.artifacts.put(encoder.encode(manifest), { mime: 'application/json' })
      stored = `full set stored at ${spillLocator(ref)}. ${storedOutputHint(ctx, 'it', true)}; it is a JSON array with one entry per content block`
    } else {
      ref = await storeText(ctx, manifest, 'text/plain')
      stored = `bounded text preview of the block set stored at ${spillLocator(ref)}; the middle exceeds the 16 MiB artifact limit`
    }
  } catch (e) {
    // Same failure mode guardOutput guards against: an artifact store outage must not turn into an
    // unbounded result just because the pointer that would have replaced it could not be written.
    stored = `full set could not be stored: ${describeFailure(e)}`
  }
  const note = `\n[omitted ${omitted} of ${input.length} content blocks: over the ${callLimit}-byte call limit; ${stored}]\n`
  blocks.push({ type: 'text', text: note })
  // Same convention guardOutput uses for a single truncated block: the note names the artifact in
  // prose for a human reading the transcript, and a `ref` block carries the same pointer in the
  // structured form artifacts.get actually consumes.
  if (ref !== undefined) blocks.push(refBlock(ref))
  return ref === undefined ? { blocks, omitted } : { blocks, omitted, ref }
}

// How every tool that produces text turns it into a result: guarded, and carrying a reference to
// the whole of it whenever the guard had to cut. Written once so that a tool cannot accidentally
// keep the truncated text and drop the pointer to what was truncated, which would leave the model
// with no way to reach the rest.
// `structured` is the tool's own machine-readable fields; a cut adds `truncation` beside them.
export async function guardedResult(
  ctx: ToolContext,
  text: string,
  structured?: Record<string, unknown>,
): Promise<ToolResult> {
  const g = await guardOutput(ctx, text)
  const block = { type: 'text' as const, text: g.text }
  return {
    content: g.blocks ?? (g.ref ? [block, refBlock(g.ref)] : [block]),
    ...withTruncation(structured, g),
  }
}

export type CommandGuardOptions = CaptureScope & {
  successfulCommand?: string
  stderr?: string
  fields?: Record<string, string | number | boolean | null>
  structured?: Record<string, unknown>
  captureOpen?: boolean
  captureTailComplete?: boolean
  captureLimitBytes?: number
}

/** Command-only opt-in; file reads and search results remain literal. */
// Trim only the first observation, before it enters history. Never rewrite a prefix
// or replace an incomplete capture or a declared evidence field with an excerpt.
async function successPreview(
  ctx: ToolContext,
  text: string,
  opts: CommandGuardOptions,
): Promise<GuardedOutput | undefined> {
  if (
    !opts.successfulCommand ||
    !deliveryMode(ctx) ||
    opts.fields?.exitCode !== 0 ||
    opts.fields.signal ||
    opts.fields.timedOut ||
    opts.stderr ||
    opts.captureOpen ||
    opts.captureLimitBytes !== undefined ||
    ctx.outputMaxBytes < 8192 ||
    /(?:^|[\s;|&/])(?:diff|diffstat|cmp|patch|wdiff|git\s+show)\b/.test(opts.successfulCommand) ||
    /^(?:diff --|@@ |--- |Index: )/m.test(text) ||
    toolReach(ctx, 'read') !== 'callable'
  )
    return
  const bytes = byteLength(text)
  const guard = typedGuard(ctx)
  if (bytes < 8192 || bytes > ARTIFACT_MAX || guard?.evidenceFields?.length) return
  let ref: ArtifactRef
  try {
    ref = await storeText(ctx, text, 'text/plain')
  } catch {
    return
  }
  const uri = spillLocator(ref)
  const preview =
    cutHead(text, 1280) +
    '\n[Success preview. Read full output via ' +
    uri +
    ']\n' +
    cutTail(text, bytes - 1792)
  const blocks: ToolResult['content'] = [{ type: 'text', text: preview }, refBlock(ref)]
  const shown = guard
    ? (await guard(blocks, false, { original: [{ type: 'text', text }, refBlock(ref)] })).content
    : blocks
  return {
    text: preview,
    blocks: shown,
    ref,
    truncated: true,
    page: { total_bytes: bytes, offset: 0, length: 0, next_cursor: 0, artifact_uri: uri },
  }
}

export async function guardedCommandResult(
  ctx: ToolContext,
  text: string,
  stderrOrOpts?: string | CommandGuardOptions,
  fieldsArg?: Record<string, string | number | boolean | null>,
): Promise<ToolResult> {
  const opts: CommandGuardOptions =
    typeof stderrOrOpts === 'string' || stderrOrOpts === undefined
      ? { ...(stderrOrOpts ? { stderr: stderrOrOpts } : {}), ...(fieldsArg ? { fields: fieldsArg } : {}) }
      : stderrOrOpts
  const g =
    (await successPreview(ctx, text, opts)) ??
    (await guardOutput(ctx, text, {
      collapse: true,
      ...(opts.stderr ? { stderr: opts.stderr } : {}),
      capture: opts.capture,
      cursorSlice: opts.cursorSlice,
      ...(opts.captureOpen ? { captureOpen: true } : {}),
      captureTailComplete: opts.captureTailComplete === true,
      ...(opts.captureLimitBytes === undefined ? {} : { captureLimitBytes: opts.captureLimitBytes }),
    }))
  const block = { type: 'text' as const, text: g.text }
  const merged = {
    ...g.page,
    ...opts.structured,
    ...opts.fields,
    ...(g.truncation ? { truncation: g.truncation } : {}),
  }
  const hasStructured = Object.keys(merged).length > 0
  return {
    content: g.blocks ?? (g.ref ? [block, refBlock(g.ref)] : [block]),
    ...(opts.fields?.providerExecuted === true
      ? {
          providerExecuted: true as const,
          exitCode: typeof opts.fields.exitCode === 'number' ? opts.fields.exitCode : null,
          signal: typeof opts.fields.signal === 'string' ? opts.fields.signal : null,
          timedOut: opts.fields.timedOut === true,
        }
      : {}),
    ...(opts.fields ? { details: merged, structured: merged } : hasStructured ? { structured: merged } : {}),
  }
}
