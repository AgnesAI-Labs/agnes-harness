import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ExtensionAPI } from '@agnes/extension-api/host'
import { extensionFactoryOf } from '@agnes/plugin-runtime/bundled'
import { readHarnessSectionText } from '@agnes/protocol/minimal-harness'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseContextConfig } from '../src/config.js'
import { loadInstructionFiles } from '../src/files.js'
import { createContextRulesExtension } from '../src/index.js'

const homes: string[] = []
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})
function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'agh-min-rules-'))
  homes.push(home)
  const cwd = join(home, 'project')
  mkdirSync(join(cwd, 'nested'), { recursive: true })
  return { home, cwd }
}
const config = parseContextConfig({})

describe('minimal-harness instruction files', () => {
  it('reads the workspace root files only, in configured order, without trailing newlines', async () => {
    const { cwd } = fixture()
    writeFileSync(join(cwd, 'CLAUDE.md'), 'Claude rules\n\n')
    writeFileSync(join(cwd, 'AGENTS.md'), 'Root rules\n')
    writeFileSync(join(cwd, 'nested', 'AGENTS.md'), 'Nested rules\n')
    expect(await loadInstructionFiles(cwd, config)).toEqual([
      { path: 'AGENTS.md', text: 'Root rules' },
      { path: 'CLAUDE.md', text: 'Claude rules' },
    ])
  })
  it('cuts a long file at the byte limit and marks it, without splitting a character', async () => {
    const { cwd } = fixture()
    writeFileSync(join(cwd, 'AGENTS.md'), `${'a'.repeat(7)}中文`)
    const [file] = await loadInstructionFiles(cwd, { ...config, maxBytes: 8 })
    expect(file).toEqual({ path: 'AGENTS.md', text: 'a'.repeat(7), truncated: true })
  })
  it('has no entry for an empty file, a directory or a link that leaves the workspace', async () => {
    const { home, cwd } = fixture()
    writeFileSync(join(cwd, 'AGENTS.md'), ' \n')
    writeFileSync(join(home, 'outside.md'), 'outside')
    symlinkSync(join(home, 'outside.md'), join(cwd, 'CLAUDE.md'))
    expect(await loadInstructionFiles(cwd, config)).toEqual([])
    expect(await loadInstructionFiles(cwd, { ...config, rulesEnabled: false })).toEqual([])
  })
})

describe('context-rules extension', () => {
  const run = async (preset: Record<string, unknown>, cwd: string) => {
    const registerHook = vi.fn(
      (
        _event: string,
        _fn: (p: unknown, ctx: unknown) => Promise<{ sections?: Array<Record<string, unknown>> }>,
      ) =>
        () => {},
    )
    extensionFactoryOf(createContextRulesExtension(preset))({
      ctx: { signal: new AbortController().signal },
      registerHook,
      registerProjection: () => () => {},
    } as unknown as ExtensionAPI)
    const hook = registerHook.mock.calls.find(([name]) => name === 'context')?.[1]
    if (!hook) throw new Error('Missing context hook')
    return hook(
      {},
      {
        session: { workspaceRoot: cwd },
        signal: new AbortController().signal,
        projections: { readOwn: async () => ({ status: 'available', value: { directories: ['nested'] } }) },
      },
    )
  }
  it('with the minimal-harness switch, returns each root file as a harness-file section', async () => {
    const { cwd } = fixture()
    writeFileSync(join(cwd, 'AGENTS.md'), 'Root rules\n')
    writeFileSync(join(cwd, 'nested', 'AGENTS.md'), 'Nested rules\n')
    const out = await run({ tools: { eval_tweaks: ['minimal-harness'] } }, cwd)
    expect(out.sections).toHaveLength(1)
    const [section] = out.sections ?? []
    expect(String(section?.id)).toMatch(/^harness-file:[a-f0-9]{32}$/)
    expect(section?.delivery).toBe('live-note')
    expect(readHarnessSectionText(String(section?.content))).toEqual({
      header: { path: 'AGENTS.md' },
      body: 'Root rules',
    })
  })
  it('without the switch, returns the scoped rule notes as before', async () => {
    const { cwd } = fixture()
    mkdirSync(join(cwd, '.git'))
    writeFileSync(join(cwd, 'AGENTS.md'), 'Root rules\n')
    const out = await run({}, cwd)
    expect((out.sections ?? []).map((section) => String(section.id).split(':')[0])).toEqual([
      'agents-md',
      'agents-md',
    ])
  })
})
