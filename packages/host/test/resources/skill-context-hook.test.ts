import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fakeModel, ScriptedProvider } from '@agnes/ai/testkit'
import { ecosystem as baseEcosystem } from '@agnes/base'
import { estimateTokens } from '@agnes/extension-api'
import type { SkillRuntimeInput } from '@agnes/host-extensions/resources/skills'
import type { InferenceEvent, RequestBody } from '@agnes/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { createTestHost } from '../../testkit/index.js'

const baseDir = fileURLToPath(new URL('../../../base', import.meta.url))
const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const BASE_SENTINEL = 'BASE_SENTINEL_SKILL_S00'
const OTHER_EXT_SENTINEL = 'OTHER_EXT_CONTEXT_SENTINEL_SKILL_S00'
const SKILL_BODY = 'Synthetic trusted instructions only.'
const USER_MESSAGE = 'USER_MESSAGE_SENTINEL_SKILL_S00'
const resourceId = `skill/user/user-agnes/${'a'.repeat(64)}`

const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'agnes-skill-context-'))
  dirs.push(dir)
  return dir
}

function readyRuntime(
  overrides: Partial<ReturnType<SkillRuntimeInput['list']>[number]> = {},
): SkillRuntimeInput {
  return {
    list: () => [
      {
        kind: 'skill',
        resourceId,
        name: 'review',
        description: 'Review a change set.',
        revision: 'b'.repeat(64),
        sourceIdentity: { scope: 'user', rootKey: 'user-agnes', sourceId: 'c'.repeat(64) },
        priority: 400,
        resolution: { winner: true, shadowed: [] },
        trust: 'trusted',
        desired: 'enabled',
        actual: 'ready',
        stale: false,
        ...overrides,
      },
    ],
    read: (id) => (id === resourceId ? { ok: true, content: SKILL_BODY } : { ok: false, code: 'NOT_FOUND' }),
    readFile: () => ({ ok: false, code: 'NOT_FOUND' as const }),
  }
}

it('captures readable Skill IDs only inside the owning session workspace', async () => {
  const dataDir = scratch()
  // A binding names the canonical root, which is the native spelling (Windows expands 8.3 names).
  const roots = [realpathSync.native(scratch()), realpathSync.native(scratch())]
  const calls = new AsyncLocalStorage<{ root: string; key: string }>()
  const views = new Map(
    roots.map((root, i) => [
      root,
      readyRuntime({
        resourceId: `skill/workspace/workspace-agnes/${String(i).repeat(64)}`,
        sourceIdentity: { scope: 'workspace', rootKey: 'workspace-agnes', sourceId: String(i).repeat(64) },
      }),
    ]),
  )
  const current = () => views.get(calls.getStore()?.root ?? '')
  const skills: SkillRuntimeInput = {
    list: () => current()?.list() ?? [],
    read: (id, session) =>
      calls.getStore()?.key === session.sessionKey
        ? (current()?.read(id, session) ?? { ok: false, code: 'NOT_FOUND' })
        : { ok: false, code: 'UNAUTHORIZED' },
    readFile: () => ({ ok: false, code: 'NOT_FOUND' }),
    scopeWorkspace: (root, key, invoke) => calls.run({ root, key }, invoke),
  }
  const { host } = await createTestHost({ dataDir, skillResources: skills })
  try {
    const sessions = await Promise.all(
      roots.map((cwd, i) => {
        const key = `scope-${i}`
        return host.createSession({
          key,
          cwd,
          binding: host.acceptWorkspaceBinding(
            {
              version: 1,
              sessionKey: key,
              workspaceId: String(i).repeat(64),
              revision: 1,
              canonicalRoot: cwd,
            },
            key,
          ),
        })
      }),
    )
    const captured = await Promise.all(
      sessions.map((session) => {
        if (!session.d.workspaceInvocation) throw new Error('missing workspace')
        return host.captureSessionCapabilities!(session.key, session.d.workspaceInvocation)
      }),
    )
    captured.forEach((caps, i) => {
      expect(caps.skills.filter((skill) => skill.enabled).map((skill) => skill.id)).toEqual([
        views.get(roots[i]!)!.list()[0]!.resourceId,
      ])
    })
    expect(skills.list()).toEqual([])
    expect(skills.read(resourceId, { sessionKey: sessions[0]!.key })).toEqual({
      ok: false,
      code: 'UNAUTHORIZED',
    })
    await sessions[0]!.close()
    await expect(
      host.captureSessionCapabilities!(sessions[0]!.key, sessions[0]!.d.workspaceInvocation!),
    ).rejects.toThrow()
  } finally {
    await host.close()
  }
})

function manyReadyRuntime(): SkillRuntimeInput {
  return {
    list: () =>
      Array.from({ length: 64 }, (_, index) => ({
        kind: 'skill' as const,
        resourceId: `skill/workspace/workspace-agnes/${String(index).padStart(64, '0')}`,
        name: `skill-${index}`,
        description: 'd'.repeat(512),
        revision: 'a'.repeat(64),
        sourceIdentity: {
          scope: 'workspace' as const,
          rootKey: 'workspace-agnes' as const,
          sourceId: String(index).padStart(64, '0'),
        },
        priority: 500,
        resolution: { winner: true, shadowed: [] },
        trust: 'trusted' as const,
        desired: 'enabled' as const,
        actual: 'ready' as const,
        stale: false,
      })),
    read: () => ({ ok: false as const, code: 'NOT_FOUND' as const }),
    readFile: () => ({ ok: false as const, code: 'NOT_FOUND' as const }),
  }
}

function packages(otherContext: string) {
  return {
    '@agnes/code': {
      operations: {
        sentinel: () => ({
          name: 's00-base-sentinel',
          slot: 'before-inference' as const,
          replay: 'safe' as const,
          applicable: async () => 'applied' as const,
          run: async () => ({}),
          contribute: () => ({
            promptSections: [{ id: 'persona', order: 100, text: BASE_SENTINEL, source: 'test' }],
          }),
        }),
      },
    },
    '@agnes/base': {
      ecosystem: {
        ...baseEcosystem,
        'agnes/hooks-runner': (init: Parameters<(typeof baseEcosystem)['agnes/hooks-runner']>[0]) => {
          const inner = baseEcosystem['agnes/hooks-runner'](init)
          return (api: Parameters<typeof inner>[0]) => {
            const dispose = inner(api)
            const hook = api.registerHook('context', () => ({ additionalContext: otherContext }))
            return () => {
              hook()
              return Promise.resolve(dispose).then((cleanup) => {
                if (typeof cleanup === 'function') cleanup()
              })
            }
          }
        },
      },
    },
  }
}

function say(text: string): InferenceEvent[] {
  return [
    { type: 'text_delta', delta: text },
    { type: 'done', reason: 'stop' },
  ]
}

async function runPrompt(input: {
  contextWindow?: number
  skillResources?: SkillRuntimeInput
  otherContext?: string
  prompt: string
  inspect: (request: RequestBody) => InferenceEvent[]
}): Promise<{ request: RequestBody; overflow: unknown[] }> {
  const dataDir = scratch()
  const provider = new ScriptedProvider({
    models: [fakeModel({ route: 'gw', id: 'm1', contextWindow: input.contextWindow ?? 128000 })],
    scripts: [input.inspect],
    onExhausted: 'error',
  })
  const { host } = await createTestHost({
    dataDir,
    packageDirs: { '@agnes/base': baseDir },
    provider,
    ...(input.skillResources ? { skillResources: input.skillResources } : {}),
    packages: packages(input.otherContext ?? OTHER_EXT_SENTINEL),
  })
  try {
    const session = await host.createSession({ cwd: dataDir })
    await session.enqueue('next-turn', {
      content: [{ type: 'text', text: input.prompt }],
      actor: session.d.actor,
      kind: 'prompt',
    })
    await expect(
      session.run({ until: 'turn-end', signal: new AbortController().signal }),
    ).resolves.toMatchObject({ reason: 'completed' })
    const overflow = await session.scan({ type: 'x/core/hook-context-overflow', toSeq: session.lastSeq })
    const request = provider.calls[0]
    if (!request) throw new Error('provider was not called')
    return { request, overflow }
  } finally {
    await host.close()
  }
}

function expectAssembled(request: RequestBody, opts: { catalog?: boolean; preload?: boolean }) {
  expect(request.system).toContain(BASE_SENTINEL)
  expect(JSON.stringify(request.messages)).toContain(OTHER_EXT_SENTINEL)
  expect(JSON.stringify(request.messages)).toContain(USER_MESSAGE)
  if (opts.catalog) {
    expect(request.system).toContain('review\t')
    expect(request.system).not.toContain(resourceId)
    expect(request.system).toContain('<available_skills>')
    expect(request.tools.find((tool) => tool.name === 'skill_read')).toBeDefined()
    expect(request.tools.find((tool) => tool.name === 'tool_search')).toBeDefined()
  } else {
    expect(request.system).not.toContain('<available_skills>')
  }
  if (opts.preload) {
    expect(JSON.stringify(request.messages)).toContain(SKILL_BODY)
    expect(JSON.stringify(request.messages)).toContain('Host has already loaded it')
    expect(request.tools.find((tool) => tool.name === 'skill_read')).toBeDefined()
    expect(request.tools.find((tool) => tool.name === 'tool_search')).toBeDefined()
  } else {
    expect(request.system).not.toContain(SKILL_BODY)
  }
}

describe('skill context hook assembly', () => {
  it('uses the configured primary model capacity, even for a non-default window', async () => {
    const { request } = await runPrompt({
      contextWindow: 64000,
      skillResources: manyReadyRuntime(),
      prompt: 'help',
      inspect: () => say('ok'),
    })
    const catalog = request.sections?.find((s) => s.id === 'skills')?.text ?? ''
    expect(catalog.match(/^skill-\d+\t/gmu)).toHaveLength(64)
    const baseline = catalog.replace(/^Some skills .*\n/mu, '').replace(/\t[^\n]*/gu, '\t-')
    const cost = estimateTokens(catalog) - estimateTokens(baseline)
    expect(cost).toBeLessThanOrEqual(1280)
    expect(cost).toBeGreaterThan(1100)
  })
  it('keeps base prompt, other extension context, Skill catalog and the user message on a generic query', async () => {
    const { request } = await runPrompt({
      skillResources: readyRuntime(),
      prompt: `Please help. ${USER_MESSAGE}`,
      inspect: (request) => {
        expectAssembled(request, { catalog: true, preload: false })
        return say('ok')
      },
    })
    expect(request.system).not.toContain('E_ENVELOPE')
  })

  it('does not inject a catalog when no Skill is ready and still keeps base prompt and other context', async () => {
    await runPrompt({
      skillResources: readyRuntime({ actual: 'unavailable', trust: 'untrusted', desired: 'disabled' }),
      prompt: `Please help. ${USER_MESSAGE}`,
      inspect: (request) => {
        expectAssembled(request, { catalog: false, preload: false })
        expect(request.system).not.toContain(resourceId)
        return say('ok')
      },
    })
  })

  it('keeps base prompt when an explicitly named Skill is preloaded and does not hide later generic discovery', async () => {
    const dataDir = scratch()
    let firstRequest: RequestBody | undefined
    const provider = new ScriptedProvider({
      models: [fakeModel({ route: 'gw', id: 'm1' })],
      scripts: [
        (request) => {
          firstRequest = request
          expect(request.system).toContain(BASE_SENTINEL)
          expect(JSON.stringify(request.messages)).toContain(OTHER_EXT_SENTINEL)
          expect(JSON.stringify(request.messages)).toContain(resourceId)
          expect(JSON.stringify(request.messages)).toContain(SKILL_BODY)
          expect(JSON.stringify(request).split(SKILL_BODY)).toHaveLength(2)
          expect(request.system).toContain(
            'unless its body is already present as <active_skill>, in which case use it directly.',
          )
          expect(JSON.stringify(request.messages)).toContain('Host has already loaded it')
          expect(request.tools.find((tool) => tool.name === 'skill_read')).toBeDefined()
          expect(request.tools.find((tool) => tool.name === 'tool_search')).toBeDefined()
          expect(JSON.stringify(request.messages)).toContain('Use the review Skill.')
          return say('loaded')
        },
        (request) => {
          expectAssembled(request, { catalog: true, preload: false })
          expect(request.system).toContain('review\t')
          expect(request.system).toBe(firstRequest?.system)
          expect(request.tools).toEqual(firstRequest?.tools)
          expect(request.messages.slice(0, firstRequest?.messages.length)).toEqual(firstRequest?.messages)
          expect(JSON.stringify(request.messages).split('[skill loaded]')).toHaveLength(2)
          expect(JSON.stringify(request).split(SKILL_BODY)).toHaveLength(2)
          return say('discovered')
        },
        (request) => {
          expect(request.system).toBe(firstRequest?.system)
          expect(request.tools).toEqual(firstRequest?.tools)
          expect(JSON.stringify(request.messages).split('[skill loaded]')).toHaveLength(2)
          expect(JSON.stringify(request).split(SKILL_BODY)).toHaveLength(2)
          return say('reused')
        },
      ],
      onExhausted: 'error',
    })
    const { host } = await createTestHost({
      dataDir,
      packageDirs: { '@agnes/base': baseDir },
      provider,
      disableSessionTitle: true,
      skillResources: readyRuntime(),
      packages: packages(OTHER_EXT_SENTINEL),
    })
    try {
      const session = await host.createSession({ cwd: dataDir })
      await session.enqueue('next-turn', {
        content: [{ type: 'text', text: 'Use the review Skill.' }],
        actor: session.d.actor,
        kind: 'prompt',
      })
      await expect(
        session.run({ until: 'turn-end', signal: new AbortController().signal }),
      ).resolves.toMatchObject({ reason: 'completed' })
      await session.enqueue('next-turn', {
        content: [{ type: 'text', text: `Can you find my listed Skill? ${USER_MESSAGE}` }],
        actor: session.d.actor,
        kind: 'prompt',
      })
      await expect(
        session.run({ until: 'turn-end', signal: new AbortController().signal }),
      ).resolves.toMatchObject({ reason: 'completed' })
      await session.enqueue('next-turn', {
        content: [{ type: 'text', text: 'Use $review again.' }],
        actor: session.d.actor,
        kind: 'prompt',
      })
      await expect(
        session.run({ until: 'turn-end', signal: new AbortController().signal }),
      ).resolves.toMatchObject({ reason: 'completed' })
      expect(provider.calls).toHaveLength(3)
      const counters = JSON.parse(readFileSync(join(dataDir, 'skill-usage.json'), 'utf8'))
      expect(Object.values(counters)).toEqual([expect.objectContaining({ useCount: 2 })])
    } finally {
      await host.close()
    }
  })

  it('preserves base prompt when Skill catalog and another hook compete for the additionalContext budget', async () => {
    const crowded = `${OTHER_EXT_SENTINEL}\n${'Y'.repeat(8000)}`
    const { request } = await runPrompt({
      skillResources: manyReadyRuntime(),
      otherContext: crowded,
      prompt: `Please help. ${USER_MESSAGE}`,
      inspect: (request) => {
        expect(request.system).toContain(BASE_SENTINEL)
        expect(JSON.stringify(request.messages)).toContain(OTHER_EXT_SENTINEL)
        expect(JSON.stringify(request.messages)).toContain(USER_MESSAGE)
        return say('ok')
      },
    })
    expect(request.system).toContain('<available_skills>')
    expect(request.system).toContain(BASE_SENTINEL)
    const catalogStart = request.system.indexOf('<available_skills>')
    const catalogEnd = request.system.indexOf('</available_skills>')
    const catalog = request.system.slice(catalogStart, catalogEnd)
    expect(catalog).not.toContain(OTHER_EXT_SENTINEL)
    expect(JSON.stringify(request.messages)).toContain(OTHER_EXT_SENTINEL)
  })
})
