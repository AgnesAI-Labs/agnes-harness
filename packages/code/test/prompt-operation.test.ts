import { type Enforcement, type OpContext, readPreset } from '@agnes/core'
import { actor, fakeProvider, openSession, textTurn } from '@agnes/core/testkit'
import { describe, expect, it } from 'vitest'
import { executionResourcesFact } from '../src/extensions/code-mode/environment.js'
import { createPromptOperation, loadPreset, loadPrompt, operations, PROMPT_SECTIONS } from '../src/index.js'

const platform = {
  shell: () => 'posix',
  snapshot: () => ({ os: 'darwin', arch: 'arm64' }),
  capability: () => ({ level: 'unavailable' }),
}
const deps = { adapters: { platform } }

function ctxFor(over: {
  disclosure?: 'standard' | 'hybrid' | 'code'
  disclosed?: string[]
  cwd?: string
  extraDirectories?: string[]
  now?: number
  promptSections?: string[]
  model?: string
  route?: string
  presetName?: string
  enforcement?: Enforcement
  toolPolicy?: string
}): OpContext {
  return {
    session: {
      key: 'agnes:local:demo:cli:workspace:abcd',
      d: {
        runtime: { enforcement: () => over.enforcement ?? { level: 'none', scope: [] } },
        cwd: over.cwd ?? '/w/repo',
        ...(over.extraDirectories ? { extraDirectories: over.extraDirectories } : {}),
        agnesVersion: '0.1.0',
        clock: () => over.now ?? Date.parse('2026-09-09T04:00:00.000Z'),
      },
    },
    preset: {
      name: over.presetName ?? 'standard',
      disclosure: over.disclosure ?? 'standard',
      approval: over.toolPolicy ? { policy: over.toolPolicy } : {},
      ...(over.promptSections ? { model: { promptSections: over.promptSections } } : {}),
    },
    state: null,
    snapshot: { defs: [], byName: new Map() },
    signal: new AbortController().signal,
    disclosed: over.disclosed ?? ['read', 'shell'],
    model: { slot: 'primary', route: over.route ?? 'ds', model: over.model ?? 'deepseek-chat' },
  } as unknown as OpContext
}

const contribute = (ctx: OpContext) => {
  const op = createPromptOperation(deps)
  const c = op.contribute?.(ctx)
  if (!c?.promptSections) throw new Error('the operation contributed no prompt sections')
  return c.promptSections
}

describe('the prompt operation', () => {
  it.each([false, true])('selects logical-change wording on the wire (%s)', async (enabled) => {
    const provider = fakeProvider([textTurn('answer')])
    const preset = readPreset({ tools: { logical_changes: enabled } }, 'trial')
    const h = await openSession({ provider, preset, operations: [createPromptOperation(deps)] })
    try {
      await h.session.enqueue('next-turn', {
        actor,
        content: [{ type: 'text', text: 'help with this file' }],
      })
      expect((await h.session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
        'completed',
      )
      const lines = provider.requests[0]?.system.split('\n') ?? []
      const line = lines.find((line) => line.startsWith('- Make one logical'))
      if (enabled) {
        expect(line).toMatchInlineSnapshot(
          `"- Make one logical change at a time; it may span several edits or files. Verify the change as a unit before moving on. Prefer the smallest change that works. Independent reads, searches and checks can be issued together in one reply."`,
        )
        expect(lines[lines.indexOf(line ?? '') - 1]).toBe('- Read the file before editing it.')
      } else {
        expect(line).toBeUndefined()
        const implicit = readPreset({}, 'trial')
        const ctx = ctxFor({})
        expect(createPromptOperation(deps).contribute?.({ ...ctx, preset })?.promptSections).toEqual(
          createPromptOperation(deps).contribute?.({ ...ctx, preset: implicit })?.promptSections,
        )
      }
    } finally {
      await h.session.close()
    }
  })
  it('reports the actual Host-selected interpreter while preserving the dialect fallback', () => {
    const description = 'PowerShell 5.1.26100.9444 (Desktop); native argument mode: Legacy'
    const op = createPromptOperation({
      adapters: { platform: { ...platform, shell: () => 'powershell' }, shell: { description } },
    })
    const environment = op.contribute?.(ctxFor({}))?.promptSections?.find((s) => s.id === 'environment')
    expect(environment?.text).toContain(description)
    expect(environment?.text).toContain('curl.exe')
    expect(environment?.text).toContain('5.1 does not support && or ||')
    expect(contribute(ctxFor({})).find((s) => s.id === 'environment')?.text).not.toContain('curl.exe')
    expect(contribute(ctxFor({})).find((s) => s.id === 'environment')?.text).toContain('posix')
  })
  it('is a before-inference operation that contributes prompt text and the tail runtime context, nothing else', () => {
    const op = createPromptOperation(deps)
    expect(op).toMatchObject({ name: 'code:prompts', slot: 'core', replay: 'safe' })
    const c = op.contribute?.(ctxFor({}))
    expect(Object.keys(c ?? {})).toEqual(['promptSections', 'runtimeContext'])
  })

  it('is reachable as the package-level operations table the host reads', async () => {
    expect(Object.keys(operations)).toEqual(['prompts'])
    const op = operations.prompts(deps)
    expect(op.name).toBe('code:prompts')
    expect(await op.applicable(ctxFor({}))).toBe('applied')
    expect(await op.run(ctxFor({}))).toEqual({})
  })

  it('carries the frozen order of every section it contributes, in table order', () => {
    const sections = contribute(ctxFor({}))
    expect(sections.map((s) => s.id)).toEqual([
      'persona',
      'environment',
      'tools-available',
      'coding-doctrine',
    ])
    const table = new Map(PROMPT_SECTIONS.map((s) => [s.id, s.order]))
    expect(sections.map((s) => s.order)).toEqual(sections.map((s) => table.get(s.id)))
    expect(sections.map((s) => s.order)).toEqual([...sections.map((s) => s.order)].sort((a, b) => a - b))
    expect(sections[0]?.id).toBe('persona')
    expect(sections[0]?.order).toBeLessThan(
      Math.min(...PROMPT_SECTIONS.filter((s) => s.owner === 'base').map((s) => s.order)),
    )
    for (const s of sections)
      expect(s.source).toBe(
        ['persona', 'coding-doctrine', 'code-doctrine', 'channel-style'].includes(s.id)
          ? `@agnes/code/prompts/${s.id}.md`
          : '@agnes/code',
      )
  })

  it('states stable platform and transcript guidance in prompt text; volatile facts in the tail runtime context', () => {
    const c = createPromptOperation(deps).contribute?.(
      ctxFor({ cwd: '/other/place', model: 'some-model-9', now: Date.parse('2027-01-02T00:00:00Z') }),
    )
    const text = (c?.promptSections ?? []).map((s) => s.text).join('\n')
    expect(text).toContain('darwin-arm64')
    expect(text).not.toContain('2027-01-02')
    expect(text).not.toContain('agnes:local:demo:cli:workspace:abcd')
    expect(text).not.toContain('some-model-9')
    expect(text).not.toContain('/other/place')
    expect(text).not.toContain('{{')
    expect(c?.runtimeContext).toMatchObject({
      environment: {
        model: 'some-model-9',
        cwd: '/other/place',
        date: '2027-01-02',
        sessionKey: 'agnes:local:demo:cli:workspace:abcd',
      },
    })
    expect(c?.runtimeContext?.environment).not.toHaveProperty('executionResources')
    const minimal = createPromptOperation(deps).contribute?.(
      ctxFor({
        cwd: '/other/place',
        model: 'some-model-9',
        now: Date.parse('2027-01-02T00:00:00Z'),
        promptSections: ['minimal-persona', 'minimal-environment', 'tools-direct', 'minimal-doctrine'],
      }),
    )
    expect(minimal?.runtimeContext?.environment).toMatchObject({
      executionResources: expect.stringMatching(/^\d+ CPUs?, [\d.]+ [KMGTPE]?i?B RAM(?: limit)?$/),
    })
    expect(minimal?.promptSections?.find((s) => s.id === 'minimal-persona')?.source).toBe(
      '@agnes/code/prompts/minimal-persona.md',
    )
  })

  it.each([
    {
      name: 'cgroup v2 nested ancestor limit tightens host CPUs and reports RAM limit',
      os: 'linux',
      hostCpus: 64,
      totalMem: 64 * 1024 ** 3,
      constrainedMem: 4 * 1024 ** 3,
      files: {
        '/proc/self/cgroup': '0::/system.slice/docker-abc.scope',
        '/sys/fs/cgroup/system.slice/cpu.max': '200000 100000',
        '/sys/fs/cgroup/system.slice/docker-abc.scope/cpu.max': 'max 100000',
      },
      want: '2 CPUs, 4 GiB RAM limit',
    },
    {
      name: 'cgroup v2 fractional quota rounds up to 1 CPU singular',
      os: 'linux',
      hostCpus: 16,
      totalMem: 8 * 1024 ** 3,
      constrainedMem: 0,
      files: {
        '/sys/fs/cgroup/cpu.max': '50000 100000',
      },
      want: '1 CPU, 8 GiB RAM',
    },
    {
      name: 'cgroup v1 cpu,cpuacct nested quota bounds host CPUs and ignores -1',
      os: 'linux',
      hostCpus: 32,
      totalMem: 32 * 1024 ** 3,
      constrainedMem: 64 * 1024 ** 3,
      files: {
        '/proc/self/cgroup': '4:cpu,cpuacct:/kubepods/burstable/pod1',
        '/sys/fs/cgroup/cpu,cpuacct/kubepods/cpu.cfs_quota_us': '300000',
        '/sys/fs/cgroup/cpu,cpuacct/kubepods/cpu.cfs_period_us': '100000',
        '/sys/fs/cgroup/cpu,cpuacct/kubepods/burstable/pod1/cpu.cfs_quota_us': '-1',
        '/sys/fs/cgroup/cpu,cpuacct/kubepods/burstable/pod1/cpu.cfs_period_us': '100000',
      },
      want: '3 CPUs, 32 GiB RAM',
    },
    {
      name: 'cgroup v1 cpuacct,cpu falls back to cpu,cpuacct nested mount and rejects traversal',
      os: 'linux',
      hostCpus: 32,
      totalMem: 32 * 1024 ** 3,
      constrainedMem: 0,
      files: {
        '/proc/self/cgroup': '4:cpuacct,cpu:/kubepods/pod2\n0::/a/../escape',
        '/sys/fs/cgroup/cpu,cpuacct/kubepods/pod2/cpu.cfs_quota_us': ' 400000\n',
        '/sys/fs/cgroup/cpu,cpuacct/kubepods/pod2/cpu.cfs_period_us': '100000 ',
        '/sys/fs/cgroup/a/escape/cpu.max': '100000 100000',
      },
      want: '4 CPUs, 32 GiB RAM',
    },
    {
      name: 'memory formatting promotes values that round up to 1024',
      os: 'darwin',
      hostCpus: 8,
      totalMem: 16 * 1024 ** 3,
      constrainedMem: 1024 * 1024 - 1,
      files: {},
      want: '8 CPUs, 1 MiB RAM limit',
    },
  ])('formats execution resources: $name', ({ os, hostCpus, totalMem, constrainedMem, files, want }) => {
    const map = files as Record<string, string | undefined>
    expect(
      executionResourcesFact(os, {
        hostCpus: () => hostCpus,
        totalMem: () => totalMem,
        constrainedMem: () => constrainedMem,
        readText: (path) => map[path],
      }),
    ).toBe(want)
  })

  it('reads the clock on every call rather than capturing it once', () => {
    const op = createPromptOperation(deps)
    let now = Date.parse('2026-09-09T00:00:00Z')
    const ctx = ctxFor({})
    ;(ctx.session as unknown as { d: { clock: () => number } }).d.clock = () => now
    const first = op.contribute?.(ctx)
    now = Date.parse('2026-12-25T00:00:00Z')
    const second = op.contribute?.(ctx)
    expect(first?.promptSections).toEqual(second?.promptSections)
    expect(first?.runtimeContext).toMatchObject({ environment: { date: '2026-09-09' } })
    expect(second?.runtimeContext).toMatchObject({ environment: { date: '2026-12-25' } })
  })

  it('keeps search guidance stable and lists authorized directories only in runtime context', () => {
    const op = createPromptOperation(deps)
    const configured = op.contribute?.(ctxFor({ extraDirectories: ['/z/lib', '/a/data'] }))
    expect(configured?.runtimeContext?.environment).toMatchObject({ extraDirectories: ['/a/data', '/z/lib'] })
    for (const ctx of [ctxFor({}), ctxFor({ extraDirectories: [] })]) {
      const c = op.contribute?.(ctx)
      expect(c?.promptSections).toEqual(configured?.promptSections)
      expect(c?.runtimeContext?.environment).not.toHaveProperty('extraDirectories')
    }
  })

  it('renders tool guidance as prompt text, keeping runtime context limited to facts', () => {
    const op = createPromptOperation(deps)
    for (const disclosed of [['read', 'write', 'grep'], []]) {
      const c = op.contribute?.(
        ctxFor({
          disclosed,
          promptSections: ['persona', 'environment', 'tools-available', 'coding-doctrine'],
        }),
      )
      expect(c?.promptSections?.find((s) => s.id === 'tools-available')?.text).toContain(
        disclosed.length ? 'Use only tools offered in this request' : 'You have no tools on this request',
      )
      expect(c?.runtimeContext).not.toHaveProperty('tools')
      expect(JSON.stringify(c?.runtimeContext)).not.toContain('tool_search')
    }
    // A derived recipe keeps its selected sections.
    const preset = readPreset(loadPreset('minimal-code'), 'derived')
    const direct = (disclosed: string[], recipe = preset) =>
      contribute({ ...ctxFor({ disclosed }), preset: recipe })
    const text = (sections: ReturnType<typeof direct>) => sections.map((s) => s.text).join('\n')
    const defaults = direct(['shell'])
    const shell = text(defaults)
    expect(shell).not.toMatch(/tool_search|tool_describe|skill_read|session_search|job_kill/)
    expect(shell).not.toContain(loadPrompt('delivery-check'))
    expect(shell).toContain('Prefer foreground commands')
    expect(shell).toContain(loadPrompt('minimal-persona'))
    expect(shell).toContain(loadPrompt('minimal-doctrine'))
    expect(shell).not.toContain(loadPrompt('persona'))
    expect(shell).not.toContain('Do not widen the search to parent directories')
    const withCheck = {
      ...preset,
      model: {
        ...preset.model,
        promptSections: [...(preset.model.promptSections ?? []), 'delivery-check'],
      },
    }
    const selected = direct(['shell'], withCheck)
    const checks = selected.filter((s) => s.id === 'delivery-check').map((s) => s.text)
    expect(checks).toEqual([loadPrompt('delivery-check')])
    expect(checks[0]).toContain('original request')
    expect(checks[0]).toContain('exact wording and format')
    expect(selected.filter((s) => s.id !== 'delivery-check')).toEqual(defaults)
    expect(text(direct(['shell', 'job_output', 'job_list', 'job_kill']))).not.toContain(
      'Prefer foreground commands',
    )
    const empty = direct([])
    expect(text(empty)).toContain('You have no tools')
    expect(text(empty)).not.toContain(loadPrompt('minimal-doctrine'))
    expect(text(empty)).not.toContain(loadPrompt('delivery-check'))
    expect(direct([], withCheck)).toEqual(empty)
    const short = {
      ...preset,
      model: {
        ...preset.model,
        promptSections: [...(preset.model.promptSections ?? []), 'tools-direct-short'],
      },
    }
    const shorter = loadPrompt('tools-direct-short')
    const minimal = readPreset(loadPreset('minimal-code'), 'minimal-code')
    expect(direct(['shell'], minimal)).toEqual(defaults)
    expect(direct([], minimal)).toEqual(empty)
    for (const custom of [short, withCheck])
      expect(direct(['shell'], { ...custom, name: minimal.name })).toEqual(direct(['shell'], custom))
    expect(shorter.length).toBeLessThan(loadPrompt('tools-direct').length)
    expect(shorter).toContain('permissions and approvals')
    for (const offered of [[], ['shell'], ['read', 'write', 'edit', 'shell'], ['shell', 'job_kill']]) {
      expect(direct(offered, short)).toEqual(
        direct(offered).map((s) => (s.id === 'tools-direct' && offered.length ? { ...s, text: shorter } : s)),
      )
    }
    expect(
      text(contribute(ctxFor({ promptSections: ['tools-available', 'tools-direct-short'] }))),
    ).not.toContain(shorter)
    expect(
      contribute(ctxFor({ presetName: 'minimal-code' }))
        .map((s) => s.text)
        .join('\n'),
    ).toContain('tool_search if offered')
  })

  // The two doctrine sections are the pair that can lie about what the model can do, so each is
  // pinned to the condition that makes it true rather than to the preset that usually implies it.
  it('teaches run_code only where run_code is actually offered', () => {
    const without = contribute(ctxFor({ disclosure: 'hybrid', disclosed: ['read'] }))
    expect(without.map((s) => s.id)).not.toContain('code-doctrine')
    const with_ = contribute(ctxFor({ disclosure: 'hybrid', disclosed: ['read', 'run_code'] }))
    expect(with_.map((s) => s.id)).toEqual([
      'persona',
      'environment',
      'tools-available',
      'coding-doctrine',
      'code-doctrine',
      'tools:sdk',
    ])
  })

  it('drops the direct-editing rules under code disclosure', () => {
    const ids = contribute(ctxFor({ disclosure: 'code', disclosed: ['run_code'] })).map((s) => s.id)
    expect(ids).toEqual(['persona', 'environment', 'tools-available', 'code-doctrine', 'tools:sdk'])
  })

  it.each(['minimal', 'ptc'] as const)('shares delivery and workspace lookup rules with %s', (name) => {
    const preset = readPreset(loadPreset(name), name)
    const disclosed = name === 'ptc' ? ['run_code'] : ['read', 'grep', 'find', 'ls']
    const sections = contribute({ ...ctxFor({ disclosed }), preset })
    expect(sections.map((s) => s.id)).not.toContain('coding-doctrine')
    const text = sections.map((s) => s.text).join('\n')
    expect(text).toContain('complete requested content in the final reply')
    expect(text).toContain('search once by filename under cwd')
  })

  it('keeps the assembled system string byte-identical across a model switch, a preset-name switch, and a cwd change, holding disclosure fixed', () => {
    // Replicates the exact join packages/core/src/request/to-provider.ts uses to flatten sections
    // into the wire system string: req.sections.map((s) => s.text).join('\n\n').
    const flatten = (over: Parameters<typeof ctxFor>[0]) =>
      contribute(ctxFor(over))
        .map((s) => s.text)
        .join('\n\n')
    const base = flatten({})
    expect(base.length).toBeGreaterThan(500)
    expect(base).toContain(
      'You are Agnes, a general-purpose AI agent developed by Agnes AI and powered by Agnes Harness.',
    )
    expect(flatten({ model: 'a-totally-different-model', route: 'a-different-route' })).toBe(base)
    expect(flatten({ presetName: 'renamed-preset' })).toBe(base)
    expect(flatten({ cwd: '/a/totally/different/workspace' })).toBe(base)
    expect(flatten({ model: 'm2', route: 'r2', presetName: 'p2', cwd: '/x' })).toBe(base)
  })
})

describe('the command isolation fact', () => {
  const boundary = {
    contract: 'windows-write-restricted-v1',
    fileWrite: 'acl-partial',
    fileRead: 'unrestricted',
    network: 'unrestricted',
    processTree: 'job-object',
  } as const
  const acl: Enforcement = { level: 'partial', scope: ['file'], boundary }
  const full: Enforcement = { level: 'full', scope: ['file', 'network', 'process'] }
  const none: Enforcement = { level: 'none', scope: [] }
  // What a Windows full-access session really reports: the local probe's unconfined file-only posture.
  const unconfined: Enforcement = { level: 'partial', scope: ['file'] }
  const host = (os: string) => ({
    adapters: {
      platform: {
        ...platform,
        shell: () => (os === 'win32' ? 'powershell' : 'posix'),
        snapshot: () => ({ os, arch: 'x64' }),
        // One platform value for the whole Host: it must not decide any session's fact.
        capability: () => ({ level: 'full' }),
      },
    },
  })
  const facts = (deps: ReturnType<typeof host>, over: Parameters<typeof ctxFor>[0]) => {
    const c = createPromptOperation(deps).contribute?.(ctxFor(over))
    return {
      env: (c?.runtimeContext?.environment ?? {}) as Record<string, unknown>,
      system: (c?.promptSections ?? []).map((section) => section.text).join('\n'),
    }
  }
  const WRITE =
    'Windows：工作区和本次临时目录使用 ACL 部分写限制，非严格路径隔离；读取与网络未隔离。受保护文件仍由文件工具检查，任意脚本不具备同等保护。'
  const READ = 'Windows：不授予工作区或临时目录写能力；读取与网络未隔离，工具仍按只读规则使用。'

  it('states the actual boundary of each permission as the last environment fact, never in the system text', () => {
    const windows = host('win32')
    const write = facts(windows, { enforcement: acl, toolPolicy: 'default' })
    expect(write.env.commandIsolation).toBe(
      `${WRITE}工作区内的硬链接若指向工作区外的文件（如 pnpm 存储），那些文件也可经此写入；会话的额外目录没有 ACL 写权限，命令写入那里会被拒绝访问。`,
    )
    expect(Object.keys(write.env).at(-1)).toBe('commandIsolation')
    expect(write.system).not.toContain('ACL')
    expect(facts(windows, { enforcement: acl, toolPolicy: 'read-only' }).env.commandIsolation).toBe(READ)
    expect(facts(windows, { enforcement: unconfined, toolPolicy: 'full-access' }).env.commandIsolation).toBe(
      'Windows：完全访问，命令未隔离',
    )
  })

  it('says a full-access session is not isolated whatever level its unconfined posture reports', () => {
    const windows = host('win32')
    for (const enforcement of [unconfined, none])
      expect(facts(windows, { enforcement, toolPolicy: 'full-access' }).env.commandIsolation).toBe(
        'Windows：完全访问，命令未隔离',
      )
    // A full boundary is isolation, not the unconfined local path.
    expect(facts(windows, { enforcement: full, toolPolicy: 'full-access' }).env).not.toHaveProperty(
      'commandIsolation',
    )
  })

  it('never names the Windows boundary off Windows, whoever reports it', () => {
    for (const toolPolicy of ['default', 'read-only', 'full-access'])
      expect(facts(host('linux'), { enforcement: acl, toolPolicy }).env).not.toHaveProperty(
        'commandIsolation',
      )
  })

  it('reads each session on one Host from its own enforcement, not the platform or its name', () => {
    const windows = host('win32')
    // The Host's platform claims full isolation; the sessions say otherwise and are believed.
    expect(facts(windows, { enforcement: acl, toolPolicy: 'default' }).env.commandIsolation).toContain(
      'ACL 部分写限制',
    )
    expect(facts(windows, { enforcement: none, toolPolicy: 'full-access' }).env.commandIsolation).toBe(
      'Windows：完全访问，命令未隔离',
    )
    // A partial level without the exact contract is not the Windows boundary.
    expect(
      facts(windows, { enforcement: { level: 'partial', scope: ['file'] }, toolPolicy: 'default' }).env,
    ).not.toHaveProperty('commandIsolation')
    // Another provider's full boundary, or a session that is not full access, gets no Windows line.
    expect(facts(windows, { enforcement: full, toolPolicy: 'default' }).env).not.toHaveProperty(
      'commandIsolation',
    )
    expect(facts(windows, { enforcement: none, toolPolicy: 'default' }).env).not.toHaveProperty(
      'commandIsolation',
    )
  })

  const POSIX_FULL =
    'Full access: the harness does not confine commands; installing software needs no approval.'

  it('says off Windows that a full-access session without a boundary runs commands unconfined', () => {
    // What such a session reports: no backend at all, or the unconfined file-only fallback.
    for (const os of ['linux', 'darwin'])
      for (const enforcement of [none, unconfined]) {
        const { env, system } = facts(host(os), { enforcement, toolPolicy: 'full-access' })
        expect(env.commandIsolation).toBe(POSIX_FULL)
        expect(Object.keys(env).at(-1)).toBe('commandIsolation')
        expect(system).not.toContain('Full access:')
      }
  })

  it('says nothing off Windows for any other permission, or where a boundary confines the commands', () => {
    for (const os of ['linux', 'darwin']) {
      for (const toolPolicy of ['default', 'read-only', undefined])
        for (const enforcement of [full, none, unconfined]) {
          const { env } = facts(host(os), { enforcement, ...(toolPolicy ? { toolPolicy } : {}) })
          expect(env).not.toHaveProperty('commandIsolation')
          expect(env.enforcement).toBe('full')
        }
      // Full access with a full boundary (a memory provider keeps the sandbox on) is not unconfined.
      expect(facts(host(os), { enforcement: full, toolPolicy: 'full-access' }).env).not.toHaveProperty(
        'commandIsolation',
      )
    }
  })
})
