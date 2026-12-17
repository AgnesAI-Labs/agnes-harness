import { Type } from '@sinclair/typebox'

// Parameter schemas of the minimal-harness tools. Each tool has two: the `ModelParams` schema is what
// the model is shown, byte for byte the reference harness's; the `Params` schema is what the
// tool executes against. The execution schema is wider: it also takes the argument names other
// harnesses use (see aliases.ts), so a call that uses one is not refused before it runs. That makes
// `path` optional here; the tool refuses a call that gives it under no name.
const Path = Type.String({ minLength: 1, maxLength: 4096 })

const NumericText = (pattern: string) => Type.String({ pattern, maxLength: 16 })

// What `read` executes against. A number sent as a string is accepted here and converted by the tool,
// so the call is not refused for its spelling. `save_to` and `max_edge` are not shown to the model;
// they stay for the session callers that still pass them.
export const ReadParams = Type.Object(
  {
    path: Type.Optional(Path),
    file_path: Type.Optional(Path),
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

/** What the model is shown for `write`. */
export const WriteModelParams = Type.Object(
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

export const WriteParams = Type.Object(
  { path: Type.Optional(Path), file_path: Type.Optional(Path), content: Type.String() },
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

// One replacement under any of the three spellings of its two texts.
const Replacement = {
  old_text: Type.Optional(Type.String({ minLength: 1 })),
  new_text: Type.Optional(Type.String()),
  old_string: Type.Optional(Type.String({ minLength: 1 })),
  new_string: Type.Optional(Type.String()),
  oldText: Type.Optional(Type.String({ minLength: 1 })),
  newText: Type.Optional(Type.String()),
}

// What `edit` executes against: the replacements in `edits`, or a single one at the top level.
export const EditParams = Type.Object(
  {
    path: Type.Optional(Path),
    file_path: Type.Optional(Path),
    edits: Type.Optional(
      Type.Array(Type.Object(Replacement, { additionalProperties: false }), { minItems: 1 }),
    ),
    ...Replacement,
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

const Count = Type.Union([Type.Integer({ minimum: 1 }), NumericText('^0*[1-9][0-9]*$')])
const Flag = Type.Union([Type.Boolean(), Type.Literal('true'), Type.Literal('false')])

// What `shell` executes against: a number or a boolean sent as a string is accepted and converted,
// and `cmd`, `timeout_ms` and `run_in_background` stand in for the three names the model is shown.
export const ShellParams = Type.Object(
  {
    command: Type.Optional(Type.String({ minLength: 1 })),
    cmd: Type.Optional(Type.String({ minLength: 1 })),
    timeout: Type.Optional(Count),
    timeout_ms: Type.Optional(Count),
    background: Type.Optional(Flag),
    run_in_background: Type.Optional(Flag),
  },
  { additionalProperties: false },
)
