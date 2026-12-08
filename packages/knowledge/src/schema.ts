import type { ToolMeta } from '@agnes/extension-api'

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
const integer = (description: string, maximum?: number): Schema => ({
  type: 'integer',
  minimum: 1,
  ...(maximum === undefined ? {} : { maximum }),
  description,
})
const oneOf = (values: string[], description: string): Schema => ({
  anyOf: values.map((value) => ({ const: value, type: 'string' })),
  description,
})

export const ingestParameters = tagged(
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

export const claimParameters = tagged(
  object(
    {
      op: oneOf(['add', 'correct', 'retract'], 'Add a claim, correct a current claim, or retract one.'),
      id: integer('The claim to correct or retract.'),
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

export const searchParameters = tagged(
  object(
    {
      query: { type: 'string', minLength: 1, maxLength: 256, description: 'Words to search for.' },
      limit: integer('Most results to return (default 10); without uri, at most 3 per source.', 30),
      asOf: string('Search the sources as they were at this time (ISO 8601; a date alone is UTC midnight).'),
      uri: string('Search only this source; with asOf, says when it had no version yet at that time.'),
    },
    ['query'],
  ),
)

export const readParameters = tagged(
  object({
    cite: string('A [kb:...] marker to read. Give either cite or uri.'),
    uri: string('The source to read; without version, its current version.'),
    version: integer('The version of uri to read.'),
    lineStart: integer('First line of uri to read.'),
    lineEnd: integer('Last line of uri to read.'),
    quote: string(
      'Text to look for; the result says whether it is there. Without a line range, the read starts just before it.',
    ),
  }),
)

/** Writes, like the schedule tools: not destructive, no approval of their own, never replayed. */
export const writeMeta = (title: string, description: string): ToolMeta => ({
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

/** Results are delivered as untrusted data (`isOpenWorld`), like memory and session recall. */
export const readMeta = (title: string, description: string): ToolMeta => ({
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: true,
  replay: 'safe',
  costHint: {},
  deferLoading: 'auto',
  requiresApproval: 'never',
  presentation: { title, description },
})
