import type { PluginContextFacets, ToolContext, ToolDef, ToolResult } from '@agnes/extension-api'
import { type KbHit, KnowledgeError, type NewClaim, type ReadQuery } from '@agnes/knowledge-store'
import { expiryTime } from '@agnes/protocol'
import { registerContext } from './index-note.js'
import { renderRead, renderSearch } from './render.js'
import { createKnowledgeRuntime, type KnowledgeRuntime } from './runtime.js'
import {
  claimParameters,
  ingestParameters,
  readMeta,
  readParameters,
  searchParameters,
  writeMeta,
} from './schema.js'
import { assertNoSecret, fileChange, importSource, type SourcePorts, type ToolIngestArgs } from './sources.js'

const done = (text: string, structured: object): ToolResult => ({
  content: [{ type: 'text', text }],
  structured,
})

/** Knowledge base refusals carry their `KB_*` code; read and fetch failures keep the original code. */
function failed(error: unknown, ctx: ToolContext): ToolResult {
  if (ctx.signal.aborted) throw error
  const message = error instanceof Error ? error.message : String(error)
  const code =
    error instanceof KnowledgeError
      ? error.code
      : error instanceof Error && 'code' in error && typeof error.code === 'string'
        ? error.code
        : undefined
  return {
    isError: true,
    content: [{ type: 'text', text: code ? `${code}: ${message}` : message }],
    ...(code ? { structured: { code } } : {}),
  }
}

function ports(ctx: ToolContext): SourcePorts {
  return {
    fs: ctx.fs,
    net: ctx.net,
    workspaceRoot: ctx.session.workspaceRoot,
    platform: ctx.platform?.fs.pathSep === '\\' ? 'win32' : 'posix',
  }
}

function ingestTool(runtime: KnowledgeRuntime): ToolDef {
  return {
    name: 'knowledge_ingest',
    description:
      'Store a source in the knowledge base as a new version. Give exactly one of: text or turns (with uri), path (a file; trusted), url (a public web page; untrusted) or deleted: true (with uri). Importing the same content again writes nothing; changed content writes the next version.',
    parameters: ingestParameters as ToolDef['parameters'],
    meta: {
      ...writeMeta(
        'Import into knowledge base',
        'Store text, a conversation, a file or a web page as a versioned source.',
      ),
      // The Host checks a given path against the workspace file boundary before the call.
      paths: [{ arg: 'path', access: 'read' }],
    },
    async execute(args, ctx) {
      try {
        const writer = runtime.writer(ctx.session)
        const input = args as ToolIngestArgs
        const result = await importSource(runtime.store(ctx.session), writer, input, ports(ctx))
        const text = input.deleted
          ? `Recorded ${result.uri} as deleted (version ${result.seq}).`
          : result.created
            ? `Stored ${result.uri} as version ${result.seq} (${result.passages} passages, ${result.trust}).`
            : `${result.uri} is unchanged; version ${result.seq} stays current.`
        return done(text, result)
      } catch (error) {
        return failed(error, ctx)
      }
    },
  }
}

type ClaimArgs = {
  op: 'add' | 'correct' | 'retract'
  id?: number
  subject?: string
  text?: string
  origin?: NewClaim['origin']
  evidence?: { cite: string; quote: string }
  reason?: string
}

function newClaim(args: ClaimArgs): NewClaim {
  const { subject, text, origin, evidence } = args
  if (subject === undefined || text === undefined || origin === undefined || evidence === undefined)
    throw new TypeError(`knowledge_claim ${args.op} needs subject, text, origin and evidence.`)
  return { subject, text, origin, cite: evidence.cite, quote: evidence.quote }
}

function target(args: ClaimArgs): { id: number; reason: string } {
  if (args.id === undefined || args.reason === undefined)
    throw new TypeError(`knowledge_claim ${args.op} needs id and reason.`)
  return { id: args.id, reason: args.reason }
}

function claimTool(runtime: KnowledgeRuntime): ToolDef {
  return {
    name: 'knowledge_claim',
    description:
      'Add, correct or retract a claim backed by a quoted passage of a current source version. add: subject, text, origin, evidence. correct: id, reason and the replacement subject, text, origin, evidence. retract: id, reason.',
    parameters: claimParameters as ToolDef['parameters'],
    meta: writeMeta(
      'Record knowledge base claim',
      'Add, correct or retract a claim anchored on a quoted passage.',
    ),
    async execute(raw, ctx) {
      try {
        const args = raw as ClaimArgs
        const writer = runtime.writer(ctx.session)
        assertNoSecret(args.subject, args.text, args.evidence?.quote, args.reason)
        const store = runtime.store(ctx.session)
        if (args.op === 'retract') {
          const { id, reason } = target(args)
          store.retract({ id, reason }, writer)
          return done(`Retracted claim #${id}.`, { id, status: 'retracted' })
        }
        if (args.op === 'correct') {
          const { id, reason } = target(args)
          const replacement = store.correct({ id, reason, replacement: newClaim(args) }, writer)
          return done(`Corrected claim #${id}; the replacement is claim #${replacement.id}.`, {
            id: replacement.id,
            status: 'current',
          })
        }
        const added = store.addClaim(newClaim(args), writer)
        return done(`Added claim #${added.id}.`, { id: added.id, status: 'current' })
      } catch (error) {
        return failed(error, ctx)
      }
    },
  }
}

/**
 * Re-reads the files behind current `path` versions in `hits`, at most `limit` files, after the read
 * transaction has ended. Unreadable files get no mark.
 */
async function markFiles(hits: KbHit[], limit: number, ports: SourcePorts): Promise<void> {
  const files = new Map<string, KbHit[]>()
  for (const hit of hits) {
    if (hit.kind === 'deleted' || hit.origin.kind !== 'file' || !hit.origin.ref || hit.validTo) continue
    const key = `${hit.origin.ref}\0${hit.contentHash}`
    if (!files.has(key) && files.size >= limit) continue
    files.set(key, [...(files.get(key) ?? []), hit])
  }
  await Promise.all(
    [...files.values()].map(async (group) => {
      const first = group[0] as KbHit
      const change = await fileChange(first.origin.ref as string, first.contentHash, ports)
      if (change) for (const hit of group) hit.fileChange = change
    }),
  )
}

type SearchArgs = { query: string; limit?: number; asOf?: string; uri?: string }

function searchTool(runtime: KnowledgeRuntime): ToolDef {
  return {
    name: 'knowledge_search',
    description:
      'Search the knowledge base. Returns short passages oldest first, each with a [kb:...] marker, its date, who said it and where it came from; the latest source is marked newest. asOf searches the sources as they were at that time; uri searches one source, for example what a listed source said at that time.',
    parameters: searchParameters as ToolDef['parameters'],
    meta: readMeta('Search knowledge base', 'Find passages and claims in the knowledge base.'),
    async execute(raw, ctx) {
      try {
        const { query, limit = 10, asOf, uri } = raw as SearchArgs
        const at = asOf === undefined ? undefined : expiryTime(asOf)
        const result = runtime.store(ctx.session).search({
          query,
          limit,
          ...(at === undefined ? {} : { asOf: at }),
          ...(uri === undefined ? {} : { uri }),
          ...runtime.reader(ctx.session),
        })
        if (at === undefined) await markFiles(result.hits, limit, ports(ctx))
        return done(renderSearch(query, result, at === undefined ? {} : { asOf: at }), result.hits)
      } catch (error) {
        return failed(error, ctx)
      }
    },
  }
}

type ReadArgs = {
  cite?: string
  uri?: string
  version?: number
  lineStart?: number
  lineEnd?: number
  quote?: string
}

function readQuery(args: ReadArgs): ReadQuery {
  const { cite, uri, version, lineStart, lineEnd, quote } = args
  const located = version !== undefined || lineStart !== undefined || lineEnd !== undefined
  if ((cite === undefined) === (uri === undefined) || (cite !== undefined && located))
    throw new TypeError(
      'knowledge_read takes either cite, or uri with optional version, lineStart and lineEnd.',
    )
  const q = quote === undefined ? {} : { quote }
  if (cite !== undefined) return { cite, principal: '', ...q }
  return {
    uri: uri as string,
    ...(version === undefined ? {} : { seq: version }),
    ...(lineStart === undefined ? {} : { lineStart }),
    ...(lineEnd === undefined ? {} : { lineEnd }),
    principal: '',
    ...q,
  }
}

function readTool(runtime: KnowledgeRuntime): ToolDef {
  return {
    name: 'knowledge_read',
    description:
      'Read lines of one source version by its [kb:...] marker, or by uri with an optional version and line range (the current version by default). Shows the status of that version now and its claims; with quote, says whether the quoted text is there, and without a line range starts just before it.',
    parameters: readParameters as ToolDef['parameters'],
    meta: readMeta('Read knowledge base', 'Read lines of a knowledge base source version.'),
    async execute(raw, ctx) {
      try {
        const read = runtime
          .store(ctx.session)
          .read({ ...readQuery(raw as ReadArgs), ...runtime.reader(ctx.session) })
        if (
          read.origin.kind === 'file' &&
          read.origin.ref &&
          read.sourceStatus === 'current' &&
          !read.validTo
        ) {
          const change = await fileChange(read.origin.ref, read.contentHash, ports(ctx))
          if (change) read.fileChange = change
        }
        return done(renderRead(read), read)
      } catch (error) {
        return failed(error, ctx)
      }
    },
  }
}

/** Optional bundled knowledge base plugin. Tools and context sections are registered by `apply`. */
export const knowledgePlugin = {
  inject: ['tools', 'hooks', 'self'] as const,
  apply(plugin: PluginContextFacets) {
    const runtime = createKnowledgeRuntime(plugin.self)
    const disposers = [
      plugin.tools.register(ingestTool(runtime)),
      plugin.tools.register(claimTool(runtime)),
      plugin.tools.register(searchTool(runtime)),
      plugin.tools.register(readTool(runtime)),
      registerContext(plugin, runtime),
    ]
    return () => {
      for (const dispose of disposers) dispose()
      runtime.dispose()
    }
  },
}
