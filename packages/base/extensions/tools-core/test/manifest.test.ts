import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { Disposer, ToolDef } from '@agnes/extension-api'
import { bundledExtensionManifest } from '@agnes/extension-api'
import type { ExtensionAPI } from '@agnes/extension-api/host'
import { extensionFactoryOf } from '@agnes/plugin-runtime/bundled'
import { Value } from '@sinclair/typebox/value'
import { describe, expect, it } from 'vitest'
import { ShellJobs } from '../../jobs/src/registry.js'
import factory, { createToolsCoreExtension, TOOLS_CORE } from '../src/index.js'

const manifest = bundledExtensionManifest(
  JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')),
) as {
  id: string
  version: string
  apiRange: string
  entry: string
  capabilities: {
    tools: { prefix: string; names: string[] }
    hooks: string[]
    slots: string[]
    events: boolean
    resources: string[]
    network: string[]
    artifacts: boolean
  }
}

describe('tools-core manifest', () => {
  it.each([false, true])(
    'registers the descriptions selected by the resolved preset (%s)',
    async (enabled) => {
      const tools = new Map<string, ToolDef>()
      const api = {
        registerHook: () => () => {},
        registerTool: (tool: ToolDef) => {
          tools.set(tool.name, tool)
          return () => {}
        },
      } as unknown as ExtensionAPI
      const plugin = createToolsCoreExtension(new ShellJobs(), undefined, {
        tools: { logical_changes: enabled, ...(enabled ? { shell_observation_ms: 10_000 } : {}) },
      })
      const dispose = await extensionFactoryOf(plugin)(api)
      try {
        if (enabled) {
          expect(tools.get('edit')?.description).toContain('a later edit sees earlier replacements')
          expect(tools.get('shell')?.description).toContain('after 10000ms')
          expect(tools.get('shell')?.description).not.toContain('after 5 minutes')
        } else for (const tool of TOOLS_CORE) expect(tools.get(tool.name)?.description).toBe(tool.description)
      } finally {
        if (typeof dispose === 'function') await dispose()
      }
    },
  )
  it('gives shell the short bench description only when the preset names short-shell-text', async () => {
    const shellOf = async (preset: Record<string, unknown>) => {
      const tools = new Map<string, ToolDef>()
      const api = {
        registerHook: () => () => {},
        registerTool: (tool: ToolDef) => {
          tools.set(tool.name, tool)
          return () => {}
        },
      } as unknown as ExtensionAPI
      const dispose = await extensionFactoryOf(createToolsCoreExtension(new ShellJobs(), undefined, preset))(
        api,
      )
      if (typeof dispose === 'function') await dispose()
      return tools.get('shell')?.description ?? ''
    }
    const short = await shellOf({ tools: { eval_tweaks: ['short-shell-text'], timeout_ms: 90_000 } })
    expect(short).toContain('default 90 s')
    expect(short.length).toBeLessThanOrEqual(600)
    expect(await shellOf({ tools: { eval_tweaks: ['no-retry-hint'] } })).toBe(
      TOOLS_CORE.find((tool) => tool.name === 'shell')?.description,
    )
  })
  // FrontierHarness bench build: `plain-shell-args` stops showing the model shell's `description`
  // argument, a line written for the person who approves a command. The tool still accepts it.
  it('shows the model shell without the description argument only when the preset names plain-shell-args', async () => {
    const shellOf = async (preset: Record<string, unknown>) => {
      const tools = new Map<string, ToolDef>()
      const api = {
        registerHook: () => () => {},
        registerTool: (tool: ToolDef) => {
          tools.set(tool.name, tool)
          return () => {}
        },
      } as unknown as ExtensionAPI
      const dispose = await extensionFactoryOf(createToolsCoreExtension(new ShellJobs(), undefined, preset))(
        api,
      )
      if (typeof dispose === 'function') await dispose()
      return tools.get('shell') as ToolDef
    }
    type ObjectSchema = {
      properties: Record<string, unknown>
      required?: string[]
      additionalProperties?: boolean
    }
    const plain = await shellOf({ tools: { eval_tweaks: ['plain-shell-args'] } })
    const standard = await shellOf({ tools: { eval_tweaks: ['short-shell-text'] } })
    const shown = plain.modelParameters as unknown as ObjectSchema
    const validated = plain.parameters as unknown as ObjectSchema
    // every argument but `description`, each exactly as the tool validates it
    expect(Object.keys(validated.properties)).toContain('description')
    const { description: _description, ...others } = validated.properties
    expect(shown.properties).toEqual(others)
    expect(Object.keys(shown.properties)).toEqual(Object.keys(others))
    expect(shown.required).toEqual(validated.required)
    expect(shown.additionalProperties).toBe(false)
    // what the tool validates is the same schema as without the switch, so a call that still
    // carries a description passes validation and runs
    expect(plain.parameters).toBe(standard.parameters)
    expect(Value.Check(plain.parameters, { command: 'ls', description: 'List the files' })).toBe(true)
    // the tool's own text is untouched
    expect(plain.description).toBe(TOOLS_CORE.find((tool) => tool.name === 'shell')?.description)
    // without the switch the model is shown the schema the tool validates
    expect(standard.modelParameters).toBeUndefined()
    expect((await shellOf({})).modelParameters).toBeUndefined()
  })
  // FrontierHarness bench build, Group A ablation arm D: the only change is the chunking advice.
  it('drops the chunking advice from write and edit only when the preset names no-write-chunk-advice', async () => {
    const descriptionsOf = async (preset: Record<string, unknown>) => {
      const tools = new Map<string, ToolDef>()
      const api = {
        registerHook: () => () => {},
        registerTool: (tool: ToolDef) => {
          tools.set(tool.name, tool)
          return () => {}
        },
      } as unknown as ExtensionAPI
      const dispose = await extensionFactoryOf(createToolsCoreExtension(new ShellJobs(), undefined, preset))(
        api,
      )
      if (typeof dispose === 'function') await dispose()
      return { write: tools.get('write')?.description ?? '', edit: tools.get('edit')?.description ?? '' }
    }
    const original = (name: string) => TOOLS_CORE.find((tool) => tool.name === name)?.description
    for (const logical of [false, true]) {
      const off = await descriptionsOf({
        tools: { logical_changes: logical, eval_tweaks: ['no-write-chunk-advice'] },
      })
      for (const text of [off.write, off.edit]) {
        expect(text).not.toContain('8 KiB')
        expect(text).not.toContain('scaffold')
        expect(text).not.toContain('incrementally')
      }
      expect(off.write).toBe(
        'Create or overwrite a file with the given content. Read a nonempty file in this session before overwriting it, or use edit with a unique search string. Overwriting an existing file is destructive, and content that looks like a partial copy of what is already there is refused rather than written.',
      )
      expect(off.edit.endsWith(logical ? 'to make it unique.' : 'applied in the order given.')).toBe(true)
    }
    for (const preset of [{}, { tools: { eval_tweaks: ['short-shell-text'] } }]) {
      const on = await descriptionsOf(preset)
      expect(on.write).toBe(original('write'))
      expect(on.edit).toBe(original('edit'))
    }
  })
  it('declares the core tool names with no prefix', () => {
    expect(manifest.id).toBe('agnes/tools-core')
    expect(manifest.capabilities.tools.prefix).toBe('')
    expect(manifest.capabilities.tools.names).toEqual([
      'read',
      'write',
      'edit',
      'shell',
      'todo',
      'update_plan',
      'memory_recall',
      'memory_delete',
    ])
  })

  it('claims only the capabilities these tools use', () => {
    // Every entry here is an authority the host grants on the strength of this file, so an empty
    // list is a claim in its own right: shutdown cleans jobs; no slots, resources or network of its
    // own — the tools reach the network only through a command the model runs.
    expect(manifest.capabilities.hooks).toEqual(['shutdown'])
    expect(manifest.capabilities.slots).toEqual([])
    expect(manifest.capabilities.resources).toEqual([])
    expect(manifest.capabilities.network).toEqual([])
    // Output larger than the guard allows is stored as an artifact.
    expect(manifest.capabilities.artifacts).toBe(true)
    expect(manifest.capabilities.events).toBe(true)
  })

  it('points at an entry file that exists, and an api range', () => {
    expect(manifest.entry).toBe('./src/index.ts')
    // Asserting the string alone would certify a manifest pointing at nothing: the host loads this
    // path, so the file has to be there for the declaration to mean anything.
    const entry = fileURLToPath(new URL(`../${manifest.entry.replace(/^\.\//, '')}`, import.meta.url))
    expect(existsSync(entry), entry).toBe(true)
    expect(manifest.apiRange).toBe('^5.0.0')
    expect(manifest.version).toMatch(/^\d+\.\d+\.\d+$/)
  })

  it('registers only tool names the manifest declares, and disposes every one', async () => {
    const registered: string[] = []
    const disposed: string[] = []
    const hooks: string[] = []
    const api = {
      registerHook: (name: string) => {
        hooks.push(name)
        return () => {}
      },
      registerTool: (d: ToolDef): Disposer => {
        registered.push(d.name)
        return () => {
          disposed.push(d.name)
        }
      },
    } as unknown as ExtensionAPI
    const dispose = (await extensionFactoryOf(factory)(api)) as Disposer
    expect(registered).toEqual(TOOLS_CORE.map((t) => t.name))
    // The manifest is what the host grants authority on, and the code is what claims it. Comparing
    // the two lists whole, in order, is what makes a name declared and never registered - or worse,
    // registered under a name the manifest does not carry - fail here rather than at assembly.
    expect(registered).toEqual(manifest.capabilities.tools.names)
    expect(hooks).toEqual(manifest.capabilities.hooks)
    await dispose()
    expect(disposed).toEqual(registered)
  })
})
