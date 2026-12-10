import { posix, win32 } from 'node:path'
import type { ToolContext } from '@agnes/extension-api'
import {
  type IngestInput,
  KnowledgeError,
  type KnowledgeStore,
  MAX_SOURCE_BYTES,
  normalizeText,
  sha256,
  type Turn,
  type Writer,
} from '@agnes/knowledge-store'
import { expiryTime, SECRET_LIKE_PATTERN } from '@agnes/protocol'
import { renderHtml } from './html/render.js'

/** What path and url imports need from the tool context; the eval tools pass fakes. */
export type SourcePorts = {
  fs: Pick<ToolContext['fs'], 'read'>
  net: Pick<ToolContext['net'], 'fetchPublic'>
  workspaceRoot: string
  platform: 'posix' | 'win32'
}
/** `knowledge_ingest` arguments: exactly one of text, turns, path, url or deleted. */
export type ToolIngestArgs = {
  text?: string
  turns?: Turn[]
  path?: string
  url?: string
  deleted?: true
  uri?: string
  title?: string
  /** ISO 8601; a date alone is UTC midnight. */
  effectiveAt?: string
}
type Source = { text: string; title: string; uri: string }

const MAX_URI = 512
/** One byte more than a source may hold, so an oversized file is seen as oversized. */
const READ_LIMIT = MAX_SOURCE_BYTES + 1
const ESCAPED = /[\s\p{Cc}%#[\]]/gu

const percent = (char: string) =>
  Array.from(
    new TextEncoder().encode(char),
    (byte) => `%${byte.toString(16).toUpperCase().padStart(2, '0')}`,
  ).join('')

/**
 * The uri of a file source, made from the requested path alone: relative to the workspace when the
 * path is inside it, else absolute; `/` separators, drive letters kept; whitespace, control
 * characters, `%`, `#`, `[` and `]` percent-encoded; no case folding and no realpath.
 */
export function fileUri(path: string, ports: Pick<SourcePorts, 'workspaceRoot' | 'platform'>): string {
  const p = ports.platform === 'win32' ? win32 : posix
  const full = p.resolve(ports.workspaceRoot, path)
  const relative = p.relative(ports.workspaceRoot, full)
  const inside = relative !== '..' && !relative.startsWith(`..${p.sep}`) && !p.isAbsolute(relative)
  const native = inside ? relative || '.' : full
  const spelled = ports.platform === 'win32' ? native.replaceAll('\\', '/') : native
  const uri = `file:${spelled.replace(ESCAPED, percent)}`
  if (uri.length > MAX_URI)
    throw new KnowledgeError(
      'KB_BAD_URI',
      `The uri made from this path is longer than ${MAX_URI} characters.`,
    )
  return uri
}

/** Refuses credential-shaped text before anything is written. */
export function assertNoSecret(...values: (string | undefined)[]): void {
  if (values.some((value) => value !== undefined && SECRET_LIKE_PATTERN.test(value)))
    throw new KnowledgeError(
      'KB_SECRET_LIKE',
      'The input looks like it contains a credential; the knowledge base does not store it.',
    )
}

function decode(bytes: Uint8Array): string | undefined {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return text.includes('\0') ? undefined : text
  } catch {
    return undefined
  }
}

async function readText(path: string, ports: SourcePorts): Promise<string> {
  const bytes = await ports.fs.read(path, { limit: READ_LIMIT })
  if (bytes.byteLength > MAX_SOURCE_BYTES)
    throw new KnowledgeError('KB_TOO_LARGE', 'The file is larger than 2 MiB.')
  const text = decode(bytes)
  if (text === undefined) throw new KnowledgeError('KB_NOT_TEXT', 'The file is not UTF-8 text.')
  return text
}

/** A workspace file through the Host's file policy; the title is its first `# ` heading or its name. */
export async function readFileSource(path: string, ports: SourcePorts): Promise<Source> {
  const uri = fileUri(path, ports)
  const text = await readText(path, ports)
  const p = ports.platform === 'win32' ? win32 : posix
  const heading = /^#[ \t]+(\S.*)$/m.exec(normalizeText(text))?.[1]?.trim()
  return { text, title: heading || p.basename(p.resolve(ports.workspaceRoot, path)), uri }
}

const codeOf = (error: unknown) =>
  error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined

/** A public web page through `fetchPublic`; HTML becomes Markdown. Errors map to `KB_*` codes. */
export async function readWebSource(url: string, ports: SourcePorts, title?: string): Promise<Source> {
  if (!ports.net.fetchPublic)
    throw new KnowledgeError(
      'KB_FETCH_FAILED',
      'WEB_FETCH_UNAVAILABLE: this host offers no public web reads.',
    )
  let response: Awaited<ReturnType<NonNullable<SourcePorts['net']['fetchPublic']>>>
  try {
    response = await ports.net.fetchPublic(url)
  } catch (error) {
    const code = codeOf(error)
    if (code === 'WEB_FETCH_TOO_LARGE')
      throw new KnowledgeError('KB_TOO_LARGE', 'The page is larger than 2 MiB.')
    if (!code?.startsWith('WEB_')) throw error
    throw new KnowledgeError('KB_FETCH_FAILED', `${code}: ${(error as Error).message.slice(0, 500)}`)
  }
  if (response.statusCode < 200 || response.statusCode >= 300)
    throw new KnowledgeError('KB_FETCH_FAILED', `HTTP ${response.statusCode} from ${response.url}.`)
  if (response.truncation.bytes || response.truncation.decoded)
    throw new KnowledgeError(
      'KB_SOURCE_TRUNCATED',
      'The page was cut short when fetched (over 2 MiB or 100,000 characters); nothing was stored.',
    )
  if (response.body.kind === 'zip') throw new KnowledgeError('KB_NOT_TEXT', 'The page is not text.')
  let text = response.body.content
  if (response.body.kind === 'html') {
    try {
      text = renderHtml(text, response.url)
    } catch {
      throw new KnowledgeError('KB_FETCH_FAILED', 'WEB_CONVERSION_FAILED: the page could not be converted.')
    }
  }
  const uri = response.url.replace(/#.*$/s, '')
  return { text, title: title ?? uri, uri }
}

function refuse(message: string): never {
  throw new TypeError(message)
}

/** The source text and identity of one call, read from the file or page when it names one. */
async function sourceOf(args: ToolIngestArgs, ports: SourcePorts): Promise<IngestInput> {
  const given = (['text', 'turns', 'path', 'url', 'deleted'] as const).filter(
    (key) => args[key] !== undefined,
  )
  if (given.length !== 1 || (args.deleted !== undefined && args.deleted !== true))
    refuse('knowledge_ingest takes exactly one of text, turns, path, url or deleted: true.')
  const { path, url, uri, title } = args
  if (path !== undefined || url !== undefined) {
    const kind = path !== undefined ? 'path' : 'url'
    if (uri !== undefined) refuse(`The uri of a ${kind} import is made from the ${kind}; do not pass uri.`)
    if (path !== undefined && title !== undefined)
      refuse('The title of a path import is the file heading or name; do not pass title.')
    const source =
      path !== undefined
        ? await readFileSource(path, ports)
        : await readWebSource(url as string, ports, title)
    assertNoSecret(source.text, source.title, source.uri)
    const origin =
      path !== undefined ? { kind: 'file' as const, ref: path } : { kind: 'web' as const, ref: source.uri }
    return { uri: source.uri, title: source.title, text: source.text, origin }
  }
  if (uri === undefined) refuse(`A ${given[0]} import needs a uri.`)
  const turns = args.turns ?? []
  assertNoSecret(uri, title, args.text, ...turns.map((turn) => turn.text))
  const origin = { kind: 'text' as const }
  if (args.deleted) return { uri, deleted: true, origin }
  return args.text !== undefined
    ? { uri, title: title ?? uri, text: args.text, origin }
    : { uri, title: title ?? uri, turns, origin }
}

/** Reads, checks and writes one `knowledge_ingest` call; nothing is written when any step fails. */
export async function importSource(
  store: KnowledgeStore,
  writer: Writer,
  args: ToolIngestArgs,
  ports: SourcePorts,
): Promise<ReturnType<KnowledgeStore['ingest']>> {
  const input = await sourceOf(args, ports)
  if (args.effectiveAt !== undefined) input.effectiveAt = expiryTime(args.effectiveAt)
  return store.ingest(input, writer)
}

/**
 * Whether the file behind a current `path` version changed since import: the same bounded read,
 * normalization and hash as ingest. Unreadable, denied, oversized or non-text files give no mark.
 */
export async function fileChange(
  origin: string,
  contentHash: string,
  ports: SourcePorts,
): Promise<'modified' | 'missing' | undefined> {
  let text: string
  try {
    text = await readText(origin, ports)
  } catch (error) {
    return codeOf(error) === 'ENOENT' ? 'missing' : undefined
  }
  return sha256(normalizeText(text)) === contentHash ? undefined : 'modified'
}
