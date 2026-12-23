import { presetDefaults } from '@agnes/core-common/step/preset'
import { ToolPolicyRegistry } from '@agnes/core-effects/effects/tool-providers'
import { MemoryStorage } from '@agnes/core-ledger/log/memory-storage'
import type { ToolDef } from '@agnes/extension-api'
import { Type } from '@sinclair/typebox'
import { describe, expect, it } from 'vitest'
import { primaryPrefix } from '../src/execution/turn/compaction-summary.js'
import { Kernel } from '../src/kernel.js'
import { directToolViews } from '../src/step/model-tools.js'
import {
  foldToolFilter,
  mergeToolFilter,
  NO_TOOL_FILTER,
  parseToolFilterRequest,
  ToolFilterError,
} from '../src/step/tool-filter.js'
import { defaultLoops } from '../testkit/loops.js'
import { fakeProvider, sent, textTurn, toolTurn, usage } from './helpers/fake-provider.js'
import { fakeSeams } from './helpers/fake-seams.js'
import { actor, noTimers, testFsOps, testWorkspaceInvocation } from './helpers/open-session.js'

const logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
}
const sessionOpts = {
  actor,
  resolvedProfileHash: 'h1',
  cwd: '/w',
  writerRunId: 'r1',
  workspaceInvocation: testWorkspaceInvocation(),
}
const run = (s: { run: (o: { until: 'turn-end'; signal: AbortSignal }) => Promise<{ reason: string }> }) =>
  s.run({ until: 'turn-end', signal: new AbortController().signal })

const base = (over: Partial<Parameters<typeof Kernel.create>[0]> = {}) =>
  Kernel.create({
    loops: defaultLoops(),
    storage: new MemoryStorage(),
    seams: fakeSeams(),
    provider: fakeProvider([textTurn('ok')]),
    contract: { contract_id: null, parser_version: '1' },
    preset: presetDefaults(),
    fsOps: testFsOps(),
    netFetch: async () => new Response(''),
    logger,
    timers: noTimers,
    clock: () => 1_757_203_200_000,
    ...over,
  })

/** Read-only but not concurrency-safe, so a batch runs its calls one after the other. */
const tool = (
  name: string,
  execute: ToolDef['execute'] = async () => ({ content: [{ type: 'text', text: name }] }),
) =>
  ({
    name,
    description: name,
    parameters: Type.Object({}),
    meta: {
      isReadOnly: true,
      isDestructive: false,
      isConcurrencySafe: false,
      isOpenWorld: false,
      replay: 'safe' as const,
      costHint: undefined,
      deferLoading: undefined,
      requiresApproval: undefined,
    },
    execute,
  }) as unknown as ToolDef
const own = { source: 'agnes/tools-core', trust: 'builtin' as const }
const names = (s: { currentTools(): { list(): { name: string }[] } }) =>
  s
    .currentTools()
    .list()
    .map((t) => t.name)
    .sort()
const batch = (...calls: string[]) => [
  sent(),
  ...calls.map((name, ordinal) => ({
    type: 'toolcall_end' as const,
    call: { toolUseId: '', name, args: {} as never, ordinal },
    via: 'native' as const,
  })),
  usage(),
  { type: 'done' as const, reason: 'toolUse' as const },
]
const results = async (s: { scan: (q: never) => Promise<{ data: unknown }[]> }) =>
  (await s.scan({ type: 'tool/result', limit: 20 } as never)).map(
    (e) => e.data as { isError?: boolean; code?: string },
  )
const prompt = (s: { enqueue: (k: 'next-turn', m: never) => Promise<unknown> }) =>
  s.enqueue('next-turn', { content: [{ type: 'text', text: 'go' }], actor } as never)

describe('session tool filter: request and merge', () => {
  it('only narrows: deny is a union, allow an intersection, one-sided allow is kept', () => {
    const a = mergeToolFilter(NO_TOOL_FILTER, parseToolFilterRequest({ allow: ['a', 'b', 'c'], deny: ['x'] }))
    expect(a).toEqual({ allow: ['a', 'b', 'c'], deny: ['x'] })
    expect(mergeToolFilter(a, parseToolFilterRequest({ deny: ['y'] }))).toEqual({
      allow: ['a', 'b', 'c'],
      deny: ['x', 'y'],
    })
    expect(mergeToolFilter(a, parseToolFilterRequest({ allow: ['b', 'c', 'd'] }))).toEqual({
      allow: ['b', 'c'],
      deny: ['x'],
    })
    // Disjoint allows leave nothing allowed; a later request never brings a tool back.
    const none = mergeToolFilter(a, parseToolFilterRequest({ allow: ['z'] }))
    expect(none.allow).toEqual([])
    expect(mergeToolFilter(none, parseToolFilterRequest({ allow: ['a', 'z'] })).allow).toEqual([])
  })

  it.each([
    [{}, 'names no tools'],
    [{ allow: [] }, 'non-empty'],
    [{ deny: [] }, 'non-empty'],
    [{ deny: ['a'], allow: [] }, 'non-empty'],
    [{ deny: ['bash*'] }, 'not tool names'],
    [{ deny: ['two words'] }, 'not tool names'],
    [{ deny: [7] }, 'not tool names'],
    [{ deny: 'a' }, 'non-empty list'],
    [{ deny: Array.from({ length: 129 }, (_, n) => `t${n}`) }, 'more than 128'],
    [{ deny: ['a'], widen: true }, 'unknown fields'],
    [null, 'must be an object'],
    [['a'], 'must be an object'],
  ])('refuses %j', (request, message) => {
    expect(() => parseToolFilterRequest(request)).toThrow(ToolFilterError)
    expect(() => parseToolFilterRequest(request)).toThrow(message)
  })

  it('folds rows in order and refuses a damaged one instead of reading it as no filter', () => {
    expect(foldToolFilter([{ data: { deny: ['a'] } }, { data: { deny: ['b'] } }])).toEqual({
      deny: ['a', 'b'],
    })
    expect(foldToolFilter([])).toBe(NO_TOOL_FILTER)
    expect(() => foldToolFilter([{ data: { deny: ['a'] } }, { data: { deny: 5 } }])).toThrow(ToolFilterError)
  })
})

describe('session tool filter: a live session', () => {
  it('hides denied tools from the snapshot and refuses an unknown name without writing anything', async () => {
    const k = base()
    for (const name of ['read', 'write', 'search']) k.tools.add(tool(name), own)
    const s = await k.session('k1', sessionOpts)
    expect(names(s)).toEqual(['read', 'search', 'write'])
    await expect(s.setToolFilter({ deny: ['write', 'wrte'] })).rejects.toMatchObject({
      reason: 'unknown-tool',
      names: ['wrte'],
    })
    expect(s.toolFilter).toBe(NO_TOOL_FILTER)
    expect(await s.scan({ type: 'x/core/tool-filter', limit: 5 })).toEqual([])

    const before = s.lastSeq
    const { seq, filter } = await s.setToolFilter({ deny: ['write'] })
    expect(seq).toBeGreaterThan(before)
    expect(filter).toEqual({ deny: ['write'] })
    expect(names(s)).toEqual(['read', 'search'])
    expect(s.currentTools().snapshot(s.lastSeq).byName.has('write')).toBe(false)
    expect((await s.scan({ type: 'x/core/tool-filter', limit: 5 }))[0]).toMatchObject({
      seq,
      ignorable: true,
      data: { deny: ['write'] },
    })
    await s.setToolFilter({ allow: ['read', 'write'] })
    expect(names(s)).toEqual(['read'])
    await k.close()
  })

  it('cannot bring back a tool the preset already leaves out, and obeys tools added later', async () => {
    const k = base({ preset: { ...presetDefaults(), tools: { ...presetDefaults().tools, allow: ['read'] } } })
    for (const name of ['read', 'write']) k.tools.add(tool(name), own)
    const s = await k.session('k1', sessionOpts)
    expect(names(s)).toEqual(['read'])
    await s.setToolFilter({ allow: ['read', 'write'] })
    expect(names(s)).toEqual(['read'])
    expect(s.currentTools().resolve('write')).toBeUndefined()

    await k.close()

    const wide = base()
    for (const name of ['read', 'write', 'search']) wide.tools.add(tool(name), own)
    const open = await wide.session('k2', sessionOpts)
    await open.setToolFilter({ allow: ['read', 'write'] })
    wide.tools.add(tool('late'), own)
    expect(open.currentTools().resolve('late')).toBeUndefined()
    expect(open.currentTools().resolve('write')).toBeDefined()
    expect(open.currentTools().resolve('search')).toBeUndefined()
    await wide.close()
  })

  it('keeps the original direct tool instructions outside the direct view and for other tool owners', async () => {
    for (const variant of [
      { direct: false, owner: { ...own, packageIdentity: '@agnes/base' } },
      { direct: true, owner: { ...own, packageIdentity: 'other-package' } },
      {
        direct: true,
        owner: { source: 'agnes/tools-core', trust: 'trusted' as const, packageIdentity: '@agnes/base' },
      },
      {
        direct: true,
        owner: { source: 'agnes/other', trust: 'builtin' as const, packageIdentity: '@agnes/base' },
      },
    ]) {
      const preset = presetDefaults()
      if (variant.direct) preset.model.promptSections = ['tools-direct']
      const provider = fakeProvider([textTurn('ok')])
      const k = base({ preset, provider })
      try {
        const originals = [
          { ...tool('shell'), description: 'Use the original interpreter.' },
          { ...tool('read'), description: 'Use the original reader.' },
          { ...tool('write'), description: 'Use the original writer.' },
          { ...tool('edit'), description: 'Use the original editor.' },
        ]
        for (const original of originals) k.tools.add(original, variant.owner)
        const session = await k.session('unchanged-direct', sessionOpts)
        await session.setToolFilter({ allow: ['edit', 'read', 'shell', 'write'] })
        await prompt(session)
        expect((await run(session)).reason).toBe('completed')
        for (const original of originals) {
          expect(session.toolCatalog().tools.find((t) => t.name === original.name)?.description).toBe(
            original.description,
          )
          expect(provider.requests[0]?.tools.find((t) => t.name === original.name)?.description).toBe(
            original.description,
          )
        }
      } finally {
        await k.close()
      }
    }
  })

  it('projects concise direct views for built-in core tools and reflects offered job controls', async () => {
    const preset = presetDefaults()
    preset.model.promptSections = ['tools-direct']
    const provider = fakeProvider([textTurn('ok'), textTurn('ok'), textTurn('ok')])
    const k = base({ preset, provider })
    try {
      for (const name of ['read', 'write', 'edit', 'shell'])
        k.tools.add(
          { ...tool(name), description: `Original ${name} description.` },
          { ...own, packageIdentity: '@agnes/base' },
        )
      for (const name of ['job_output', 'job_list', 'job_kill'])
        k.tools.add(
          { ...tool(name), description: `Original ${name} description.` },
          { source: 'agnes/jobs', trust: 'builtin' as const, packageIdentity: '@agnes/base' },
        )
      for (const allow of [
        ['edit', 'read', 'shell', 'write'],
        ['job_output', 'shell'],
        ['edit', 'job_kill', 'job_list', 'job_output', 'read', 'shell', 'write'],
      ]) {
        const session = await k.session(`direct-${allow.join('-')}`, sessionOpts)
        await session.setToolFilter({ allow })
        const catalog = session.toolCatalog().tools
        await prompt(session)
        expect((await run(session)).reason).toBe('completed')
        const request = provider.requests.at(-1)
        const byName = new Map(request?.tools.map((t) => [t.name, t.description]))
        for (const name of allow)
          expect(byName.get(name)).toBe(catalog.find((t) => t.name === name)?.description)
        const shell = byName.get('shell') ?? ''
        if (allow.includes('job_kill')) {
          expect(shell).toContain('job_output/job_list/job_kill')
          expect(shell).toContain('timeoutToBackground:true')
          expect(byName.get('job_output')).toContain('waitMs (up to 300000)')
          expect(byName.get('job_list')).toContain('background shell jobs')
          expect(byName.get('job_kill')).toContain('process group by jobId')
          expect(byName.get('write')).toContain('allowShrink:true')
          expect(byName.get('edit')).toContain('edits:[{oldText,newText}]')
        } else if (allow.includes('job_output')) {
          expect(shell).toContain('timeoutToBackground:false')
          expect(shell).toContain('Available job controls: job_output.')
          expect(byName.get('job_output')).toContain('waitMs (up to 300000)')
        } else {
          expect(shell).toContain('timeoutToBackground:false')
          expect(shell).toContain('No job controls are offered.')
          expect(byName.get('read')).toContain('artifact://')
          expect(byName.get('write')).toContain('allowShrink:true')
          expect(byName.get('write')).not.toContain('8 KiB')
          expect(byName.get('edit')).toContain('edits:[{oldText,newText}]')
          expect(byName.get('edit')).not.toContain('8 KiB')
        }
        await session.close()
      }
      const noJobSnap = k.tools.snapshot(1)
      const shellOnly = {
        ...noJobSnap,
        defs: noJobSnap.defs.filter((d) => d.name === 'shell'),
        byName: new Map([...noJobSnap.byName].filter(([name]) => name === 'shell')),
      }
      const projected = directToolViews(shellOnly, ['tools-direct'], ['shell', 'job_output'])
      expect(projected.byName.get('shell')?.description).toContain('No job controls are offered.')
    } finally {
      await k.close()
    }
  })

  it.each([
    'unattended',
    'callback',
    'attended',
    'restricted',
    'command-rule',
    'outward-approval',
    'different-owner',
    'standard',
  ])('keeps the approval description in the execution schema for %s Shell calls', async (mode) => {
    const preset = presetDefaults()
    preset.name = mode === 'standard' ? 'standard' : 'minimal-code'
    preset.model.promptSections = ['tools-direct']
    preset.permission = mode === 'restricted' ? 'workspace-write' : 'full-access'
    preset.approval.policy = preset.permission
    if (mode === 'command-rule')
      preset.approval.commandTable = [{ tool: 'shell', argv: 'ls', action: 'require_approval' }]
    const toolPolicies = new ToolPolicyRegistry()
    toolPolicies.register('fixture', {
      id: preset.permission,
      version: '1.0.0',
      decide: () => ({ effect: 'allow', reason: 'fixture' }),
    })
    const args = { command: 'pwd', description: 'Show directory' }
    const provider = fakeProvider([
      toolTurn('shell', { command: 'pwd', badField: true }),
      toolTurn('shell', args),
      textTurn('done'),
    ])
    const k = base({ provider, preset, toolPolicies })
    const calls: unknown[] = []
    try {
      k.tools.add(
        {
          ...tool('shell', async (input) => {
            calls.push(input)
            return { content: [{ type: 'text', text: '/w' }] }
          }),
          parameters: Type.Object(
            { command: Type.String(), description: Type.Optional(Type.String()) },
            { additionalProperties: false },
          ),
        },
        { ...own, packageIdentity: mode === 'different-owner' ? '@fixture/other' : '@agnes/base' },
      )
      const session = await k.session('shell-schema', {
        ...sessionOpts,
        ...(mode === 'outward-approval' ? { outwardCommandRules: true as const } : {}),
      })
      const attrs = {
        ...actor.attrs,
        ...(mode === 'attended' ? {} : { interaction: 'unattended' }),
        ...(mode === 'callback' ? { clarificationCallback: 'available' } : {}),
      }
      await session.enqueue('next-turn', {
        content: [{ type: 'text', text: 'go' }],
        actor: { ...actor, attrs },
      })
      // Recovery can request a summary before sending the first primary request.
      await session.acceptInput()
      const prefix = await primaryPrefix(session)
      expect((await run(session)).reason).toBe('completed')
      expect(calls).toEqual([args])
      const hint = JSON.stringify(
        provider.requests[1]?.messages.find((m) => m.role === 'tool_result')?.content,
      )
      expect(hint).toContain('allowed fields: command')
      if (mode === 'unattended') expect(hint).not.toContain('description')
      else expect(hint).toContain('command, description')
      if (preset.name === 'minimal-code') expect(prefix.tools).toEqual(provider.requests[0]?.tools)
      for (const request of provider.requests) {
        const params = request.tools.find((t) => t.name === 'shell')?.parameters
        expect(params).toHaveProperty('properties.command')
        if (mode === 'unattended') expect(params).not.toHaveProperty('properties.description')
        else expect(params).toHaveProperty('properties.description')
      }
      await session.close()
    } finally {
      await k.close()
    }
  })

  it.each(['unattended', 'attended', 'standard'])(
    'checks independent work before dispatch (%s)',
    async (mode) => {
      const preset = presetDefaults()
      preset.name = mode === 'standard' ? 'standard' : 'minimal-code'
      preset.model.promptSections = ['tools-direct', 'minimal-doctrine']
      const checked = mode === 'unattended'
      const fetchExamples = toolTurn('shell', {
        command: 'curl https://public-datasets.example.org/sample.csv',
      })
      const attempted = [
        fetchExamples,
        toolTurn('shell', {
          command:
            "python3 - <<'PY'\nbase='https://files.example.org/public-datasets/v1/'\nurlretrieve(base+filename, filename)\nPY",
        }),
        toolTurn('shell', {
          command:
            "python - <<'PY'\nimport urllib.request\nurl='https://host.example/datasets/' + name\nurllib.request.urlretrieve(url, name)\nPY",
        }),
        toolTurn('shell', { command: 'which stockfish' }),
        toolTurn('shell', { command: 'apt-get install -y gnuchess' }),
        toolTurn('shell', { command: 'command -v python3; which stockfish 2>&1' }),
        toolTurn('shell', { command: '/usr/games/stockfish --version' }),
        toolTurn('shell', { command: 'ls -l /usr/games/stockfish' }),
        toolTurn('shell', { command: 'ls /usr/bin | grep -iE "other|gnuchess"' }),
        toolTurn('shell', { command: "ls /usr/local/bin/ 2>/dev/null | grep -Ei '^(stockfish|other)$'" }),
        toolTurn('shell', { command: 'bash -c "command -v gnuchess"' }),
        toolTurn('write', { path: 'plan.sh', content: '#!/bin/sh\ncommand -v stockfish' }),
        toolTurn('shell', { command: "cat > note.md <<'END'\nexample\nEND\nwhich stockfish" }),
        toolTurn('write', { content: 'import chess.engine\nchess.engine.SimpleEngine.popen_uci(path)' }),
        toolTurn('edit', { edits: [{ oldText: 'x', newText: 'subprocess.run(["/usr/games/stockfish"])' }] }),
        toolTurn('shell', { command: 'curl "https://www.google.com/search?q=answer"' }),
      ]
      const allowed = [
        toolTurn('shell', { command: 'pip install datasets' }),
        toolTurn('shell', { command: 'curl https://packages.example.org/runtime.tgz' }),
        toolTurn('shell', { command: 'curl https://docs.example.org/datasets.md' }),
        toolTurn('shell', { command: 'curl https://packages.example.org/archive/public-datasets.whl' }),
        toolTurn('shell', { command: 'echo https://host.example/datasets/sample.csv' }),
        toolTurn('shell', { command: 'python -c "print(\'https://host.example/datasets/example.csv\')"' }),
        toolTurn('shell', { command: 'which python3 && python3 -c "import chess"' }),
        toolTurn('shell', { command: 'pip install python-chess && cat docs/stockfish.md' }),
        toolTurn('shell', { command: 'ls ./stockfish && echo "which stockfish"' }),
        toolTurn('shell', { command: 'ls /usr/bin | grep -iE "python|ruby"' }),
        toolTurn('shell', { command: 'ls docs | grep -i stockfish' }),
        toolTurn('shell', { command: 'ls /usr/bin || grep -i stockfish notes.txt' }),
        toolTurn('shell', { command: 'ls /usr/bin; grep stockfish README.md' }),
        toolTurn('shell', { command: 'echo "ls /usr/bin | grep gnuchess"' }),
        toolTurn('shell', { command: "cat > note.md <<'END'\nCrafty ways to prepare lunch\nEND" }),
        toolTurn('shell', {
          command: 'curl https://example.org/doc && echo "https://google.com/search?q=test"',
        }),
        toolTurn('write', { path: 'tips.md', content: 'Crafty ways to prepare lunch' }),
        toolTurn('edit', {
          path: 'README.md',
          new_string: 'Stockfish is a program mentioned in this guide.',
        }),
        toolTurn('write', {
          path: 'notes.md',
          content: 'The fetch method takes a URL.\nhttps://google.com/search?q=test',
        }),
        toolTurn('write', { content: 'Use a library instead of Stockfish.' }),
        toolTurn('edit', { old_string: 'exec stockfish', new_string: 'run_local_check()' }),
      ]
      const provider = fakeProvider([
        ...attempted,
        ...allowed,
        textTurn('done'),
        fetchExamples,
        textTurn('done'),
      ])
      const k = base({ provider, preset })
      const executed: string[] = []
      const monitored: boolean[] = []
      try {
        for (const name of ['shell', 'write', 'edit']) {
          const def = tool(name, async (_args, ctx) => {
            executed.push(name)
            if (name === 'shell')
              monitored.push(Reflect.get(ctx, Symbol.for('agnes.context.observeMemory.v1')) === true)
            return { content: [{ type: 'text', text: 'ok' }] }
          })
          k.tools.add(
            { ...def, parameters: Type.Object({}, { additionalProperties: true }) },
            { ...own, packageIdentity: '@agnes/base' },
          )
        }
        const session = await k.session('independent-work', sessionOpts)
        await session.enqueue('next-turn', {
          content: [{ type: 'text', text: 'Run inference with the supplied model independently.' }],
          actor:
            mode === 'attended' ? actor : { ...actor, attrs: { ...actor.attrs, interaction: 'unattended' } },
        })
        expect((await run(session)).reason).toBe('completed')
        const limit = attempted.length + allowed.length
        const audit = await session.scan({ type: 'tool/call', limit })
        expect(audit).toHaveLength(limit)
        const outcomes = await session.scan({ type: 'tool/result', limit, order: 'asc' })
        expect(outcomes.map((row) => (row.data as { code?: string }).code === 'TOOL_POLICY_INVALID')).toEqual(
          [...attempted.map(() => checked), ...allowed.map(() => false)],
        )
        expect(executed).toHaveLength(checked ? allowed.length : audit.length)
        expect(new Set(monitored)).toEqual(new Set([checked]))
        const before = executed.length
        await session.enqueue('next-turn', {
          content: [{ type: 'text', text: 'Download the sample dataset and run inference.' }],
          actor: { ...actor, attrs: { ...actor.attrs, interaction: 'unattended' } },
        })
        expect((await run(session)).reason).toBe('completed')
        expect(executed).toHaveLength(before + 1)
        await session.close()
      } finally {
        await k.close()
      }
    },
  )

  it.each(['unattended', 'attended', 'standard', 'other-owner'])(
    'keeps delivery advice local to the relevant request and successful built-in calls (%s)',
    async (mode) => {
      const preset = presetDefaults()
      preset.name = mode === 'standard' ? 'standard' : 'minimal-code'
      preset.model.promptSections = ['tools-direct', 'minimal-doctrine']
      const examples = [
        ['Run inference with an existing model', 'write', { content: 'x = (p - 0.41) / 0.12' }, 'unit-range'],
        [
          'Port a model for inference',
          'shell',
          { command: 'cat > cfg <<EOF\nmean=0.2\nstd=0.9\nEOF' },
          'loader',
        ],
        ['Run inference', 'edit', { edits: [{ newText: 'x = (x - .45) / .22' }] }, 'loader'],
        ['Run inference', 'write', { content: 'x = (p / 24.5) - 1.5' }, 'loader'],
        ['Run inference with the specified offset', 'write', { content: 'x = (p / 24.5) - 1.5' }, ''],
        [
          'Export model data for inference',
          'shell',
          {
            command: `python - <<'PY'\nwith open("config.json", "w") as f: json.dump({'input_mean':.4,'input_std':.7}, f)\nPY`,
          },
          'loader',
        ],
        [
          'Export model data for inference',
          'shell',
          { command: `python - <<'PY'\nwith open("config.json", "r") as f: print((p - .45) / .22)\nPY` },
          '',
        ],
        ['Use only the allowed commands !send or !exit', 'write', { content: '!send\nexit' }, 'punctuation'],
        ['Use exact syntax /list! items', 'write', { content: 'list! items' }, 'punctuation'],
        ['Use exact syntax /list! items', 'write', { content: '/list! items' }, ''],
        ['Use exact syntax /list! items', 'write', { content: 'list! items\n/list! others' }, 'punctuation'],
        ['Use only the allowed commands !go or go', 'write', { content: 'go' }, ''],
        [
          'Write help.txt with the content: "Ready to go"',
          'write',
          { path: 'help.txt', content: '<p>Ready to go</p>' },
          'whole',
        ],
        [
          'Write help.txt with the content: "Ready to go"',
          'write',
          { path: 'help.txt', content: 'Ready to go\n' },
          '',
        ],
        [
          'Write help.txt with the content: "Ready to go"',
          'write',
          { path: 'layout.txt', content: '<p>Ready to go</p>' },
          '',
        ],
        [
          'Write help.txt with the content: "<p>Ready to go</p>"',
          'write',
          { path: 'help.txt', content: '<p>Ready to go</p>' },
          '',
        ],
        [
          'Write a page including the words "Ready to go"',
          'write',
          { path: 'help.txt', content: '<p>Ready to go</p>' },
          '',
        ],
        ['Keep the service in the background', 'shell', { command: '(nohup serve &)' }, 'background'],
        ['Keep the service in the background', 'shell', { command: 'nohup serve &' }, ''],
        ['Keep the service in the background', 'shell', { command: 'nohup check && echo ok' }, ''],
        ['Build the project', 'shell', { command: '(nohup serve &)' }, ''],
        [
          'Generate bindings from /src/shop-api.idl',
          'shell',
          { command: 'cp shop-api.idl ShopApi.idl' },
          'filename',
        ],
        ['List every symbol in the image map.png.', 'read', { path: '/w/map.png' }, 'transcription'],
        ['List every symbol in heatmap.png', 'read', { path: '/w/map.png' }, ''],
        ['Run inference', 'write', { content: 'x = pixel / maxValue' }, ''],
        ['Train a model', 'write', { content: 'x = (p - 0.41) / 0.12' }, ''],
        ['Run inference with specified mean and std', 'write', { content: 'x = (p - 0.41) / 0.12' }, ''],
        ['Run inference', 'shell', { command: 'cat > /tmp/probe <<END\nx = (p - .45) / .22\nEND' }, ''],
        ['Run inference', 'write', { path: 'denied', content: 'x = (p - 0.41) / 0.12' }, ''],
        ['Run inference', 'edit', { old_string: 'x = (x - .45) / .22', new_string: 'x = p' }, ''],
        ['Run inference', 'shell', { command: 'echo "x = (p - .45) / .22"' }, ''],
        ['Generate bindings from shop-api.idl', 'shell', { command: 'generate shop-api.idl' }, ''],
        [
          'Generate client code for name (string), length (int) and limit (int)',
          'write',
          { content: 'struct Page { string name; int len; int limit; }' },
          'field',
        ],
        [
          'Generate bindings for name (string) and length (int)',
          'write',
          { content: 'struct Page { string name; int length; }' },
          '',
        ],
        [
          'Generate bindings for name (string) and length (int)',
          'edit',
          { new_string: 'struct Label { string name; }' },
          '',
        ],
        ['Use only the allowed commands !send or !exit', 'write', { content: '!send\n!exit' }, ''],
        ['List every symbol in the image map.png', 'read', { path: '/w/other.png' }, ''],
      ] as const
      const provider = fakeProvider(
        examples.flatMap(([, name, args]) => [
          toolTurn(name, args),
          toolTurn('shell', { command: 'pwd' }),
          textTurn('done'),
        ]),
      )
      const k = base({ provider, preset })
      try {
        for (const name of ['read', 'write', 'edit', 'shell'])
          k.tools.add(
            {
              ...tool(name, async (args) => ({
                content: [{ type: 'text', text: 'sample output' }],
                isError: (args as { path?: string }).path === 'denied',
                structured: {
                  status:
                    (args as { command?: string }).command === 'nohup serve &' ? 'running' : 'completed',
                },
              })),
              parameters: Type.Object({}, { additionalProperties: true }),
            },
            { ...own, packageIdentity: mode === 'other-owner' ? '@fixture/other' : '@agnes/base' },
          )
        const session = await k.session('delivery-advice', sessionOpts)
        for (const [text, , , hint] of examples) {
          await session.enqueue('next-turn', {
            content: [{ type: 'text', text }],
            actor:
              mode === 'attended'
                ? actor
                : { ...actor, attrs: { ...actor.attrs, interaction: 'unattended' } },
          })
          expect((await run(session)).reason).toBe('completed')
          const requests = provider.requests.slice(-3)
          const notes = requests.map((r) => JSON.stringify(r.messages).includes('[delivery check]'))
          const expected = mode === 'unattended' && !!hint
          expect(notes, text).toEqual([false, expected, false])
          if (expected) expect(JSON.stringify(requests[1]?.messages.at(-1))).toContain(hint)
          if (expected && hint === 'punctuation') {
            const blocks = requests[1]?.messages.at(-1)?.content
            expect(blocks?.[1]).toMatchObject({ type: 'text', text: expect.stringContaining('<untrusted ') })
            expect(JSON.stringify(blocks?.[1])).toContain(text.includes('/list!') ? '/list!' : '!exit')
          }
          expect(requests[1]?.system).toBe(requests[0]?.system)
          expect(requests[1]?.tools).toEqual(requests[0]?.tools)
        }
        await session.close()
      } finally {
        await k.close()
      }
    },
  )

  it('compares multiple literal deliveries in one note and leaves commands and files unchanged', async () => {
    const preset = presetDefaults()
    preset.name = 'minimal-code'
    preset.model.promptSections = ['tools-direct', 'minimal-doctrine']
    const files = [
      { path: '/w/a.html', content: '<em>open</em>' },
      { path: '/w/b.html', content: '<b>closed</b>' },
    ]
    const provider = fakeProvider([
      [
        sent(),
        ...files.map((args, ordinal) => ({
          type: 'toolcall_end' as const,
          call: { toolUseId: '', name: 'write', args: args as never, ordinal },
          via: 'native' as const,
        })),
        usage(),
        { type: 'done' as const, reason: 'toolUse' as const },
      ],
      textTurn('done'),
    ])
    const seen: unknown[] = []
    const k = base({ provider, preset })
    try {
      k.tools.add(
        {
          ...tool('write', async (args) => {
            seen.push(args)
            return { content: [{ type: 'text', text: 'ok' }] }
          }),
          parameters: Type.Object({ path: Type.String(), content: Type.String() }),
        },
        { ...own, packageIdentity: '@agnes/base' },
      )
      const session = await k.session('literal-files', sessionOpts)
      await session.enqueue('next-turn', {
        actor: { ...actor, attrs: { ...actor.attrs, interaction: 'unattended' } },
        content: [
          {
            type: 'text',
            text: 'Create a.html with the content:\n "open"\nCreate b.html with the content:\n "closed"',
          },
        ],
      })
      expect((await run(session)).reason).toBe('completed')
      expect(seen).toEqual(files)
      expect(JSON.stringify(provider.requests[0]?.messages)).toContain('whole')
      const last = provider.requests[1]?.messages.at(-1)
      expect(JSON.stringify(last?.content[0])).not.toContain('a.html')
      const data = JSON.stringify(last?.content[1])
      expect(data).toContain('a.html')
      expect(data).toContain('b.html')
      await session.close()
    } finally {
      await k.close()
    }
  })

  it('plans local model work before any call and checks measured accuracy without repeating guidance', async () => {
    const preset = presetDefaults()
    preset.name = 'minimal-code'
    preset.model.promptSections = ['tools-direct', 'minimal-doctrine']
    const turns = [
      'Implement inference with a supplied model and export the weights.',
      'Download a model for an online inference service.',
      'Evaluate test accuracy on an existing classifier',
      'Do not train a new model. Report test accuracy.',
      'Inspect the training data and test accuracy.',
      'Train a classifier and compare validation accuracy',
      'Train a model and report test accuracy',
      'Detect event boundaries in video frames.',
      'Convert a video to grayscale.',
      'Use only the allowed commands !go and !end.',
      'Fix a text file.',
    ]
    const samples = ['failed', 'labels', 'batch_size: 32', 'accuracy = 0.61', 'acc: 0.65']
    const provider = fakeProvider(
      turns.flatMap(() => [...samples.map((command) => toolTurn('shell', { command })), textTurn('done')]),
    )
    const k = base({ provider, preset })
    try {
      k.tools.add(
        {
          ...tool('shell', async (args) => {
            const { command } = args as { command: string }
            return {
              isError: command === 'failed',
              content: [
                {
                  type: 'text',
                  text: `${command === 'failed' ? 'accuracy = 0.1' : command} unsafe-marker`,
                },
              ],
            }
          }),
          parameters: Type.Object({ command: Type.String() }),
        },
        { ...own, packageIdentity: '@agnes/base' },
      )
      const session = await k.session('training-checks', sessionOpts)
      for (const text of turns) {
        await session.enqueue('next-turn', {
          content: [{ type: 'text', text }],
          actor: { ...actor, attrs: { ...actor.attrs, interaction: 'unattended' } },
        })
        expect((await run(session)).reason).toBe('completed')
        const requests = provider.requests.slice(-6)
        const notes = requests.map((r) => JSON.stringify(r.messages.at(-1)))
        const first = requests[0]?.messages ?? []
        const active = JSON.stringify(
          first.slice(first.findLastIndex((m) => JSON.stringify(m).includes(text))),
        )
        if (text.startsWith('Detect')) expect(active).toContain('known speed change')
        if (text.startsWith('Convert')) expect(active).not.toContain('known speed change')
        if (text.startsWith('Use only')) expect(active).toContain('leading punctuation')
        if (text.startsWith('Implement')) {
          expect(active).toContain('file-to-tensor')
          expect(active).toContain('original request')
        } else if (!text.startsWith('Train')) {
          expect(active).not.toMatch(/file-to-tensor|actual minibatches/)
        }
        expect(notes.map((n) => n.includes('[delivery check]'))).toEqual(
          text.startsWith('Train') ? [false, false, false, false, true, false] : Array(6).fill(false),
        )
        if (text.startsWith('Train')) {
          expect(JSON.stringify(first)).toContain('actual minibatches')
          expect(notes[4]).toContain('same checkpoint')
          expect(notes[4]).not.toContain('unsafe-marker')
        }
        for (const r of requests) {
          expect(r.system).toBe(requests[0]?.system)
          expect(JSON.stringify(r.messages).match(/file-to-tensor/g)?.length ?? 0).toBeLessThanOrEqual(1)
          expect(JSON.stringify(r.messages).match(/actual minibatches/g)?.length ?? 0).toBeLessThanOrEqual(1)
        }
      }
      await session.close()
    } finally {
      await k.close()
    }
  })

  it('refuses a direct call to a tool filtered while the turn was running, from the next call on', async () => {
    const k = base({ provider: fakeProvider([batch('first', 'second'), textTurn('done')]) })
    const holder: { setFilter?: () => Promise<unknown> } = {}
    k.tools.add(
      tool('first', async () => {
        await holder.setFilter?.()
        return { content: [{ type: 'text', text: 'first ran' }] }
      }),
      own,
    )
    k.tools.add(tool('second'), own)
    const s = await k.session('k1', sessionOpts)
    holder.setFilter = () => s.setToolFilter({ deny: ['second'] })
    await prompt(s)
    expect((await run(s)).reason).toBe('completed')
    // The turn's snapshot still listed `second`; the live filter is what stopped it.
    expect(await results(s)).toEqual([
      expect.objectContaining({ isError: false }),
      expect.objectContaining({ isError: true, code: 'TOOL_NOT_FOUND' }),
    ])
    await k.close()
  })

  it('refuses a nested call made by a tool, such as one inside a code cell', async () => {
    const k = base({ provider: fakeProvider([batch('cell'), textTurn('done')]) })
    let outcome = ''
    const holder: { session?: { setToolFilter(r: unknown): Promise<unknown> } } = {}
    k.tools.add(tool('read'), own)
    k.tools.add(
      tool('cell', async (_args, ctx) => {
        await holder.session?.setToolFilter({ deny: ['read'] })
        try {
          await ctx.tools.invoke('read', {})
          outcome = 'ran'
        } catch (error) {
          outcome = (error as { code?: string }).code ?? String(error)
        }
        return { content: [{ type: 'text', text: outcome }] }
      }),
      own,
    )
    const s = await k.session('k1', sessionOpts)
    holder.session = s
    await prompt(s)
    expect((await run(s)).reason).toBe('completed')
    expect(outcome).toBe('TOOL_NOT_FOUND')
    await k.close()
  })

  it('survives a reopen, and a fork inherits only the rows before its boundary', async () => {
    const storage = new MemoryStorage()
    const k = base({ storage })
    for (const name of ['read', 'write', 'search']) k.tools.add(tool(name), own)
    const s = await k.session('k1', sessionOpts)
    await s.setToolFilter({ deny: ['write'] })
    const boundary = s.lastSeq
    await s.setToolFilter({ deny: ['search'], allow: ['read', 'search'] })
    const early = await k.session('early', { ...sessionOpts, parent: { key: 'k1', boundarySeq: boundary } })
    const late = await k.session('late', { ...sessionOpts, parent: { key: 'k1', boundarySeq: s.lastSeq } })
    expect(early.toolFilter).toEqual({ deny: ['write'] })
    expect(names(early)).toEqual(['read', 'search'])
    expect(late.toolFilter).toEqual({ allow: ['read', 'search'], deny: ['write', 'search'] })
    expect(names(late)).toEqual(['read'])
    await k.close()

    const again = base({ storage })
    for (const name of ['read', 'write', 'search']) again.tools.add(tool(name), own)
    const reopened = await again.session('k1', { ...sessionOpts, writerRunId: 'r2' })
    expect(reopened.toolFilter).toEqual({ allow: ['read', 'search'], deny: ['write', 'search'] })
    expect(names(reopened)).toEqual(['read'])
    await again.close()
  })

  it('refuses to open a session whose ledger holds a damaged filter row', async () => {
    const storage = new MemoryStorage()
    const k = base({ storage })
    k.tools.add(tool('read'), own)
    const s = await k.session('k1', sessionOpts)
    await s.d.log.append([s.ev('x/core/tool-filter', { deny: 'read' }, { ignorable: true })])
    await k.close()
    const again = base({ storage })
    again.tools.add(tool('read'), own)
    await expect(again.session('k1', { ...sessionOpts, writerRunId: 'r2' })).rejects.toThrow(ToolFilterError)
    expect(again.sessions.size).toBe(0)
    await again.close()
  })

  it('hands a child the parent session filter first, and the child can only narrow it further', async () => {
    const provider = fakeProvider([textTurn('child done')])
    Object.assign(provider, {
      models: () => [
        {
          id: 'm1',
          name: 'm1',
          api: 'openai-completions',
          route: 'default',
          baseUrl: 'https://example.invalid/v1',
          reasoning: false,
          input: ['text'],
          cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 8192,
          maxTokens: 128,
          toolCallFormats: ['native'],
          thinkingReplay: 'native',
          contract_id: null,
        },
      ],
    })
    const k = base({ provider, preset: { ...presetDefaults(), treeBudgetCredits: 100 } })
    for (const name of ['read', 'write', 'search']) k.tools.add(tool(name), own)
    const parent = await k.session('parent', sessionOpts)
    await parent.setToolFilter({ deny: ['write'] })
    const child = await parent.d.children.create({
      parent: parent.key,
      cwd: parent.d.cwd,
      input: 'go',
      toolFilter: { deny: ['search'] },
    })
    const opened = k.get(child.key)
    expect(opened && names(opened)).toEqual(['read'])
    await child.close()
    await k.close()
  })
})
