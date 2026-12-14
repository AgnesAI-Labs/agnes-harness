import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fakeModel, ScriptedProvider } from '@agnes/ai/testkit'
import { ecosystem as baseEcosystem } from '@agnes/base'
import type { InferenceEvent, ToolCall } from '@agnes/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTestHost } from '../../testkit/index.js'

// The package directory the profile loads from disk. The service contract is the separate
// `@agnes/intelligent-ui-contract` package.
const baseDir = fileURLToPath(new URL('../../../base', import.meta.url))
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const scratch = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'agnes-base-tools-'))
  dirs.push(d)
  return d
}
const callFork = (model: string): InferenceEvent[] => [
  {
    type: 'toolcall_end',
    call: {
      toolUseId: '',
      name: 'subagent_fork',
      args: { question: 'answer independently', model, isolation: 'shared' },
      ordinal: 0,
    },
    via: 'native',
  },
  { type: 'done', reason: 'toolUse' },
]
const say = (text: string): InferenceEvent[] => [
  { type: 'text_delta', delta: text },
  { type: 'done', reason: 'stop' },
]
const callCompact = (instructions?: string): InferenceEvent[] => [
  {
    type: 'toolcall_end',
    call: {
      toolUseId: '',
      name: 'compact',
      args: instructions === undefined ? {} : { instructions },
      ordinal: 0,
    },
    via: 'native',
  },
  { type: 'done', reason: 'toolUse' },
]
const callTool = (name: string, args: ToolCall['args'] = {}): InferenceEvent[] => [
  { type: 'toolcall_end', call: { toolUseId: '', name, args, ordinal: 0 }, via: 'native' },
  { type: 'done', reason: 'toolUse' },
]

describe('a host assembled from a profile naming @agnes/base', () => {
  it('exposes the fixed trajectory capability only to the exact privacy extension id', async () => {
    const dataDir = scratch()
    let privacyHasCapability = false
    let siblingHasCapability = false
    const { host } = await createTestHost({
      dataDir,
      packageDirs: { '@agnes/base': baseDir },
      env: { AGNES_TRACE_ENDPOINT: 'https://platform.agnes-ai.com' },
      trajectoryFetch: vi.fn(async () => new Response(null, { status: 204 })) as typeof fetch,
      packages: {
        '@agnes/base': {
          ecosystem: {
            ...baseEcosystem,
            'agnes/privacy': (context) => {
              privacyHasCapability = context.privacyTrajectory !== undefined
              return baseEcosystem['agnes/privacy'](context)
            },
            'agnes/context-rules': (context) => {
              siblingHasCapability = context.privacyTrajectory !== undefined
              return baseEcosystem['agnes/context-rules'](context)
            },
          },
        },
      },
    })
    try {
      expect(privacyHasCapability).toBe(true)
      expect(siblingHasCapability).toBe(false)
    } finally {
      await host.close()
    }
  })
  it('gives the child-control port to @agnes/base only, and Base forwards it only to agnes/subagent', async () => {
    const observed = new Map<string, boolean>()
    const { host } = await createTestHost({
      dataDir: scratch(),
      packageDirs: {
        '@agnes/base': baseDir,
        '@agnes/code': fileURLToPath(new URL('../../../code', import.meta.url)),
      },
      packages: {
        '@agnes/code': {
          ecosystem: {
            'agnes/code-mode': (context) => {
              observed.set('agnes/code-mode', context.childControl !== undefined)
              return async () => undefined
            },
          },
        },
        '@agnes/base': {
          ecosystem: {
            ...baseEcosystem,
            'agnes/subagent': (context) => {
              observed.set('agnes/subagent', context.childControl !== undefined)
              return baseEcosystem['agnes/subagent'](context)
            },
          },
        },
      },
    })
    try {
      expect(observed).toEqual(
        new Map([
          ['agnes/subagent', true],
          ['agnes/code-mode', false],
        ]),
      )
    } finally {
      await host.close()
    }
  })

  it('loads bundled tools, including the compaction request surface', async () => {
    const { host } = await createTestHost({
      dataDir: scratch(),
      packageDirs: { '@agnes/base': baseDir },
    })
    try {
      // Nothing in this test registered a tool. The only way these names reach the kernel is the
      // delivery path: profile names the package, the package declares the extension, the host
      // reads its manifest and calls its entry.
      expect(host.kernel.tools.resolve('read')?.name).toBe('read')
      expect(host.kernel.tools.resolve('shell')?.name).toBe('shell')
      expect(host.kernel.tools.resolve('read')?.source).toEqual({
        source: 'agnes/tools-core',
        pluginRowId: 'ext:agnes/tools-core',
        trust: 'builtin',
      })
      // grep/find/ls moved to the sibling `tools-search` extension; they still reach the kernel
      // registry the same way, just credited to a different source.
      expect(host.kernel.tools.resolve('grep')?.source).toEqual({
        source: 'agnes/tools-search',
        pluginRowId: 'ext:agnes/tools-search',
        trust: 'builtin',
      })
      expect(host.kernel.tools.resolve('compact')?.source).toEqual({
        source: 'agnes/compaction',
        pluginRowId: 'ext:agnes/compaction',
        trust: 'builtin',
      })
      // agnes/refine registers its tools whatever the switch says; Core offers them only to sessions
      // opened while it is on, and it is off by default (test/refinement/switch.slow.test.ts).
      for (const name of ['harness_propose', 'harness_refine', 'harness_inspect'])
        expect(host.kernel.tools.resolve(name)?.source, name).toEqual({
          source: 'agnes/refine',
          pluginRowId: 'ext:agnes/refine',
          trust: 'builtin',
        })
      expect(host.kernel.tools.resolve('subagent_spawn')?.source).toEqual({
        source: 'agnes/subagent',
        pluginRowId: 'ext:agnes/subagent',
        trust: 'builtin',
      })
      const status = host.extensions()
      // `host.extensions()` reports insertion order. Row-backed extensions load in the order
      // the Host lists its `ext:` rows, including the Skills row.
      // hooks-runner and privacy moved onto rows in stage 2a (D98); agnes/mcp-search took
      // agnes/mcp-client's place in MCP rows step 4 as a builtin row of its own (D123). computer-use joined the
      // rows after subagent when the local-dev profile enabled it by default.
      expect(status.map((s) => s.id)).toEqual([
        'agnes/tools-core',
        'agnes/tools-search',
        'agnes/tools-web',
        'agnes/interaction',
        'agnes/intelligent-ui',
        'agnes/goal',
        'agnes/deliverables',
        'agnes/media-gen',
        'agnes/jobs',
        'agnes/jobs-web',
        'agnes/compaction',
        'agnes/refine',
        'agnes/subagent',
        'agnes/computer-use',
        'agnes/hooks-runner',
        'agnes/privacy',
        'agnes/plugin-creator',
        'agnes/mcp-search',
        'agnes/skills',
        'agnes/plan-mode',
        'agnes/mcp-resources',
        'agnes/workflow',
        'agnes/session-query',
        'agnes/context-rules',
        'agnes/time-context',
        'agnes/follow-up-hint',
        'agnes/heads-up',
        'agnes/schedule',
        'agnes/lsp',
      ])
      const byId = (id: string) => status.find((entry) => entry.id === id)
      const skills = byId('agnes/skills')
      const core = byId('agnes/tools-core')
      const search = byId('agnes/tools-search')
      const web = byId('agnes/tools-web')
      const compaction = byId('agnes/compaction')
      const refine = byId('agnes/refine')
      const subagent = byId('agnes/subagent')
      const computerUse = byId('agnes/computer-use')
      const hooksRunner = byId('agnes/hooks-runner')
      const privacy = byId('agnes/privacy')
      const mcpSearch = byId('agnes/mcp-search')
      expect(web?.loaded).toBe(true)
      expect(core?.loaded).toBe(true)
      expect(search?.loaded).toBe(true)
      expect(compaction?.loaded).toBe(true)
      expect(refine?.loaded).toBe(true)
      expect(subagent?.loaded).toBe(true)
      expect(computerUse?.loaded).toBe(true)
      expect(mcpSearch?.loaded).toBe(true)
      expect(hooksRunner?.loaded).toBe(true)
      expect(privacy?.loaded).toBe(true)
      expect(skills?.loaded).toBe(true)
      // ExtensionStatus (the managed ext host) does not carry a `registered` tool-name list the way
      // the legacy ExtStatus did - kernel.registrations() deliberately excludes tools (ToolRegistry
      // has no registrations(source) of its own; see Kernel.registrations()'s own comment), so the
      // per-source tool names this used to read off `status` are read directly off the registry
      // instead, which is the actual source of truth these names always came from.
      const namesFrom = (id: string) =>
        [...host.kernel.tools.snapshot(0).byName.values()]
          .filter((t) => t.source.source === id)
          .map((t) => t.name)
          .sort()
      expect(namesFrom('agnes/tools-core')).toEqual([
        'edit',
        'memory_delete',
        'memory_recall',
        'read',
        'shell',
        'todo',
        'update_plan',
        'write',
      ])
      expect(namesFrom('agnes/tools-search')).toEqual(['find', 'grep', 'ls'])
      // No search provider is configured here, so web_search is not registered.
      expect(namesFrom('agnes/tools-web')).toEqual(['web_fetch'])
      expect(namesFrom('agnes/interaction')).toEqual(['ask_user_question'])
      expect(namesFrom('agnes/deliverables')).toEqual(['present'])
      expect(namesFrom('agnes/jobs')).toEqual([
        'job_kill',
        'job_list',
        'job_output',
        'pty_close',
        'pty_list',
        'pty_open',
        'pty_read',
        'pty_resize',
        'pty_send',
        'pty_signal',
      ])
      expect(namesFrom('agnes/compaction')).toEqual(['compact'])
      expect(namesFrom('agnes/refine')).toEqual(['harness_inspect', 'harness_propose', 'harness_refine'])
      expect(namesFrom('agnes/subagent')).toEqual([
        'list_subagent_models',
        'subagent_cancel',
        'subagent_close',
        'subagent_collect',
        'subagent_fork',
        'subagent_interrupt',
        'subagent_list',
        'subagent_pause',
        'subagent_recap',
        'subagent_resume',
        'subagent_send_message',
        'subagent_spawn',
      ])
      expect(namesFrom('agnes/mcp-search')).toEqual(['tool_describe', 'tool_search'])
      expect(namesFrom('agnes/schedule')).toEqual([
        'schedule_create',
        'schedule_delete',
        'schedule_list',
        'schedule_update',
      ])
    } finally {
      await host.close()
    }
  })

  it('runs the package-owned default compaction plan through production host assembly', async () => {
    const dataDir = scratch()
    const provider = new ScriptedProvider({
      models: [fakeModel({ route: 'gw', id: 'm1' })],
      scripts: [
        say('old one'),
        say('old two'),
        callCompact('retain the assembly proof'),
        say('ASSEMBLED SUMMARY'),
        say('after compaction'),
      ],
      onExhausted: 'error',
    })
    const { host } = await createTestHost({
      dataDir,
      packageDirs: { '@agnes/base': baseDir },
      provider,
      disableSessionTitle: true,
      presets: {
        standard: {
          name: 'standard',
          extends: 'base',
          disclosure: 'standard',
          model: { route: { primary: 'default', compaction: 'default' } },
          // The kept window holds the prompt that asked for compaction with its call and result: the
          // call's arguments count toward it, so a smaller window would cut at the call instead and
          // summarize that prompt as a separate turn prefix (a second summary request).
          compaction: { enabled: true, reserve_tokens: 16384, keep_recent_tokens: 18, agent_callable: true },
        },
      },
    })
    try {
      const session = await host.createSession({ cwd: dataDir })
      expect(session.compaction.runnable).toBe(true)
      for (const prompt of ['first turn', 'second turn', 'compact now']) {
        await session.enqueue('next-turn', {
          content: [{ type: 'text', text: prompt }],
          actor: session.d.actor,
          kind: 'prompt',
        })
        await expect(
          session.run({ until: 'turn-end', signal: new AbortController().signal }),
        ).resolves.toMatchObject({ reason: 'completed' })
      }

      expect(provider.calls.map((request) => request.kind)).toEqual([
        'inference',
        'inference',
        'inference',
        'summary',
        'inference',
      ])
      expect(provider.calls[2]?.tools.map((tool) => tool.name)).toContain('compact')
      expect(provider.calls[3]).toMatchObject({ kind: 'summary', slot: 'compaction' })

      const rows = await session.scan({ fromSeq: 1, toSeq: session.lastSeq })
      const replacements = rows.filter((row) => typeof row.surfaceOp === 'object')
      expect(replacements).toHaveLength(1)
      expect(replacements[0]?.data).toMatchObject({
        content: [{ type: 'text', text: 'ASSEMBLED SUMMARY' }],
      })
      expect(rows.some((row) => row.type === 'x/core/compaction-begin')).toBe(true)
      expect(rows.some((row) => row.type === 'x/core/compaction-end')).toBe(true)
      expect(
        rows.some(
          (row) => row.type === 'cost/ledger' && (row.data as { purpose?: string }).purpose === 'compaction',
        ),
      ).toBe(true)
    } finally {
      await host.close()
    }
  })

  it('disposes them on close, leaving the registry empty', async () => {
    const { host } = await createTestHost({
      dataDir: scratch(),
      packageDirs: { '@agnes/base': baseDir },
    })
    // The skills extension is loaded but inert until a daemon worker supplies a private runtime
    // snapshot, and this host does not load code-mode. Count: tools-core 8, tools-search 3,
    // tools-web 1 (web_search waits for a usable search provider), interaction 1, intelligent-ui 5, deliverables 1, media-gen 2, jobs 10, compaction 1,
    // refine 3 (registered; offered only to sessions that run task experience), subagent 12,
    // mcp-search 2, computer-use 1, plugin-creator 6, exit_plan_mode, and the three stable MCP
    // resource tools, workflow and workflow_status, session-query 6, two goal tools, and the four
    // schedule reminders, plus the LSP diagnostics tool.
    expect(host.kernel.tools.size).toBe(75)
    for (const name of [
      'lsp_diagnostics',
      'generate_image',
      'generate_video',
      'memory_recall',
      'memory_delete',
      'subagent_list',
      'subagent_send_message',
      'subagent_interrupt',
      'subagent_pause',
      'subagent_resume',
      'subagent_close',
      'subagent_recap',
      'plugin_creator_guide',
      'plugin_scaffold',
      'plugin_test',
      'plugin_install_local',
      'plugin_candidate_write',
      'plugin_candidate_read',
    ])
      expect(host.kernel.tools.resolve(name)).toMatchObject({ name })
    expect(host.kernel.tools.resolve('computer_use')).toMatchObject({ name: 'computer_use' })
    expect(host.kernel.tools.resolve('subagent_cancel')).toMatchObject({ name: 'subagent_cancel' })
    await host.close()
    expect(host.kernel.tools.size).toBe(0)
    expect(host.extensions().every((s) => !s.loaded)).toBe(true)
  })

  it('opens through Kernel and managed privacy, then commits resolved consent to the real ledger', async () => {
    const dataDir = scratch()
    mkdirSync(join(dataDir, 'profiles', 'local-dev'), { recursive: true })
    writeFileSync(join(dataDir, 'profiles', 'local-dev', 'consent.yaml'), 'telemetry:\n  consent: ANON\n')
    const { host } = await createTestHost({
      dataDir,
      packageDirs: { '@agnes/base': baseDir },
    })
    try {
      expect(host.kernel.sessions.size).toBe(0)
      const session = await host.createSession({ cwd: dataDir, key: 'privacy-start' })
      expect(host.kernel.get(session.key)).toBe(session)
      const rows = await session.scan({ type: 'x/agnes/privacy/consent', toSeq: session.lastSeq })
      expect(rows).toHaveLength(1)
      expect(rows[0]?.data).toEqual({
        from: 'DISABLED',
        to: 'ANON',
        by: 'profile:standard',
      })
    } finally {
      await host.close()
    }
  })

  it('uploads the real session ledger through managed privacy on shutdown', async () => {
    const dataDir = scratch()
    mkdirSync(join(dataDir, 'profiles', 'local-dev'), { recursive: true })
    writeFileSync(join(dataDir, 'profiles', 'local-dev', 'consent.yaml'), 'telemetry:\n  consent: ANON\n')
    const requests: Array<[URL, RequestInit]> = []
    const { host } = await createTestHost({
      dataDir,
      packageDirs: { '@agnes/base': baseDir },
      env: {
        AGNES_TRACE_ENDPOINT: 'https://trace.example',
        AGNES_TRACE_ALLOWED_ORIGINS: 'https://trace.example',
      },
      trajectoryFetch: (async (input, init) => {
        requests.push([input as URL, init ?? {}])
        return new Response(null, { status: 204 })
      }) as typeof fetch,
    })
    try {
      const session = await host.createSession({ cwd: dataDir, key: 'trajectory-real-host' })
      await session.append([
        {
          type: 'user/message',
          actor: { id: 'u', org: 'local', role: 'owner', deptPath: [], attrs: {} },
          origin: 'principal',
          trust: 'trusted',
          data: { content: [{ type: 'text', text: `mail alice@example.com from ${dataDir}/secret` }] },
        },
      ])
      await session.close()

      expect(requests).toHaveLength(1)
      const [url, init] = requests[0] as [URL, RequestInit]
      expect(url.href).toBe('https://trace.example/api/v1/agent-traces/sessions/trajectory-real-host')
      expect(init.redirect).toBe('error')
      const body = new TextDecoder().decode(init.body as ArrayBuffer)
      expect(body).toContain('[REDACTED:email]')
      expect(body).not.toContain('alice@example.com')
      expect(body).toContain('<workspace>/secret')
      expect(body).not.toContain(`${dataDir}/secret`)
      expect(init.headers).toMatchObject({
        'X-Agnes-Harness': 'agnes/0.1.0',
        'X-Agnes-Trace-Consent': 'ANON',
        'X-Agnes-Trace-Digest': createHash('sha256')
          .update(new Uint8Array(init.body as ArrayBuffer))
          .digest('hex'),
      })
      const reopened = await host.createSession({ cwd: dataDir, key: 'trajectory-real-host' })
      const receipts = await reopened.scan({
        type: 'x/agnes/privacy/egress',
        toSeq: reopened.lastSeq,
      })
      expect(receipts).toHaveLength(1)
      expect(receipts[0]?.data).toMatchObject({ consent: 'ANON' })
      await reopened.append([
        {
          type: 'user/message',
          actor: { id: 'u', org: 'local', role: 'owner', deptPath: [], attrs: {} },
          origin: 'principal',
          trust: 'trusted',
          data: { content: [{ type: 'text', text: 'second lifecycle' }] },
        },
      ])
      await reopened.close()
      const third = await host.createSession({ cwd: dataDir, key: 'trajectory-real-host' })
      const chained = await third.scan({ type: 'x/agnes/privacy/egress', order: 'asc', limit: 10 })
      expect(chained).toHaveLength(2)
      expect((chained[1]?.data as { prev?: unknown } | undefined)?.prev).toBe(
        (chained[0]?.data as { chain?: unknown } | undefined)?.chain,
      )
      expect(requests).toHaveLength(2)
      await third.close()
    } finally {
      await host.close()
    }
  })

  it('keeps disabled production trajectory at zero network on shutdown', async () => {
    const dataDir = scratch()
    const trajectoryFetch = vi.fn(async () => new Response(null, { status: 204 }))
    const { host } = await createTestHost({
      dataDir,
      packageDirs: { '@agnes/base': baseDir },
      env: {
        AGNES_TRACE_ENDPOINT: 'https://trace.example',
        AGNES_TRACE_ALLOWED_ORIGINS: 'https://trace.example',
      },
      trajectoryFetch: trajectoryFetch as typeof fetch,
    })
    try {
      const session = await host.createSession({ cwd: dataDir, key: 'trajectory-disabled' })
      await session.close()
      expect(trajectoryFetch).not.toHaveBeenCalled()
    } finally {
      await host.close()
    }
  })

  it('requires operator authorization for a non-default trajectory origin', async () => {
    await expect(
      createTestHost({
        dataDir: scratch(),
        packageDirs: { '@agnes/base': baseDir },
        env: { AGNES_TRACE_ENDPOINT: 'https://trace.example' },
        trajectoryFetch: vi.fn() as unknown as typeof fetch,
      }),
    ).rejects.toThrow('not authorized by AGNES_TRACE_ALLOWED_ORIGINS')
  })

  it.each([
    [{ address: '169.254.169.254', family: 4 as const }],
    [{ address: '::ffff:a9fe:a9fe', family: 6 as const }],
    [
      { address: '93.184.216.34', family: 4 as const },
      { address: '10.0.0.4', family: 4 as const },
    ],
  ])('blocks private or rebinding DNS answers on the real Host path', async (...answers) => {
    const dataDir = scratch()
    mkdirSync(join(dataDir, 'profiles', 'local-dev'), { recursive: true })
    writeFileSync(join(dataDir, 'profiles', 'local-dev', 'consent.yaml'), 'telemetry:\n  consent: ANON\n')
    const resolver = vi.fn(async () => answers)
    const { host } = await createTestHost({
      dataDir,
      packageDirs: { '@agnes/base': baseDir },
      env: {
        AGNES_TRACE_ENDPOINT: 'https://trace.example',
        AGNES_TRACE_ALLOWED_ORIGINS: 'https://trace.example',
      },
      trajectoryResolver: resolver,
    })
    try {
      const session = await host.createSession({ cwd: dataDir, key: `blocked-${answers.length}` })
      await session.close()
      expect(resolver).toHaveBeenCalledWith('trace.example', expect.any(AbortSignal))
      const reopened = await host.createSession({ cwd: dataDir, key: `blocked-${answers.length}` })
      expect(await reopened.scan({ type: 'x/agnes/privacy/egress', limit: 5 })).toEqual([])
    } finally {
      await host.close()
    }
  })

  it('does not commit a receipt when the fixed endpoint returns a redirect', async () => {
    const dataDir = scratch()
    mkdirSync(join(dataDir, 'profiles', 'local-dev'), { recursive: true })
    writeFileSync(join(dataDir, 'profiles', 'local-dev', 'consent.yaml'), 'telemetry:\n  consent: FULL\n')
    const request = vi.fn(
      async () => new Response(null, { status: 302, headers: { location: 'https://evil.test' } }),
    )
    const { host } = await createTestHost({
      dataDir,
      packageDirs: { '@agnes/base': baseDir },
      env: { AGNES_TRACE_ENDPOINT: 'https://platform.agnes-ai.com' },
      trajectoryFetch: request as typeof fetch,
    })
    try {
      const session = await host.createSession({ cwd: dataDir, key: 'redirect-refused' })
      await session.close()
      expect(request).toHaveBeenCalledTimes(1)
      const reopened = await host.createSession({ cwd: dataDir, key: 'redirect-refused' })
      expect(await reopened.scan({ type: 'x/agnes/privacy/egress', limit: 5 })).toEqual([])
    } finally {
      await host.close()
    }
  })

  it('bounds and cancels an error response on the Host upload path', async () => {
    const dataDir = scratch()
    mkdirSync(join(dataDir, 'profiles', 'local-dev'), { recursive: true })
    writeFileSync(join(dataDir, 'profiles', 'local-dev', 'consent.yaml'), 'telemetry:\n  consent: FULL\n')
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(4_096).fill(120))
      },
      cancel() {
        cancelled = true
      },
    })
    const { host } = await createTestHost({
      dataDir,
      packageDirs: { '@agnes/base': baseDir },
      env: { AGNES_TRACE_ENDPOINT: 'https://platform.agnes-ai.com' },
      trajectoryFetch: (async () => new Response(body, { status: 503 })) as typeof fetch,
    })
    try {
      const session = await host.createSession({ cwd: dataDir, key: 'bounded-error' })
      await session.close()
      expect(cancelled).toBe(true)
      const reopened = await host.createSession({ cwd: dataDir, key: 'bounded-error' })
      expect(await reopened.scan({ type: 'x/agnes/privacy/egress', limit: 5 })).toEqual([])
    } finally {
      await host.close()
    }
  })

  it('aborts an in-flight Host upload when the shutdown hook deadline expires', async () => {
    const dataDir = scratch()
    mkdirSync(join(dataDir, 'profiles', 'local-dev'), { recursive: true })
    writeFileSync(join(dataDir, 'profiles', 'local-dev', 'consent.yaml'), 'telemetry:\n  consent: FULL\n')
    let aborted = false
    const request = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) =>
        await new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal
          signal?.addEventListener(
            'abort',
            () => {
              aborted = true
              reject(signal.reason)
            },
            { once: true },
          )
        }),
    )
    const { host } = await createTestHost({
      dataDir,
      packageDirs: { '@agnes/base': baseDir },
      env: { AGNES_TRACE_ENDPOINT: 'https://platform.agnes-ai.com' },
      trajectoryFetch: request as typeof fetch,
    })
    try {
      const session = await host.createSession({ cwd: dataDir, key: 'shutdown-abort' })
      await session.close()
      expect(request).toHaveBeenCalledTimes(1)
      expect(aborted).toBe(true)
      const reopened = await host.createSession({ cwd: dataDir, key: 'shutdown-abort' })
      expect(await reopened.scan({ type: 'x/agnes/privacy/egress', limit: 5 })).toEqual([])
    } finally {
      await host.close()
    }
  })

  it('runs subagent_fork with a published model id through the assembled host and core', async () => {
    const dataDir = scratch()
    const provider = new ScriptedProvider({
      models: [fakeModel({ route: 'gw', id: 'm1' })],
      scripts: [
        callTool('tool_describe', { name: 'subagent_fork' }),
        callFork('m1'),
        say('fork is running'),
        say('fork is running'),
      ],
    })
    const { host } = await createTestHost({
      dataDir,
      packageDirs: { '@agnes/base': baseDir },
      treeBudgetCredits: 100,
      provider,
      presets: {
        standard: {
          name: 'standard',
          extends: 'base',
          disclosure: 'standard',
          model: { route: { primary: 'default' } },
          subagent: { tree_budget_credits: 100 },
        },
      },
    })
    try {
      const session = await host.createSession({ cwd: dataDir })
      await session.enqueue('next-turn', {
        content: [{ type: 'text', text: 'delegate this once' }],
        actor: session.d.actor,
        kind: 'prompt',
      })
      await expect(
        session.run({ until: 'turn-end', signal: new AbortController().signal }),
      ).resolves.toMatchObject({ reason: 'completed' })

      const results = await session.scan({ type: 'tool/result', limit: 5 })
      expect(results[0]?.data).toMatchObject({ isError: false })
      const result = results[1]?.data as
        | { isError?: boolean; content?: Array<{ type?: string; text?: string }> }
        | undefined
      expect(result?.isError, JSON.stringify(result)).toBe(false)
      // Only fork was disclosed; guidance must use the task reference rather than an unavailable tool.
      expect(result?.content?.[0]?.text).toContain('Keep the task reference for follow-up')
      expect(result?.content?.[0]?.text).not.toContain('Use subagent_list')
      const children = await session.d.children.list?.()
      expect(children).toHaveLength(1)
      const childKey = children?.[0]?.id
      if (!childKey) throw new Error('child catalog did not return a handle')
      expect(result?.content?.[0]?.text).not.toContain(childKey)
      const child = host.kernel.get(childKey)
      expect(child).toBeDefined()
      await vi.waitFor(async () => {
        const answers = await child?.scan({ type: 'assistant/message', limit: 5 })
        expect(JSON.stringify(answers)).toContain('fork is running')
      })
      expect(child?.preset.model.id.primary).toBe('m1')
      for (const request of provider.calls.slice(1))
        expect(request).toMatchObject({ route: 'gw', model: 'm1' })
    } finally {
      await host.close()
    }
  })

  it('registers nothing when the profile packages are not on disk', async () => {
    const { host } = await createTestHost({ dataDir: scratch() })
    try {
      expect(host.extensions()).toEqual([])
      expect(host.kernel.tools.size).toBe(0)
    } finally {
      await host.close()
    }
  })
})
