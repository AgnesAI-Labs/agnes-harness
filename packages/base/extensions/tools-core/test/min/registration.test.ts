import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import type { HookContext, ToolDef } from '@agnes/extension-api'
import type { ExtensionAPI } from '@agnes/extension-api/host'
import { extensionFactoryOf } from '@agnes/plugin-runtime/bundled'
import { describe, expect, it } from 'vitest'
import { fakeToolContext } from '../../../../testkit/tool-context.js'
import { ShellJobs } from '../../../jobs/src/registry.js'
import { fakeProcesses, textOf } from '../../../jobs/test/min/processes.js'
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
    expect(MIN_TOOLS.map((t) => t.name)).toEqual(['read', 'write', 'edit', 'shell'])
  })

  it('registers the standard tools, unchanged, without it', async () => {
    for (const preset of [{}, { tools: { eval_tweaks: ['no-retry-hint'] } }]) {
      const tools = await registered(preset)
      expect(tools.map((t) => t.name)).toEqual(TOOLS_CORE.map((t) => t.name))
      for (const standard of TOOLS_CORE)
        expect(face(tools.find((t) => t.name === standard.name))).toEqual(face(standard))
    }
  })

  // Loaded without the jobs extension, tools-core closes the session's commands itself: under the
  // switch that includes their output files and the task numbers.
  it('closes the commands of a session, with their files and numbers, at shutdown', async () => {
    const hooks = new Map<string, (payload: unknown, ctx: HookContext) => Promise<unknown>>()
    const tools: ToolDef[] = []
    const api = {
      registerHook: (name: string, hook: (payload: unknown, ctx: HookContext) => Promise<unknown>) => {
        hooks.set(name, hook)
        return () => {}
      },
      registerTool: (tool: ToolDef) => {
        tools.push(tool)
        return () => {}
      },
    } as unknown as ExtensionAPI
    const preset = { tools: { eval_tweaks: ['minimal-harness'] } }
    const dispose = await extensionFactoryOf(createToolsCoreExtension(new ShellJobs(), undefined, preset))(
      api,
    )
    const shell = tools.find((tool) => tool.name === 'shell') as ToolDef
    const ctx = fakeToolContext({ cwd: resolve('/work/proj'), sessionKey: 'closing' })
    const opened = fakeProcesses(ctx)
    let calls = 0
    const start = async () => {
      const call = { ...ctx, session: { ...ctx.session, toolUseId: `call-${++calls}` } }
      return textOf(await shell.execute({ command: 'sleep 100', background: true }, call))
    }
    try {
      const first = await start()
      const log = /Log: (.+\/tasks\/t1\.log)\./.exec(first)?.[1] as string
      expect(first).toMatch(/^\[background task t1 started\. /)
      expect(existsSync(log)).toBe(true)
      await hooks.get('shutdown')?.({ reason: 'close' }, { session: ctx.session } as unknown as HookContext)
      expect(opened.map((proc) => proc.closed)).toEqual([true])
      expect(existsSync(log)).toBe(false)
      // A session of the same key starts its numbers again.
      expect(await start()).toMatch(/^\[background task t1 started\. /)
    } finally {
      if (typeof dispose === 'function') await dispose()
    }
    expect(opened.map((proc) => proc.closed)).toEqual([true, true])
  })
})
