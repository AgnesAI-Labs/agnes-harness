import { type Enforcement, type OpContext, readPreset, ToolRegistry } from '@agnes/core'
import { actor, fakeProvider, openSession, textTurn } from '@agnes/core/testkit'
import { describe, expect, it } from 'vitest'
import { harnessFacts, platformText, sandboxText } from '../src/extensions/code-mode/prompts.js'
import { createPromptOperation, loadPreset, loadPrompt, operations, PROMPT_SECTIONS } from '../src/index.js'
import { tool } from './fixtures/sdk.js'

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
  evalTweaks?: string[]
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
      ...(over.evalTweaks ? { tools: { evalTweaks: over.evalTweaks } } : {}),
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
    // A derived recipe keeps its selected sections. Renaming one does not grant it guidance.
    const preset = readPreset(loadPreset('minimal-code'), 'derived')
    const direct = (disclosed: string[], recipe = preset) =>
      contribute({ ...ctxFor({ disclosed }), preset: recipe })
    const text = (sections: ReturnType<typeof direct>) => sections.map((s) => s.text).join('\n')
    const defaults = direct(['shell'])
    const shell = text(defaults)
    expect(shell).not.toMatch(/tool_search|tool_describe|skill_read|session_search|job_kill/)
    expect(shell).not.toContain(loadPrompt('delivery-check'))
    expect(shell).toContain('Prefer foreground commands')
    expect(shell).toContain(loadPrompt('coding-doctrine'))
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
    expect(text(empty)).not.toMatch(/original request|Check the exit status/)
    expect(direct([], withCheck)).toEqual(empty)
    const short = {
      ...preset,
      model: {
        ...preset.model,
        promptSections: [...(preset.model.promptSections ?? []), 'tools-direct-short'],
      },
    }
    const shorter = loadPrompt('tools-direct-short')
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

// The system text one real session sends for a preset with these switches, on a request that offers a tool.
async function systemTextUnder(tweaks: string[]): Promise<string> {
  const provider = fakeProvider([textTurn('answer')])
  const preset = readPreset({ tools: { eval_tweaks: tweaks } }, 'trial')
  const registry = new ToolRegistry()
  registry.add(tool('read'), { source: 'fixture/sdk', trust: 'trusted' })
  const h = await openSession({ provider, preset, registry, operations: [createPromptOperation(deps)] })
  try {
    await h.session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'port this model' }] })
    expect((await h.session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
      'completed',
    )
    expect(provider.requests[0]?.tools.length).toBeGreaterThan(0)
    return provider.requests[0]?.system ?? ''
  } finally {
    await h.session.close()
  }
}

describe('the prompt operation under the spec-fidelity switch', () => {
  const FIDELITY = loadPrompt('spec-fidelity')
  const without = (ctx: OpContext) => contribute(ctx).filter((s) => s.id !== 'spec-fidelity')

  it('adds one section after the working rules and leaves every other section as it was', () => {
    const off = contribute(ctxFor({}))
    const on = contribute(ctxFor({ evalTweaks: ['closed-book', 'spec-fidelity'] }))
    expect(off.map((s) => s.id)).not.toContain('spec-fidelity')
    expect(on.map((s) => s.id)).toEqual([
      'persona',
      'environment',
      'tools-available',
      'coding-doctrine',
      'spec-fidelity',
    ])
    expect(on.filter((s) => s.id !== 'spec-fidelity')).toEqual(off)
    expect(on.at(-1)).toEqual({ id: 'spec-fidelity', order: 133, text: FIDELITY, source: '@agnes/code' })
    expect(FIDELITY).toContain(
      'only the operations and constants that are written in the request or in those files',
    )
    expect(FIDELITY).toContain('normalization')
    expect(FIDELITY).toContain('higher confidence on a sample input')
  })

  it('sits at its registered order when later sections follow it', () => {
    for (const over of [
      { disclosed: ['read', 'run_code'] },
      { disclosure: 'hybrid' as const, disclosed: ['read', 'run_code'] },
      { promptSections: ['persona', 'environment', 'tools-available', 'coding-doctrine', 'channel-style'] },
    ]) {
      const off = contribute(ctxFor(over))
      const on = contribute(ctxFor({ ...over, evalTweaks: ['spec-fidelity'] }))
      expect(off.at(-1)?.order).toBeGreaterThan(133)
      expect(on.filter((s) => s.id !== 'spec-fidelity')).toEqual(off)
      const at = on.findIndex((s) => s.id === 'spec-fidelity')
      expect(on[at - 1]?.id).toBe('coding-doctrine')
      expect(on[at + 1]?.order).toBeGreaterThan(133)
      expect(on).toHaveLength(off.length + 1)
    }
  })

  it('says nothing unless the preset names the switch', () => {
    for (const evalTweaks of [undefined, [], ['closed-book', 'container-limits', 'minimal-harness']])
      expect(contribute(ctxFor(evalTweaks ? { evalTweaks } : {})).map((s) => s.id)).not.toContain(
        'spec-fidelity',
      )
  })

  it('is not sent on a request that offers no tools', () => {
    expect(
      contribute(ctxFor({ evalTweaks: ['spec-fidelity'], disclosed: [] })).map((s) => s.id),
    ).not.toContain('spec-fidelity')
  })

  it('is kept when the preset lists its own sections, and changes none of them', () => {
    for (const promptSections of [
      ['persona', 'environment', 'tools-available', 'coding-doctrine'],
      ['persona', 'environment', 'tools-direct', 'coding-doctrine'],
      ['persona'],
    ]) {
      const off = contribute(ctxFor({ promptSections }))
      const on = contribute(ctxFor({ promptSections, evalTweaks: ['spec-fidelity'] }))
      expect(on.filter((s) => s.id === 'spec-fidelity').map((s) => s.text)).toEqual([FIDELITY])
      expect(without(ctxFor({ promptSections, evalTweaks: ['spec-fidelity'] }))).toEqual(off)
      expect(on.map((s) => s.order)).toEqual([...on.map((s) => s.order)].sort((a, b) => a - b))
    }
    // A preset that declares no sections at all sends none, with or without the switch.
    const none = createPromptOperation(deps).contribute?.(
      ctxFor({ promptSections: [], evalTweaks: ['spec-fidelity'] }),
    )
    expect(none?.promptSections).toEqual([])
  })

  it('reaches the model as one more paragraph of the system text, which is otherwise unchanged', async () => {
    const off = await systemTextUnder(['closed-book'])
    const on = await systemTextUnder(['closed-book', 'spec-fidelity'])
    expect(off).not.toContain(FIDELITY)
    expect(on.split(FIDELITY)).toHaveLength(2)
    expect(on.replace(`\n\n${FIDELITY}`, '')).toBe(off)
    // It follows the working rules.
    expect(on.indexOf(FIDELITY)).toBeGreaterThan(on.indexOf(loadPrompt('coding-doctrine')))
  })
})

describe('the prompt operation under the spec-fidelity-2 switch', () => {
  const FIRST = loadPrompt('spec-fidelity')
  const SECOND = loadPrompt('spec-fidelity-2')
  const fidelity = (ctx: OpContext) => contribute(ctx).filter((s) => s.id === 'spec-fidelity')

  it('sends the second wording as the same section, in the same place, and nothing else changes', () => {
    const off = contribute(ctxFor({}))
    const on = contribute(ctxFor({ evalTweaks: ['closed-book', 'spec-fidelity-2'] }))
    expect(on.map((s) => s.id)).toEqual([
      'persona',
      'environment',
      'tools-available',
      'coding-doctrine',
      'spec-fidelity',
    ])
    expect(on.filter((s) => s.id !== 'spec-fidelity')).toEqual(off)
    expect(on.at(-1)).toEqual({ id: 'spec-fidelity', order: 133, text: SECOND, source: '@agnes/code' })
    expect(SECOND).not.toBe(FIRST)
    // What the second wording adds: the default for a step nobody specified, and which side wins.
    expect(SECOND).toContain('When a step is needed but not specified there')
    expect(SECOND).toContain(
      "do the plain conversion that the file format and the framework's default loader imply",
    )
    expect(SECOND).toContain('what is written wins over what is likely')
    expect(SECOND.split('\n\n')).toHaveLength(2)
  })

  it('sends one paragraph, the second wording, when a preset names both switches', () => {
    for (const evalTweaks of [
      ['spec-fidelity', 'spec-fidelity-2'],
      ['spec-fidelity-2', 'spec-fidelity'],
    ])
      expect(fidelity(ctxFor({ evalTweaks })).map((s) => s.text)).toEqual([SECOND])
  })

  it('leaves the first wording to its own switch', () => {
    expect(fidelity(ctxFor({ evalTweaks: ['spec-fidelity'] })).map((s) => s.text)).toEqual([FIRST])
    expect(fidelity(ctxFor({ evalTweaks: ['closed-book'] }))).toEqual([])
  })

  it('follows the same sending rules as the first wording', () => {
    // Not on a request that offers no tools.
    expect(fidelity(ctxFor({ evalTweaks: ['spec-fidelity-2'], disclosed: [] }))).toEqual([])
    // Kept under a preset's own section list, which it does not disturb; at its order when sections follow.
    for (const over of [
      { promptSections: ['persona', 'environment', 'tools-available', 'coding-doctrine'] },
      { promptSections: ['persona'] },
      { promptSections: ['persona', 'environment', 'tools-available', 'coding-doctrine', 'channel-style'] },
      { disclosed: ['read', 'run_code'] },
    ]) {
      const off = contribute(ctxFor(over))
      const on = contribute(ctxFor({ ...over, evalTweaks: ['spec-fidelity-2'] }))
      expect(on.filter((s) => s.id === 'spec-fidelity').map((s) => s.text)).toEqual([SECOND])
      expect(on.filter((s) => s.id !== 'spec-fidelity')).toEqual(off)
      expect(on.map((s) => s.order)).toEqual([...on.map((s) => s.order)].sort((a, b) => a - b))
    }
    // A preset that declares no sections at all sends none.
    expect(
      createPromptOperation(deps).contribute?.(
        ctxFor({ promptSections: [], evalTweaks: ['spec-fidelity-2'] }),
      )?.promptSections,
    ).toEqual([])
  })

  it('reaches the model as these two paragraphs and no trace of the first wording', async () => {
    const off = await systemTextUnder(['closed-book'])
    const on = await systemTextUnder(['closed-book', 'spec-fidelity-2'])
    expect(on.split(SECOND)).toHaveLength(2)
    expect(on.replace(`\n\n${SECOND}`, '')).toBe(off)
    expect(on).not.toContain(FIRST)
    expect(on.indexOf(SECOND)).toBeGreaterThan(on.indexOf(loadPrompt('coding-doctrine')))
    // Both switches: still one copy of the second wording, none of the first.
    const both = await systemTextUnder(['closed-book', 'spec-fidelity', 'spec-fidelity-2'])
    expect(both).toBe(on)
  })
})

describe('the prompt operation under the delivery-check-2 switch', () => {
  const FIRST = loadPrompt('delivery-check')
  const SECOND = loadPrompt('delivery-check-2')
  const check = (ctx: OpContext) => contribute(ctx).filter((s) => s.id === 'delivery-check')
  const LISTED = ['persona', 'environment', 'tools-available', 'coding-doctrine', 'delivery-check']

  it('sends the second wording as the delivery-check section, after the working rules', () => {
    const off = contribute(ctxFor({}))
    const on = contribute(ctxFor({ evalTweaks: ['closed-book', 'delivery-check-2'] }))
    expect(off.map((s) => s.id)).not.toContain('delivery-check')
    expect(on.map((s) => s.id)).toEqual(LISTED)
    expect(on.filter((s) => s.id !== 'delivery-check')).toEqual(off)
    expect(on.at(-1)).toEqual({ id: 'delivery-check', order: 132, text: SECOND, source: '@agnes/code' })
    expect(SECOND).not.toBe(FIRST)
    // What the second wording adds: when to check, against what, and which side wins.
    expect(SECOND).toContain('Before the final reply, read the original request again')
    expect(SECOND).toContain('compare it with those forms character for character')
    expect(SECOND).toContain('not from a check or pattern you wrote earlier')
    expect(SECOND).toContain('what is written wins over what is equivalent')
    expect(SECOND.split('\n\n')).toHaveLength(1)
  })

  it('stands ahead of the spec-fidelity section, each at its own order', () => {
    const fidelityOnly = contribute(ctxFor({ evalTweaks: ['spec-fidelity-2'] }))
    for (const evalTweaks of [
      ['spec-fidelity-2', 'delivery-check-2'],
      ['delivery-check-2', 'spec-fidelity-2'],
    ]) {
      const on = contribute(ctxFor({ evalTweaks }))
      expect(on.slice(-3).map((s) => [s.id, s.order])).toEqual([
        ['coding-doctrine', 130],
        ['delivery-check', 132],
        ['spec-fidelity', 133],
      ])
      expect(on.filter((s) => s.id !== 'delivery-check')).toEqual(fidelityOnly)
      expect(check(ctxFor({ evalTweaks })).map((s) => s.text)).toEqual([SECOND])
    }
  })

  it('sends one section, the second wording, when the preset also lists the first', () => {
    expect(check(ctxFor({ promptSections: LISTED })).map((s) => s.text)).toEqual([FIRST])
    const on = contribute(ctxFor({ promptSections: LISTED, evalTweaks: ['delivery-check-2'] }))
    expect(on.map((s) => s.id)).toEqual(LISTED)
    expect(on.at(-1)?.text).toBe(SECOND)
    expect(on.slice(0, -1)).toEqual(contribute(ctxFor({ promptSections: LISTED })).slice(0, -1))
  })

  it('leaves the first wording to a preset that lists it, and sends nothing when neither asks', () => {
    expect(check(ctxFor({ evalTweaks: ['closed-book', 'spec-fidelity-2'] }))).toEqual([])
    expect(check(ctxFor({ promptSections: LISTED, evalTweaks: ['closed-book'] })).map((s) => s.text)).toEqual(
      [FIRST],
    )
  })

  it('follows the sending rules of a section a switch asks for', () => {
    // Not on a request that offers no tools.
    expect(check(ctxFor({ evalTweaks: ['delivery-check-2'], disclosed: [] }))).toEqual([])
    // Kept under a preset's own section list, which it does not disturb; at its order when sections follow.
    for (const over of [
      { promptSections: ['persona', 'environment', 'tools-available', 'coding-doctrine'] },
      { promptSections: ['persona'] },
      { promptSections: ['persona', 'environment', 'tools-available', 'coding-doctrine', 'channel-style'] },
      { disclosed: ['read', 'run_code'] },
    ]) {
      const off = contribute(ctxFor(over))
      const on = contribute(ctxFor({ ...over, evalTweaks: ['delivery-check-2'] }))
      expect(check(ctxFor({ ...over, evalTweaks: ['delivery-check-2'] })).map((s) => s.text)).toEqual([
        SECOND,
      ])
      expect(on.filter((s) => s.id !== 'delivery-check')).toEqual(off)
      expect(on.map((s) => s.order)).toEqual([...on.map((s) => s.order)].sort((a, b) => a - b))
    }
    // A preset that declares no sections at all sends none.
    expect(
      createPromptOperation(deps).contribute?.(
        ctxFor({ promptSections: [], evalTweaks: ['delivery-check-2'] }),
      )?.promptSections,
    ).toEqual([])
  })

  it('reaches the model as one paragraph ahead of the spec-fidelity paragraphs, with nothing else changed', async () => {
    const off = await systemTextUnder(['closed-book', 'spec-fidelity-2'])
    const on = await systemTextUnder(['closed-book', 'spec-fidelity-2', 'delivery-check-2'])
    expect(on.split(SECOND)).toHaveLength(2)
    expect(on.replace(`\n\n${SECOND}`, '')).toBe(off)
    expect(on).not.toContain(FIRST)
    expect(on.indexOf(SECOND)).toBeGreaterThan(on.indexOf(loadPrompt('coding-doctrine')))
    expect(on.indexOf(SECOND)).toBeLessThan(on.indexOf(loadPrompt('spec-fidelity-2')))
  })
})

describe('the prompt operation under the minimal-harness switch', () => {
  it('hands Core the workspace, platform and sandbox, which open the request as a context message', async () => {
    const provider = fakeProvider([textTurn('answer')])
    const preset = readPreset({ tools: { eval_tweaks: ['minimal-harness'] } }, 'trial')
    const h = await openSession({ provider, preset, operations: [createPromptOperation(deps)] })
    try {
      await h.session.enqueue('next-turn', {
        actor,
        content: [{ type: 'text', text: 'help with this file' }],
      })
      expect((await h.session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
        'completed',
      )
      const messages = (provider.requests[0]?.messages ?? []).map((message) =>
        message.content.map((block) => ('text' in block ? block.text : '')).join('|'),
      )
      expect(messages).toHaveLength(2)
      expect(messages[1]).toBe('help with this file')
      const lines = (messages[0] ?? '').split('\n')
      expect(lines[0]).toBe('<harness kind="context">')
      expect(lines.slice(1, 7).map((line) => line.split(': ')[0])).toEqual([
        'workspace',
        'platform',
        'model',
        'date',
        'sandbox',
        'run',
      ])
      expect(lines.at(-1)).toBe('</harness>')
      // The runtime snapshot is not sent as a message; the entries above carry what it held.
      expect(messages.join('\n')).not.toContain('[runtime context]')
    } finally {
      await h.session.close()
    }
  })
  it('names the platform the way a person would, with the release when it is known', () => {
    expect(platformText('linux', 'x64')).toBe('Linux, x64')
    expect(platformText('linux', 'x64', '6.8.0')).toBe('Linux 6.8.0, x64')
    expect(platformText('darwin', 'arm64', '27.2.0')).toBe('macOS (Darwin 27.2.0), arm64')
    expect(platformText('freebsd', 'x64')).toBe('freebsd, x64')
  })
  it('adds the release the platform adapter reports to the platform line', () => {
    const withRelease = { adapters: { platform: { ...platform, release: () => '27.2.0' } } }
    expect(harnessFacts(ctxFor({}), withRelease).platform).toBe('macOS (Darwin 27.2.0), arm64')
    expect(harnessFacts(ctxFor({}), deps).platform).toBe('macOS (Darwin), arm64')
  })
  it('states what confines the session in one line', () => {
    const enforced = { level: 'full', scope: ['file', 'network'] }
    expect(sandboxText({ access: 'full-access', enforcement: enforced })).toBe('off')
    expect(sandboxText({ access: 'workspace-write', enforcement: enforced })).toBe(
      'writes limited to the workspace, network off',
    )
    expect(sandboxText({ access: 'workspace-write', enforcement: { level: 'full', scope: ['file'] } })).toBe(
      'writes limited to the workspace',
    )
    expect(sandboxText({ access: 'read-only', enforcement: { level: 'none', scope: [] } })).toBe(
      'read-only, no writes; not enforced on shell commands here',
    )
  })
})
