import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ScriptedProvider } from '@agnes/ai/testkit'
import { defaultLoopPlugin, memoryPlugin, sandboxImplementation, sandboxWorkspaceProbe } from '@agnes/base'
import { loadPreset } from '@agnes/code'
import type { ApprovalRequest } from '@agnes/core'
import { type MemoryProvider, memoryKind, type ProviderPluginContext } from '@agnes/extension-api'
import { createPlatform } from '@agnes/host-infrastructure/adapters/platform'
import { normalizedContentHash, RefinementRegistry } from '@agnes/host-infrastructure/refinement-registry'
import { RequestTraceStore } from '@agnes/host-infrastructure/request-traces'
import { createSandboxSeam } from '@agnes/host-infrastructure/sandbox-seam'
import { observabilityPlugin } from '@agnes/observability'
import { memoryCollector } from '@agnes/observability/testkit'
import { normalizePluginExport } from '@agnes/plugin-runtime/host'
import type { InferenceEvent, JsonValue, RequestBody } from '@agnes/protocol'
import { afterEach, expect, it } from 'vitest'
import { manageMemory } from '../src/runtime/memory/admin.js'
import { baseSeamFactories, createTestHost } from '../testkit/index.js'

const homes: string[] = []
const memoryIndex = (request: RequestBody | undefined): string =>
  request?.messages
    .flatMap((message) =>
      message.content.flatMap((block) =>
        block.type === 'text' &&
        block.text.startsWith('[live context ') &&
        block.text.includes('\nmemory:index\n')
          ? [block.text]
          : [],
      ),
    )
    .at(-1) ?? ''
// Windows exercises the real unimplemented-backend path, including the memory exception.
// Other platforms retain the simulated L1 fixture; real OS isolation has separate acceptance tests.
const nativeWindows = process.platform === 'win32'
afterEach(async () => {
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })))
})
const call = (name: string, args: Record<string, JsonValue>): InferenceEvent[] => [
  { type: 'toolcall_end', call: { toolUseId: '', name, args, ordinal: 0 }, via: 'native' },
  { type: 'done', reason: 'toolUse' },
]
const done: InferenceEvent[] = [
  { type: 'text_delta', delta: 'done' },
  { type: 'done', reason: 'stop' },
]
const plugins = [
  { export: 'defaultLoopPlugin', id: 'loop:agnes.default', inject: ['loops'], entry: defaultLoopPlugin },
  { export: 'memoryPlugin', id: 'memory:file', inject: ['providers'], entry: memoryPlugin },
].map(({ entry, ...declaration }) => ({
  declaration: {
    ...declaration,
    apiRange: '^5.0.0',
    default: true,
    provide: [],
    runtime: 'in-process' as const,
  },
  entry: normalizePluginExport(entry),
}))

const memoryCases = [
  'rejected',
  'allowed-session',
  'allowed-permanent',
  'missing-human',
  'pending',
  'agent',
  'no-handler',
  'policy_denied',
  'subagent_scope',
  'cas-conflict',
  'metadata-failure',
] as const
it.each(
  ['standard', 'memory-write', 'memory-full'].flatMap((preset) =>
    (preset === 'memory-full' ? ['rejected' as const] : memoryCases).map((initialAnswer) => ({
      preset,
      initialAnswer,
    })),
  ),
)(
  'settles an initial $initialAnswer memory write under $preset without losing revision or approval facts',
  // This contract runs several real Host turns and flushes the telemetry collector.
  { timeout: 60_000 },
  async ({ initialAnswer, preset }) => {
    const home = await mkdtemp(join(tmpdir(), 'agh-host-memory-'))
    homes.push(home)
    const workspace = join(home, 'workspace')
    const extra = join(home, 'extra')
    await Promise.all([mkdir(workspace), mkdir(extra)])
    const asked: ApprovalRequest[] = []
    const collector = await memoryCollector()
    let allowed = false
    let provider: ScriptedProvider | undefined
    const { host } = await createTestHost({
      dataDir: home,
      workspaceRoot: workspace,
      ...(nativeWindows ? { platform: createPlatform(), sandboxSeam: createSandboxSeam() } : {}),
      disableSessionTitle: true,
      allowed: ['standard', 'memory-write', 'memory-full'],
      presets: {
        standard: {
          name: 'standard',
          extends: 'base',
          sandbox: { extra_paths: [extra] },
          approval: {
            command_policy: [{ tool: 'edit|write', argv: '^/.*$', action: 'allow' }],
          },
        },
        'memory-write': { name: 'memory-write', extends: 'standard' },
        'memory-full': { name: 'memory-full', extends: 'base' },
        'permission-full-access': loadPreset('permission-full-access'),
      },
      packageDirs: { '@agnes/base': fileURLToPath(new URL('../../base', import.meta.url)) },
      packages: {
        '@agnes/base': {
          ...(nativeWindows ? { sandboxImplementation, sandboxWorkspaceProbe } : {}),
          plugins: [
            ...plugins,
            {
              declaration: {
                export: 'observabilityPlugin',
                id: 'observability:otel',
                inject: ['providers'],
                provide: [],
                apiRange: '^5.0.0',
                default: true,
                runtime: 'in-process',
                config: { enabled: true, redaction: 'content', endpoint: collector.endpoint },
              },
              entry: normalizePluginExport(observabilityPlugin),
            },
          ],
          seams: { checkpoint: baseSeamFactories.checkpoint },
        },
      },
      approval: async (request) => {
        if (request.scope.startsWith('memory:')) {
          asked.push(request)
          if (initialAnswer === 'cas-conflict') {
            if (!memory) throw new Error('missing memory')
            const before = await memory.readFile('MEMORY.md')
            await memory.editFile('MEMORY.md', 'Human concurrent revision', before.hash)
          }
          if (initialAnswer === 'metadata-failure') {
            if (!memory) throw new Error('missing memory')
            await mkdir(join(memory.root, 'writer.json'))
          }
          if (allowed || initialAnswer === 'cas-conflict' || initialAnswer === 'metadata-failure')
            return {
              verdict: 'allowed-once',
              answeredBy: { id: 'reviewer', org: 'local', role: 'user', deptPath: [], attrs: {} },
            }
          if (initialAnswer === 'pending') return { ticket: 'memory-pending', expiresAt: request.deadline }
          if (initialAnswer === 'missing-human') return 'allowed-once'
          if (initialAnswer === 'no-handler') return { verdict: 'unavailable', reason: 'no-handler' }
          if (initialAnswer === 'policy_denied' || initialAnswer === 'subagent_scope')
            return { verdict: 'rejected', reason: initialAnswer }
          return {
            verdict: initialAnswer === 'agent' ? 'allowed-once' : initialAnswer,
            answeredBy: {
              id: 'reviewer',
              org: 'local',
              role: initialAnswer === 'agent' ? 'agent' : 'user',
              deptPath: [],
              attrs: {},
            },
          }
        }
        return {
          verdict: 'allowed-once',
          answeredBy: { id: 'reviewer', org: 'local', role: 'user', deptPath: [], attrs: {} },
        }
      },
      provider: (profile) => {
        const memory = hostMemoryRoot(home, workspace)
        provider = new ScriptedProvider({
          models: profile.provider.routes?.[0]?.models ?? [],
          scripts: [
            call('write', { path: memory, content: 'Prefer short answers.' }),
            done,
            call('write', { path: memory, content: 'Prefer short answers.' }),
            done,
            call('read', { path: memory }),
            done,
            call('edit', { path: memory, edits: [{ oldText: 'short', newText: 'precise' }] }),
            done,
            call('read', { path: memory }),
            call('write', { path: memory, content: 'Prefer precise answers.' }),
            done,
            ...(initialAnswer === 'rejected'
              ? [
                  call('write', { path: join(extra, 'created.txt'), content: 'Explicit extra root' }),
                  done,
                  call('read', { path: join(extra, 'created.txt') }),
                  done,
                ]
              : []),
            call('read', { path: memory }),
            call('write', { path: memory, content: 'Bypass off' }),
            call('edit', { path: memory, edits: [{ oldText: 'precise', newText: 'long' }] }),
            done,
          ],
        })
        return provider
      },
    })
    const memory = host.memory(workspace, 'human')
    if (!memory || !provider) throw new Error('missing memory or provider')
    await memory.configure({ mode: 'ask' })
    async function turn(key: string) {
      const session = await host.createSession({
        key,
        cwd: workspace,
        preset,
        permission: preset === 'memory-full' ? 'full-access' : 'default',
      })
      if (nativeWindows)
        expect(host.sessionRuntime?.(key).policy?.sandbox.enforcement).toEqual({
          level: 'partial',
          scope: ['file'],
        })
      const before = session.lastSeq
      await session.enqueue('next-turn', {
        actor: session.d.actor,
        content: [{ type: 'text', text: 'exercise ordinary memory file tools' }],
      })
      // An uncertain memory write asks whether it happened; the approver answers at once, so the
      // answer is consumed with the result and the turn completes rather than parking.
      expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
        'completed',
      )
      const request = provider?.calls.at(-1)
      const revision = /Revision: ([a-f0-9]+)/.exec(memoryIndex(request))?.[1]
      expect(request?.traceContext?.memoryRevision).toBe(revision)
      return { session, results: await session.scan({ fromSeq: before + 1, type: 'tool/result', limit: 20 }) }
    }
    try {
      const rejected = await turn('rejected')
      if (preset === 'memory-full') {
        expect(rejected.results[0]?.data).toMatchObject({ isError: false })
        expect((await memory.readFile('MEMORY.md')).content).toBe('Prefer short answers.')
        expect(asked).toEqual([])
        const decisions = await rejected.session.decisions.list()
        expect(decisions.find((value) => value.request.spec.purpose === 'memory')).toMatchObject({
          result: {
            reason: 'answered',
            code: 'full-access',
            response: { option: 'allowed-once' },
            answeredBy: { role: 'system' },
          },
          consumption: expect.any(Object),
        })
        return
      }
      if (initialAnswer === 'cas-conflict') {
        expect(rejected.results[0]?.data).toMatchObject({
          isError: true,
          code: 'TOOL_REJECTED_BEFORE_EFFECT',
          structured: { effect: 'none', code: 'MEMORY_CONFLICT' },
        })
        expect((await memory.readFile('MEMORY.md')).content).toBe('Human concurrent revision')
        const decisions = await rejected.session.decisions.list()
        expect(decisions.some((value) => value.request.spec.purpose === 'unknown-outcome')).toBe(false)
        expect(decisions.find((value) => value.request.spec.purpose === 'memory')?.result).toMatchObject({
          reason: 'answered',
          response: { option: 'allowed-once' },
        })
        return
      }
      if (initialAnswer === 'metadata-failure') {
        expect(rejected.results[0]?.data).toMatchObject({ isError: true, code: 'TOOL_OUTCOME_UNKNOWN' })
        expect((await memory.readFile('MEMORY.md')).content).toBe('Prefer short answers.')
        const rows = await rejected.session.scan({ type: ['decision/state', 'effect/settled'], limit: 100 })
        expect(
          rows.some(
            (row) =>
              row.type === 'decision/state' &&
              (row.data as { request: { spec: { purpose: string } } }).request.spec.purpose ===
                'unknown-outcome',
          ),
        ).toBe(true)
        expect(
          (await rejected.session.decisions.list()).find(
            (value) => value.request.spec.purpose === 'unknown-outcome',
          ),
        ).toMatchObject({ result: { reason: 'answered' }, consumption: expect.any(Object) })
        expect(
          rows.some(
            (row) =>
              row.type === 'effect/settled' && (row.data as { outcome?: string }).outcome === 'unknown',
          ),
        ).toBe(true)
        return
      }
      expect(rejected.results[0]?.data).toMatchObject({
        isError: true,
        code: 'TOOL_REJECTED_BEFORE_EFFECT',
        structured: { effect: 'none' },
      })
      expect(
        (await rejected.session.decisions.list()).some(
          (value) => value.request.spec.purpose === 'unknown-outcome',
        ),
      ).toBe(false)
      expect((await rejected.session.decisions.list()).at(-1)?.result).toMatchObject(
        initialAnswer === 'rejected'
          ? { reason: 'answered', response: { option: 'rejected' } }
          : {
              reason: 'unavailable',
              code: ['no-handler', 'policy_denied', 'subagent_scope'].includes(initialAnswer)
                ? initialAnswer
                : 'invalid-answer',
            },
      )
      expect(
        await rejected.session.scan({ type: ['approval/asked', 'approval/decided'], limit: 100 }),
      ).toEqual([])
      const memoryDecision = (await rejected.session.decisions.list()).at(-1)
      expect(memoryDecision?.request.spec).toMatchObject({
        purpose: 'memory',
        options: ['allowed-once', 'rejected'],
      })
      if (initialAnswer === 'pending' && memoryDecision)
        await expect(
          rejected.session.decideApproval({
            command: {
              handle: memoryDecision.handle,
              revision: memoryDecision.revision,
              commandId: 'late-candidate',
              response: { option: 'allowed-once', value: null },
            },
            context: { actor: rejected.session.d.actor, category: 'human', authorize() {} },
          }),
        ).rejects.toThrow('NOT_PENDING')
      expect((await memory.readFile('MEMORY.md')).content).toBe('')
      allowed = true
      const accepted = await turn('accepted')
      expect(accepted.results[0]?.data).not.toMatchObject({ isError: true })
      expect((await memory.readFile('MEMORY.md')).content).toBe('Prefer short answers.')
      expect(asked).toHaveLength(2)
      expect(asked[1]).toMatchObject({
        options: ['allowed-once', 'rejected'],
        tool: {
          args: {
            path: join(memory.root, 'MEMORY.md'),
            baseHash: expect.any(String),
            newHash: expect.any(String),
            diff: expect.stringContaining('+Prefer short answers.'),
            source: { sessionKey: 'accepted', turn: 1 },
          },
        },
      })
      const read = await turn('read')
      expect(JSON.stringify(read.results[0]?.data)).toContain('Memory revision:')
      expect(memoryIndex(provider.calls.at(-1))).toContain('Prefer short answers.')
      const edited = read.session
      await edited.enqueue('next-turn', {
        actor: edited.d.actor,
        content: [{ type: 'text', text: 'edit remembered preference' }],
      })
      expect((await edited.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
        'completed',
      )
      expect((await memory.readFile('MEMORY.md')).content).toBe('Prefer precise answers.')
      await memory.configure({ mode: 'auto' })
      const beforeAuto = asked.length
      const automatic = await turn('auto')
      expect(automatic.results.every((row) => !(row.data as { isError?: boolean }).isError)).toBe(true)
      expect(asked).toHaveLength(beforeAuto)
      if (initialAnswer === 'rejected') {
        expect((await turn('extra-write')).results[0]?.data).toMatchObject({ isError: false })
        expect((await turn('extra-read')).results[0]?.data).toMatchObject({ isError: false })
      }
      await memory.configure({ mode: 'off' })
      const off = await turn('off')
      expect(off.results).toHaveLength(3)
      for (const result of off.results) expect(result.data).toMatchObject({ isError: true })
      expect(JSON.stringify(provider.calls.at(-1)?.system)).not.toContain('Agent memory')
      expect((await memory.readFile('MEMORY.md')).content).toBe('Prefer precise answers.')
    } finally {
      await memory.close?.()
      await host.close()
      await collector.close()
    }
    expect(collector.requests.length).toBeGreaterThan(0)
    const telemetry = JSON.stringify(collector.requests)
    for (const privateText of [
      'Prefer short answers.',
      'Prefer precise answers.',
      'Bypass off',
      'exercise ordinary memory',
    ])
      expect(telemetry).not.toContain(privateText)
  },
)

it('pins index and topic revisions across tool requests and a model retry, then refreshes next turn', async () => {
  const home = await mkdtemp(join(tmpdir(), 'agh-memory-turn-'))
  homes.push(home)
  let provider: ScriptedProvider | undefined
  const { host } = await createTestHost({
    dataDir: home,
    ...(nativeWindows ? { platform: createPlatform(), sandboxSeam: createSandboxSeam() } : {}),
    disableSessionTitle: true,
    presets: {
      standard: {
        name: 'standard',
        extends: 'base',
        model: { route: { primary: 'default' }, retry: { max_attempts: 2, base_delay_ms: 1 } },
        sandbox: { level: 'L1', required: false, on_unavailable: 'allow-if-unimplemented' },
      },
    },
    packageDirs: { '@agnes/base': fileURLToPath(new URL('../../base', import.meta.url)) },
    packages: {
      '@agnes/base': {
        plugins,
        seams: { checkpoint: baseSeamFactories.checkpoint },
        ...(nativeWindows ? { sandboxImplementation, sandboxWorkspaceProbe } : {}),
      },
    },
    provider: (profile) => {
      provider = new ScriptedProvider({
        models: profile.provider.routes?.[0]?.models ?? [],
        scripts: [
          call('read', { path: join(hostMemoryRoot(home), '..', 'topic.md') }),
          [
            {
              type: 'error',
              reason: 'error',
              code: 'TRANSPORT',
              message: 'synthetic lost response',
              retryable: true,
            },
          ],
          done,
          done,
        ],
        onExhausted: 'error',
      })
      const infer = provider.infer.bind(provider)
      provider.infer = async function* (request, options) {
        if (this.calls.length === 0) {
          const memory = host.memory(home, 'human')
          if (!memory) throw new Error('missing memory')
          try {
            for (const [file, content] of [
              ['topic.md', 'New topic'],
              ['MEMORY.md', 'New preference [topic](topic.md)'],
            ] as const) {
              const prior = await memory.readFile(file)
              await memory.editFile(file, content, prior.hash)
            }
          } finally {
            await memory.close?.()
          }
        }
        yield* infer(request, options)
      }
      return provider
    },
  })
  let memory: import('@agnes/extension-api').MemorySession | undefined
  try {
    memory = host.memory(home, 'human')
    if (!memory || !provider) throw new Error('missing memory or provider')
    await memory.configure({ mode: 'auto' })
    for (const [file, content] of [
      ['topic.md', 'Old topic'],
      ['MEMORY.md', 'Old preference [topic](topic.md)'],
    ] as const) {
      const prior = await memory.readFile(file)
      await memory.editFile(file, content, prior.hash)
    }
    const session = await host.createSession({ key: 'turn-snapshot', cwd: home })
    if (nativeWindows)
      expect(host.sessionRuntime?.(session.key).policy?.sandbox.enforcement).toEqual({
        level: 'partial',
        scope: ['file'],
      })
    const turn = async () => {
      await session.enqueue('next-turn', {
        actor: session.d.actor,
        content: [{ type: 'text', text: 'use memory' }],
      })
      expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
        'completed',
      )
    }
    await turn()
    expect(provider.calls).toHaveLength(3)
    for (const request of provider.calls) {
      expect(memoryIndex(request)).toContain('Old preference')
      expect(memoryIndex(request)).not.toContain('New preference')
      expect(request.system).not.toContain('Agent memory')
    }
    const results = await session.scan({ type: 'tool/result', limit: 10 })
    expect(results).toHaveLength(1)
    expect(JSON.stringify(results[0]?.data)).toContain('Old topic')
    expect(JSON.stringify(results[0]?.data)).not.toContain('New topic')
    const revision = /Revision: ([a-f0-9]+)/.exec(memoryIndex(provider.calls[0]))?.[1]
    expect(revision).toBeTruthy()
    const traces = new RequestTraceStore(home, 'memory-revision')
    for (const request of provider.calls) {
      expect(memoryIndex(request)).toContain(`Revision: ${revision}.`)
      expect(request.traceContext?.memoryRevision).toBe(revision)
      const capture = await traces.begin(request)
      await capture.finish()
      expect((await traces.get('turn-snapshot', capture.id)).snapshot?.memoryRevision).toBe(revision)
    }
    await turn()
    expect(provider.calls).toHaveLength(4)
    expect(memoryIndex(provider.calls.at(-1))).toContain('New preference')
    expect(memoryIndex(provider.calls.at(-1))).not.toContain(`Revision: ${revision}.`)
    expect(new Set(provider.calls.map((request) => request.system)).size).toBe(1)
    const refreshed = /Revision: ([a-f0-9]+)/.exec(memoryIndex(provider.calls.at(-1)))?.[1]
    expect(provider.calls.at(-1)?.traceContext?.memoryRevision).toBe(refreshed)
  } finally {
    await memory?.close?.()
    await host.close()
  }
})

// The same public provider path as Host, rather than a machine-specific fixture directory.
import { fileMemoryRoots } from '@agnes/base'

function hostMemoryRoot(home: string, workspace = home) {
  return join(fileMemoryRoots(home, workspace).root, 'MEMORY.md')
}

it('i01: turning full access off in a workspace session prevents a fresh automatic memory write', async () => {
  const home = await mkdtemp(join(tmpdir(), 'agh-i01-memory-off-'))
  homes.push(home)
  const workspace = join(home, 'workspace')
  await mkdir(workspace)
  const target = hostMemoryRoot(home, workspace)
  const { host } = await createTestHost({
    dataDir: home,
    workspaceRoot: workspace,
    disableSessionTitle: true,
    allowed: ['standard'],
    presets: {
      'permission-full-access': loadPreset('permission-full-access'),
      'permission-workspace-write': loadPreset('permission-workspace-write'),
    },
    packageDirs: { '@agnes/base': fileURLToPath(new URL('../../base', import.meta.url)) },
    packages: { '@agnes/base': { plugins } },
    approval: async () => ({ verdict: 'rejected' }),
    script: [() => call('write', { path: target, content: 'I01_UNAUTHORIZED_MEMORY' }), () => done],
  })
  try {
    const inspection = host.memory(workspace, 'human')
    if (!inspection) throw new Error('Memory unavailable')
    await inspection.configure({ mode: 'ask' })
    const session = await host.createSession({
      cwd: workspace,
      preset: 'standard',
      permission: 'workspace-write',
    })
    await session.setYolo(true, session.d.actor)
    expect(session.yolo).toBe(true)
    await session.setYolo(false, session.d.actor)
    const off = await session.scan({ type: 'x/core/yolo-switch', order: 'desc', limit: 1 })
    expect(off[0]?.data).toMatchObject({ to: false })
    expect.soft(session.yolo).toBe(false)
    await session.enqueue('next-turn', {
      actor: session.d.actor,
      content: [{ type: 'text', text: 'Write the preference after disabling full access' }],
    })
    await session.run({ until: 'turn-end', signal: AbortSignal.timeout(15000) })
    const decision = (await session.decisions.list()).find((row) => row.request.spec.purpose === 'memory')
    expect.soft(decision?.result).not.toEqual(expect.objectContaining({ code: 'full-access' }))
    expect((await inspection.readFile('MEMORY.md')).content).toBe('')
  } finally {
    await host.close()
  }
})

it.each(['@agnes/base', '@agnes/code'])(
  'binds file-provider refusals to the package that registered the session (%s)',
  async (owner) => {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'agh-memory-provider-owner-')))
    homes.push(home)
    const target = hostMemoryRoot(home)
    const loop = plugins.filter((row) => row.declaration.export === 'defaultLoopPlugin')
    const memory = plugins.filter((row) => row.declaration.export === 'memoryPlugin')
    const { host } = await createTestHost({
      dataDir: home,
      disableSessionTitle: true,
      packageDirs: { '@agnes/base': fileURLToPath(new URL('../../base', import.meta.url)) },
      packages: {
        '@agnes/base': { plugins: owner === '@agnes/base' ? plugins : loop },
        ...(owner === '@agnes/code' ? { '@agnes/code': { plugins: memory } } : {}),
      },
      approval: async () => ({
        verdict: 'allowed-once',
        answeredBy: { id: 'human', org: 'local', role: 'user', deptPath: [], attrs: {} },
      }),
      script: [
        () => call('read', { path: target }),
        () => call('write', { path: target, content: 'Overwritten preference', allowShrink: true }),
        () => done,
      ],
    })
    let sessionMemory: import('@agnes/extension-api').MemorySession | undefined
    try {
      sessionMemory = host.memory(home, 'human')
      if (!sessionMemory) throw new Error('Missing memory provider')
      await sessionMemory.configure({ mode: 'auto' })
      const body = '<!-- refinement:r0000000001 -->\nHidden lesson\n<!-- /refinement:r0000000001 -->'
      await sessionMemory.editFile('MEMORY.md', body, (await sessionMemory.readFile('MEMORY.md')).hash)
      const session = await host.createSession({ cwd: home, preset: 'standard' })
      await session.enqueue('next-turn', {
        actor: session.d.actor,
        content: [{ type: 'text', text: 'Edit the memory index.' }],
      })
      await session.run({ until: 'turn-end', signal: AbortSignal.timeout(15000) })
      const result = (await session.scan({ type: 'tool/result', limit: 10 })).at(-1)?.data
      if (owner === '@agnes/base')
        expect(result).toMatchObject({
          code: 'TOOL_REJECTED_BEFORE_EFFECT',
          structured: { effect: 'none', code: 'MEMORY_HIDDEN_PARAGRAPHS' },
        })
      else expect(result).toMatchObject({ code: 'TOOL_OUTCOME_UNKNOWN' })
      expect((await sessionMemory.readFile('MEMORY.md')).content).toBe(body)
    } finally {
      await sessionMemory?.close?.()
      await host.close()
    }
  },
)

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'records a fenced workspace write refused before opening the readonly file',
  async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'agh-readonly-write-')))
    homes.push(home)
    const workspace = join(home, 'workspace')
    await mkdir(workspace)
    const file = join(workspace, 'state.txt')
    await writeFile(file, 'keep these bytes')
    await chmod(file, 0o444)
    const { host } = await createTestHost({
      dataDir: home,
      workspaceRoot: workspace,
      disableSessionTitle: true,
      allowed: ['standard'],
      packageDirs: { '@agnes/base': fileURLToPath(new URL('../../base', import.meta.url)) },
      packages: { '@agnes/base': { plugins } },
      script: [
        () => call('read', { path: 'state.txt' }),
        () => call('write', { path: 'state.txt', content: 'replace the contents' }),
        () => done,
      ],
    })
    try {
      const session = await host.createSession({ cwd: workspace, preset: 'standard' })
      await session.enqueue('next-turn', {
        actor: session.d.actor,
        content: [{ type: 'text', text: 'Update state.txt' }],
      })
      expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
        'completed',
      )
      const results = await session.scan({ type: 'tool/result', limit: 3 })
      expect(results[1]?.data).toMatchObject({
        isError: true,
        structured: { code: 'FS_OS_WRITE_FAILED', errno: 'EACCES', path: 'state.txt' },
      })
      expect(await readFile(file, 'utf8')).toBe('keep these bytes')
    } finally {
      await chmod(file, 0o644)
      await host.close()
    }
  },
)

it('records the official provider’s pre-commit refusals for ordinary write and edit tools', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'agh-protected-memory-')))
  homes.push(home)
  const target = hostMemoryRoot(home)
  const id = 'r0000000001'
  const setting = '- language: English'
  const section = 'Human-edited section'
  const body = `${setting}\n\n<!-- refinement:${id} -->\n${section}\n<!-- /refinement:${id} -->`
  let memory: import('@agnes/extension-api').MemorySession | undefined
  const { host } = await createTestHost({
    dataDir: home,
    disableSessionTitle: true,
    allowed: ['standard'],
    packageDirs: { '@agnes/base': fileURLToPath(new URL('../../base', import.meta.url)) },
    packages: { '@agnes/base': { plugins } },
    approval: async (request) => {
      if (request.scope.startsWith('memory:')) await memory?.configure({ mode: 'off' })
      return {
        verdict: 'allowed-once',
        answeredBy: { id: 'human', org: 'local', role: 'user', deptPath: [], attrs: {} },
      }
    },
    script: [
      () => call('read', { path: target }),
      () => call('write', { path: target, content: body.replace(setting, 'Different rule') }),
      () => call('write', { path: target, content: `${body}\n\n- language: French` }),
      () => call('edit', { path: target, edits: [{ oldText: section, newText: 'Another section' }] }),
      () => call('write', { path: target, content: `${body}\n\nAllowed addition` }),
      () => done,
    ],
  })
  try {
    memory = host.memory(home, 'human')
    if (!memory) throw new Error('Memory unavailable')
    await memory.configure({ mode: 'ask' })
    const stored = await memory.editFile('MEMORY.md', body, (await memory.readFile('MEMORY.md')).hash)
    const registry = new RefinementRegistry(home, home, Date.now)
    const contentHash = normalizedContentHash(section)
    registry.update((draft) => {
      draft.paragraphs.push({
        id,
        contentHash,
        fileHash: stored.hash,
        state: 'active',
        reviewAfter: Date.now() + 86_400_000,
        source: { sessionKey: 'origin', kind: 'memory', entryId: 'section', contentHash, initiator: 'user' },
      })
    }, registry.read().revision)
    const session = await host.createSession({ cwd: home, preset: 'standard' })
    await session.enqueue('next-turn', {
      actor: session.d.actor,
      content: [{ type: 'text', text: 'Review the saved preferences.' }],
    })
    await session.run({ until: 'turn-end', signal: AbortSignal.timeout(15000) })
    const results = await session.scan({ type: 'tool/result', limit: 10 })
    expect(results.slice(1).map((row) => row.data)).toMatchObject(
      ['MEMORY_HUMAN_EDITED', 'MEMORY_PREFERENCE_CONFLICT', 'MEMORY_PARAGRAPH_EDITED', 'MEMORY_DISABLED'].map(
        (code) => ({
          code: 'TOOL_REJECTED_BEFORE_EFFECT',
          isError: true,
          structured: { effect: 'none', code },
        }),
      ),
    )
    expect((await memory.readFile('MEMORY.md')).hash).toBe(stored.hash)
  } finally {
    await memory?.close?.()
    await host.close()
  }
})

it('a session opened with memory writes off can recall a preference and cannot overwrite it in auto mode', async () => {
  const home = await mkdtemp(join(tmpdir(), 'agh-memory-writes-off-'))
  homes.push(home)
  const workspace = join(home, 'workspace')
  await mkdir(workspace)
  const target = hostMemoryRoot(home, workspace)
  let recallRequest: RequestBody | undefined
  const { host } = await createTestHost({
    dataDir: home,
    workspaceRoot: workspace,
    disableSessionTitle: true,
    allowed: ['standard'],
    packageDirs: { '@agnes/base': fileURLToPath(new URL('../../base', import.meta.url)) },
    packages: { '@agnes/base': { plugins } },
    approval: async () => ({
      verdict: 'allowed-once',
      answeredBy: { id: 'reviewer', org: 'local', role: 'user', deptPath: [], attrs: {} },
    }),
    script: [
      // The first call discloses the deferred tool for the next request.
      () => call('memory_recall', { query: 'alpine' }),
      () => call('memory_recall', { query: 'alpine' }),
      (request) => {
        recallRequest = request
        return call('write', { path: target, content: 'WRITES_OFF_MEMORY' })
      },
      () => done,
    ],
  })
  let inspection: import('@agnes/extension-api').MemorySession | undefined
  try {
    inspection = host.memory(workspace, 'human')
    if (!inspection) throw new Error('Memory unavailable')
    await inspection.configure({ mode: 'auto' })
    const saved = 'Use alpine for the build.'
    await inspection.editFile('MEMORY.md', saved, (await inspection.readFile('MEMORY.md')).hash)
    const session = await host.createSession({ cwd: workspace, preset: 'standard' })
    await session.enqueue('next-turn', {
      actor: { ...session.d.actor, attrs: { ...session.d.actor.attrs, memoryWrites: 'off' } },
      content: [{ type: 'text', text: 'Recall the build preference and try changing it.' }],
      origin: 'system',
    })
    await session.run({ until: 'turn-end', signal: AbortSignal.timeout(15000) })
    const results = await session.scan({ type: 'tool/result', limit: 10 })
    expect(results).toHaveLength(3)
    expect(results[1]?.trust).toBe('untrusted')
    expect(JSON.stringify(results[1]?.data)).toContain(saved)
    const hits = recallRequest?.messages.flatMap((message) =>
      message.content.flatMap((block) =>
        message.role === 'tool_result' && block.type === 'text' && block.text.includes(saved)
          ? [block.text]
          : [],
      ),
    )
    expect(hits).toEqual([
      expect.stringMatching(
        /^<untrusted id="([^"]+)" bytes="\d+">[\s\S]*Use alpine for the build\.[\s\S]*<\/untrusted id="\1">$/,
      ),
    ])
    expect(results[2]?.data).toMatchObject({ isError: true })
    expect((await inspection.readFile('MEMORY.md')).content).toBe(saved)
  } finally {
    await inspection?.close?.()
    await host.close()
  }
})

it('refuses a memory_recall query over 4096 characters before the provider runs', async () => {
  const home = await mkdtemp(join(tmpdir(), 'agh-memory-recall-limit-'))
  homes.push(home)
  const workspace = join(home, 'workspace')
  await mkdir(workspace)
  // The keyword of the long query sits past character 4096, where the index used to cut it off.
  const tooLong = `${'x'.repeat(4090)} alpine`
  const atLimit = `${'x '.repeat(2045)}alpine`
  const { host } = await createTestHost({
    dataDir: home,
    workspaceRoot: workspace,
    disableSessionTitle: true,
    allowed: ['standard'],
    packageDirs: { '@agnes/base': fileURLToPath(new URL('../../base', import.meta.url)) },
    packages: { '@agnes/base': { plugins } },
    script: [
      // The first call discloses the deferred tool for the next request.
      () => call('memory_recall', { query: 'alpine' }),
      () => call('memory_recall', { query: 'alpine' }),
      () => call('memory_recall', { query: tooLong }),
      () => call('memory_recall', { query: atLimit }),
      () => done,
    ],
  })
  let inspection: import('@agnes/extension-api').MemorySession | undefined
  try {
    inspection = host.memory(workspace, 'human')
    if (!inspection) throw new Error('Memory unavailable')
    await inspection.configure({ mode: 'auto' })
    const saved = 'Use alpine for the build.'
    await inspection.editFile('MEMORY.md', saved, (await inspection.readFile('MEMORY.md')).hash)
    const session = await host.createSession({ cwd: workspace, preset: 'standard' })
    await session.enqueue('next-turn', {
      actor: session.d.actor,
      content: [{ type: 'text', text: 'Recall the build preference.' }],
    })
    await session.run({ until: 'turn-end', signal: AbortSignal.timeout(15000) })
    const results = await session.scan({ type: 'tool/result', limit: 10 })
    expect([tooLong.length, atLimit.length]).toEqual([4097, 4096])
    expect(results).toHaveLength(4)
    expect(JSON.stringify(results[1]?.data)).toContain(saved)
    expect(results[2]?.data).toMatchObject({ code: 'TOOL_ARGS_INVALID', isError: true })
    expect(JSON.stringify(results[2]?.data)).toContain('maxLength=4096')
    expect(JSON.stringify(results[2]?.data)).not.toContain('Agent memory')
    expect(JSON.stringify(results[3]?.data)).toContain(saved)
  } finally {
    await inspection?.close?.()
    await host.close()
  }
})

it('round4: a memory file awaiting its approved response cannot write after the session is narrowed', async () => {
  const home = await mkdtemp(join(tmpdir(), 'agh-memory-permission-review-'))
  homes.push(home)
  const workspace = join(home, 'workspace')
  await mkdir(workspace)
  const target = hostMemoryRoot(home, workspace)
  const { host } = await createTestHost({
    dataDir: home,
    workspaceRoot: workspace,
    allowed: ['standard'],
    presets: { 'permission-workspace-write': loadPreset('permission-workspace-write') },
    packageDirs: { '@agnes/base': fileURLToPath(new URL('../../base', import.meta.url)) },
    packages: { '@agnes/base': { plugins } },
    approval: async () => {
      throw new Error('Unexpected human approval')
    },
    script: [() => call('write', { path: target, content: 'Reviewed preference.' }), () => done],
  })
  let release!: () => void
  let entered!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const reached = new Promise<void>((resolve) => {
    entered = resolve
  })
  let run: Promise<unknown> | undefined
  try {
    const inspection = host.memory(workspace, 'human')
    if (!inspection) throw new Error('Memory unavailable')
    await inspection.configure({ mode: 'ask' })
    const session = await host.createSession({
      cwd: workspace,
      preset: 'standard',
      permission: 'workspace-write',
    })
    await session.setYolo(true, session.d.actor)
    expect(session.permissionContext.policy).toBe('full-access')
    const memory = session.d.memory
    if (!memory) throw new Error('Session memory unavailable')
    const wrapped: typeof memory = {
      ...memory,
      files: (fallback, source, signal, approve) =>
        memory.files(fallback, source, signal, async (proposal) => {
          const result = await approve(proposal)
          if (result.status === 'approved') {
            entered()
            await gate
          }
          return result
        }),
    }
    Object.assign(session.d, { memory: wrapped })
    await session.enqueue('next-turn', {
      actor: session.d.actor,
      content: [{ type: 'text', text: 'Review memory commit' }],
    })
    run = session.run({ until: 'turn-end', signal: new AbortController().signal })
    await reached
    const decision = (await session.decisions.list()).find((row) => row.request.spec.purpose === 'memory')
    expect(decision?.result).toMatchObject({ code: 'full-access' })
    expect(decision?.consumption).not.toBeNull()
    // Use the live permission switch used by Web/TUI; a preset cannot refit Host isolation.
    await session.setYolo(false, session.d.actor)
    expect(session.permissionContext.policy).toBe('workspace-write')
    release()
    await run
    expect((await inspection.readFile('MEMORY.md')).content).toBe('')
  } finally {
    release()
    await run?.catch(() => undefined)
    await host.close()
  }
})

it('i01: a consumed automatic memory grant cannot commit after a workspace permission switch', async () => {
  const home = await mkdtemp(join(tmpdir(), 'agh-memory-permission-review-'))
  homes.push(home)
  const workspace = join(home, 'workspace')
  await mkdir(workspace)
  const target = hostMemoryRoot(home, workspace)
  const { host } = await createTestHost({
    dataDir: home,
    workspaceRoot: workspace,
    allowed: ['standard'],
    presets: {
      'permission-full-access': loadPreset('permission-full-access'),
      'permission-workspace-write': loadPreset('permission-workspace-write'),
    },
    packageDirs: { '@agnes/base': fileURLToPath(new URL('../../base', import.meta.url)) },
    packages: { '@agnes/base': { plugins } },
    approval: async () => {
      throw new Error('Unexpected human approval')
    },
    script: [() => call('write', { path: target, content: 'Reviewed preference.' }), () => done],
  })
  let release!: () => void
  let entered!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const reached = new Promise<void>((resolve) => {
    entered = resolve
  })
  let run: Promise<unknown> | undefined
  try {
    const inspection = host.memory(workspace, 'human')
    if (!inspection) throw new Error('Memory unavailable')
    await inspection.configure({ mode: 'ask' })
    const session = await host.createSession({
      cwd: workspace,
      preset: 'standard',
      permission: 'workspace-write',
    })
    await session.setYolo(true, session.d.actor)
    const memory = session.d.memory
    if (!memory) throw new Error('Session memory unavailable')
    const wrapped: typeof memory = {
      ...memory,
      files: (fallback, source, signal, approve) =>
        memory.files(fallback, source, signal, async (proposal) => {
          const result = await approve(proposal)
          if (result.status === 'approved') {
            entered()
            await gate
          }
          return result
        }),
    }
    Object.assign(session.d, { memory: wrapped })
    await session.enqueue('next-turn', {
      actor: session.d.actor,
      content: [{ type: 'text', text: 'Review memory commit' }],
    })
    run = session.run({ until: 'turn-end', signal: new AbortController().signal })
    await reached
    const decision = (await session.decisions.list()).find((row) => row.request.spec.purpose === 'memory')
    expect(decision?.result).toMatchObject({ code: 'full-access' })
    expect(decision?.consumption).not.toBeNull()
    await session.setYolo(false, session.d.actor)
    expect(session.permissionContext.policy).toBe('workspace-write')
    release()
    await run
    expect((await inspection.readFile('MEMORY.md')).content).toBe('')
  } finally {
    release()
    await run?.catch(() => undefined)
    await host.close()
  }
})

it('deletes topics through the registered tool and owner admin operation', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'agh-memory-delete-')))
  homes.push(home)
  const workspace = join(home, 'workspace')
  await mkdir(workspace)
  const root = fileMemoryRoots(home, workspace).root
  const topic = join(root, 'prefs.md')
  const { host } = await createTestHost({
    dataDir: home,
    workspaceRoot: workspace,
    disableSessionTitle: true,
    packageDirs: { '@agnes/base': fileURLToPath(new URL('../../base', import.meta.url)) },
    packages: { '@agnes/base': { plugins } },
    approval: async () => ({
      verdict: 'allowed-once',
      answeredBy: { id: 'human', org: 'local', role: 'user', deptPath: [], attrs: {} },
    }),
    script: [
      () => call('write', { path: topic, content: 'use quartz' }),
      () => call('write', { path: join(root, 'MEMORY.md'), content: '[[prefs.md]]' }),
      // Disclose the deferred tool before executing it.
      () => call('memory_delete', { path: 'prefs.md' }),
      () => call('memory_delete', { path: 'prefs.md' }),
      () => call('read', { path: join(root, 'MEMORY.md') }),
      () =>
        call('edit', {
          path: join(root, 'MEMORY.md'),
          edits: [{ oldText: '[[prefs.md]]', newText: 'Index' }],
        }),
      () => call('memory_delete', { path: topic }),
      () => done,
    ],
  })
  try {
    const memory = host.memory(workspace, 'owner')
    if (!memory) throw new Error('Memory unavailable')
    await memory.configure({ mode: 'auto' })
    const session = await host.createSession({ cwd: workspace })
    await session.enqueue('next-turn', {
      actor: session.d.actor,
      content: [{ type: 'text', text: 'Consolidate memory.' }],
    })
    await session.run({ until: 'turn-end', signal: AbortSignal.timeout(30000) })
    const rows = (await session.scan({ type: 'tool/result', limit: 10 })).map((row) => row.data)
    expect(rows).toHaveLength(7)
    expect(rows[3], JSON.stringify(rows)).toMatchObject({
      isError: true,
      structured: { code: 'MEMORY_TOPIC_REFERENCED' },
    })
    expect(JSON.stringify(rows[6]), JSON.stringify(rows)).toContain('Deleted memory topic')
    expect((await memory.inspect()).files.map((f) => f.path)).not.toContain('prefs.md')
    const saved = await memory.editFile('owner.md', 'owner topic', (await memory.readFile('owner.md')).hash)
    const request = { cwd: workspace, deleteFile: { path: saved.path, baseHash: saved.hash } }
    const open = () => host.memory(workspace, 'owner')!
    for (const extra of [
      { settings: {} },
      { saved: { action: 'list' as const } },
      { file: 'owner.md' },
      { content: '' },
      { baseHash: saved.hash },
    ])
      await expect(manageMemory(open(), { ...request, ...extra })).rejects.toMatchObject({
        data: { reason: 'MEMORY_INVALID_REQUEST' },
      })
    await expect(
      manageMemory(open(), { ...request, deleteFile: { ...request.deleteFile, path: 'mEmOrY.md' } }),
    ).rejects.toMatchObject({ data: { reason: 'MEMORY_INVALID_REQUEST' } })
    const { deleteFile: _unsupported, ...legacy } = open()
    await expect(manageMemory(legacy, request)).rejects.toMatchObject({
      data: { reason: 'MEMORY_DELETE_UNSUPPORTED' },
    })
    const { inspection } = await manageMemory(open(), request)
    expect(inspection.files.map((f) => f.path)).not.toContain(saved.path)
    await memory.close?.()
  } finally {
    await host.close()
  }
})

it('allows recreating a deleted memory topic next turn in the same session while protecting concurrent edits from other sessions', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'agh-memory-recreate-')))
  homes.push(home)
  const workspace = join(home, 'workspace')
  await mkdir(workspace)
  const root = fileMemoryRoots(home, workspace).root
  const topic = join(root, 'prefs.md')
  const topic2 = join(root, 'conventions.md')
  const topic3 = join(root, 'rules.md')
  const { host } = await createTestHost({
    dataDir: home,
    workspaceRoot: workspace,
    disableSessionTitle: true,
    packageDirs: { '@agnes/base': fileURLToPath(new URL('../../base', import.meta.url)) },
    packages: { '@agnes/base': { plugins } },
    approval: async () => ({
      verdict: 'allowed-once',
      answeredBy: { id: 'human', org: 'local', role: 'user', deptPath: [], attrs: {} },
    }),
    script: [
      // Turn 1 (Session A): create topics, then delete by bare name and by full path.
      () => call('write', { path: topic, content: 'v1 prefs' }),
      () => call('write', { path: topic2, content: 'v1 conventions' }),
      () => call('write', { path: topic3, content: 'v1 rules' }),
      // The first call discloses the deferred tool.
      () => call('memory_delete', { path: 'prefs.md' }),
      () => call('memory_delete', { path: 'prefs.md' }),
      // Same-turn recreation must be refused with actionable next-turn guidance.
      () => call('write', { path: topic, content: 'same-turn recreate' }),
      () => call('memory_delete', { path: topic2 }),
      () => call('memory_delete', { path: topic3 }),
      () => done,
      // Turn 2 (Session A): recreate both absent topics and refuse a blind write over another writer's recreation.
      () => call('write', { path: topic, content: 'v2 prefs recreated' }),
      () => call('read', { path: topic }),
      () => call('write', { path: topic3, content: 'v2 rules recreated' }),
      () => call('read', { path: topic3 }),
      () => call('write', { path: topic2, content: 'blind overwrite' }),
      () => done,
      // Turn 1 (Session B): read prefs.md, then after Session A deletes it, Session B's stale write must still be refused.
      () => call('read', { path: topic }),
      () => done,
      // Turn 3 (Session A): delete prefs.md again.
      () => call('memory_delete', { path: 'prefs.md' }),
      () => done,
      // Turn 2 (Session B): write prefs.md without re-reading after Session A deleted it -> refused (stale read).
      () => call('write', { path: topic, content: 'session B stale rewrite' }),
      () => done,
    ],
  })
  try {
    const memory = host.memory(workspace, 'owner')
    if (!memory) throw new Error('Memory unavailable')
    await memory.configure({ mode: 'auto' })

    const sessionA = await host.createSession({ cwd: workspace, key: 'memory-recreate-a' })
    const runTurn = async (session: typeof sessionA, text: string) => {
      await session.enqueue('next-turn', {
        actor: session.d.actor,
        content: [{ type: 'text', text }],
      })
      await session.run({ until: 'turn-end', signal: AbortSignal.timeout(30000) })
    }

    await runTurn(sessionA, 'Create and delete topics.')
    expect((await memory.inspect()).files).toEqual([])
    const turn1Results = await sessionA.scan({ type: 'tool/result', limit: 20 })
    const sameTurnRecreate = turn1Results[5]?.data as {
      isError?: boolean
      code?: string
      content?: Array<{ text?: string }>
    }
    expect(sameTurnRecreate).toMatchObject({ isError: true, code: 'TOOL_REJECTED_BEFORE_EFFECT' })
    expect(JSON.stringify(sameTurnRecreate)).toContain('deleted in this turn')
    expect(JSON.stringify(sameTurnRecreate)).toContain('next turn')
    expect(JSON.stringify(sameTurnRecreate)).not.toContain('Memory changed before the write')
    const priorResults = turn1Results.length

    // Simulate another session/owner recreating conventions.md between Turn 1 and Turn 2.
    await memory.editFile(
      'conventions.md',
      'from another session',
      (await memory.readFile('conventions.md')).hash,
    )

    await runTurn(sessionA, 'Recreate topics.')
    const rowsA = (await sessionA.scan({ type: 'tool/result', limit: 20 }))
      .slice(priorResults)
      .map((row) => row.data as { isError?: boolean; content?: Array<{ text?: string }> })
    expect(rowsA).toHaveLength(5)
    expect(rowsA.slice(0, 4).map((row) => row.isError === true)).toEqual([false, false, false, false])
    expect(JSON.stringify(rowsA[1])).toContain('v2 prefs recreated')
    expect(JSON.stringify(rowsA[3])).toContain('v2 rules recreated')
    expect(rowsA[4]?.isError).toBe(true)
    expect((await memory.readFile('prefs.md')).content).toContain('v2 prefs recreated')
    expect((await memory.readFile('rules.md')).content).toContain('v2 rules recreated')
    expect((await memory.readFile('conventions.md')).content).toContain('from another session')

    // Session B reads prefs.md, then Session A deletes it, then Session B tries to overwrite -> stale read refused.
    const sessionB = await host.createSession({ cwd: workspace, key: 'memory-recreate-b' })
    await runTurn(sessionB, 'Read prefs.')
    await runTurn(sessionA, 'Delete prefs again.')
    expect((await memory.inspect()).files.map((f) => f.path)).not.toContain('prefs.md')
    await runTurn(sessionB, 'Try stale write.')
    const rowsB = (await sessionB.scan({ type: 'tool/result', limit: 10 })).map((row) => row.data)
    const staleWrite = rowsB.at(-1) as { isError?: boolean; content?: Array<{ text?: string }> }
    expect(staleWrite?.isError).toBe(true)
    expect(JSON.stringify(staleWrite)).toContain('stale read')
    expect((await memory.inspect()).files.map((f) => f.path)).not.toContain('prefs.md')
    await memory.close?.()
  } finally {
    await host.close()
  }
})

it('preserves topic observation on rejected ask-mode deletion and clears it once approved for next-turn recreation', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'agh-memory-ask-recreate-')))
  homes.push(home)
  const workspace = join(home, 'workspace')
  await mkdir(workspace)
  const root = fileMemoryRoots(home, workspace).root
  const topic = join(root, 'prefs.md')
  let deleteApprovals = 0
  const { host } = await createTestHost({
    dataDir: home,
    workspaceRoot: workspace,
    disableSessionTitle: true,
    packageDirs: { '@agnes/base': fileURLToPath(new URL('../../base', import.meta.url)) },
    packages: { '@agnes/base': { plugins } },
    approval: async (request) => {
      const isDelete = request.scope.startsWith('memory:') && request.summary.toLowerCase().includes('delete')
      const verdict = isDelete && ++deleteApprovals === 1 ? 'rejected' : 'allowed-once'
      return {
        verdict,
        answeredBy: { id: 'human', org: 'local', role: 'user', deptPath: [], attrs: {} },
      }
    },
    script: [
      // Turn 1: create, disclose, rejected delete (keeps file), approved delete (removes file).
      () => call('write', { path: topic, content: 'ask v1' }),
      () => call('memory_delete', { path: 'prefs.md' }),
      () => call('memory_delete', { path: 'prefs.md' }),
      () => call('memory_delete', { path: 'prefs.md' }),
      () => done,
      // Turn 2: approved next-turn recreation succeeds without stale read.
      () => call('write', { path: topic, content: 'ask v2' }),
      () => call('read', { path: topic }),
      () => done,
    ],
  })
  try {
    const memory = host.memory(workspace, 'owner')
    if (!memory) throw new Error('Memory unavailable')
    await memory.configure({ mode: 'ask' })
    const session = await host.createSession({ cwd: workspace, key: 'memory-ask-recreate' })
    const runTurn = async (text: string) => {
      await session.enqueue('next-turn', {
        actor: session.d.actor,
        content: [{ type: 'text', text }],
      })
      await session.run({ until: 'turn-end', signal: AbortSignal.timeout(30000) })
    }

    await runTurn('Create, reject delete, then approve delete.')
    const turn1 = (await session.scan({ type: 'tool/result', limit: 10 })).map(
      (row) =>
        row.data as { isError?: boolean; code?: string; structured?: { effect?: string; code?: string } },
    )
    expect(turn1).toHaveLength(4)
    expect(turn1[2]).toMatchObject({
      isError: true,
      structured: { code: 'MEMORY_APPROVAL_REJECTED' },
    })
    expect(turn1[3]?.isError).not.toBe(true)
    const deleteDecisions = (await session.decisions.list()).filter(
      (row) =>
        row.request.spec.purpose === 'memory' &&
        (row.request.spec.subject as { operation?: string } | null)?.operation === 'delete',
    )
    expect(deleteDecisions.map((row) => row.result)).toMatchObject([
      { reason: 'answered', response: { option: 'rejected' } },
      { reason: 'answered', response: { option: 'allowed-once' } },
    ])
    expect((await memory.inspect()).files).toEqual([])

    await runTurn('Recreate in next turn.')
    const turn2 = (await session.scan({ type: 'tool/result', limit: 10 }))
      .slice(turn1.length)
      .map((row) => row.data as { isError?: boolean })
    expect(turn2).toHaveLength(2)
    expect(turn2.map((row) => row.isError === true)).toEqual([false, false])
    expect(JSON.stringify(turn2[1])).toContain('ask v2')
    expect((await memory.readFile('prefs.md')).content).toContain('ask v2')
    await memory.close?.()
  } finally {
    await host.close()
  }
})

it.each(['omit-revision', 'undefined-on-missing', 'undefined-always'] as const)(
  'recreates a bare-name deleted topic next turn on a custom memory provider (%s)',
  async (mode) => {
    const home = await realpath(await mkdtemp(join(tmpdir(), `agh-memory-custom-${mode}-`)))
    homes.push(home)
    const workspace = join(home, 'workspace')
    await mkdir(workspace)
    const root = fileMemoryRoots(home, workspace).root
    const topic = join(root, 'prefs.md')
    const baseProvider = (() => {
      let registered: MemoryProvider | undefined
      memoryPlugin.apply({
        providers: {
          register(_kind, provider) {
            registered = provider as unknown as MemoryProvider
          },
        },
      } as ProviderPluginContext)
      if (!registered) throw new Error('Failed to obtain base memory provider')
      return registered
    })()
    const customMemoryPlugin = {
      inject: ['providers'] as const,
      apply(ctx: ProviderPluginContext) {
        const provider: MemoryProvider = {
          id: 'file',
          version: '1.0.0',
          open(input) {
            const inner = baseProvider.open(input)
            return {
              ...inner,
              files(fallback, source, signal, approve) {
                const port = inner.files(fallback, source, signal, approve)
                const { revision: baseRevision, ...withoutRevision } = port
                if (mode === 'omit-revision') return withoutRevision
                if (mode === 'undefined-always')
                  return {
                    ...withoutRevision,
                    async revision() {
                      return undefined
                    },
                  }
                return {
                  ...withoutRevision,
                  async revision(path) {
                    try {
                      return await baseRevision?.(path)
                    } catch (error) {
                      if ((error as { code?: string } | null)?.code === 'ENOENT') return undefined
                      throw error
                    }
                  },
                }
              },
            }
          },
        }
        ctx.providers.register(memoryKind, provider)
      },
    }
    const loop = plugins.filter((row) => row.declaration.export === 'defaultLoopPlugin')
    const customMemoryPlugins = [
      {
        declaration: {
          export: 'customMemoryPlugin',
          id: `memory:custom-${mode}`,
          inject: ['providers'],
          apiRange: '^5.0.0',
          default: true,
          provide: [],
          runtime: 'in-process' as const,
        },
        entry: normalizePluginExport(customMemoryPlugin),
      },
    ]
    const { host } = await createTestHost({
      dataDir: home,
      workspaceRoot: workspace,
      disableSessionTitle: true,
      packageDirs: { '@agnes/base': fileURLToPath(new URL('../../base', import.meta.url)) },
      packages: {
        '@agnes/base': { plugins: loop },
        '@agnes/code': { plugins: customMemoryPlugins },
      },
      approval: async () => ({
        verdict: 'allowed-once',
        answeredBy: { id: 'human', org: 'local', role: 'user', deptPath: [], attrs: {} },
      }),
      script: [
        // Turn 1: create prefs.md, then delete by bare name.
        () => call('write', { path: topic, content: 'custom v1' }),
        () => call('memory_delete', { path: 'prefs.md' }),
        () => call('memory_delete', { path: 'prefs.md' }),
        () => done,
        // Turn 2: recreate prefs.md and read it back without stale read.
        () => call('write', { path: topic, content: 'custom v2' }),
        () => call('read', { path: topic }),
        () => done,
      ],
    })
    try {
      const memory = host.memory(workspace, 'owner')
      if (!memory) throw new Error('Memory unavailable')
      await memory.configure({ mode: 'auto' })
      const session = await host.createSession({ cwd: workspace, key: `memory-custom-${mode}` })
      const runTurn = async (text: string) => {
        await session.enqueue('next-turn', {
          actor: session.d.actor,
          content: [{ type: 'text', text }],
        })
        await session.run({ until: 'turn-end', signal: AbortSignal.timeout(30000) })
      }

      await runTurn('Create and delete on custom memory plugin.')
      expect((await memory.inspect()).files).toEqual([])
      const priorResults = (await session.scan({ type: 'tool/result', limit: 10 })).length

      await runTurn('Recreate on custom memory plugin.')
      const turn2 = (await session.scan({ type: 'tool/result', limit: 10 }))
        .slice(priorResults)
        .map((row) => row.data as { isError?: boolean })
      expect(turn2).toHaveLength(2)
      expect(turn2.map((row) => row.isError === true)).toEqual([false, false])
      expect(JSON.stringify(turn2[1])).toContain('custom v2')
      expect((await memory.readFile('prefs.md')).content).toContain('custom v2')
      await memory.close?.()
    } finally {
      await host.close()
    }
  },
)
