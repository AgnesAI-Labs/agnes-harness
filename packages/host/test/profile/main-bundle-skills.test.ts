import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fakeModel, ScriptedProvider } from '@agnes/ai/testkit'
import type { ToolContext } from '@agnes/extension-api'
import { type BundleCatalog, parsePackageBundles } from '@agnes/host-common/profile/composition'
import { createSkillCandidateRegistry, type SkillCandidate } from '@agnes/resource-control-runtime'
import { expect, it } from 'vitest'
import type { Host } from '../../src/runtime/lifecycle/host.js'
import type { HostSession } from '../../src/runtime/lifecycle/host-session.js'
import { createTestHost } from '../../testkit/index.js'

const packageId = 'fixture/guide'
const selected = `${packageId}#guide`
const restricted = `${packageId}#restricted`
const name = 'review-handbook'
const description = 'Apply the project review checklist.'
const body = 'Review the trusted checklist before proposing changes.'
const ordinaryName = 'review-notes'

function catalog(instructions = body): BundleCatalog {
  const entries = parsePackageBundles(packageId, {
    guide: { mainSkills: [name], profile: { toolPolicy: { eager: true } } },
    restricted: { extends: [selected], profile: { skills: [ordinaryName] } },
  })
  const entry = entries[selected]
  if (!entry) throw new Error('The fixture bundle is missing')
  return { ...entries, [selected]: { ...entry, mainSkills: [{ name, description, body: instructions }] } }
}

function fixture() {
  const dataDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'agnes-main-bundle-skills-')))
  return {
    dataDir,
    script: [],
    disableSessionTitle: true,
    packageDirs: { '@agnes/base': fileURLToPath(new URL('../../../base', import.meta.url)) },
    profileInputs: { bundleCatalog: catalog() },
  }
}

async function ordinarySkillResources() {
  const registry = createSkillCandidateRegistry({ barrier: { quiesce: async (_id, publish) => publish({}) } })
  const candidates: SkillCandidate[] = [name, ordinaryName].map((name, i) => {
    const sourceId = String(i).repeat(64)
    return {
      resourceId: `skill/user/user-agnes/${sourceId}`,
      name,
      description: `User ${name}`,
      body: `Ordinary instructions: ${name}.`,
      revision: 'a'.repeat(64),
      capabilityHash: 'b'.repeat(64),
      priority: 400,
      sourceIdentity: { scope: 'user', rootKey: 'user-agnes', sourceId },
    }
  })
  registry.replaceRoot('user-agnes', candidates)
  registry.setControl({
    desired: candidates.map(({ resourceId }) => ({ resourceId, state: 'enabled' })),
    trust: candidates.map(({ resourceId, revision, capabilityHash }) => ({
      resourceId,
      revision,
      capabilityHash,
      state: 'trusted',
    })),
  })
  await registry.activate('fixture-user-skills', async () => undefined)
  return registry.snapshot()
}

function execute(session: HostSession, toolName: string, args: unknown) {
  const tool = session.currentTools().resolve(toolName)
  if (!tool) throw new Error(`Missing native ${toolName} in ${session.key}`)
  return tool.execute(args, {
    session: { key: session.key, lane: session.lane, workspaceRoot: session.workspaceRoot },
    signal: new AbortController().signal,
    tools: { list: () => session.currentTools().list() },
  } as ToolContext)
}

it('serves main-only Skills without an ordinary runtime and preserves the pinned body on cold reopen', async () => {
  const options = { ...fixture(), treeBudgetCredits: 100 }
  const provider = new ScriptedProvider({
    models: [fakeModel({ route: 'gw', id: 'm1' })],
    scripts: [
      [
        {
          type: 'toolcall_end',
          via: 'native',
          call: {
            toolUseId: '',
            name: 'subagent_spawn',
            args: { task: 'Answer from the task alone.', isolation: 'shared', wait: true },
            ordinal: 0,
          },
        },
        { type: 'done', reason: 'toolUse' },
      ],
      [
        { type: 'text_delta', delta: 'Done.' },
        { type: 'done', reason: 'stop' },
      ],
      [
        { type: 'text_delta', delta: 'Done.' },
        { type: 'done', reason: 'stop' },
      ],
    ],
    onExhausted: 'error',
  })
  let host: Host | undefined
  try {
    host = (await createTestHost({ ...options, provider })).host
    const main = await host.createSession({ key: 'selected-main', cwd: options.dataDir, bundles: [selected] })
    const plain = await host.createSession({ key: 'unselected-root', cwd: options.dataDir })
    const humanFork = await host.createSession({
      key: 'human-fork',
      parent: { key: main.key, boundarySeq: main.lastSeq },
    })
    const fork = await host.createSession({
      key: 'delegated-fork',
      parent: { key: main.key, boundarySeq: main.lastSeq },
      delegation: { kind: 'fork', creationId: 'fork-creation', rootTaskId: 'fork-task', generationDepth: 1 },
    })
    const delegated = await host.createSession({
      key: 'detached-child',
      cwd: options.dataDir,
      bundles: [selected],
      delegation: { kind: 'spawn', creationId: 'creation', rootTaskId: 'task', generationDepth: 1 },
    })
    const result = await execute(main, 'skill_read', { name })
    expect(result.content).toEqual([
      { type: 'text', text: expect.stringContaining(`directory: -\n\n${body}`) },
    ])
    const text = result.content[0]
    const [, resourceId, expectedRevision] =
      (text?.type === 'text' && /^resourceId: ([^\n]+)\nrevision: ([a-f0-9]{64})\n/u.exec(text.text)) || []
    expect(resourceId).toBeDefined()
    expect(expectedRevision).toBeDefined()
    await expect(
      execute(main, 'skill_read_file', { resourceId, expectedRevision, relativePath: 'SKILL.md' }),
    ).resolves.toMatchObject({ isError: true, structured: { code: 'NOT_FOUND' } })
    const query = { query: name }
    const matching = await execute(main, 'tool_search', query)
    expect(matching.content).toEqual([{ type: 'text', text: expect.stringContaining(description) }])
    expect(JSON.stringify(matching)).not.toContain(body)
    await expect(
      main.currentRuntimePromptPreloader()?.({ sessionKey: main.key, prompt: `$${name}` }),
    ).resolves.toMatchObject({ note: expect.stringContaining(body) })
    await expect(execute(humanFork, 'skill_read', { name })).resolves.toMatchObject({
      content: [{ type: 'text', text: expect.stringContaining(`directory: -\n\n${body}`) }],
    })
    for (const other of [plain, fork, delegated]) {
      expect(other.currentTools().resolve('skill_read')).toBeUndefined()
      expect(other.currentTools().resolve('skill_read_file')).toBeUndefined()
      expect(JSON.stringify(await execute(other, 'tool_search', query))).not.toContain(description)
    }
    await expect(host.refreshSkillRow(undefined)).resolves.toMatchObject({ ok: true })
    await expect(execute(main, 'skill_read', { name })).resolves.toMatchObject({
      content: [{ type: 'text', text: expect.stringContaining(body) }],
    })

    await main.enqueue('next-turn', {
      content: [{ type: 'text', text: 'Delegate one task.' }],
      actor: main.d.actor,
      kind: 'prompt',
    })
    await expect(
      main.run({ until: 'turn-end', signal: new AbortController().signal }),
    ).resolves.toMatchObject({ reason: 'completed' })
    expect(provider.calls.find((request) => request.sessionKey === main.key)?.system).toContain(description)
    const childRequest = provider.calls.find((request) => request.sessionKey !== main.key)
    if (!childRequest) throw new Error('The in-process child never called the model')
    expect(childRequest.system).not.toContain(description)
    const childTools = childRequest.tools.map((tool) => tool.name)
    expect(childTools).not.toContain('skill_read')
    expect(childTools).not.toContain('skill_read_file')
    await host.close()
    const replacement = 'Instructions admitted only for new roots.'
    host = (await createTestHost({ ...options, profileInputs: { bundleCatalog: catalog(replacement) } })).host
    const resumed = await host.createSession({ key: main.key, cwd: options.dataDir })
    const resumedHumanFork = await host.createSession({ key: humanFork.key, cwd: options.dataDir })
    await expect(execute(resumedHumanFork, 'skill_read', { name })).resolves.toMatchObject({
      content: [{ type: 'text', text: expect.stringContaining(body) }],
    })
    for (const other of [fork, delegated]) {
      // Neither reopen supplies lineage or selection; the verified ledger and pin own both.
      const cold = await host.createSession({ key: other.key, cwd: options.dataDir })
      expect(cold.currentTools().resolve('skill_read')).toBeUndefined()
      expect(JSON.stringify(await execute(cold, 'tool_search', query))).not.toContain(description)
    }
    const fresh = await host.createSession({ key: 'fresh-root', cwd: options.dataDir, bundles: [selected] })
    await expect(execute(resumed, 'skill_read', { name })).resolves.toMatchObject({
      content: [{ type: 'text', text: expect.stringContaining(body) }],
    })
    await expect(execute(fresh, 'skill_read', { name })).resolves.toMatchObject({
      content: [{ type: 'text', text: expect.stringContaining(replacement) }],
    })
  } finally {
    await host?.close()
    rmSync(options.dataDir, { recursive: true, force: true })
  }
}, 20_000)

it('uses the trusted bundle winner without changing ordinary resources or overriding skill selection', async () => {
  const options = fixture()
  let host: Host | undefined
  try {
    host = (await createTestHost({ ...options, skillResources: await ordinarySkillResources() })).host
    const main = await host.createSession({ key: 'selected-main', cwd: options.dataDir, bundles: [selected] })
    const limited = await host.createSession({
      key: 'restricted-main',
      cwd: options.dataDir,
      bundles: [restricted],
    })
    const plain = await host.createSession({ key: 'unselected-root', cwd: options.dataDir })
    const fork = await host.createSession({
      key: 'fork',
      parent: { key: main.key, boundarySeq: main.lastSeq },
      delegation: { kind: 'fork', creationId: 'fork-c2', rootTaskId: 'fork-t2', generationDepth: 1 },
    })
    await expect(execute(main, 'skill_read', { name })).resolves.toMatchObject({
      content: [{ type: 'text', text: expect.stringContaining(body) }],
    })
    for (const ordinary of [plain, fork])
      await expect(execute(ordinary, 'skill_read', { name })).resolves.toMatchObject({
        content: [{ type: 'text', text: expect.stringContaining(`Ordinary instructions: ${name}.`) }],
      })
    await expect(execute(limited, 'skill_read', { name })).resolves.toMatchObject({
      isError: true,
      structured: { code: 'NOT_FOUND' },
    })
    for (const session of [main, limited, plain, fork])
      await expect(execute(session, 'skill_read', { name: ordinaryName })).resolves.toMatchObject({
        content: [{ type: 'text', text: expect.stringContaining(`Ordinary instructions: ${ordinaryName}.`) }],
      })
    expect(JSON.stringify(await execute(fork, 'tool_search', { query: name }))).not.toContain(description)
    await expect(host.refreshSkillRow(undefined)).resolves.toMatchObject({ ok: true })
    expect(plain.currentTools().resolve('skill_read')).toBeUndefined()
    expect(fork.currentTools().resolve('skill_read')).toBeUndefined()
    await expect(execute(main, 'skill_read', { name })).resolves.toMatchObject({
      content: [{ type: 'text', text: expect.stringContaining(body) }],
    })
    await main.setToolFilter({ deny: ['skill_read'] })
    expect(JSON.stringify(await execute(main, 'tool_search', { query: name }))).not.toContain(description)
    await expect(
      main.currentRuntimePromptPreloader()?.({ sessionKey: main.key, prompt: `$${name}` }),
    ).resolves.toBeUndefined()
  } finally {
    await host?.close()
    rmSync(options.dataDir, { recursive: true, force: true })
  }
})

it('dynamically exposes mainSkills after an in-place bundle catalog enable on a Host booted without bundle skills', async () => {
  const dataDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'agnes-main-bundle-inplace-')))
  const switchPreset = 'guide-mode'
  const switchBundleId = `${packageId}#guide-mode`
  const rawSwitchCatalog = parsePackageBundles(packageId, {
    'guide-mode': {
      mainSkills: [name],
      profile: { toolPolicy: { eager: true } },
      presets: {
        [switchPreset]: { name: switchPreset, extends: 'standard', bundles: [switchBundleId] },
      },
    },
  })
  const dynamicCatalog: BundleCatalog = {
    ...rawSwitchCatalog,
    [switchBundleId]: {
      ...rawSwitchCatalog[switchBundleId]!,
      mainSkills: [{ name, description, body }],
    },
  }
  let host: Host | undefined
  try {
    host = (
      await createTestHost({
        dataDir,
        script: [],
        disableSessionTitle: true,
        packageDirs: { '@agnes/base': fileURLToPath(new URL('../../../base', import.meta.url)) },
        profileInputs: { bundleCatalog: {}, user: { name: 'local-dev', composition: {} } },
      })
    ).host
    const session = await host.createSession({ key: 'inplace-root', cwd: dataDir })
    expect(session.currentTools().resolve('skill_read')).toBeUndefined()

    // Simulate in-place setEnabled(true) refreshing bundleCatalog and switchableBundlePresets on initial.
    host.refreshBundleCatalog?.({
      packages: [
        ...host.profile.packages,
        {
          id: packageId,
          version: '1.0.0',
          integrity: 'test:1.0.0',
          source: 'test',
          trust: 'trusted',
          enabled: true,
        },
      ],
      presets: { ...host.profile.presets, allowed: [...host.profile.presets.allowed, switchPreset] },
      bundleCatalog: dynamicCatalog,
      switchableBundlePresets: {
        [switchPreset]: dynamicCatalog[switchBundleId]!.document.presets![switchPreset]!,
      },
    })
    // Still in standard: mainSkills stay hidden.
    expect(session.currentTools().resolve('skill_read')).toBeUndefined()

    // Hot-switch into guide-mode: mainSkills, skill_read, prompt preloader, and dynamic owners activate.
    await host.setSessionPreset(session.key, switchPreset)
    expect(session.currentTools().resolve('skill_read')).toBeDefined()
    await expect(execute(session, 'skill_read', { name })).resolves.toMatchObject({
      content: [{ type: 'text', text: expect.stringContaining(`directory: -\n\n${body}`) }],
    })
    await expect(
      session.currentRuntimePromptPreloader()?.({ sessionKey: session.key, prompt: `$${name}` }),
    ).resolves.toMatchObject({ note: expect.stringContaining(body) })
    const caps = await host.captureSessionCapabilities!(session.key, {
      run: (fn: (view: unknown) => unknown) => fn({ workspaceRoot: dataDir }),
    } as never)
    expect(caps.skills.find((s) => s.id.startsWith('skill/package/package/'))).toMatchObject({
      enabled: true,
    })

    // Hot-switch back to standard: mainSkills and skill_read disappear cleanly.
    await host.setSessionPreset(session.key, 'standard')
    expect(session.currentTools().resolve('skill_read')).toBeUndefined()
    await expect(
      session.currentRuntimePromptPreloader()?.({ sessionKey: session.key, prompt: `$${name}` }),
    ).resolves.toBeUndefined()
  } finally {
    await host?.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
