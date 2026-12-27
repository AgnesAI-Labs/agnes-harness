import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ScriptedProvider } from '@agnes/ai/testkit'
import { presets as basePresets } from '@agnes/base'
import { operations, presets, runtimes, systemPromptPlugin } from '@agnes/code'
import { normalizePluginExport } from '@agnes/plugin-runtime/host'
import type { InferenceEvent, JsonValue } from '@agnes/protocol'
import { afterEach, expect, it } from 'vitest'
import { createTestHost } from '../testkit/index.js'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const call = (name: string, args: Record<string, JsonValue>): InferenceEvent[] => [
  { type: 'toolcall_end', call: { toolUseId: '', name, args, ordinal: 0 }, via: 'native' },
  { type: 'done', reason: 'toolUse' },
]
const finish: InferenceEvent[] = [
  { type: 'text_delta', delta: 'done' },
  { type: 'done', reason: 'stop' },
]

it('shows the minimal recipe only the read tools and runs nothing else', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agnes-minimal-tools-'))
  roots.push(dataDir)
  const target = join(dataDir, 'blocked.txt')
  const { host } = await createTestHost({
    dataDir,
    allowed: ['standard', 'minimal'],
    packageDirs: { '@agnes/base': fileURLToPath(new URL('../../base', import.meta.url)) },
    packages: {
      '@agnes/base': { presets: basePresets },
      '@agnes/code': { presets, runtimes },
    },
    script: [call('write', { path: target, content: 'x' }), finish],
  })
  const minimal = await host.createSession({ cwd: dataDir, preset: 'minimal' })
  expect(
    minimal
      .currentTools()
      .list()
      .map((tool) => tool.name)
      .sort(),
  ).toEqual(['find', 'grep', 'ls', 'read'])
  expect(minimal.currentTools().resolve('write')).toBeUndefined()
  // A model that asks for a hidden tool anyway is refused by the loop, and nothing is written.
  await minimal.enqueue('next-turn', {
    content: [{ type: 'text', text: 'write blocked.txt' }],
    actor: minimal.d.actor,
    kind: 'prompt',
  })
  await minimal.run({ until: 'turn-end', signal: new AbortController().signal })
  expect(existsSync(target)).toBe(false)
  await minimal.close()
  const standard = await host.createSession({ key: 'standard-tools', cwd: dataDir, preset: 'standard' })
  expect(standard.currentTools().resolve('write')).toBeDefined()
  await standard.close()
  await host.close()
})

it('limits minimal-code at discovery, dispatch and every model request without granting writes', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agnes-minimal-code-'))
  roots.push(dataDir)
  const path = 'sample.txt'
  const provider = new ScriptedProvider({
    scripts: [
      call('read', { path }),
      call('write', { path, content: 'first' }),
      call('read', { path }),
      call('edit', { path, old_string: 'xyz', new_string: 'oops' }),
      call('edit', { path, old_string: 'first', new_string: 'second' }),
      call('tool_describe', { name: 'grep' }),
      finish,
      call('write', { path: 'blocked.txt', content: 'blocked' }),
      finish,
      call('read', { path }),
      finish,
      call('write', { path: 'predict.py', content: 'x = (value - 0.4) / 0.3' }),
      finish,
      finish,
    ],
    onExhausted: 'error',
  })
  const { host } = await createTestHost({
    dataDir,
    allowed: ['standard', 'minimal-code'],
    packageDirs: { '@agnes/base': fileURLToPath(new URL('../../base', import.meta.url)) },
    packages: {
      '@agnes/base': { presets: basePresets },
      '@agnes/code': {
        presets,
        runtimes,
        operations,
        plugins: [
          {
            declaration: {
              id: 'system-prompt:default',
              export: 'systemPromptPlugin',
              apiRange: '^5.0.0',
              inject: ['providers'],
              runtime: 'in-process',
              default: true,
            },
            entry: normalizePluginExport(systemPromptPlugin),
          },
        ],
      },
    },
    provider,
    disableSessionTitle: true,
  })
  try {
    const expected = ['edit', 'read', 'shell', 'write']
    for (const permission of ['workspace-write', 'read-only']) {
      const session = await host.createSession({
        cwd: dataDir,
        key: permission,
        preset: 'minimal-code',
        permission,
      })
      expect(
        session
          .toolCatalog()
          .tools.map((tool) => tool.name)
          .sort(),
      ).toEqual(expected)
      expect(session.currentTools().resolve('tool_search')).toBeUndefined()
      expect(session.currentTools().resolve('grep')).toBeUndefined()
      await session.enqueue('next-turn', {
        content: [{ type: 'text', text: 'Update the sample file.' }],
        actor: session.d.actor,
        kind: 'prompt',
      })
      const result = await session.run({ until: 'turn-end', signal: new AbortController().signal })
      expect(result.reason).toBe('completed')
      const results = await session.scan({ type: 'tool/result', toSeq: session.lastSeq })
      if (permission === 'workspace-write') {
        expect(readFileSync(join(dataDir, path), 'utf8')).toBe('second')
        expect(results.at(-1)?.data).toMatchObject({ code: 'TOOL_NOT_FOUND', isError: true })
      } else {
        expect(results[0]?.data).toMatchObject({ code: 'E_FS_DENIED', isError: true })
        expect(existsSync(join(dataDir, 'blocked.txt'))).toBe(false)
      }
      await session.close()
    }
    const messages = provider.calls.map((request) => JSON.stringify(request.messages)).join('\n')
    expect(messages).toContain('path does not exist')
    expect(messages).toContain('oldText not found')
    expect(messages).not.toMatch(/use (?:ls|grep)\b/)
    for (const request of provider.calls) {
      expect(request.tools.map((tool) => tool.name).sort()).toEqual(expected)
      const byName = new Map(request.tools.map((tool) => [tool.name, tool.description]))
      const shell = byName.get('shell')
      expect(shell).toContain('timeoutToBackground:false')
      expect(shell).toContain('No job controls are offered.')
      for (const name of ['job_list', 'job_output', 'job_kill']) expect(shell).not.toContain(name)
      expect(byName.get('read')).toContain('artifact://')
      expect(byName.get('write')).not.toContain('8 KiB')
      expect(byName.get('edit')).not.toContain('8 KiB')
      expect(request.system).toContain('Read files before editing.')
      expect(request.system).toContain('Prefer foreground commands.')
      expect(request.system).toContain('derive the expected result from the original specification')
      expect(request.system).toContain('Keep necessary format and loader conversions')
      expect(request.system).toContain('Never add an unrequested transformation')
      expect(request.system).toContain('compare the complete value')
      expect(request.system).toContain('Never look for, install or run a specialized solver')
      expect(request.system).toContain('observed throughput')
      expect(request.system).toContain('Keep the last working version available')
      expect(request.system).toContain('literal syntax, names, units and limits')
      expect(request.tools.find((t) => t.name === 'shell')?.parameters).toHaveProperty(
        'properties.description',
      )
      expect(request.system).not.toContain('For a deliverable, identify the explicit constraints')
      expect(
        request.system.match(/tool_search|tool_describe|session_search|skill_read|available_deferred_tools/g),
      ).toBeNull()
    }
    // The same Host serves independently narrowed sessions and standard sessions. Projected
    // direct tool views must not mutate the shared registry definitions for standard.
    for (const allow of [['shell'], expected]) {
      const start = provider.calls.length
      const session = await host.createSession({
        cwd: dataDir,
        key: `tools-${allow.join('-')}`,
        preset: 'minimal-code',
        permission: 'full-access',
      })
      if (allow !== expected) await session.setToolFilter({ allow })
      const catalog = session.toolCatalog().tools
      expect(catalog.map((t) => t.name).sort()).toEqual(allow)
      await session.enqueue('next-turn', {
        content: [{ type: 'text', text: 'Check the sample for inference.' }],
        actor:
          allow === expected
            ? { ...session.d.actor, attrs: { ...session.d.actor.attrs, interaction: 'unattended' } }
            : session.d.actor,
        kind: 'prompt',
      })
      expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
        'completed',
      )
      const request = provider.calls.at(-1)
      if (!request) throw new Error('Expected a model request from the narrowed session')
      expect(request.tools.map((t) => t.name).sort()).toEqual(allow)
      for (const name of allow) {
        expect(request.tools.find((t) => t.name === name)?.description).toBe(
          catalog.find((t) => t.name === name)?.description,
        )
      }
      const shell = request.tools.find((t) => t.name === 'shell')?.description
      for (const name of ['job_list', 'job_output', 'job_kill']) expect(shell).not.toContain(name)
      expect(shell).toContain('timeoutToBackground:false')
      for (const sent of provider.calls.slice(start)) {
        const context = JSON.stringify(sent.messages)
        expect(context).not.toContain('[delivery check]')
        expect(context.includes('default loader')).toBe(allow === expected)
        expect(context.includes('character by character')).toBe(allow === expected)
      }
      expect(request.system).toContain('Check command exit statuses')
      const params = request.tools.find((t) => t.name === 'shell')?.parameters
      expect(params).toHaveProperty('properties.command')
      if (allow === expected) expect(params).not.toHaveProperty('properties.description')
      else expect(params).toHaveProperty('properties.description')
      expect(catalog.find((t) => t.name === 'shell')?.parameters).toHaveProperty('properties.description')
      expect(request.system).not.toContain('For a deliverable, identify the explicit constraints')
      expect(request.system).not.toMatch(
        /session_(?:event|search|ref|recall)|skill_read|tool_search|tool_describe/,
      )
      if (allow.length === 1) {
        const [rejected] = await session.scan({ type: 'tool/result', toSeq: session.lastSeq })
        expect(rejected?.data).toMatchObject({ code: 'TOOL_NOT_FOUND', isError: true })
      }
      await session.close()
    }
    const standard = await host.createSession({
      cwd: dataDir,
      key: 'standard-after-direct',
      preset: 'standard',
    })
    const standardCatalog = new Map(standard.toolCatalog().tools.map((t) => [t.name, t.description]))
    for (const name of ['job_list', 'job_output', 'job_kill'])
      expect(standardCatalog.get('shell')).toContain(name)
    expect(standardCatalog.get('write')).toContain('8 KiB')
    expect(standardCatalog.get('edit')).toContain('8 KiB')
    await standard.enqueue('next-turn', {
      content: [{ type: 'text', text: 'Check standard runtime context.' }],
      actor: standard.d.actor,
      kind: 'prompt',
    })
    expect((await standard.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
      'completed',
    )
    const standardRequest = JSON.stringify(provider.calls.at(-1)?.messages ?? [])
    expect(standardRequest).not.toContain('executionResources')
    expect(standardRequest).not.toContain('character by character')
    expect(provider.calls.at(-1)?.system).not.toContain('Keep the last working version available')
    expect(messages).toContain('executionResources')
    expect(host.systemPromptPreview({}).sections.map((section) => section.id)).toEqual([
      'persona',
      'coding-doctrine',
    ])
    await standard.close()
  } finally {
    await host.close()
  }
})
