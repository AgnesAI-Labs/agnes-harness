import { Type } from '@sinclair/typebox'

// Parameter schemas for the core tools. They are the model-visible face of this package and are
// hashed into the prompt, so they must be byte-identical wherever agnes runs: no platform wording,
// no host-dependent defaults, and no properties beyond the ones listed.
const Path = Type.String({ minLength: 1, maxLength: 4096 })

const NumericText = (pattern: string) => Type.String({ pattern, maxLength: 16 })

// What `read` executes against. A number sent as a string is accepted here and converted by the tool,
// so the call is not refused for its spelling. `save_to` and `max_edge` are not shown to the model;
// they stay for the session callers that still pass them.
export const ReadParams = Type.Object(
  {
    path: Path,
    save_to: Type.Optional(Path),
    max_edge: Type.Optional(Type.Integer({ minimum: 8, maximum: 1456 })),
    offset: Type.Optional(Type.Union([Type.Integer(), NumericText('^-?[0-9]+$')])),
    limit: Type.Optional(Type.Union([Type.Integer({ minimum: 1 }), NumericText('^0*[1-9][0-9]*$')])),
  },
  { additionalProperties: false },
)

/** What the model is shown for `read`. */
export const ReadModelParams = Type.Object(
  {
    path: Type.String({
      minLength: 1,
      maxLength: 4096,
      description: 'File or directory. Relative paths resolve against the workspace.',
    }),
    offset: Type.Optional(
      Type.Integer({
        description: 'First line to return, counted from 1. A negative value counts from the end.',
      }),
    ),
    limit: Type.Optional(
      Type.Integer({ minimum: 1, description: 'Maximum number of lines or directory entries to return.' }),
    ),
  },
  { additionalProperties: false },
)

// What `shell` executes against: a number or a boolean sent as a string is accepted and converted.
export const ShellParams = Type.Object(
  {
    command: Type.String({ minLength: 1 }),
    timeout: Type.Optional(Type.Union([Type.Integer({ minimum: 1 }), NumericText('^0*[1-9][0-9]*$')])),
    background: Type.Optional(Type.Union([Type.Boolean(), Type.Literal('true'), Type.Literal('false')])),
  },
  { additionalProperties: false },
)

/** What the model is shown for `shell`. */
export const ShellModelParams = Type.Object(
  {
    command: Type.String({ minLength: 1, description: 'The command line to run.' }),
    timeout: Type.Optional(
      Type.Integer({
        minimum: 1,
        description: 'Seconds to wait before the command moves to the background. Default 120, maximum 3600.',
      }),
    ),
    background: Type.Optional(
      Type.Boolean({ description: 'Start in the background and return at once. For servers and watchers.' }),
    ),
  },
  { additionalProperties: false },
)

export const WriteParams = Type.Object(
  {
    path: Type.String({
      minLength: 1,
      maxLength: 4096,
      description: 'File to write. Missing parent directories are created.',
    }),
    content: Type.String({ description: 'The complete content of the file.' }),
  },
  { additionalProperties: false },
)

/** What the model is shown for `edit`. */
export const EditModelParams = Type.Object(
  {
    path: Type.String({ minLength: 1, maxLength: 4096, description: 'File to change.' }),
    edits: Type.Array(
      Type.Object(
        {
          old_text: Type.String({
            minLength: 1,
            description: 'Text to replace. Must match exactly one location.',
          }),
          new_text: Type.String({ description: 'Replacement text. An empty string deletes old_text.' }),
        },
        { additionalProperties: false },
      ),
      { minItems: 1, description: 'Replacements, applied in order. Each is { old_text, new_text }.' },
    ),
  },
  { additionalProperties: false },
)

// What `edit` executes against. Models trained on other harnesses send one replacement at the top
// level, or name the two texts differently; the call says what it means, so it is taken instead of
// being refused for its shape. `normalizeEdits` turns every accepted form into `edits`.
const OldText = Type.String({ minLength: 1 })
const NewText = Type.String()
const EDIT_SPELLINGS = {
  old_text: Type.Optional(OldText),
  new_text: Type.Optional(NewText),
  oldText: Type.Optional(OldText),
  newText: Type.Optional(NewText),
  old_string: Type.Optional(OldText),
  new_string: Type.Optional(NewText),
  oldString: Type.Optional(OldText),
  newString: Type.Optional(NewText),
}
export const EditParams = Type.Object(
  {
    // The path keeps its one name: the file policy reads the `path` argument.
    path: Type.String({ minLength: 1, maxLength: 4096 }),
    edits: Type.Optional(
      Type.Array(Type.Object(EDIT_SPELLINGS, { additionalProperties: false }), { minItems: 1 }),
    ),
    ...EDIT_SPELLINGS,
  },
  { additionalProperties: false },
)

type EditSpelling = { [K in keyof typeof EDIT_SPELLINGS]?: string }
const oldOf = (e: EditSpelling) => e.old_text ?? e.oldText ?? e.old_string ?? e.oldString
const newOf = (e: EditSpelling) => e.new_text ?? e.newText ?? e.new_string ?? e.newString

/** The path and the replacements of a call in any accepted form, or what is missing from it. */
export function normalizeEdits(
  args: EditSpelling & { path: string; edits?: EditSpelling[] },
): { path: string; edits: { old_text: string; new_text: string }[] } | { missing: string } {
  const { path } = args
  const given = args.edits ?? (oldOf(args) !== undefined || newOf(args) !== undefined ? [args] : [])
  if (!given.length) return { missing: 'edits' }
  const edits: { old_text: string; new_text: string }[] = []
  for (const [i, edit] of given.entries()) {
    const old_text = oldOf(edit)
    const new_text = newOf(edit)
    if (old_text === undefined) return { missing: `edits[${i}].old_text` }
    if (new_text === undefined) return { missing: `edits[${i}].new_text` }
    edits.push({ old_text, new_text })
  }
  return { path, edits }
}
