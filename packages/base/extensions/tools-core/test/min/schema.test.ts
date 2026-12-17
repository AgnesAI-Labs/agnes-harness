import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { checkToolDef, type ToolDef } from '@agnes/extension-api'
import { describe, expect, it } from 'vitest'
import { MIN_TOOLS } from '../../src/min/index.js'

// With the minimal-harness switch on, the model is shown the reference harness's tools: the same
// names, descriptions and parameter schemas. The fixtures are the reference's own snapshot files
// (reformatted by this repository's formatter, which keeps their content and key order), so any
// drift from it shows here.

const fixture = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')

// What the model is shown: the model-facing schema, never the wider one the tool executes against.
const shown = (t: ToolDef) => t.modelParameters ?? t.parameters

const DESCRIPTIONS: Record<string, string> = {
  read: 'Read a file or list a directory. File output is paged; each line starts with its line number and a tab, which are not part of the file. Use offset and limit to page, and prefer one larger read to several small ones. A directory returns its entries one per line, with a trailing / on subdirectories. PNG and JPEG files are returned as images.',
  write:
    'Create a file, or replace the entire content of an existing one. An existing file must have been read in this session and not changed since.',
  edit: 'Replace text in a file. Each old_text must match exactly one location in the current file; include surrounding lines to make it unique. Copy text from read output without the line-number prefix. Put all edits to one file in one call; they apply in order and later edits see the result of earlier ones. Nothing is written unless every edit applies.',
  shell:
    'Run a command in the session shell, which is bash where bash is installed. Each call is a new process that starts in the workspace directory; nothing carries over between calls, so use `cd dir && command` to run elsewhere. Standard output and standard error are returned together in the order written, followed by the exit status. Long output is cut to its beginning and end, and the full output is saved to a file whose path is given. A command still running at the timeout continues as a background task, and so does any process a command leaves running with `&`; background: true starts the command as one. Standard input is closed and there is no terminal, so interactive programs do not work.',
}

describe('minimal-harness tool schemas', () => {
  it('registers read, write, edit and shell, in the reference order', () => {
    expect(MIN_TOOLS.map((t) => t.name)).toEqual(['read', 'write', 'edit', 'shell'])
  })

  for (const name of ['read', 'write', 'edit', 'shell']) {
    it(`${name}: the model-facing schema and description equal the reference`, () => {
      const tool = MIN_TOOLS.find((t) => t.name === name) as ToolDef
      // Compared as serialized text, so the order of the keys counts as well as their values.
      expect(JSON.stringify(shown(tool))).toBe(JSON.stringify(JSON.parse(fixture(`${name}.json`))))
      expect(tool.description).toBe(DESCRIPTIONS[name])
      expect(checkToolDef(tool)).toEqual({ ok: true })
    })
  }

  // The reference hashes the names, descriptions and schemas of its four tools together. The same
  // hash here means all of them are the reference's, byte for byte.
  it('has the combined hash of the reference tools', () => {
    const canonical = JSON.stringify(
      MIN_TOOLS.map((t) => ({ name: t.name, description: t.description, parameters: shown(t) })),
    )
    expect(`${createHash('sha256').update(canonical).digest('hex')}\n`).toBe(fixture('HASH'))
  })

  it('allows five invalid-argument calls before a tool is disabled for the turn', () => {
    for (const tool of MIN_TOOLS) expect(tool.meta.invalidArgumentLimit).toBe(5)
  })

  // The execution schema is wider than what the model is shown: it also takes the argument names
  // other harnesses use. None of them may reach the model-facing schema.
  it('keeps every alias out of the model-facing schema', () => {
    const text = JSON.stringify(MIN_TOOLS.map(shown))
    for (const alias of [
      'file_path',
      'old_string',
      'new_string',
      'oldText',
      'newText',
      'cmd',
      'run_in_background',
      'timeout_ms',
    ])
      expect(text).not.toContain(`"${alias}"`)
  })
})
