import type { ToolDef } from '@agnes/extension-api'
import type { ExtensionAPI } from '@agnes/extension-api/host'
import { extensionFactoryOf } from '@agnes/plugin-runtime/bundled'
import { describe, expect, it } from 'vitest'
import { ShellJobs } from '../../../jobs/src/registry.js'
import { createToolsCoreExtension, TOOLS_CORE } from '../../src/index.js'
import { MIN_TOOLS } from '../../src/min/index.js'

/** The tools the extension registers under a preset; a second tool of one name fails as the registry does. */
async function registered(preset: Record<string, unknown>): Promise<ToolDef[]> {
  const tools: ToolDef[] = []
  const api = {
    registerHook: () => () => {},
    registerTool: (tool: ToolDef) => {
      if (tools.some((t) => t.name === tool.name)) throw new Error(`E_REGISTRY_DUPLICATE: ${tool.name}`)
      tools.push(tool)
      return () => {}
    },
  } as unknown as ExtensionAPI
  const dispose = await extensionFactoryOf(createToolsCoreExtension(new ShellJobs(), undefined, preset))(api)
  if (typeof dispose === 'function') await dispose()
  return tools
}

const face = (tool: ToolDef | undefined) => ({
  description: tool?.description,
  parameters: tool?.parameters,
  modelParameters: tool?.modelParameters,
  meta: tool?.meta,
})

describe('tools-core registration under the minimal-harness switch', () => {
  it('registers the minimal-harness tools in place of the standard ones of the same names', async () => {
    const tools = await registered({ tools: { eval_tweaks: ['minimal-harness'] } })
    // The same names as without the switch, each once: the other tools stay registered.
    expect(tools.map((t) => t.name).sort()).toEqual(TOOLS_CORE.map((t) => t.name).sort())
    for (const min of MIN_TOOLS) expect(face(tools.find((t) => t.name === min.name))).toEqual(face(min))
  })

  it('registers the standard tools, unchanged, without it', async () => {
    for (const preset of [{}, { tools: { eval_tweaks: ['no-retry-hint'] } }]) {
      const tools = await registered(preset)
      expect(tools.map((t) => t.name)).toEqual(TOOLS_CORE.map((t) => t.name))
      for (const standard of TOOLS_CORE)
        expect(face(tools.find((t) => t.name === standard.name))).toEqual(face(standard))
    }
  })
})
