import { presetDefaults } from '@agnes/core-common/step/preset'
import { ToolPolicyRegistry } from '@agnes/core-effects/effects/tool-providers'
import { MemoryStorage } from '@agnes/core-ledger/log/memory-storage'
import type { ToolDef } from '@agnes/extension-api'
import { Type } from '@sinclair/typebox'
import { describe, expect, it } from 'vitest'
import { primaryPrefix } from '../src/execution/turn/compaction-summary.js'
import { unattendedNote } from '../src/execution/turn/unattended-policy.js'
import { Kernel } from '../src/kernel.js'
import { promptLanguage } from '../src/request/note-language.js'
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
      const fetchReference = toolTurn('shell', {
        command: 'curl https://public-datasets.example.org/format.txt',
      })
      const attempted = [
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
        fetchReference,
        toolTurn('shell', { command: 'curl https://docs.example.org/datasets/manual.pdf' }),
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
        fetchReference,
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
        // The same resource name must pass through the same preflight under a different request.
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

  it.each([
    ['Port a model for inference', 'write', { path: '/w/rate.txt', content: 'y = (x - 0.2) / 0.1' }],
    ['Run inference', 'edit', { new_string: 'cost = (price - 1.3) / 0.6' }],
    ['Train a classifier and report test accuracy', 'shell', { command: 'cat history.txt' }],
    ['Update the configuration file.', 'write', { path: '/w/settings.ini', content: '[app]' }],
    ['Compress all layers of map.png', 'read', { path: '/w/map.png' }],
    ['Detect event boundaries in video frames', 'shell', { command: 'ls' }],
    ['Write help.txt with the content: "Ready"', 'write', { path: '/w/help.txt', content: '<b>Ready</b>' }],
    ['Use only the allowed commands !go and !end.', 'edit', { new_string: 'go' }],
    [
      'Generate bindings for name (string) and length (int)',
      'write',
      { content: 'struct Page { int length; }' },
    ],
    ['Keep the service in the background', 'shell', { command: '(nohup serve &)' }],
  ] as const)(
    'keeps unattended guidance independent of task text and tool data (%s)',
    async (text, name, args) => {
      const preset = presetDefaults()
      preset.name = 'minimal-code'
      preset.model.promptSections = ['tools-direct', 'minimal-doctrine']
      const provider = fakeProvider([toolTurn(name, args), textTurn('done')])
      const k = base({ provider, preset })
      try {
        k.tools.add(
          {
            ...tool(name, async () => ({
              content: [{ type: 'text', text: 'archived accuracy = 0.61' }],
              structured: { status: 'completed' },
            })),
            parameters: Type.Object({}, { additionalProperties: true }),
          },
          { ...own, packageIdentity: '@agnes/base' },
        )
        const session = await k.session('uniform-guidance', sessionOpts)
        await session.enqueue('next-turn', {
          content: [{ type: 'text', text }],
          actor: { ...actor, attrs: { ...actor.attrs, interaction: 'unattended' } },
        })
        expect((await run(session)).reason).toBe('completed')
        const [first, after] = provider.requests
        const policy = unattendedNote(promptLanguage(text), false, true)
        expect(policy).toContain('default loader')
        expect(policy).toContain('decoding, type, layout and range')
        expect(policy).toContain('Never add unstated')
        expect(policy).toContain('If examples cannot distinguish alternatives, keep the plain conversion')
        expect(policy).toContain('character by character with the original specification')
        expect(policy).toContain('a near miss with a required token removed')
        const expected = JSON.stringify(policy).slice(1, -1)
        expect(JSON.stringify(first?.messages)).toContain(expected)
        expect(JSON.stringify(after?.messages)).toContain(expected)
        expect(JSON.stringify(after?.messages)).not.toContain('[delivery check]')
        const messages = await session.scan({ type: 'user/message', limit: 20 })
        expect(messages.filter((event) => JSON.stringify(event.data).includes(expected))).toHaveLength(1)
        expect(after?.system).toBe(first?.system)
        expect(after?.tools).toEqual(first?.tools)
        expect(after?.requestOnlyMessages ?? 0).toBe(0)
        expect(JSON.stringify(after?.messages)).toContain('archived accuracy = 0.61')
        await session.close()
      } finally {
        await k.close()
      }
    },
  )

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
