import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fakeModel, ScriptedProvider } from '@agnes/ai/testkit'
import { ecosystem as baseEcosystem } from '@agnes/base'
import { canonicalJson, sha256hex } from '@agnes/host'
import { createTestHost } from '@agnes/host/testkit'
import type { InferenceEvent, RequestBody } from '@agnes/protocol'
import { bootstrapWorkerResources, scanSkills } from '@agnes/resource-control-worker'
import { afterEach, expect, it } from 'vitest'
import { workspaceBinding } from '../../daemon-foundation/test/workspace-authority.js'

const baseDir = fileURLToPath(new URL('../../base', import.meta.url))
const roots: string[] = []
// Explicit preload now adds one durable tail note. It does not alter the disclosed tool schema:
// discovery and read tools remain available for the loaded and generic turns alike.
// Pin the eager model-visible schema, including interaction, delivery, UI guidance and
// bounded questions. Plugin authoring is disclosed on demand. Jobs, workflows, PTYs, reminders, goals and child tools now load through
// tool_describe, alongside past-session and MCP resource discovery.
// Includes eager UI display schemas, explicit file/question/UI routing, and child completion notices.
// Candidate source reads now advertise bounded pages with offset and expectedHash.
// ui_render/ui_update retain their contracts with the reviewed slim model guidance.
// plugin_test/install now describe automatic full-access admission and retained OS isolation.
// UI parameters use the generated bounded tool guidance and reject a top-level locale.
// Authoring guidance now distinguishes initial templates, hash tests and install/browser verification.
// Includes candidate merge/remove edits and bounded shell waits with retained background children.
// Tool schemas now carry standard #/$defs refs and no $id (8db85dc27).
// Background job tools (job_kill, job_list, job_output) are loaded up front.
// Neither media generation tool is offered without a configured media model.
// grep's context has no schema maximum (values above 10 are clamped), and web_search is absent
// because no search provider is configured here.
// shell says each call runs in a fresh shell (#728); present names ask_user_question and ui_render
// only for when they are offered (#729).
// present now exposes the optional ZIP bundle argument and accepts up to 64 file entries.
// Includes edit/write guard schemas (#824), session-persistent bash (#815), subagent/MCP discovery (#819, #820), and update_plan (#827).
// skill_read now tells structured callers to continue with nextOffset and pageKey.
// job_list says which finished jobs it lists; edit has the text for grouped edits of standard.
const EXPECTED_SKILL_TOOL_SCHEMA_HASH = 'b88080407b6e9454806cc4f715ae4f9bb4f59e6ebe990debb3ac2244e81c58b4'
const expectedToolNames = [
  'ask_user_question',
  'compact',
  'edit',
  'exit_plan_mode',
  'find',
  'grep',
  'job_kill',
  'job_list',
  'job_output',
  'ls',
  'present',
  'read',
  'shell',
  'skill_read',
  'skill_read_file',
  'todo',
  'tool_describe',
  'tool_search',
  'ui_close',
  'ui_guide',
  'ui_render',
  'ui_update',
  'update_plan',
  'web_fetch',
  'write',
]

const skillNoteCount = (messages: unknown): number =>
  JSON.stringify(messages).split('[skill loaded]').length - 1

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

const barrier = {
  quiesce: async <T>(_operationId: string, publish: (permit: unknown) => Promise<T>): Promise<T> =>
    publish({}),
}

// Exercises six real turns and multiple Skill generations before closing the Host.
it.each([false, true])('Skill preload/discovery (shared=%s)', { timeout: 60_000 }, async (shared) => {
  // Skill identity must use the same canonical workspace as the Host session (macOS /var alias).
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agnes-worker-skill-context-')))
  roots.push(root)
  const dataDir = join(root, 'agnes-home')
  const homeDir = join(root, 'worker-home')
  const workspace = join(dataDir, 'workspace')
  const skillDir = join(workspace, '.agh', 'skills', 'review')
  const snapshot = join(root, 'resource-snapshot.json')
  await mkdir(skillDir, { recursive: true })
  await writeFile(
    join(skillDir, 'SKILL.md'),
    '---\nname: chinese-teacher\ndescription: Teach Chinese poetry\n---\nSynthetic test instructions only.',
  )

  const discovered = await scanSkills(workspace, undefined, undefined, homeDir)
  const candidate = discovered.roots.find((root) => root.rootKey === 'workspace-agnes')?.candidates[0]
  if (!candidate) throw new Error('test Skill was not discovered')
  await writeFile(
    snapshot,
    JSON.stringify({
      version: 1,
      mcpAuthority: 'resource-control',
      skills: {
        control: {
          desired: [{ resourceId: candidate.resourceId, state: 'enabled' }],
          trust: [
            {
              resourceId: candidate.resourceId,
              revision: candidate.revision,
              capabilityHash: candidate.capabilityHash,
              state: 'trusted',
            },
          ],
        },
      },
      mcp: [],
    }),
  )

  const boot = () =>
    bootstrapWorkerResources({
      env: { AGNES_RESOURCE_SNAPSHOT: snapshot, HOME: homeDir },
      ...(shared ? {} : { cwd: workspace }),
      profile: { name: 'local-dev', dataDir, adapters: { secrets: { kind: 'env' } } } as never,
      createBarrier: () => barrier,
      createSecrets: () => ({ resolve: () => '' }),
    })
  const resources = await boot()
  if (!resources) throw new Error('worker bootstrap did not return the managed Skill snapshot')
  // Production chat workers are shared: startup has no cwd; Host selects it per invocation.
  if (shared) expect(resources.skills).toEqual([])
  else expect(resources.skills).toMatchObject([{ resourceId: candidate.resourceId, actual: 'ready' }])

  const provider = new ScriptedProvider({
    models: [fakeModel({ route: 'gw', id: 'm1' })],
    scripts: [
      (request) => {
        expect(request.system).not.toContain(candidate.resourceId)
        expect(request.system).not.toContain('Synthetic test instructions only.')
        expect(JSON.stringify(request.messages)).toContain(candidate.resourceId)
        expect(JSON.stringify(request.messages)).toContain('Synthetic test instructions only.')
        expect(JSON.stringify(request.messages)).toContain('Host has already loaded it.')
        expect(skillNoteCount(request.messages)).toBe(1)
        expect(request.tools.find((tool) => tool.name === 'tool_search')).toBeDefined()
        expect(request.tools.find((tool) => tool.name === 'skill_read')).toBeDefined()
        expect(request.tools.find((tool) => tool.name === 'find')).toBeDefined()
        expect(request.tools.find((tool) => tool.name === 'grep')).toBeDefined()
        expect(request.tools.find((tool) => tool.name === 'ls')).toBeDefined()
        return [
          { type: 'text_delta', delta: 'Read the synthetic Skill.' },
          { type: 'done', reason: 'stop' },
        ]
      },
      (request) => {
        expect(request.tools.find((tool) => tool.name === 'tool_search')).toBeDefined()
        expect(request.tools.find((tool) => tool.name === 'skill_read')).toBeDefined()
        expect(request.system).not.toContain('Synthetic test instructions only.')
        expect(request.tools.map((tool) => tool.name).sort()).toEqual(expectedToolNames)
        expect(skillNoteCount(request.messages)).toBe(1)
        expect(request.system).toContain('<available_skills>')
        expect(request.system).toContain('chinese-teacher')
        expect(request.system).not.toContain(candidate.resourceId)
        return [
          {
            type: 'toolcall_end',
            call: {
              toolUseId: '',
              name: 'skill_read',
              args: { name: 'chinese-teacher' },
              ordinal: 0,
            },
            via: 'native',
          },
          { type: 'done', reason: 'toolUse' },
        ]
      },
      (request) => {
        expect(JSON.stringify(request.messages)).toContain('Synthetic test instructions only.')
        expect(skillNoteCount(request.messages)).toBe(1)
        return [
          { type: 'text_delta', delta: 'The Skill instructions are ready.' },
          { type: 'done', reason: 'stop' },
        ]
      },
      (request) => {
        expect(request.system).not.toContain('Synthetic test instructions only.')
        expect(request.system).not.toContain(candidate.resourceId)
        expect(skillNoteCount(request.messages)).toBe(1)
        return [
          { type: 'text_delta', delta: 'Skill is disabled.' },
          { type: 'done', reason: 'stop' },
        ]
      },
      (request) => {
        expect(request.system).not.toContain('Synthetic test instructions only.')
        expect(JSON.stringify(request.messages)).toContain('Synthetic test instructions only.')
        expect(skillNoteCount(request.messages)).toBe(1)
        return [
          { type: 'text_delta', delta: 'Skill is enabled again.' },
          { type: 'done', reason: 'stop' },
        ]
      },
      (request) => {
        expect(request.system).not.toContain('Updated synthetic instructions.')
        expect(JSON.stringify(request.messages)).toContain('Updated synthetic instructions.')
        expect(skillNoteCount(request.messages)).toBe(2)
        return [
          { type: 'text_delta', delta: 'The edited Skill is visible.' },
          { type: 'done', reason: 'stop' },
        ]
      },
    ],
    onExhausted: 'error',
  })
  let contextSawPreloadedBody = false
  let mcpReceivedSkillResources = false
  let mcpDiscoveryHasRead = false
  const { host } = await createTestHost({
    dataDir,
    packageDirs: { '@agnes/base': baseDir },
    provider,
    disableSessionTitle: true,
    skillResources: resources.skillResources,
    packages: {
      '@agnes/base': {
        ecosystem: {
          ...baseEcosystem,
          'agnes/skills': (init) => {
            const skills = baseEcosystem['agnes/skills'](init)
            return (api) => {
              const dispose = skills(api)
              const hook = api.registerHook('context', (payload) => {
                contextSawPreloadedBody ||= payload.sections.some((section) =>
                  section.content.includes('Synthetic test instructions only.'),
                )
                return {}
              })
              return () => {
                hook()
                return Promise.resolve(dispose).then((cleanup) => {
                  if (typeof cleanup === 'function') cleanup()
                })
              }
            }
          },
          'agnes/mcp-search': (init) => {
            mcpReceivedSkillResources = init.skillResources !== undefined
            mcpDiscoveryHasRead = 'read' in (init.skillDiscovery ?? {})
            return baseEcosystem['agnes/mcp-search'](init)
          },
        },
      },
    },
  })
  try {
    const key = 'worker-skill-context'
    const canonicalWorkspace = await realpath(workspace)
    const envelope = await workspaceBinding(key, canonicalWorkspace)
    const session = await host.createSession({
      key,
      cwd: canonicalWorkspace,
      binding: host.acceptWorkspaceBinding(envelope, key),
    })
    await session.enqueue('next-turn', {
      content: [{ type: 'text', text: '请使用 chinese-teacher Skill，给我讲解一下《静夜思》。' }],
      actor: session.d.actor,
      kind: 'prompt',
    })
    const firstRun = await session.run({ until: 'turn-end', signal: new AbortController().signal })
    expect(provider.calls).toHaveLength(1)
    const headers = (await session.scan({ fromSeq: 1, toSeq: session.lastSeq })).filter(
      (row) => row.type === 'request/header',
    )
    const firstRequest = provider.calls[0]
    if (!firstRequest) throw new Error('missing first Skill request')
    expect(firstRequest.system).not.toMatch(/generate_image|generate_video/)
    expect(firstRequest.tools.map((tool) => tool.name).sort()).toEqual(expectedToolNames)
    expect(firstRun).toMatchObject({ reason: 'completed' })
    const firstToolSchemaHash = sha256hex(canonicalJson(firstRequest.tools).normalize('NFC'))
    expect(headers.map((row) => (row.data as { tool_schema_hash?: string }).tool_schema_hash)).toEqual([
      firstToolSchemaHash,
    ])
    expect(firstToolSchemaHash).toBe(EXPECTED_SKILL_TOOL_SCHEMA_HASH)
    expect(contextSawPreloadedBody).toBe(false)
    expect(mcpReceivedSkillResources).toBe(false)
    expect(mcpDiscoveryHasRead).toBe(false)

    await session.enqueue('next-turn', {
      content: [{ type: 'text', text: 'Can you find my listed Skill?' }],
      actor: session.d.actor,
      kind: 'prompt',
    })
    await expect(
      session.run({ until: 'turn-end', signal: new AbortController().signal }),
    ).resolves.toMatchObject({ reason: 'completed' })
    const genericHeaders = (await session.scan({ fromSeq: 1, toSeq: session.lastSeq })).filter(
      (row) => row.type === 'request/header',
    )
    const lastHeader = genericHeaders.at(-1)
    if (!lastHeader) throw new Error('expected at least one request/header row')
    const genericRequest = provider.calls.at(-1)
    if (!genericRequest) throw new Error('missing generic Skill request')
    const genericToolSchemaHash = sha256hex(canonicalJson(genericRequest.tools).normalize('NFC'))
    expect((lastHeader.data as { tool_schema_hash?: string }).tool_schema_hash).toBe(genericToolSchemaHash)
    expect(genericToolSchemaHash).toBe(firstToolSchemaHash)
    expect(genericToolSchemaHash).toBe(EXPECTED_SKILL_TOOL_SCHEMA_HASH)
    const saved = await readFile(snapshot, 'utf8')
    for (const enabled of [false, true]) {
      const next = JSON.parse(saved)
      if (!enabled) next.skills.control.desired = []
      await writeFile(snapshot, JSON.stringify(next))
      const generation = await boot()
      if (!generation) throw new Error('missing replacement generation')
      try {
        // The current session sees the fresh Skill source on its next turn through the Cordis row.
        await host.refreshSkillRow(generation.skillResources)
        await session.enqueue('next-turn', {
          content: [{ type: 'text', text: 'Use chinese-teacher Skill.' }],
          actor: session.d.actor,
          kind: 'prompt',
        })
        await expect(
          session.run({ until: 'turn-end', signal: new AbortController().signal }),
        ).resolves.toMatchObject({ reason: 'completed' })
      } finally {
        await generation.runtime.mcp.close()
      }
    }
    await writeFile(
      join(skillDir, 'SKILL.md'),
      '---\nname: chinese-teacher\ndescription: Teach Chinese poetry\n---\nUpdated synthetic instructions.',
    )
    const edited = await scanSkills(workspace, undefined, undefined, homeDir)
    const nextCandidate = edited.roots.find((root) => root.rootKey === 'workspace-agnes')?.candidates[0]
    if (!nextCandidate) throw new Error('edited Skill was not discovered')
    expect(nextCandidate.revision).not.toBe(candidate.revision)
    const changed = JSON.parse(saved)
    changed.skills.control.desired = [{ resourceId: nextCandidate.resourceId, state: 'enabled' }]
    changed.skills.control.trust = [
      {
        resourceId: nextCandidate.resourceId,
        revision: nextCandidate.revision,
        capabilityHash: nextCandidate.capabilityHash,
        state: 'trusted',
      },
    ]
    await writeFile(snapshot, JSON.stringify(changed))
    const editedGeneration = await boot()
    if (!editedGeneration) throw new Error('missing edited generation')
    try {
      await host.refreshSkillRow(editedGeneration.skillResources)
      await session.enqueue('next-turn', {
        content: [{ type: 'text', text: 'Use the edited chinese-teacher Skill.' }],
        actor: session.d.actor,
        kind: 'prompt',
      })
      await expect(
        session.run({ until: 'turn-end', signal: new AbortController().signal }),
      ).resolves.toMatchObject({ reason: 'completed' })
    } finally {
      await editedGeneration.runtime.mcp.close()
    }
    expect(provider.calls).toHaveLength(6)
  } finally {
    await host.close()
    await resources.runtime.mcp.close()
  }
})

it('discovers 45 disk Skills and lets the model page a 100 KiB Skill after preload declines it', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agnes-worker-skill-pages-')))
  roots.push(root)
  const dataDir = join(root, 'agnes-home')
  const homeDir = join(root, 'worker-home')
  const workspace = join(dataDir, 'workspace')
  const skillRoot = join(workspace, '.agh', 'skills')
  const largeBody = `PAGE_START\n${'界😀\n'.repeat(12_800)}PAGE_END`
  await Promise.all(
    Array.from({ length: 45 }, async (_, index) => {
      const name = index === 0 ? 'large-review' : `small-${index}`
      const directory = join(skillRoot, name)
      await mkdir(directory, { recursive: true })
      await writeFile(
        join(directory, 'SKILL.md'),
        `---\nname: ${name}\ndescription: ${index === 1 ? '界'.repeat(400) : `Synthetic skill ${index}`}\n---\n${index === 0 ? largeBody : 'Short fixture.'}`,
      )
    }),
  )
  const discovered = await scanSkills(workspace, undefined, undefined, homeDir)
  const candidates = discovered.roots.find((item) => item.rootKey === 'workspace-agnes')?.candidates ?? []
  expect(candidates).toHaveLength(45)
  const large = candidates.find((item) => item.name === 'large-review')
  if (!large) throw new Error('large disk Skill was not discovered')
  const snapshot = join(root, 'resource-snapshot.json')
  await writeFile(
    snapshot,
    JSON.stringify({
      version: 1,
      mcpAuthority: 'resource-control',
      skills: {
        control: {
          desired: candidates.map((item) => ({ resourceId: item.resourceId, state: 'enabled' })),
          trust: candidates.map((item) => ({
            resourceId: item.resourceId,
            revision: item.revision,
            capabilityHash: item.capabilityHash,
            state: 'trusted',
          })),
        },
      },
      mcp: [],
    }),
  )
  const resources = await bootstrapWorkerResources({
    env: { AGNES_RESOURCE_SNAPSHOT: snapshot, HOME: homeDir },
    cwd: workspace,
    profile: { name: 'local-dev', dataDir, adapters: { secrets: { kind: 'env' } } } as never,
    createBarrier: () => barrier,
    createSecrets: () => ({ resolve: () => '' }),
  })
  if (!resources) throw new Error('worker bootstrap did not return the managed Skill snapshot')
  let requests = 0
  let pages = 0
  const scripts = Array.from({ length: 12 }, () => (request: RequestBody): InferenceEvent[] => {
    requests++
    const names = request.system.match(/^small-\d+\t/gmu) ?? []
    expect(names).toHaveLength(44)
    expect(request.system).toContain('large-review\t')
    const longDescription = /^small-1\t(.*)$/mu.exec(request.system)?.[1]
    expect(longDescription).toBeTruthy()
    expect(longDescription?.length).toBeLessThanOrEqual(250)
    expect(request.system).not.toContain('PAGE_START')
    expect(request.tools.some((tool) => tool.name === 'skill_read')).toBe(true)
    if (requests === 1)
      return [
        {
          type: 'toolcall_end',
          call: { toolUseId: '', name: 'skill_read', args: { name: 'large-review' }, ordinal: 0 },
          via: 'native',
        },
        { type: 'done', reason: 'toolUse' },
      ]
    const latest = request.messages.filter((message) => message.role === 'tool_result').at(-1)
    const result = latest?.content.find((block) => block.type === 'text')?.text ?? ''
    expect(result).toContain('resourceId: ')
    if (pages === 0) expect(result).toContain('PAGE_START')
    const visible = result.slice(result.indexOf('resourceId: '), result.lastIndexOf('</untrusted'))
    expect(new TextEncoder().encode(visible).byteLength).toBeLessThanOrEqual(32768)
    pages++
    const continuation = /call skill_read with (\{[^\n]+\})\]/u.exec(result)?.[1]
    if (continuation)
      return [
        {
          type: 'toolcall_end',
          call: { toolUseId: '', name: 'skill_read', args: JSON.parse(continuation), ordinal: 0 },
          via: 'native',
        },
        { type: 'done', reason: 'toolUse' },
      ]
    expect(result).toContain('PAGE_END')
    return [
      { type: 'text_delta', delta: 'The complete Skill was read.' },
      { type: 'done', reason: 'stop' },
    ]
  })
  const provider = new ScriptedProvider({
    models: [fakeModel({ route: 'gw', id: 'm1', contextWindow: 200_000 })],
    scripts,
    onExhausted: 'error',
  })
  const { host } = await createTestHost({
    dataDir,
    packageDirs: { '@agnes/base': baseDir },
    provider,
    disableSessionTitle: true,
    skillResources: resources.skillResources,
  })
  try {
    const key = 'worker-skill-pages'
    const canonicalWorkspace = await realpath(workspace)
    const envelope = await workspaceBinding(key, canonicalWorkspace)
    const session = await host.createSession({
      key,
      cwd: canonicalWorkspace,
      binding: host.acceptWorkspaceBinding(envelope, key),
    })
    await session.enqueue('next-turn', {
      content: [{ type: 'text', text: 'Use the large-review Skill.' }],
      actor: session.d.actor,
      kind: 'prompt',
    })
    await expect(
      session.run({ until: 'turn-end', signal: new AbortController().signal }),
    ).resolves.toMatchObject({
      reason: 'completed',
    })
    expect(pages).toBeGreaterThan(2)
    expect(requests).toBe(pages + 1)
  } finally {
    await host.close()
    await resources.runtime.mcp.close()
  }
}, 60_000)
