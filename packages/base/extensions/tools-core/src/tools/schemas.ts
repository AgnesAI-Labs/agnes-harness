import { type Static, Type } from '@sinclair/typebox'

// Parameter schemas for the core tools. They are the model-visible face of this package and are
// hashed into the prompt, so they must be byte-identical wherever agnes runs: no platform wording,
// no host-dependent defaults, and no properties beyond the ones listed.
const Path = Type.String({ minLength: 1, maxLength: 4096 })

export const MemoryDeleteParams = Type.Object({ path: Path }, { additionalProperties: false })

export const MemoryRecallParams = Type.Object(
  {
    query: Type.String({ minLength: 1, maxLength: 4096 }),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 32 })),
    includeUser: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
)

export const ReadParams = Type.Object(
  {
    path: Path,
    save_to: Type.Optional(Path),
    max_edge: Type.Optional(Type.Integer({ minimum: 8, maximum: 1456 })),
    offset: Type.Optional(Type.Integer({ minimum: 1 })),
    limit: Type.Optional(Type.Integer({ minimum: 1 })),
  },
  { additionalProperties: false },
)

export const ShellParams = Type.Object(
  {
    command: Type.String({ minLength: 1 }),
    description: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 1024,
        description:
          'Brief human-readable action, affected files or scope, and purpose. Shown before approval; the command remains in technical details.',
      }),
    ),
    timeoutMs: Type.Optional(Type.Integer({ minimum: 1 })),
    cwd: Type.Optional(Path),
    background: Type.Optional(Type.Boolean()),
    timeoutToBackground: Type.Optional(Type.Boolean()),
    persistent: Type.Optional(Type.Boolean()),
    shell: Type.Optional(Type.Union([Type.Literal('bash'), Type.Literal('zsh'), Type.Literal('pwsh')])),
    sessionId: Type.Optional(Type.String({ minLength: 1 })),
  },
  { additionalProperties: false },
)

// `allowShrink` is the one way to confirm that an overwrite is meant to leave the file much
// smaller. It only reaches the size check: read-first and stale-read refusals come before it, so it
// can only apply to the version of the file the model actually read.
export const WriteParams = Type.Object(
  {
    path: Path,
    content: Type.String(),
    allowShrink: Type.Optional(
      Type.Boolean({
        description:
          'Set true only to confirm that content is intentionally much shorter than the existing file (for example, a section deleted or a merge conflict resolved), after a truncation guard refusal or when you know the file shrinks by more than half. Leave unset otherwise.',
      }),
    ),
  },
  { additionalProperties: false },
)

const OldText = Type.Optional(Type.String({ minLength: 1 }))
const NewText = Type.Optional(Type.String())
const EditNames = { oldText: OldText, newText: NewText, old_string: OldText, new_string: NewText }

/** What the model is shown for `edit`. */
export const EditModelParams = Type.Object(
  {
    path: Path,
    old_string: OldText,
    new_string: NewText,
    edits: Type.Optional(
      Type.Array(Type.Object(EditNames, { additionalProperties: false }), { minItems: 1 }),
    ),
  },
  { additionalProperties: false },
)

// What a call is checked against. Models carry other names for the two texts over from other tools.
const AnyEditNames = {
  ...EditNames,
  old_text: OldText,
  new_text: NewText,
  oldString: OldText,
  newString: NewText,
}
export const EditParams = Type.Object(
  {
    path: Path,
    ...AnyEditNames,
    edits: Type.Optional(
      Type.Array(Type.Object(AnyEditNames, { additionalProperties: false }), { minItems: 1 }),
    ),
  },
  { additionalProperties: false },
)
type EditItem = { [Name in keyof typeof AnyEditNames]?: string }

/** The one text given under any of `names`; none, or two names for it, is not a text. */
function oneOf(item: EditItem, ...names: (keyof EditItem)[]): string | undefined {
  const given = names.filter((name) => item[name] !== undefined)
  return given.length === 1 ? item[given[0]!] : undefined
}

// Keep the provider schema flat. Check the mutually exclusive call shapes before reading a file.
export function parseEdits(args: Static<typeof EditParams>) {
  const edits: { oldText: string; newText: string }[] = []
  if (args.edits && Object.keys(AnyEditNames).some((name) => args[name as keyof EditItem] !== undefined))
    return { index: null }
  const items: EditItem[] = args.edits ?? [args]
  for (const [index, item] of items.entries()) {
    const oldText = oneOf(item, 'oldText', 'old_string', 'old_text', 'oldString')
    const newText = oneOf(item, 'newText', 'new_string', 'new_text', 'newString')
    if (!oldText || newText === undefined) return { index: args.edits ? index : null }
    edits.push({ oldText, newText })
  }
  return edits.length ? { edits } : { index: null }
}

/** The most context lines grep shows around a match; a larger request is clamped rather than refused. */
export const GREP_MAX_CONTEXT = 10

export const GrepParams = Type.Object(
  {
    pattern: Type.String({ minLength: 1 }),
    path: Type.Optional(Path),
    glob: Type.Optional(Type.String()),
    ignoreCase: Type.Optional(Type.Boolean()),
    literal: Type.Optional(Type.Boolean()),
    fixedStrings: Type.Optional(Type.Boolean({ description: 'Search for literal text (alias of literal).' })),
    context: Type.Optional(
      Type.Integer({
        minimum: 0,
        description: `Lines shown before and after each match. Values above ${GREP_MAX_CONTEXT} are treated as ${GREP_MAX_CONTEXT}.`,
      }),
    ),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })),
  },
  { additionalProperties: false },
)

export const FindParams = Type.Object(
  {
    pattern: Type.String({ minLength: 1 }),
    path: Type.Optional(Path),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 10000 })),
  },
  { additionalProperties: false },
)

export const LsParams = Type.Object(
  { path: Type.Optional(Path), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 5000 })) },
  { additionalProperties: false },
)

// minItems 1 on purpose. `plan.items` is a whole-register replace, so an empty list would clear
// the plan - and clearing a plan should be something the model asked for, not the side effect of a
// call that carried nothing. `blocked` is deliberately absent from the model's three values: being
// blocked is a judgement about the world that the operator and the kernel make, not the model.
export const TodoParams = Type.Object(
  {
    action: Type.Optional(Type.Union([Type.Literal('get'), Type.Literal('replace'), Type.Literal('revoke')])),
    goal: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })),
    reason: Type.Optional(Type.String({ maxLength: 1024 })),
    items: Type.Optional(
      Type.Array(
        Type.Object(
          {
            content: Type.String({ minLength: 1 }),
            status: Type.Union([
              Type.Literal('pending'),
              Type.Literal('in_progress'),
              Type.Literal('completed'),
            ]),
          },
          { additionalProperties: false },
        ),
        { minItems: 1 },
      ),
    ),
  },
  { additionalProperties: false },
)
