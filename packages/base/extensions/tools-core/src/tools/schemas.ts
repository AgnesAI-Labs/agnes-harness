import { Type } from '@sinclair/typebox'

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
        description: 'Seconds to wait before the command moves to the background. Default 120, maximum 600.',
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

export const EditParams = Type.Object(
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
