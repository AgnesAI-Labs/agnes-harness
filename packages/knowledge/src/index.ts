import type { PluginContextFacets, ToolContext, ToolDef, ToolMeta, ToolResult } from '@agnes/extension-api'
import { KnowledgeError, type NewClaim } from '@agnes/knowledge-store'
import { createKnowledgeRuntime, type KnowledgeRuntime } from './runtime.js'
import { assertNoSecret, importSource, type SourcePorts, type ToolIngestArgs } from './sources.js'

type Schema = Record<string, unknown>
const KIND = Symbol.for('TypeBox.Kind')
/** A JSON schema the tool registry validates: every node carries the TypeBox kind its keywords describe. */
function tagged(value: Schema): Schema {
  const kind =
    'const' in value
      ? 'Literal'
      : Array.isArray(value.anyOf)
        ? 'Union'
        : typeof value.type === 'string'
          ? value.type.charAt(0).toUpperCase() + value.type.slice(1)
          : 'Unknown'
  const out: Record<string | symbol, unknown> = { ...value, [KIND]: kind }
  if (Array.isArray(value.anyOf)) out.anyOf = (value.anyOf as Schema[]).map(tagged)
  if (value.properties)
    out.properties = Object.fromEntries(
      Object.entries(value.properties as Record<string, Schema>).map(([key, child]) => [key, tagged(child)]),
    )
  if (value.items) out.items = tagged(value.items as Schema)
  return out as Schema
}
const object = (properties: Record<string, Schema>, required: string[] = []): Schema => ({
  type: 'object',
  additionalProperties: false,
  properties,
  required,
})
const string = (description: string): Schema => ({ type: 'string', description })
const oneOf = (values: string[], description: string): Schema => ({
  anyOf: values.map((value) => ({ const: value, type: 'string' })),
  description,
})

const ingestParameters = tagged(
  object({
    text: string('Document text to store as a source.'),
    turns: {
      type: 'array',
      description: 'A conversation to store as a source, one item per turn.',
      items: object({ role: oneOf(['user', 'assistant'], 'Who said it.'), text: { type: 'string' } }, [
        'role',
        'text',
      ]),
    },
    path: string('A file to import; the uri and title come from the file.'),
    url: string('A public web page to import; the uri is the final URL without its #fragment.'),
    deleted: { const: true, type: 'boolean', description: 'Record that the source uri was deleted.' },
    uri: string('Source id for text, turns or deleted; not accepted with path or url.'),
    title: string('Title for text, turns or url; defaults to the uri. Not accepted with path.'),
    effectiveAt: string(
      'When this version took effect (ISO 8601; a date alone is UTC midnight). Defaults to now.',
    ),
  }),
)
const claimParameters = tagged(
  object(
    {
      op: oneOf(['add', 'correct', 'retract'], 'Add a claim, correct a current claim, or retract one.'),
      id: { type: 'integer', minimum: 1, description: 'The claim to correct or retract.' },
      subject: string('What the claim is about; claims on one subject are compared for conflicts.'),
      text: string('The claim, in one sentence.'),
      origin: oneOf(['source', 'user', 'inferred'], 'Stated by the source, said by the user, or inferred.'),
      evidence: object(
        {
          cite: string('A [kb:...] marker from knowledge_search or knowledge_read, on a current version.'),
          quote: string('Text that appears exactly once in the cited lines.'),
        },
        ['cite', 'quote'],
      ),
      reason: string('Why the claim is corrected or retracted.'),
    },
    ['op'],
  ),
)

const writeMeta = (title: string, description: string): ToolMeta => ({
  isReadOnly: false,
  isDestructive: false,
  isConcurrencySafe: false,
  isOpenWorld: false,
  replay: 'never',
  costHint: {},
  deferLoading: 'auto',
  requiresApproval: 'never',
  presentation: { title, description },
})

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
    meta: writeMeta(
      'Import into knowledge base',
      'Store text, a conversation, a file or a web page as a versioned source.',
    ),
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

/** Optional bundled knowledge base plugin. Tools and context sections are registered by `apply`. */
export const knowledgePlugin = {
  inject: ['tools', 'hooks', 'self'] as const,
  apply(plugin: PluginContextFacets) {
    const runtime = createKnowledgeRuntime(plugin.self)
    const disposers = [plugin.tools.register(ingestTool(runtime)), plugin.tools.register(claimTool(runtime))]
    return () => {
      for (const dispose of disposers) dispose()
      runtime.dispose()
    }
  },
}
