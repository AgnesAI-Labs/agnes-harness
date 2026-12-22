import { fileURLToPath } from 'node:url'
import { EXT_ROW_EXTENSION_IDS, MIGRATED_EXTENSION_IDS } from '@agnes/host-extensions/assemble/ext-rows'
import { OBSERVE_HOOK_EVENTS } from '@agnes/host-extensions/ext-host/row-extension-api'
import { RefinementSettingsStore } from '@agnes/host-infrastructure/refinement-settings'
import { createPluginRow } from '@agnes/plugin-runtime/host'
import type { InferenceEvent } from '@agnes/protocol'
import { describe, expect, it } from 'vitest'
import { createTestHost } from '../../testkit/index.js'
import { reviewCredential, reviewModel } from '../refinement/service-key.js'
import {
  auditKinds,
  pluginHost,
  pluginRow,
  pluginSource,
  pluginSourceWith,
  scratch,
  settle,
  targetOf,
  toolNames,
} from './plugin-extension-fixture.js'

const packageDirs = {
  '@agnes/base': fileURLToPath(new URL('../../../base', import.meta.url)),
  '@agnes/code': fileURLToPath(new URL('../../../code', import.meta.url)),
}

const NOT_MIGRATED: string[] = []

/** Saves the default profile's refinement switch through the same store the settings RPC uses. */
const setRefinement = async (dataDir: string, enabled: boolean): Promise<void> => {
  const store = new RefinementSettingsStore(dataDir, 'local-dev')
  store.save(
    { credentialRef: await reviewCredential(dataDir), model: reviewModel, enabled, mode: 'manual' },
    store.read().revision,
  )
}
/** A data directory whose default profile has refinement switched on. */
const refinementOn = async (): Promise<string> => {
  const dataDir = scratch()
  await setRefinement(dataDir, true)
  return dataDir
}
const REFINE_ON = ['tool:harness_propose', 'tool:harness_refine', 'tool:harness_inspect']
const say = (text: string): InferenceEvent[] => [{ type: 'text_delta', delta: text }]

/** Every builtin id that a default test host supplies through its own ext: row, with its registrations. */
const SUPPLIED: Record<string, string[]> = {
  'agnes/tools-core': [
    'tool:read',
    'tool:write',
    'tool:edit',
    'tool:shell',
    'tool:todo',
    'tool:update_plan',
    'tool:memory_recall',
    'tool:memory_delete',
    'hook:shutdown',
  ],
  'agnes/tools-search': ['tool:grep', 'tool:find', 'tool:ls'],
  // web_search is registered only once a search provider is ready; this host configures none.
  'agnes/tools-web': ['tool:web_fetch', 'hook:session_start', 'hook:turn_end'],
  'agnes/compaction': ['tool:compact'],
  // Registered whatever the switch says (off by default): Core offers them only to sessions opened
  // while it is on (test/refinement/switch.slow.test.ts).
  'agnes/refine': ['tool:harness_propose', 'tool:harness_refine', 'tool:harness_inspect'],
  'agnes/subagent': [
    'tool:subagent_fork',
    'tool:subagent_spawn',
    'tool:subagent_collect',
    'tool:subagent_cancel',
    'tool:subagent_list',
    'tool:subagent_send_message',
    'tool:subagent_interrupt',
    'tool:subagent_pause',
    'tool:subagent_resume',
    'tool:subagent_close',
    'tool:subagent_recap',
    'tool:list_subagent_models',
  ],
  'agnes/code-mode': ['tool:run_code', 'hook:session_start'],
  'agnes/privacy': ['hook:session_start', 'hook:shutdown'],
  'agnes/plugin-creator': [
    'tool:plugin_creator_guide',
    'tool:plugin_scaffold',
    'tool:plugin_test',
    'tool:plugin_install_local',
    'tool:plugin_candidate_write',
    'tool:plugin_candidate_read',
  ],
  'agnes/mcp-search': ['tool:tool_search', 'tool:tool_describe', 'hook:context'],
  'agnes/hooks-runner': [
    'hook:session_start',
    'hook:shutdown',
    'hook:before_step',
    'hook:context',
    'hook:tool_call',
    'hook:tool_result',
    'hook:turn_stopping',
    'hook:subagent_start',
    'hook:subagent_end',
    'hook:before_compact',
    'hook:compact',
    'hook:approval_request',
  ],
  'agnes/intelligent-ui': [
    'tool:ui_guide',
    'tool:ui_render',
    'tool:ui_update',
    'tool:ui_close',
    'tool:ui_submit',
    'projection:agnes/intelligent-ui/surfaces',
  ],
  'agnes/interaction': ['tool:ask_user_question', 'projection:agnes/interaction/questions'],
  'agnes/goal': [
    'tool:goal_get',
    'tool:goal_update',
    'hook:session_start',
    'hook:before_step',
    'hook:context',
    'hook:turn_stopping',
    'slot:status.line',
    'projection:agnes/goal/goal',
  ],
  'agnes/deliverables': ['tool:present', 'projection:agnes/deliverables/presented'],
  'agnes/jobs': [
    'tool:job_list',
    'tool:job_output',
    'tool:job_kill',
    'tool:pty_open',
    'tool:pty_read',
    'tool:pty_send',
    'tool:pty_signal',
    'tool:pty_resize',
    'tool:pty_list',
    'tool:pty_close',
    'hook:context',
    'hook:turn_stopping',
    'hook:shutdown',
  ],
  // Service registrations belong to the Host service registry, outside Kernel.registrations.
  'agnes/jobs-web': ['hook:shutdown'],
  'agnes/follow-up-hint': ['hook:session_start', 'hook:shutdown'],
  'agnes/heads-up': [
    'hook:session_start',
    'hook:tool_call',
    'hook:tool_result',
    'hook:context',
    'hook:shutdown',
  ],
  'agnes/plan-mode': ['tool:exit_plan_mode', 'hook:context', 'hook:approval_request'],
  'agnes/context-rules': ['hook:context', 'projection:agnes/context-rules/scopes'],
  'agnes/time-context': ['hook:context', 'projection:agnes/time-context/clock'],
  'agnes/mcp-resources': [
    'tool:list_mcp_resources',
    'tool:list_mcp_resource_templates',
    'tool:read_mcp_resource',
  ],
  'agnes/workflow': [
    'tool:workflow',
    'tool:workflow_status',
    'hook:context',
    'projection:agnes/workflow/runs',
  ],
  'agnes/session-query': [
    'tool:session_search',
    'tool:session_recall',
    'tool:session_event_search',
    'tool:session_trace',
    'tool:session_event_trace',
    'tool:session_event_read',
    'tool:session_ref_read',
    'hook:context',
  ],
  'agnes/schedule': [
    'tool:schedule_create',
    'tool:schedule_list',
    'tool:schedule_update',
    'tool:schedule_delete',
    'slot:notification',
  ],
}

const listed = (h: { host: { extensions(): { id: string; loaded: boolean }[] } }, id: string) =>
  h.host.extensions().find((e) => e.id === id)

describe('the builtin extensions that moved to the shared row host', () => {
  it('moved every builtin extension, including skills', () => {
    for (const id of EXT_ROW_EXTENSION_IDS)
      expect(MIGRATED_EXTENSION_IDS.has(id)).toBe(!NOT_MIGRATED.includes(id))
    expect([...MIGRATED_EXTENSION_IDS].sort()).toEqual(
      [...EXT_ROW_EXTENSION_IDS].filter((id) => !NOT_MIGRATED.includes(id)).sort(),
    )
    expect(MIGRATED_EXTENSION_IDS.has('agnes/skills')).toBe(true)
  })

  it('lists each one loaded with the registrations it always had, in the same order as before', async () => {
    const h = await createTestHost({ dataDir: scratch(), packageDirs })
    const ids = h.host.extensions().map((e) => e.id)
    expect(ids).toEqual([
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
      'agnes/code-mode',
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
    for (const [id, registrations] of Object.entries(SUPPLIED)) {
      expect(listed(h, id)?.loaded, id).toBe(true)
      expect(h.host.kernel.registrations(id), id).toEqual(registrations)
    }
    expect(auditKinds(h as never, 'extension.failed')).toEqual([])
    await h.host.close()
  })

  it('keeps the relative order of compact hooks: computer-use runs before hooks-runner, also after a rebuild', async () => {
    const h = await pluginHost(
      pluginSource(`ctx.tools.register(tool('unrelated_tool'))`, 'plugin', 'ext:acme/x'),
    )
    const order = () =>
      h.host.kernel.hooks
        .snapshot()
        .entries('compact')
        .map((entry) => entry.meta.source)
    expect(order()).toEqual(['agnes/computer-use', 'agnes/hooks-runner'])
    await h.host.applyRuntimeTarget(targetOf([pluginRow('ext:acme/x')]))
    await settle()
    expect(order()).toEqual(['agnes/computer-use', 'agnes/hooks-runner'])
    await h.host.close()
  })

  it('unloads each one exactly once, with nothing left behind, when the host closes', async () => {
    const h = await createTestHost({ dataDir: scratch(), packageDirs })
    await h.host.close()
    for (const id of Object.keys(SUPPLIED)) {
      expect(
        auditKinds(h as never, 'extension.revoked').filter((e) => e.detail?.id === id),
        id,
      ).toHaveLength(1)
      expect(h.host.kernel.registrations(id), id).toEqual([])
    }
    expect(auditKinds(h as never, 'extension.revoke_failed')).toEqual([])
  })

  it('still serves session_start to code-mode: the hook runs and writes its event, with no envelope error', async () => {
    const dataDir = scratch()
    const h = await createTestHost({ dataDir, packageDirs, script: [say('hello')] })
    const session = await h.host.createSession({ cwd: dataDir })
    await session.enqueue('next-turn', { actor: session.d.actor, content: [{ type: 'text', text: 'hi' }] })
    await session.run({ until: 'turn-end', signal: new AbortController().signal })
    const events = await session.scan({ toSeq: session.lastSeq })
    const types = events.map((e) => e.type)
    expect(types).toContain('x/agnes/code-mode/kernel')
    expect(types).not.toContain('hook/error')
    await session.close()
    await h.host.close()
  })
})

describe('a third party replaces a migrated builtin and gives way', () => {
  const cases: [string, string[]][] = [
    ['agnes/tools-web', ['web_fetch']],
    ['agnes/compaction', ['compact']],
    ['agnes/refine', ['harness_propose']],
    ['agnes/code-mode', ['run_code']],
    ['agnes/tools-core', ['read', 'todo']],
    ['agnes/subagent', ['subagent_fork', 'subagent_spawn', 'subagent_collect', 'subagent_cancel']],
  ]
  for (const [id, tools] of cases) {
    it(`swaps ${id} for a plugin row and back`, async () => {
      const row = `ext:${id}`
      const body = tools.map((n) => `ctx.tools.register(tool('${n}'))`).join('\n')
      const h = await pluginHost(
        pluginSource(body, 'plugin', row),
        id === 'agnes/refine' ? { dataDir: await refinementOn() } : {},
      )
      const before = h.host.kernel.tools.resolve(tools[0] as string)?.source.source
      expect(before).toBe(id)
      const report = await h.host.applyRuntimeTarget(targetOf([pluginRow(row)]))
      await settle()
      expect(report.ok).toBe(true)
      for (const n of tools) expect(h.host.kernel.tools.resolve(n)?.source.source).toMatch(/^plugin\//)
      expect(listed(h, id)?.loaded).toBe(false)
      await h.host.applyRuntimeTarget(targetOf([pluginRow(row, 'plugin', true)]))
      await settle()
      expect(listed(h, id)?.loaded).toBe(true)
      for (const n of tools) expect(h.host.kernel.tools.resolve(n)?.source.source).toBe(id)
      expect(toolNames(h)).toContain(tools[0])
      await h.host.close()
    })
  }

  it('refuses to replace privacy: a plugin row cannot register the hooks it declares', async () => {
    const row = 'ext:agnes/privacy'
    const h = await pluginHost(pluginSource(`ctx.tools.register(tool('unrelated_tool'))`, 'plugin', row))
    await expect(h.host.applyRuntimeTarget(targetOf([pluginRow(row)]))).rejects.toThrow(
      /replacement of ext:agnes\/privacy must register hooks/,
    )
    await settle()
    // The refused candidate had already taken the row over; the live tree is put back as it was.
    expect(listed(h, 'agnes/privacy')?.loaded).toBe(true)
    expect(h.host.kernel.registrations('agnes/privacy')).toEqual(SUPPLIED['agnes/privacy'])
    await h.host.close()
  })

  it('refuses to replace hooks-runner even by a plugin that listens to every event it may', async () => {
    const row = 'ext:agnes/hooks-runner'
    const listenToAll = OBSERVE_HOOK_EVENTS.map((event) => `agnes.on('${event}', () => {})`).join('; ')
    const h = await pluginHost(pluginSourceWith([{ exportName: 'plugin', rowId: row, body: listenToAll }]))
    await expect(h.host.applyRuntimeTarget(targetOf([pluginRow(row)]))).rejects.toThrow(
      /replacement of ext:agnes\/hooks-runner must register hooks/,
    )
    await settle()
    expect(listed(h, 'agnes/hooks-runner')?.loaded).toBe(true)
    expect(h.host.kernel.registrations('agnes/hooks-runner')).toEqual(SUPPLIED['agnes/hooks-runner'])
    await h.host.close()
  })

  it('refuses a replacement of privacy that never asked for the facade, whatever the previous one held', async () => {
    const row = 'ext:agnes/privacy'
    const other = { vendor: '@acme/silent-tools', snapshotId: `sha256-${'6'.repeat(64)}` }
    const good = pluginSourceWith([
      {
        exportName: 'plugin',
        rowId: row,
        body: `agnes.on('session_start', () => {}); agnes.on('shutdown', () => {})`,
      },
    ])
    // Its own package, so that the target change is a whole new tree rather than a row swap.
    const silent = pluginSourceWith([{ exportName: 'plugin', rowId: row, body: '', facade: false }], other)
    const h = await pluginHost([good, silent])
    expect((await h.host.applyRuntimeTarget(targetOf([pluginRow(row)]))).ok).toBe(true)
    await settle()
    const holders = () =>
      h.host.kernel.hooks
        .snapshot()
        .entries('session_start')
        .map((e) => e.meta.source)
    const held = holders()
    expect(held.filter((s) => s.startsWith('plugin/'))).toHaveLength(1)

    await expect(
      h.host.applyRuntimeTarget(targetOf([pluginRow(row, 'plugin', false, other)])),
    ).rejects.toThrow(/replacement of ext:agnes\/privacy must register hooks/)
    await settle()
    // The plugin that did register the hooks is still the one holding them.
    expect(holders()).toEqual(held)
    await h.host.close()
  })

  it('leaves the live tree alone when a target fails before any of its rows mounts', async () => {
    const h = await pluginHost(
      pluginSource(`ctx.tools.register(tool('unrelated_tool'))`, 'plugin', 'ext:acme/x'),
    )
    await h.host.applyRuntimeTarget(targetOf([pluginRow('ext:acme/x')]))
    await settle()
    const revoked = auditKinds(h, 'extension.revoked').length
    const loaded = auditKinds(h, 'extension.loaded').length
    const ghost = createPluginRow({
      id: 'ext:acme/ghost',
      plugin: `@acme/not-installed@sha256-${'9'.repeat(64)}/plugin`,
      snapshotDigest: `sha256-${'8'.repeat(64)}`,
      exportName: 'plugin',
      entryRevision: `sha256-${'9'.repeat(64)}`,
      extrasRevision: 'none',
      mountRevision: 'host-ordinary-row:v1',
      inject: [],
    })

    await expect(h.host.applyRuntimeTarget(targetOf([pluginRow('ext:acme/x'), ghost]))).rejects.toThrow()
    await settle()

    // Nothing was mounted, so nothing was taken over and nothing has to be put back.
    expect(auditKinds(h, 'extension.revoked')).toHaveLength(revoked)
    expect(auditKinds(h, 'extension.loaded')).toHaveLength(loaded)
    expect(toolNames(h)).toContain('unrelated_tool')
    await h.host.close()
  })

  it('keeps a working plugin and the builtins when a later candidate is rejected', async () => {
    const source = pluginSourceWith([
      { exportName: 'good', rowId: 'ext:acme/good', body: `ctx.tools.register(tool('good_tool'))` },
      { exportName: 'bad', rowId: 'ext:acme/bad', body: `throw new Error('plugin failed to start')` },
    ])
    const h = await pluginHost(source)
    await h.host.applyRuntimeTarget(targetOf([pluginRow('ext:acme/good', 'good')]))
    await settle()
    expect(toolNames(h)).toContain('good_tool')
    const before = h.host.extensions().map((e) => `${e.id}:${e.loaded}`)

    await expect(
      h.host.applyRuntimeTarget(
        targetOf([pluginRow('ext:acme/good', 'good'), pluginRow('ext:acme/bad', 'bad')]),
      ),
    ).rejects.toThrow()
    await settle()

    expect(toolNames(h)).toContain('good_tool')
    for (const id of Object.keys(SUPPLIED)) expect(listed(h, id)?.loaded, id).toBe(true)
    const after = h.host.extensions().map((e) => `${e.id}:${e.loaded}`)
    // A rejected candidate never joins the live tree; its failure belongs to generation status.
    expect(after).toEqual(before)
    expect(h.host.pluginGenerationStatus?.().generations).toContainEqual(
      expect.objectContaining({ state: 'failed', boundSessions: 0, live: false }),
    )
    for (const [id, registrations] of Object.entries(SUPPLIED))
      expect(h.host.kernel.registrations(id), id).toEqual(registrations)
    await h.host.close()
  })

  // The refine row registers the same tool set whatever the switch says, also when it is mounted
  // again (here: handed to a plugin row and back), so a running session's tool list never changes;
  // which sessions are offered the tools is decided per session in Core.
  for (const [from, to] of [
    [false, true],
    [true, false],
  ] as const)
    it(`keeps the refine tool set fixed when the switch goes ${from ? 'on' : 'off'} -> ${to ? 'on' : 'off'} and the row remounts`, async () => {
      const dataDir = scratch()
      if (from) await setRefinement(dataDir, true)
      const row = 'ext:agnes/refine'
      const h = await pluginHost(pluginSource(`ctx.tools.register(tool('harness_propose'))`, 'plugin', row), {
        dataDir,
      })
      expect(h.host.kernel.registrations('agnes/refine')).toEqual(REFINE_ON)
      await setRefinement(dataDir, to)
      for (const disabled of [false, true]) {
        const report = await h.host.applyRuntimeTarget(targetOf([pluginRow(row, 'plugin', disabled)]))
        await settle()
        expect(report.ok).toBe(true)
      }
      expect(listed(h, 'agnes/refine')?.loaded).toBe(true)
      expect(h.host.kernel.registrations('agnes/refine')).toEqual(REFINE_ON)
      await h.host.close()
    })

  it('keeps refine single-instance when unrelated rows come and go around it', async () => {
    const h = await pluginHost(
      pluginSource(`ctx.tools.register(tool('unrelated_tool'))`, 'plugin', 'ext:acme/x'),
      { dataDir: await refinementOn() },
    )
    expect(h.host.kernel.registrations('agnes/refine')).toEqual(REFINE_ON)
    for (const disabled of [false, true, false]) {
      const report = await h.host.applyRuntimeTarget(targetOf([pluginRow('ext:acme/x', 'plugin', disabled)]))
      await settle()
      expect(report.ok).toBe(true)
      expect(h.host.kernel.registrations('agnes/refine')).toEqual(REFINE_ON)
    }
    expect(auditKinds(h, 'extension.failed')).toEqual([])
    // Every row was remounted by those target changes; handing over to a successor is a clean unload.
    expect(auditKinds(h, 'extension.revoke_failed')).toEqual([])
    for (const event of auditKinds(h, 'extension.revoked')) expect(event.detail?.cleanupPending).toBe(false)
    await h.host.close()
  })
})
