import type { ToolContext, ToolResult } from '@agnes/extension-api'
import { defineTool } from '@agnes/plugin-runtime'
import { failureCode, fsFailure, toolFailure } from '../guards/feedback.js'
import { missingPathFailure } from '../guards/missing-path.js'
import { observe, UNKNOWN_VERSION, versionOf } from '../guards/observed.js'
import { byteLength, describeFailure, parseSpillLocator, splitByBytes } from '../guards/output.js'
import { declaredReference, normalizeWorkspacePath } from '../paths.js'
import { artifactCursorPage } from '../tools/artifact-cursor-page.js'
import { utf8Boundary } from '../tools/artifact-utf8.js'
import { convertibleImage } from '../tools/image-convert.js'
import { localImageMime, readLocalImage } from '../tools/local-image.js'
import { type PageEvidence, pageRows, sourcePageEvidence } from '../tools/read-page-evidence.js'
import { saveAttachment } from '../tools/save-attachment.js'
import { readDirectory } from './read-directory.js'
import { ReadModelParams, ReadParams } from './schemas.js'

// Ceiling on how much of a file is pulled into memory for one call. Without it a single read of a
// large file would both hold the whole file in the process and push the whole file into the
// artifact store, since the output guard stores what it truncates.
export const MAX_READ_BYTES = 4 * 1024 * 1024

// Only the first 8 KB are scanned for a NUL. That is enough to recognise the usual binary formats,
// whose headers are at the front, and it keeps the check independent of file size. A NUL further in
// is not detected; that is a fixed, known cost rather than a bound that grows with the file.
export const BINARY_SCAN_BYTES = 8192

// The most an artifact may weigh for this tool to ask the store for it. The store returns an
// artifact whole, with no way to ask for a range, so the size from the locator is judged before the
// call rather than after the bytes are already in memory.
export const MAX_ARTIFACT_READ_BYTES = 32 * 1024 * 1024

// Longer lines are shown as several. A JSON result or a minified page is tens of KB on a handful of
// lines, and paging by line alone would show the start of each and leave the rest out of reach.
const WRAP_BYTES = 2048

// Room kept in a page for the continuation hint, so adding the hint cannot push a page over the
// output limit.
const HINT_RESERVE = 120

// A page holds this many lines unless the call asks for another number; the output limit in bytes
// ends it earlier.
const DEFAULT_LINE_LIMIT = 2000

// How many closing lines an offset past the end is answered with.
const TAIL_LINES = 100

const dec = new TextDecoder('utf-8', { fatal: false })

const MAGIC: readonly [string, string][] = [
  ['%PDF-', 'PDF document'],
  ['PK\x03\x04', 'ZIP archive or Office document'],
  ['\x1f\x8b', 'gzip archive'],
  ['\x7fELF', 'ELF executable'],
  ['GIF8', 'GIF image'],
  ['BM', 'BMP image'],
  ['RIFF', 'RIFF container'],
  ['SQLite format 3', 'SQLite database'],
  ['\xcf\xfa\xed\xfe', 'Mach-O executable'],
  ['\xca\xfe\xba\xbe', 'Mach-O or Java class file'],
]

function binaryKind(bytes: Uint8Array): string {
  const head = String.fromCharCode(...bytes.subarray(0, 16))
  return MAGIC.find(([magic]) => head.startsWith(magic))?.[1] ?? 'unrecognized format'
}

// An image that reaches here is one read could not show (a BMP layout it does not decode, say).
// It is one shell command away from a PNG, and saying so saves a round of file and xxd.
function binaryAdvice(kind: string): string {
  return kind.endsWith(' image')
    ? 'read could not show this one; convert a copy to PNG in the shell, then read that.'
    : 'read shows text only. Inspect it in the shell with file or xxd.'
}

// Shared with every other tool that decodes a file, so they all draw the line in the same place. A
// tool that decoded bytes this says are binary would hand the model replacement characters and, if
// it wrote them back, would corrupt the file.
export function isBinary(bytes: Uint8Array): boolean {
  return bytes.subarray(0, BINARY_SCAN_BYTES).includes(0)
}

// Drop a final terminator without losing genuinely blank lines.
function toLines(text: string): string[] {
  const lines = text.split('\n')
  if (lines.length > 1 && lines.at(-1) === '') lines.pop()
  return lines
}

/** Uploaded files can be mostly newlines. Keep only one line in memory while paging them. */
function* attachmentLines(text: string, render: (line: string, start: number) => string): Generator<string> {
  let start = 0
  for (;;) {
    const end = text.indexOf('\n', start)
    const line = text.slice(start, end < 0 ? text.length : end)
    let cursor = start
    for (const row of line.length * 3 <= WRAP_BYTES ? [line] : splitByBytes(line, WRAP_BYTES)) {
      yield render(row, cursor)
      cursor += row.length
    }
    if (end < 0 || end === text.length - 1) return
    start = end + 1
  }
}

function clipLine(line: string, render: (part: string) => string): string {
  if (line.length * 3 <= WRAP_BYTES) return render(line)
  const bytes = byteLength(line)
  if (bytes <= WRAP_BYTES) return render(line)
  return `${render(splitByBytes(line, WRAP_BYTES)[0]!)} [line cut at ${WRAP_BYTES} of ${bytes} bytes]`
}

// `lines` are the rows read pages through. `logical` are the text's own lines, and `starts[i]` is the
// index in `lines` of the row where logical line i begins, so a search can run over whole lines and
// still report the row to read from.
export type SpilledLines =
  | { ok: true; lines: string[]; logical: string[]; starts: number[]; notes: string }
  | { ok: false; message: string }

/**
 * The text an output-guard locator names, as the lines `read` pages through. The locator comes from
 * the note the guard wrote: one that is not exactly that is never sent to the store, and content
 * that is not text is never shown as text.
 */
export async function loadSpilledLines(
  ctx: ToolContext,
  path: string,
  offset = 1,
  evidence?: PageEvidence,
): Promise<SpilledLines> {
  const ref = parseSpillLocator(path)
  if (ref === undefined && /^artifact:\/\/[0-9a-f]{64}$/.test(path))
    // The resource link next to the note names the digest alone, so a bare digest is the likeliest
    // slip, and the fix is a short step the model can take at once.
    return {
      ok: false,
      message: 'artifact locator is missing its ?size=<bytes>; use the whole path from the truncation note',
    }
  if (ref === undefined)
    return {
      ok: false,
      message:
        'malformed artifact locator; use it exactly as the truncation note wrote it: artifact://<sha256>?size=<bytes>',
    }
  if (ref.size > MAX_ARTIFACT_READ_BYTES)
    return {
      ok: false,
      message: `artifact is ${ref.size} bytes, too large to read (limit ${MAX_ARTIFACT_READ_BYTES}); rerun the producer with narrower output`,
    }
  let bytes: Uint8Array
  try {
    bytes = await ctx.artifacts.get(ref)
  } catch (error) {
    const detail = describeFailure(error)
    const cause = detail.startsWith('artifact size mismatch:')
      ? 'artifact size mismatch'
      : detail.startsWith('artifact not found:')
        ? 'artifact not found'
        : 'artifact unavailable'
    return {
      ok: false,
      message: `${cause}; use the complete locator from this session or rerun the producer with narrower output`,
    }
  }
  if (isBinary(bytes))
    return {
      ok: false,
      message: `binary content (${bytes.byteLength} bytes); use a format-aware tool or ask for a text export`,
    }
  let notes = ''
  if (bytes.byteLength > MAX_READ_BYTES) {
    bytes = bytes.subarray(0, MAX_READ_BYTES)
    notes = `[showing only the first ${MAX_READ_BYTES} bytes of this output; the rest cannot be read here]\n`
  }
  let text = dec.decode(bytes)
  // The same reasoning as the file path: a cut at the ceiling lands mid-line, and a fragment shown
  // as a whole line is a line the text does not contain.
  if (notes !== '') text = text.slice(0, Math.max(text.lastIndexOf('\n') + 1, 0)) || text
  // A line that cannot be longer than the wrap width in bytes is left alone without encoding it.
  const logical = toLines(text)
  const lines: string[] = []
  const starts: number[] = []
  const index = pageRows(text, offset, evidence)
  if (!index.ok) return index
  const { render } = index
  let cursor = 0
  for (let i = 0; i < logical.length; i++) {
    const line = logical[i]!
    starts.push(lines.length)
    const fragments = line.length * 3 <= WRAP_BYTES ? [line] : splitByBytes(line, WRAP_BYTES)
    const safe = fragments.map((row) => {
      const rendered = render(row, cursor)
      cursor += row.length
      return rendered
    })
    lines.push(...safe)
    if (offset > 1) logical[i] = safe.join('')
    cursor++
  }
  return { ok: true, lines, logical, starts, notes }
}

// One page of numbered lines under a header that names the source and the range. The page starts at
// `offset` (a negative one counts from the end), holds at most `limit` lines and no more than fit the
// output limit. Whatever ends it early, the last line says where to continue, so a result is never cut
// into a head and a tail. An offset past the end is answered with the closing lines and the total.
function pageOfLines(
  maxBytes: number,
  spilled: { lines: Iterable<string>; notes: string },
  label: string,
  offset: number,
  limit: number | undefined,
  what: 'file' | 'artifact',
  evidence: PageEvidence,
  observed?: { complete: boolean },
): ToolResult {
  const { notes } = spilled
  // Counting from the end needs the total first; every other page is taken in one pass.
  const lines = offset < 0 ? [...spilled.lines] : spilled.lines
  const start = offset < 0 ? Math.max(0, (lines as string[]).length + offset) : Math.max(0, offset - 1)
  const max = limit ?? DEFAULT_LINE_LIMIT
  const budget = maxBytes - HINT_RESERVE - byteLength(notes) - byteLength(label)
  let rows: string[] = []
  const tail: string[] = []
  let used = 0
  let first = start
  let at = start
  let total = 0
  let clipped = false
  for (const line of lines) {
    const index = total++
    tail.push(line)
    if (tail.length > TAIL_LINES) tail.shift()
    if (index < start || index >= start + max || clipped) continue
    const row = `${index + 1}\t${line}`
    const cost = byteLength(row) + 1
    // A page always holds at least one line. A line cannot outgrow the budget: it is at most the
    // wrap width, far under it.
    if (rows.length > 0 && used + cost > budget) {
      clipped = true
      continue
    }
    rows.push(row)
    used += cost
    at = index + 1
  }
  let pastEnd = ''
  if (start >= total) {
    rows = tail.map((line, i) => `${total - tail.length + i + 1}\t${line}`)
    for (used = byteLength(rows.join('\n')); rows.length > 1 && used > budget; )
      used -= byteLength(rows.shift()!) + 1
    first = total - rows.length
    at = total
    pastEnd = `[offset ${offset} is past the end; the ${what} has ${total} lines, shown from line ${first + 1}]\n`
  }
  if (observed) observed.complete = first === 0 && at === total
  const hint = at < total ? `\n[${total - at} more lines; continue with offset=${at + 1}]` : ''
  const header = `${label}, lines ${first + 1}-${at} of ${total}\n`
  const pageEvidence = sourcePageEvidence(evidence, first + 1, at)
  return {
    content: [{ type: 'text', text: header + pastEnd + notes + rows.join('\n') + hint }],
    ...(pageEvidence.length ? { details: { pageEvidence } } : {}),
  }
}

const integer = (value: number | string | undefined) => (value === undefined ? undefined : Number(value))

const READ_SCHEMES = ['artifact', 'session-file', 'session-image'] as const

export const readTool = defineTool({
  name: 'read',
  description:
    'Read a file or list a directory. File output is paged; each line starts with its line number and a tab, which are not part of the file. Use offset and limit to page, and prefer one larger read to several small ones. A directory returns its entries one per line, with a trailing / on subdirectories. Image files are returned as images: PNG and JPEG as they are, GIF, WebP, TIFF, AVIF, BMP and PPM/PGM converted to PNG.',
  parameters: ReadParams,
  // The model is shown path, offset and limit. The wider execution schema also takes a number
  // written as a string, and the two fields session callers still pass for saved originals.
  modelParameters: ReadModelParams,
  meta: {
    // Volatile values need a fresh read. An explicit expiry would also invalidate the historical snapshot.
    resultPolicy: { volatility: 'volatile', rereadCost: 'cheap' },
    paths: [
      { arg: 'path', access: 'read', nonWorkspaceSchemes: READ_SCHEMES },
      { arg: 'save_to', access: 'write' },
    ],
    isReadOnly: true,
    isDestructive: false,
    isConcurrencySafe: true,
    isOpenWorld: false,
    replay: 'safe',
    costHint: {},
    deferLoading: false,
    requiresApproval: 'never',
  },
  policyVersion: 'read-original-copy-v1',
  classify(args) {
    return args.save_to === undefined
      ? {
          isReadOnly: true,
          isDestructive: false,
          replay: 'safe',
          requiresApproval: 'never',
          approvalScopes: [],
        }
      : {
          isReadOnly: false,
          isDestructive: true,
          replay: 'never',
          requiresApproval: 'destructive',
          approvalScopes: ['workspace-write'],
        }
  },
  async execute(args, ctx): Promise<ToolResult> {
    const reference = declaredReference(args.path, READ_SCHEMES)
    if (reference) args = { ...args, path: reference.uri }
    const offset = integer(args.offset)
    const limit = integer(args.limit)
    // A continuation page masks more than a first page does, so a page counted from the end is
    // treated as one.
    const pageOffset = offset !== undefined && offset < 0 ? 2 : offset
    const evidence: PageEvidence = new Map()
    if (args.save_to !== undefined) return saveAttachment(args.path, args.save_to, ctx)
    if (args.path.startsWith('session-file://')) {
      let failure =
        'original unavailable in this session; use session-file://list to select an available original'
      try {
        const file = await ctx.session.readAttachment?.({
          path: args.path,
          ...(offset === undefined || offset < 1 ? {} : { offset }),
          ...(limit === undefined ? {} : { limit }),
          maxBytes: 100 * 1024 * 1024,
        })
        if (!file) throw new Error('This attachment is unavailable in the current session.')
        // Historical images uploaded with a text-only model retain session-file references.
        // Reuse the bounded image decoder and the active model's image-input policy.
        if (localImageMime(file.bytes)) return readLocalImage(file.bytes, file.name, ctx, args.max_edge)
        const header = String.fromCharCode(...file.bytes.subarray(0, 16))
        if (
          /^(audio|video)\//iu.test(file.mimeType) ||
          /^application\/(pdf|zip|gzip|x-7z-compressed)/iu.test(file.mimeType) ||
          // Office MIME labels can also describe plain CSV/TSV. Inspect the bytes before decoding.
          // biome-ignore lint/suspicious/noControlCharactersInRegex: Match binary magic bytes, including mislabeled PDFs and archives.
          /^(%PDF-|PK\x03\x04|\x1f\x8b|\x89PNG|\xff\xd8|GIF8|RIFF|\xd0\xcf\x11\xe0)/u.test(header) ||
          header.slice(4, 8) === 'ftyp'
        ) {
          failure =
            'unsupported binary format; use an available document-reading tool for PDF, Word or ZIP, or ask for a text export'
          throw new Error(
            'The original was uploaded, but this plain-text read tool cannot parse this binary format. For PDF, Word or ZIP, try an available document-reading tool. Native pi-ai file/audio/video input is unavailable. If no suitable tool can read it, explain the limitation; do not claim to have read it.',
          )
        }
        const encoding =
          file.bytes[0] === 0xff && file.bytes[1] === 0xfe
            ? 'utf-16le'
            : file.bytes[0] === 0xfe && file.bytes[1] === 0xff
              ? 'utf-16be'
              : 'utf-8'
        failure = `invalid ${encoding} text; use a format-aware tool or request a text export`
        const text = new TextDecoder(encoding, { fatal: true }).decode(file.bytes)
        if (args.path === 'session-file://list') return { content: [{ type: 'text', text }] }
        // biome-ignore lint/suspicious/noControlCharactersInRegex: Binary detection must reject embedded control bytes.
        if (/[\u0000-\u0008\u000b\u000e-\u001f]/u.test(text)) {
          failure = 'binary content in decoded text; use a format-aware tool or request a text export'
          throw new Error('Binary content cannot be read as text.')
        }
        const index = pageRows(text, pageOffset, evidence)
        if (!index.ok) return toolFailure(ctx, 'FS_ATTACHMENT_READ', index.message)
        const lines = attachmentLines(text, index.render)
        return pageOfLines(
          ctx.outputMaxBytes,
          { lines, notes: '' },
          args.path,
          offset ?? 1,
          limit,
          'file',
          evidence,
        )
      } catch (error) {
        const code = failureCode(error, 'FS_ATTACHMENT_READ')
        const causes: Record<string, string> = {
          ATTACHMENT_TOO_LARGE:
            'original exceeds the attachment read byte limit (at most 100 MiB); download through bounded client windows',
          ATTACHMENT_HASH_MISMATCH: 'original failed integrity verification; ask the user to upload it again',
          ATTACHMENT_UNAVAILABLE:
            'original is unavailable; use session-file://list or ask the user to upload it again',
          ATTACHMENT_DATA: 'original data or encoding is invalid; ask the user for a valid text export',
        }
        return toolFailure(
          ctx,
          causes[code] ? code : 'FS_ATTACHMENT_READ',
          `Attachment read failed: ${causes[code] ?? failure}.`,
        )
      }
    }
    if (args.path.startsWith('session-image://')) {
      if (!ctx.session.readImages)
        return toolFailure(
          ctx,
          'FS_IMAGE_UNAVAILABLE',
          'Session image reloading is unavailable; ask for a supported image or use another available image tool.',
        )
      return ctx.session.readImages({
        path: args.path,
        ...(offset === undefined ? {} : { offset }),
        ...(limit === undefined ? {} : { limit }),
        ...(args.max_edge === undefined ? {} : { max_edge: args.max_edge }),
      })
    }
    if (args.path.startsWith('artifact://')) {
      const page = /^(artifact:\/\/[0-9a-f]{64}\?size=\d{1,16})&cursor=(\d{1,16})$/.exec(args.path)
      if (page) {
        const uri = page[1]!
        const ref = parseSpillLocator(uri)
        const cursor = Number(page[2])
        if (!ref || ref.size > MAX_ARTIFACT_READ_BYTES || !Number.isSafeInteger(cursor) || cursor > ref.size)
          return toolFailure(ctx, 'FS_ARTIFACT_READ', 'Invalid artifact cursor or size.')
        try {
          const bytes = await ctx.artifacts.get(ref)
          if (isBinary(bytes) || bytes.length !== ref.size || utf8Boundary(bytes, cursor) !== cursor)
            return toolFailure(ctx, 'FS_ARTIFACT_READ', 'Invalid text artifact or UTF-8 cursor.')
          const { text, end, pageEvidence } = artifactCursorPage(ref, bytes, cursor, ctx.outputMaxBytes)
          return {
            content: [{ type: 'text', text }],
            ...(pageEvidence.length ? { details: { pageEvidence } } : {}),
            structured: {
              pagedSource: true,
              total_bytes: ref.size,
              offset: cursor,
              length: end - cursor,
              next_cursor: end < bytes.length ? end : null,
              artifact_uri: uri,
            },
          }
        } catch (error) {
          return toolFailure(ctx, 'FS_ARTIFACT_READ', describeFailure(error))
        }
      }
      const spilled = await loadSpilledLines(ctx, args.path, pageOffset, evidence)
      if (!spilled.ok) return toolFailure(ctx, 'FS_ARTIFACT_READ', `read failed: ${spilled.message}`)
      // A page is already within the output limit, and it is not put back into the store: the text
      // it came from is what the model reads on from, by offset.
      return {
        ...pageOfLines(ctx.outputMaxBytes, spilled, args.path, offset ?? 1, limit, 'artifact', evidence),
        structured: { pagedSource: true },
      }
    }
    const resource = await ctx.fs.resolveResource?.(args.path)
    const abs = resource ?? normalizeWorkspacePath(args.path, ctx.cwd).abs
    const target = resource ?? args.path
    let bytes: Uint8Array
    let version: string | undefined
    try {
      // The path is passed on exactly as given: whatever enforces the workspace boundary must see
      // the same string that gets opened, or the check and the open are about different files.
      // One byte over the ceiling is requested so a file sitting exactly on it is not misreported
      // as truncated.
      const read = await ctx.fs.readVersioned?.(target, MAX_READ_BYTES + 1)
      version = read?.version
      bytes = read?.bytes ?? (await ctx.fs.read(target, { offset: 0, limit: MAX_READ_BYTES + 1 }))
    } catch (e) {
      const code = (e as { code?: string }).code
      if (code === 'ENOENT') {
        // Having been told the file is not there is what a session now knows of it. Keeping an older
        // version would leave a write that creates the file refused for a change the model has seen.
        observe(ctx.session.key, abs, undefined)
        return missingPathFailure(ctx, 'read', args.path)
      }
      // Backends disagree on the code for a directory opened as a file: EISDIR from a plain open,
      // ENOTDIR from the local no-follow open. So the path itself is asked what it is.
      if (
        (code === 'EISDIR' || code === 'ENOTDIR') &&
        (await ctx.fs.stat(target).then(
          (s) => s.kind === 'dir',
          () => false,
        ))
      )
        return readDirectory(ctx, args.path, target, abs, offset, limit)
      return fsFailure(ctx, 'read', args.path, e)
    }
    if (localImageMime(bytes) || convertibleImage(bytes)) {
      if (bytes.length > MAX_READ_BYTES) {
        try {
          bytes = await ctx.fs.read(target, { offset: 0, limit: 20 * 1024 * 1024 + 1 })
        } catch (error) {
          return fsFailure(ctx, 'read image', args.path, error)
        }
      }
      return readLocalImage(bytes, args.path, ctx, args.max_edge)
    }
    if (isBinary(bytes)) {
      const kind = binaryKind(bytes)
      return toolFailure(
        ctx,
        'FS_BINARY',
        `binary file (${bytes.byteLength} bytes, ${kind}); ${binaryAdvice(kind)}`,
      )
    }
    // What this session has now seen of the file, taken from the whole of what came back and before
    // the cut below, so that `write` can refuse to replace it once it has changed. A page of a file
    // counts as having read the file.
    const capturedVersion = await versionOf(ctx, target, bytes, MAX_READ_BYTES)
    observe(ctx.session.key, abs, capturedVersion ?? version ?? UNKNOWN_VERSION)
    const captureComplete = bytes.byteLength <= MAX_READ_BYTES
    let notes = ''
    if (bytes.byteLength > MAX_READ_BYTES) {
      bytes = bytes.subarray(0, MAX_READ_BYTES)
      notes = `[showing only the first ${MAX_READ_BYTES} bytes of this file; use a shell command to reach the rest]\n`
    }
    let text = dec.decode(bytes)
    // A cut at the byte ceiling almost certainly lands mid-line; showing that fragment as if it
    // were a whole line invites an edit against text that does not exist in the file.
    if (notes !== '') text = text.slice(0, Math.max(text.lastIndexOf('\n') + 1, 0)) || text
    // A file keeps its real line numbers, so a line too long for a page is cut and says so rather
    // than wrapped into extra numbers; a shell command reaches the rest of it.
    const revision = await ctx.fs.revision?.(target)
    if (revision) notes = `[Memory revision: ${revision}]\n${notes}`
    const index = pageRows(text, pageOffset, evidence)
    if (!index.ok) return toolFailure(ctx, 'FS_READ', index.message)
    const { render } = index
    let cursor = 0
    // A carriage return before the line feed is the file's line ending, not text to show or to copy
    // into an edit. `edit` puts it back when the file uses it.
    const logical = toLines(text)
    const shown = logical.map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
    const lines = shown.map((line, i) => {
      const safe = clipLine(line, (part) => render(part, cursor))
      cursor += logical[i]!.length + 1
      return safe
    })
    const observed = { complete: false }
    const page = pageOfLines(
      ctx.outputMaxBytes,
      { lines, notes },
      args.path,
      offset ?? 1,
      limit,
      'file',
      evidence,
      observed,
    )
    const viewComplete = captureComplete && observed.complete && lines.every((line, i) => line === shown[i])
    const sourceVersion = captureComplete ? capturedVersion : undefined
    return {
      structured: {
        sourceObservation: {
          captureComplete,
          viewComplete,
          ...(sourceVersion ? { version: sourceVersion } : {}),
        },
      },
      ...page,
    }
  },
})
