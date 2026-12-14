import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { TOOLS_CORE } from '../src/index.js'

// The parameter schemas and descriptions are what the model is shown and what a provider hashes
// into the prompt, so a change to any of them is a change to a contract rather than an edit to a
// string. The snapshot on disk is what makes that change appear in a diff.
//
// One half of "byte-identical on every platform" is here: nothing in the model-visible surface may
// name an operating system or a shell, since that is the only way a difference could get in from
// the machine the tools were built on. The other half - actually running this on three platforms
// and comparing the hash - needs a CI matrix that this suite does not add, and is still owed.

const fixture = (name: string): string =>
  readFileSync(new URL(`../../../fixtures/tool-schemas/${name}`, import.meta.url), 'utf8')

// What the model is shown: the model-facing schema where a tool has one, its parameters otherwise.
const shown = (t: (typeof TOOLS_CORE)[number]) => t.modelParameters ?? t.parameters

describe('tool schema snapshots', () => {
  for (const t of TOOLS_CORE) {
    it(`${t.name} parameters equal fixtures/tool-schemas/${t.name}.json`, () => {
      expect(`${JSON.stringify(shown(t), null, 2)}\n`).toBe(fixture(`${t.name}.json`))
    })
  }

  it('covers every registered tool and nothing else', () => {
    // A snapshot file for a tool that no longer exists would keep passing on its own, and a tool
    // with no snapshot file would simply not be checked.
    expect(TOOLS_CORE.map((t) => t.name).sort()).toEqual(
      ['read', 'write', 'edit', 'shell', 'todo', 'update_plan', 'memory_recall', 'memory_delete'].sort(),
    )
  })

  it('has a stable combined hash that names no platform', () => {
    const canonical = JSON.stringify(
      TOOLS_CORE.map((t) => ({ name: t.name, description: t.description, parameters: shown(t) })),
    )
    const shell = TOOLS_CORE.find((tool) => tool.name === 'shell')!
    expect(shell.parameters.properties.shell).toMatchObject({
      anyOf: [
        { const: 'bash', type: 'string' },
        { const: 'zsh', type: 'string' },
        { const: 'pwsh', type: 'string' },
      ],
    })
    // Interpreter choices are a fixed public enum, identical on every machine.
    // The rest of the prompt must still contain no platform or interpreter names.
    const withoutShellChoices = JSON.stringify(
      TOOLS_CORE.map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters:
          tool.name === 'shell'
            ? {
                ...tool.parameters,
                properties: Object.fromEntries(
                  Object.entries(tool.parameters.properties).filter(([name]) => name !== 'shell'),
                ),
              }
            : shown(tool),
      })),
    )
    expect(withoutShellChoices).not.toMatch(/darwin|linux|win32|windows|posix|powershell|bash|zsh|cmd\.exe/i)
    expect(`${createHash('sha256').update(canonical).digest('hex')}\n`).toBe(fixture('HASH'))
  })
})
