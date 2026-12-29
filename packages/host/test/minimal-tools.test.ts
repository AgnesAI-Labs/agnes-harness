import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fakeModel, ScriptedProvider } from '@agnes/ai/testkit'
import { sandboxImplementation, sandboxWorkspaceProbe } from '@agnes/base'
import { runtimes } from '@agnes/code'
import type { ToolDef } from '@agnes/extension-api'
import type { PresetDoc } from '@agnes/host-common/presets/types'
import { createSandboxSeam } from '@agnes/host-infrastructure/sandbox-seam'
import type { InferenceEvent, JsonValue } from '@agnes/protocol'
import { Type } from '@sinclair/typebox'
import { afterEach, expect, it, vi } from 'vitest'
import { parse } from 'yaml'
import { baseSeamFactories, createTestHost } from '../testkit/index.js'

const dirs = ['../../base/presets/', '../../code/presets/'].map((p) => new URL(p, import.meta.url))
const docs: Record<string, PresetDoc> = Object.fromEntries(
  dirs.flatMap((dir) =>
    readdirSync(dir)
      .filter((name) => name.endsWith('.yaml'))
      .map((name) => {
        const doc = parse(readFileSync(new URL(name, dir), 'utf8')) as PresetDoc
        return [doc.name, doc] as const
      }),
  ),
)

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

const TEN = ['edit', 'find', 'grep', 'job_kill', 'job_list', 'job_output', 'ls', 'read', 'shell', 'write']

/** Said only by the edit text of a recipe that groups related changes. */
const GROUPED = 'Put several edits to one file in one call.'

type Script = ConstructorParameters<typeof ScriptedProvider>[0]['scripts']

async function open(scripts: Script, more: Record<string, PresetDoc> = {}, workspaceRoot?: string) {
  const dataDir = mkdtempSync(join(tmpdir(), 'agnes-minimal-tools-'))
  roots.push(dataDir)
  const { base, ...product } = { ...docs, ...more }
  const models = [fakeModel({ route: 'gw', id: 'm1' })]
  const provider = new ScriptedProvider({ models, scripts })
  const { host } = await createTestHost({
    dataDir,
    ...(workspaceRoot ? { workspaceRoot } : {}),
    allowed: Object.keys(product).filter((name) => !name.startsWith('permission-')),
    packageDirs: { '@agnes/base': fileURLToPath(new URL('../../base', import.meta.url)) },
    packages: {
      '@agnes/base': { presets: { base: base as PresetDoc }, sandboxImplementation, sandboxWorkspaceProbe },
      '@agnes/code': { presets: product, runtimes },
    },
    sandboxSeam: createSandboxSeam(),
    // Folded output must produce a valid artifact locator that read can reopen.
    seamFactories: { artifacts: baseSeamFactories.artifacts },
    disableSessionTitle: true,
    // A recipe names no model, so switching to one needs the deployment's own list to resolve it.
    profileInputs: {
      user: {
        name: 'local-dev',
        provider: {
          package: '@agnes/ai',
          routes: [{ route: 'gw', api: 'openai-completions', baseUrl: 'https://example.invalid/v1', models }],
        },
      },
    },
    provider,
  })
  const run = async (session: Awaited<ReturnType<typeof host.createSession>>, text: string, attrs = {}) => {
    await session.enqueue('next-turn', {
      content: [{ type: 'text', text }],
      actor: { ...session.d.actor, attrs },
      kind: 'prompt',
    })
    return session.run({ until: 'turn-end', signal: new AbortController().signal })
  }
  return { host, dataDir, provider, run }
}

const toolNames = (request: { tools: readonly { name: string }[] } | undefined) =>
  request?.tools.map((tool) => tool.name).sort()

function lastRequest(provider: ScriptedProvider) {
  const request = provider.calls.at(-1)
  if (!request) throw new Error('no request was sent')
  return request
}

/** A tool whose result is outside text, as a plugin or an MCP server adds one. */
const pluginTool = (name: string, text: string): ToolDef => ({
  name,
  description: 'Added by a plugin',
  parameters: Type.Object({}),
  meta: {
    isReadOnly: true,
    isDestructive: false,
    isConcurrencySafe: true,
    isOpenWorld: true,
    replay: 'safe',
    costHint: {},
    deferLoading: false,
    requiresApproval: 'never',
  },
  execute: async () => ({ content: [{ type: 'text', text }] }),
})

it('offers the minimal recipe its ten tools and nothing a plugin adds', async () => {
  const { host, dataDir, provider, run } = await open([
    call('web_fetch', { url: 'https://example.invalid/' }),
    call('from_plugin', {}),
    finish,
  ])
  try {
    const session = await host.createSession({ cwd: dataDir, preset: 'minimal', permission: 'full-access' })
    session.currentTools().add(pluginTool('from_plugin', 'ran'), { source: 'test/plugin', trust: 'trusted' })
    expect(await run(session, 'Fetch a page.')).toMatchObject({ reason: 'completed' })
    expect(provider.calls.map(toolNames)).toEqual([TEN, TEN, TEN])
    expect(toolNames(session.toolCatalog())).toEqual(TEN)
    for (const request of provider.calls)
      expect(request.system).not.toMatch(/\b(?:tool_search|tool_describe|ask_user_question|web_search)\b/)
    // A model that asks for a tool it was not shown is told there is none, and nothing runs.
    const results = JSON.stringify(await session.scan({ type: 'tool/result', toSeq: session.lastSeq }))
    expect(results).toContain('unknown tool web_fetch')
    expect(results).toContain('unknown tool from_plugin')
    expect(results).not.toContain('"ran"')
  } finally {
    await host.close()
  }
})

// A plugin that adds a tool also describes it in a context hook, and asks first whether it is offered.
// `auto` defers here: the built-in tools of the standard recipe already reach the limit for listing it.
it.each([
  ['standard', 'listed', false, true],
  ['standard', 'deferred', 'auto', true],
  ['minimal', 'listed', false, false],
  ['minimal', 'deferred', 'auto', false],
] as const)(
  'tells a context hook whether %s offers a tool added as %s',
  async (preset, how, defer, offered) => {
    const { host, dataDir, provider, run } = await open([call('ls', { path: '.' }), finish])
    try {
      const session = await host.createSession({ cwd: dataDir, preset, permission: 'full-access' })
      const tool = pluginTool('browser', 'ran')
      session
        .currentTools()
        .add(
          { ...tool, meta: { ...tool.meta, deferLoading: defer } },
          { source: 'test/plugin', trust: 'trusted' },
        )
      const answers: unknown[] = []
      const { hooks } = session
      const asking =
        (send: typeof hooks.context): typeof hooks.context =>
        (sections, offersTool) => {
          answers.push(offersTool?.('browser'))
          return send(sections, offersTool)
        }
      vi.spyOn(session, 'hooks', 'get').mockReturnValue(
        new Proxy(hooks, {
          get(target, key) {
            if (key === 'context') return asking(target.context)
            if (key === 'refreshContext' && target.refreshContext) return asking(target.refreshContext)
            return Reflect.get(target, key)
          },
        }),
      )
      expect(await run(session, 'Look around.')).toMatchObject({ reason: 'completed' })
      const listed = offered && how === 'listed'
      expect(provider.calls.map((request) => toolNames(request)?.includes('browser'))).toEqual([
        listed,
        listed,
      ])
      expect(answers).toEqual([offered, offered])
    } finally {
      await host.close()
    }
  },
)

it.each(['read-only', 'workspace-write', 'full-access'] as const)(
  'leaves what the ten tools may do to the permission (%s)',
  async (permission) => {
    const denied = permission === 'read-only'
    // Under workspace-write a command waits for a person, so only the other two run one.
    const command = permission !== 'workspace-write' && process.platform !== 'win32'
    // Not the data folder of AGH: a sandbox hides that one from the tools. A folder below one of our own,
    // since Windows refuses a workspace whose inherited permissions differ from those of its parent.
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'agnes-minimal-work-')))
    roots.push(base)
    const cwd = join(base, 'work')
    mkdirSync(cwd)
    const { host, run } = await open(
      [
        call('write', { path: 'made.txt', content: 'made by write' }),
        ...(command ? [call('shell', { command: 'echo made > by-shell.txt' })] : []),
        call('ls', { path: '.' }),
        call('find', { path: '.', pattern: '*.txt' }),
        call('read', { path: 'hay.txt' }),
        call('grep', { pattern: 'needle', path: '.' }),
        finish,
      ],
      {},
      cwd,
    )
    try {
      writeFileSync(join(cwd, 'hay.txt'), 'one needle here\n')
      const session = await host.createSession({ cwd, preset: 'minimal', permission })
      expect(await run(session, 'Write and search.')).toMatchObject({ reason: 'completed' })
      const results = await session.scan({ type: 'tool/result', toSeq: session.lastSeq })
      expect(existsSync(join(cwd, 'made.txt'))).toBe(!denied)
      expect(existsSync(join(cwd, 'by-shell.txt'))).toBe(command && !denied)
      if (denied) expect(JSON.stringify(results[0]?.data)).toContain('E_FS_DENIED')
      const searches = results.slice(-4).map((row) => JSON.stringify(row.data))
      expect(searches).toEqual([
        expect.stringContaining('hay.txt'),
        expect.stringContaining('hay.txt'),
        expect.stringContaining('one needle here'),
        expect.stringContaining('one needle here'),
      ])
    } finally {
      await host.close()
    }
  },
)

it('lets one command run for thirty minutes under minimal only, and leaves other limits as they are', async () => {
  const { host, dataDir } = await open([finish])
  try {
    const limits = async (preset: string) => {
      const session = await host.createSession({ key: `limits-${preset}`, cwd: dataDir, preset })
      return session.preset.tools.timeouts
    }
    const [minimal, standard] = [await limits('minimal'), await limits('standard')]
    expect(minimal).toEqual({ ...standard, shell: 1_800_000 })
    expect(standard.shell).toBe(600_000)
  } finally {
    await host.close()
  }
})

it('changes the request, not the history or the permission, when a session switches recipe', async () => {
  const { host, dataDir, provider, run } = await open([call('from_outside', {}), finish])
  try {
    const session = await host.createSession({ cwd: dataDir, preset: 'standard', permission: 'full-access' })
    session
      .currentTools()
      .add(pluginTool('from_outside', 'a line from outside'), { source: 'test/plugin', trust: 'trusted' })
    await run(session, 'Look outside.')
    const history = await session.scan({ toSeq: session.lastSeq })
    const permission = session.permissionContext.policy
    const last = () => {
      const request = lastRequest(provider)
      return {
        tools: toolNames(request),
        shell: request.tools.find((tool) => tool.name === 'shell')?.description ?? '',
        edit: request.tools.find((tool) => tool.name === 'edit')?.description ?? '',
        system: request.system,
        outside: JSON.stringify(
          request.messages.find((message) => JSON.stringify(message).includes('a line from outside')),
        ),
      }
    }
    await run(session, 'And again.')
    const before = last()
    expect(before.outside).toContain('<untrusted id=')

    await host.setSessionPreset(session.key, 'minimal')
    expect(await run(session, 'Under the other recipe.')).toMatchObject({ reason: 'completed' })
    const minimal = last()
    expect(minimal.tools).toEqual(TEN)
    expect(minimal.outside).toContain('a line from outside')
    expect(minimal.outside).not.toContain('<untrusted')
    expect(minimal.system).toContain('Outside content.')
    expect(minimal.system).not.toContain('tool_search')
    expect(minimal.shell.length).toBeLessThan(before.shell.length / 2)
    expect(before.edit).toContain(GROUPED)
    expect(minimal.edit).toContain('Pass old_string/new_string for one edit')
    expect(session.permissionContext.policy).toBe(permission)
    expect((await session.scan({ toSeq: session.lastSeq })).slice(0, history.length)).toEqual(history)

    await host.setSessionPreset(session.key, 'standard')
    await run(session, 'And back.')
    expect(last()).toEqual(before)
  } finally {
    await host.close()
  }
})

it('gives each session the edit text of its own recipe, not that of the recipe the Host starts with', async () => {
  const { host, dataDir, provider, run } = await open([finish])
  try {
    // The Host also sends small requests of its own, which offer no tools.
    const edit = () =>
      provider.calls
        .findLast((request) => request.tools.length > 0)
        ?.tools.find(({ name }) => name === 'edit')?.description
    const text = async (preset: string) => {
      const session = await host.createSession({ key: `edit-${preset}`, cwd: dataDir, preset })
      expect(await run(session, 'Say done.')).toMatchObject({ reason: 'completed' })
      return { session, text: edit() }
    }
    const { session, text: standard } = await text('standard')
    const { text: channel } = await text('channel')
    expect(standard).toContain(GROUPED)
    expect(channel).toContain('and the edits are applied in the order given')
    expect(channel).not.toContain(GROUPED)

    await host.setSessionPreset(session.key, 'channel')
    await run(session, 'Under the other recipe.')
    expect(edit()).toBe(channel)
    await host.setSessionPreset(session.key, 'standard')
    await run(session, 'And back.')
    expect(edit()).toBe(standard)
  } finally {
    await host.close()
  }
})

it.each(['standard', 'minimal'] as const)('shows changed lines only when enabled over %s', async (base) => {
  const replace = (from: string, to: string) =>
    call('edit', { path: 'a.txt', old_string: from, new_string: to })
  const { host, dataDir, run } = await open(
    [replace('one', 'two'), finish, replace('two', 'three'), finish, replace('three', 'four'), finish],
    { echoing: { name: 'echoing', extends: base, tools: { edit_echo: true } } },
  )
  try {
    writeFileSync(join(dataDir, 'a.txt'), 'one\nlast\n')
    const session = await host.createSession({ cwd: dataDir, preset: base, permission: 'full-access' })
    const texts: unknown[] = []
    for (const preset of [base, 'echoing', base]) {
      await host.setSessionPreset(session.key, preset)
      expect(await run(session, 'Edit.')).toMatchObject({ reason: 'completed' })
      const results = await session.scan({ type: 'tool/result', toSeq: session.lastSeq })
      const data = results.at(-1)?.data as { content: { text: string }[] } | undefined
      texts.push(data?.content.map((block) => block.text))
    }
    const plain = 'applied 1 edit(s) to a.txt (+0 lines)'
    const header =
      'The file now reads as follows around the change (line number, tab, text); there is no need to read it again:'
    expect(texts).toEqual([[plain], [`${plain}\n${header}\n1\tthree\n2\tlast`], [plain]])
    expect(readFileSync(join(dataDir, 'a.txt'), 'utf8')).toBe('four\nlast\n')
  } finally {
    await host.close()
  }
})

it.skipIf(process.platform === 'win32')(
  'folds recoverable logs only for presets that request it and expands job history on demand',
  async () => {
    let original = ''
    const shell = () => call('shell', { command: 'cat progress.txt', persistent: false })
    const { host, dataDir, provider, run } = await open(
      [
        shell(),
        finish,
        shell(),
        finish,
        shell(),
        finish,
        shell(),
        finish,
        call('job_list', {}),
        call('job_list', { includeHistory: true }),
        finish,
        () => call('read', { path: original }),
        finish,
      ],
      { folded: { name: 'folded', extends: 'standard', tools: { collapse_repeated_output: true } } },
    )
    try {
      const log =
        Array.from({ length: 160 }, (_, i) => `building module ${i}\n`).join('') + 'error: final diagnostic\n'
      writeFileSync(join(dataDir, 'progress.txt'), log)
      const session = await host.createSession({
        cwd: dataDir,
        preset: 'standard',
        permission: 'full-access',
      })
      const results = async () =>
        (await session.scan({ type: 'tool/result', toSeq: session.lastSeq })).map(({ data }) =>
          (data as { content: { text: string }[] }).content.map((block) => block.text).join(''),
        )
      for (const preset of ['standard', 'folded', 'minimal', 'standard']) {
        await host.setSessionPreset(session.key, preset)
        expect(await run(session, 'Show the output.')).toMatchObject({ reason: 'completed' })
        const latest = (await results()).at(-1)!
        expect(latest, preset).toContain('error: final diagnostic')
        if (preset === 'standard') {
          expect(latest).toContain(log.trimEnd())
          expect(latest).not.toContain('repeated output collapsed')
        } else {
          expect(latest).toContain('repeated output collapsed')
          original = latest.match(/artifact:\/\/[0-9a-f]{64}\?size=\d+/)?.[0] ?? ''
          expect(original).not.toBe('')
          expect(latest).not.toContain('building module 60\n')
          expect(latest).toContain('building module 159')
        }
      }
      expect(await run(session, 'Inspect the completed jobs.')).toMatchObject({ reason: 'completed' })
      const [brief, history] = (await results()).slice(-2)
      expect(brief).not.toContain('cat progress.txt')
      expect(history?.match(/cat progress\.txt/g)).toHaveLength(4)
      expect(lastRequest(provider).tools.find((t) => t.name === 'job_list')?.parameters).toMatchObject({
        properties: { includeHistory: { type: 'boolean' } },
      })
      expect(await run(session, 'Read the original.')).toMatchObject({ reason: 'completed' })
      expect((await results()).at(-1)).toContain('building module 60\n')
    } finally {
      await host.close()
    }
  },
)

it('asks an unattended minimal run for its result only, and a watched one as before', async () => {
  const { host, dataDir, provider, run } = await open([finish])
  try {
    const session = await host.createSession({ cwd: dataDir, preset: 'minimal', permission: 'full-access' })
    const shown = () => {
      const request = lastRequest(provider)
      const shell = request.tools.find((tool) => tool.name === 'shell')?.parameters as {
        properties: Record<string, unknown>
      }
      // Prior live notes stay in history. Only the last revision applies to this turn.
      const current = request.messages
        .filter((message) => message.role === 'user')
        .flatMap((message) => message.content)
        .findLast((block) => block.type === 'text' && block.text.includes('core:unattended-run\n'))
      return {
        described: 'description' in shell.properties,
        note: current?.type === 'text' ? current.text : '',
      }
    }
    await run(session, 'Watched.')
    expect(shown()).toEqual({ described: true, note: '' })
    await run(session, 'Unwatched.', { interaction: 'unattended' })
    expect(shown()).toEqual({ described: false, note: expect.stringContaining('Do not recount the steps') })
    await host.setSessionPreset(session.key, 'standard')
    expect(await run(session, 'Unwatched again.', { interaction: 'unattended' })).toMatchObject({
      reason: 'completed',
    })
    expect(shown()).toEqual({ described: true, note: expect.stringContaining('summarize the actions') })
    expect(shown().note).not.toContain('Do not recount the steps')
    expect(toolNames(lastRequest(provider))).not.toContain('ask_user_question')
    await run(session, 'Watched again.')
    expect(shown().note).toContain('This context item no longer applies.')
    expect(toolNames(lastRequest(provider))).toContain('ask_user_question')
  } finally {
    await host.close()
  }
})
