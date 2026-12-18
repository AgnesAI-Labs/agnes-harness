import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import {
  closeSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fakeModel } from '@agnes/ai/testkit'
import { operations as codeOperations, loadPreset } from '@agnes/code'
import { childAgentAllowlist } from '@agnes/core'
import { createLoader } from '@agnes/host-extensions/ext-host/loader'
import { createSandboxSeam } from '@agnes/host-infrastructure/sandbox-seam'
import { createPrivateDirectorySync, createPrivateFileSync } from '@agnes/system-node'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Host } from '../../src/index.js'
import {
  baseSeamFactories,
  type CapturedRequest,
  createTestHost,
  expectExtends,
  startWireCapture,
  type WireApi,
  type WireReply,
} from '../../testkit/index.js'
import {
  type InstalledRelease,
  inlineImageMedia,
  installRelease,
  ordinarySkill,
  ordinarySkillBody,
  ordinarySkillResources,
  parallelReview,
  read,
  readSkill,
  releasePlugin,
  shell,
  text,
  tool,
} from './staged-model-fixture.js'
import {
  contractHeading,
  coordinationSkill,
  expectAdjacent,
  expectCoordinationUnavailable,
  expectSkillCatalog,
  expectSkillRead,
  expectStableHashes,
  expectThinking,
  expectWireRoutingResult,
  receipts,
  routingHeading,
  stableWire,
  toolResults,
  turn,
  wireModels,
} from './wire-assertions.js'

const apis: readonly WireApi[] = ['anthropic-messages', 'openai-completions', 'openai-responses']
const baseDir = fileURLToPath(new URL('../../../base/', import.meta.url))
const codeDir = fileURLToPath(new URL('../../../code/', import.meta.url))
const profile = 'local-dev'
const agnesVersion = '0.1.0'
const route = 'wire'
const worker = 'gpt-5-mini'
const workerSelector = `${route}/${worker}`
const plannerProtocol = '<fusion_x_protocol>'
const workerProtocol = '<fusion_x_worker_rules>'
const png = 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAAAAAA6mKC9AAAADUlEQVR4nGNgGAXIAAABEAABoJMRpQAAAABJRU5ErkJggg=='
const plannerFor = (api: WireApi) => (api === 'anthropic-messages' ? 'claude-opus-4-6' : 'gpt-5')

type FixtureOptions = { imageInput?: 'plain' | 'reasoning'; respond?: Parameters<typeof startWireCapture>[0] }

let sharedRoot = ''
let sharedTemplateDir = ''
let sharedLoaderCache = ''
let sharedCredentials = ''
let sharedPlugin: ReturnType<typeof releasePlugin>
let sharedRelease: InstalledRelease
let sharedSkillResources: Awaited<ReturnType<typeof ordinarySkillResources>>

beforeAll(async () => {
  sharedRoot = realpathSync(mkdtempSync(join(tmpdir(), 'agnes-wire-staged-shared-')))
  sharedTemplateDir = join(sharedRoot, 'template')
  sharedLoaderCache = join(sharedRoot, 'loader-cache')
  sharedCredentials = join(sharedRoot, 'credentials')
  createPrivateDirectorySync(sharedCredentials)
  createPrivateDirectorySync(join(sharedCredentials, 'test'))
  const credential = createPrivateFileSync(join(sharedCredentials, 'test', 'wire'))
  try {
    writeFileSync(credential, 'synthetic-wire-capture')
  } finally {
    closeSync(credential)
  }
  sharedPlugin = releasePlugin()
  sharedRelease = await installRelease(sharedTemplateDir, profile, agnesVersion, sharedPlugin)
  sharedSkillResources = await ordinarySkillResources()
}, 30_000)

afterAll(() => {
  if (sharedRoot) rmSync(sharedRoot, { recursive: true, force: true })
})

async function fixture(
  api: WireApi,
  run: (fixture: Awaited<ReturnType<typeof setup>>) => Promise<void>,
  options: FixtureOptions = {},
) {
  const f = await setup(api, options)
  try {
    await run(f)
  } finally {
    await f.close()
  }
}

async function setup(api: WireApi, fixtureOptions: FixtureOptions) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agnes-wire-staged-model-')))
  const hosts: Host[] = []
  const script: WireReply[] = []
  const capture = await startWireCapture(
    fixtureOptions.respond ?? (() => script.shift() ?? { text: 'unexpected extra request' }),
  )
  const workspace = join(root, 'workspace')
  const close = async () => {
    try {
      for (const host of hosts.reverse()) await host.close()
    } finally {
      await capture.close()
      rmSync(root, { recursive: true, force: true })
    }
  }
  try {
    mkdirSync(workspace)
    const probe = join(workspace, 'probe.txt')
    writeFileSync(probe, 'wire fixture original\n')
    const baseUrl = capture.baseUrl(api)
    const models = [
      // The ordinary profile starts with the text model. A selected session must actually run the
      // session-start switch and bind the planner's explicit thinking level before its first call.
      fakeModel({ api, baseUrl, route, id: worker }),
      fakeModel({
        api,
        baseUrl,
        route,
        id: plannerFor(api),
        input: ['text', 'image'],
        ...(fixtureOptions.imageInput === 'plain'
          ? {}
          : {
              reasoning: true,
              thinkingLevelMap: { low: 'low', medium: 'medium', high: 'high' },
              compat:
                api === 'anthropic-messages'
                  ? { forceAdaptiveThinking: true, supportsMidConvoEffort: true }
                  : { supportsReasoningEffort: true },
            }),
      }),
    ]
    const plugin = sharedPlugin
    const dataDir = join(root, 'enabled')
    const skillResources = sharedSkillResources
    const requestMedia = fixtureOptions.imageInput ? inlineImageMedia() : undefined
    const options = (dir: string) => ({
      dataDir: dir,
      workspaceRoot: workspace,
      packageDirs: { '@agnes/base': baseDir, '@agnes/code': codeDir },
      packages: {
        '@agnes/base': { seams: { checkpoint: baseSeamFactories.checkpoint } },
        '@agnes/code': { operations: codeOperations },
      },
      ...(requestMedia ? { requestMedia } : {}),
      skillResources,
      disableSessionTitle: true,
      sandboxSeam: createSandboxSeam(),
      treeBudgetCredits: 10_000,
      presets: {
        'permission-read-only': loadPreset('permission-read-only'),
        'permission-workspace-write': loadPreset('permission-workspace-write'),
        standard: {
          name: 'standard',
          extends: 'base',
          disclosure: 'standard' as const,
          model: { route: { primary: { route, model: worker } } },
          compaction: { keep_recent_tokens: 128 },
        },
      },
      profileInputs: {
        user: {
          name: profile,
          composition: {},
          provider: {
            package: '@agnes/ai',
            routes: [{ route, api, baseUrl, credentialRef: 'secret://test/wire', models }],
          },
          adapters: { secrets: { kind: 'file' as const, path: sharedCredentials } },
        },
      },
    })
    let templateCopied = false
    async function open(enabled = true) {
      const h = options(enabled ? dataDir : join(root, 'baseline'))
      if (enabled) {
        if (!templateCopied) {
          cpSync(join(sharedTemplateDir, 'profiles'), join(dataDir, 'profiles'), { recursive: true })
          templateCopied = true
        }
        const release = sharedRelease
        const builtin = {
          version: agnesVersion,
          source: { type: 'builtin', ref: 'builtin' },
          integrity: `builtin:${agnesVersion}`,
          trust: 'builtin' as const,
          enabled: true,
        }
        const packages = Object.fromEntries(
          ['@agnes/ai', '@agnes/base', '@agnes/code'].map((id) => [id, builtin]),
        )
        const { host } = await createTestHost({
          ...h,
          lock: { ...release.lock, packages: { ...release.lock.packages, ...packages } },
          extensionLoader: createLoader({
            cacheDir: sharedLoaderCache,
            hostRoot: process.cwd(),
            agnesVersion,
          }),
          runtimePluginSnapshots: release.snapshots,
          runtimePluginSources: async () => release.snapshots,
          serviceAuthority: {
            async resolve() {
              return {
                source: 'client-web',
                subjectCredential: { kind: 'local' },
                grants: ['fusion.previewSelection', 'fusion.stageSelection'].map((name) => ({
                  extension: plugin.owner,
                  name,
                  range: '*',
                })),
              }
            },
          },
          profileInputs: {
            bundleCatalog: release.bundleCatalog,
            user: {
              ...h.profileInputs.user,
              composition: { plugins: { [plugin.rowId]: { enabled: true } } },
            },
          },
        })
        hosts.push(host)
        return host
      }
      const { host } = await createTestHost(h)
      hosts.push(host)
      return host
    }
    const create = async (
      host: Host,
      options: {
        selected?: boolean
        withBundle?: boolean
        permission?: 'read-only' | 'workspace-write'
      } = {},
    ) =>
      host.createSession({
        cwd: workspace,
        key: randomUUID(),
        ...(options.selected !== false
          ? { preset: plugin.preset, ...(options.withBundle ? { bundles: [plugin.bundle] } : {}) }
          : {}),
        ...(options.permission ? { permission: options.permission } : {}),
      })
    const reopen = async (host: Host, key: string) => host.createSession({ cwd: workspace, key })
    return { open, create, reopen, capture, script, probe, workspace, plugin, close }
  } catch (error) {
    await close()
    throw error
  }
}

const nudgeCount = (request: CapturedRequest, preset: string) =>
  request.raw.split(`\\n${preset}:nudge\\n`).length - 1
const shellMarker = 'wire-shell-ran'
const compactMarker = 'wire compaction summary'

describe.each(apis)('%s installed orchestration wire prefix', (api) => {
  const planner = plannerFor(api)
  const plannerSelector = `${route}/${planner}`

  it('keeps the unselected default byte-identical and runs its ordinary Skill and file tools', async () => {
    await fixture(api, async (f) => {
      const responses = [
        readSkill(ordinarySkill),
        readSkill(coordinationSkill),
        read(),
        tool('edit', {
          path: 'probe.txt',
          edits: [{ oldText: 'wire fixture original', newText: 'wire fixture edited' }],
        }),
        shell(`echo ${shellMarker}`),
        text('tools completed'),
        text('follow-up completed'),
      ]
      let baselinePrefix: { tools: string; system: string } | undefined
      for (const installed of [false, true]) {
        writeFileSync(f.probe, 'wire fixture original\n')
        const session = await f.create(await f.open(installed), { selected: false })
        const start = f.capture.requests.length
        f.script.push(...responses)
        await turn(session, 'Try the Skills, then read and edit the fixture and run the command.')
        await turn(session, 'Confirm the fixture work is complete.')
        const requests = f.capture.requests.slice(start)
        expect(wireModels(requests)).toEqual([worker, worker, worker, worker, worker, worker, worker])
        expectAdjacent(requests, await receipts(session))
        for (const request of requests) {
          const prefix = expectSkillCatalog(request, false)
          baselinePrefix ??= prefix
          expect(prefix).toEqual(baselinePrefix)
          expect(request.raw).not.toContain(routingHeading)
        }
        const [ordinary, scoped, readResult, editResult, shellResult] = await toolResults(session, [
          'skill_read',
          'skill_read',
          'read',
          'edit',
          'shell',
        ])
        expectSkillRead(ordinary, ordinarySkill, ordinarySkillBody)
        expectCoordinationUnavailable(scoped)
        const file = readFileSync(f.probe, 'utf8')
        for (const result of [readResult, editResult, shellResult])
          expect(result?.isError, JSON.stringify({ installed, result, file })).not.toBe(true)
        expect(JSON.stringify(readResult?.content)).toContain('wire fixture original')
        expect(file).toBe('wire fixture edited\n')
        expect(shellResult).toMatchObject({ exitCode: 0, providerExecuted: true })
        expect(JSON.stringify(shellResult?.content)).toContain(shellMarker)
      }
    })
  }, 20_000)

  it('appends the native coordination Skill and file results without changing either prefix hash', async () => {
    await fixture(api, async (f) => {
      f.script.push(readSkill(coordinationSkill), read(), text('review complete'))
      const session = await f.create(await f.open())
      await turn(session, 'Consult the routing guide and read the file.')
      const requests = f.capture.requests
      expect(requests).toHaveLength(3)
      const sent = await receipts(session)
      expectAdjacent(requests, sent)
      await expectStableHashes(session, sent)
      const [first, loaded, afterRead] = requests
      assert(first && loaded && afterRead)
      const prefix = expectSkillCatalog(first, true)
      const protocol = /<fusion_x_protocol>(.*?)<\/fusion_x_protocol>/u.exec(prefix.system)?.[1]
      expect(protocol).toContain('skill_read')
      expect(protocol).toContain(coordinationSkill)
      const controls = Array.from(prefix.tools.matchAll(/"name":"(fusion_[^"]+)"/gu), (match) => match[1])
      expect(controls.sort()).toEqual(['fusion_set_thinking', 'fusion_switch_tier'])
      expect(first.raw).not.toContain(routingHeading)
      expectWireRoutingResult(loaded)
      expectWireRoutingResult(afterRead)
      const [skill, readResult] = await toolResults(session, ['skill_read', 'read'])
      expectSkillRead(skill, coordinationSkill, routingHeading)
      expect(JSON.stringify(skill?.content)).toContain(contractHeading)
      expect(readResult?.isError).not.toBe(true)
      expect(JSON.stringify(readResult?.content)).toContain('wire fixture original')
    })
  })

  it('keeps the first tool catalog when discovering delegation tools', async () => {
    await fixture(api, async (f) => {
      f.script.push(tool('tool_describe', { name: 'subagent_spawn' }), text('ready to delegate'))
      const session = await f.create(await f.open())
      await turn(session, 'Inspect the delegation tool.')
      const requests = f.capture.requests
      expect(requests).toHaveLength(2)
      const [first] = requests
      assert(first)
      expect(stableWire(first).tools).toContain('"name":"subagent_spawn"')
      const [result] = await toolResults(session, ['tool_describe'])
      expect(result?.isError).not.toBe(true)
      expect(JSON.stringify(result?.content)).toContain('subagent_spawn')
      expectAdjacent(requests, await receipts(session))
    })
  })

  it('distinguishes provider default from the locked review level on the next request', async () => {
    await fixture(api, async (f) => {
      const levels = ['medium', 'default', 'restore']
      f.script.push(...levels.map((level) => tool('fusion_set_thinking', { level })), text('review complete'))
      const session = await f.create(await f.open())
      await turn(session, 'Lower effort, clear it, then restore the review level.')
      expect(f.capture.requests).toHaveLength(4)
      const [high, medium, cleared, restored] = f.capture.requests
      assert(high && medium && cleared && restored)
      expectThinking(high, 'high')
      expectThinking(medium, 'medium')
      expectThinking(cleared)
      expectThinking(restored, 'high')
      const sent = await receipts(session)
      expectAdjacent(f.capture.requests, sent)
      await expectStableHashes(session, sent)
      for (const result of await toolResults(
        session,
        levels.map(() => 'fusion_set_thinking'),
      ))
        expect(result.isError).not.toBe(true)
      const events = await session.scan({ type: `x/${f.plugin.owner}/thinking`, order: 'asc', limit: 10 })
      expect(events.map((row) => row.data)).toMatchObject([
        { from: 'high', to: 'medium' },
        { from: 'medium', to: null },
        { from: null, to: 'high' },
      ])
    })
  })

  it.each(['effort', 'tier'])(
    'integrates at execution %s while a child retains review depth',
    async (mode) => {
      const effort = mode === 'effort'
      const review = parallelReview(plannerSelector, workerProtocol, effort)
      await fixture(
        api,
        async (f) => {
          const host = await f.open()
          const session = await f.create(host)
          try {
            await turn(
              session,
              'Delegate review, integrate the agreed change here, then restore review depth.',
              [],
              review.signal,
            )
          } finally {
            review.close()
          }
          expect(readFileSync(f.probe, 'utf8')).toBe('wire fixture integrated\n')
          const children = f.capture.requests.filter((req) => stableWire(req).system.includes(workerProtocol))
          const parent = f.capture.requests.filter((req) => stableWire(req).system.includes(plannerProtocol))
          expect(children.length + parent.length).toBe(f.capture.requests.length)
          expect(wireModels(children)).toEqual([planner, planner])
          for (const frame of children) {
            expectThinking(frame, 'high')
            expect(nudgeCount(frame, f.plugin.preset)).toBe(0)
          }
          expect(children[1]?.raw).toContain('wire fixture integrated')
          const [info] = (await session.d.children.list?.()) ?? []
          const child = info && host.kernel.get(info.id)
          assert(child)
          const [start] = await child.scan({ type: 'session/start', order: 'desc', limit: 1 })
          assert(start)
          const childSent = await receipts(child, start.seq)
          expectAdjacent(children, childSent)
          await expectStableHashes(child, childSent, start.seq)
          const execution = effort ? planner : worker
          expect(wireModels(parent)).toEqual([planner, planner, execution, execution, execution, planner])
          for (const [i, frame] of parent.entries()) {
            expectThinking(frame, i < 2 || i === 5 ? 'high' : effort ? 'medium' : undefined)
            expect(nudgeCount(frame, f.plugin.preset)).toBe(i === 0 ? 0 : 1)
          }
          const sent = await receipts(session)
          expectAdjacent(parent, sent)
          await expectStableHashes(session, sent)
        },
        { respond: review.respond },
      )
    },
    20_000,
  )

  it('delivers one sticky phase checkpoint after a successful plan revision', async () => {
    await fixture(api, async (f) => {
      f.script.push(
        tool('todo', { items: [{ content: 'Plan the work', status: 'in_progress' }] }),
        tool('todo', {
          items: [
            { content: 'Plan the work', status: 'completed' },
            { content: 'Implement the work', status: 'in_progress' },
          ],
        }),
        read(),
        text('plan followed'),
      )
      const session = await f.create(await f.open())
      await turn(session, 'Plan the work and revise the plan when implementation starts.')
      const requests = f.capture.requests
      expect(wireModels(requests)).toEqual([planner, planner, planner, planner])
      const sent = await receipts(session)
      await expectStableHashes(session, sent)
      const first = requests[0]
      assert(first)
      const prefix = stableWire(first)
      for (const request of requests) {
        expect(stableWire(request)).toEqual(prefix)
        expectThinking(request, 'high')
      }
      expect(requests.map((request) => nudgeCount(request, f.plugin.preset))).toEqual([0, 0, 1, 1])
      for (const result of await toolResults(session, ['todo', 'todo', 'read']))
        expect(result.isError, JSON.stringify(result)).not.toBe(true)
      const events = await session.scan({ type: `x/${f.plugin.owner}/nudge`, order: 'asc', limit: 10 })
      expect(events.map((row) => row.data)).toMatchObject([{ kind: 'downshift' }])
      const notes = (await session.scan({ type: 'user/message', order: 'asc', limit: 100 })).filter((row) =>
        JSON.stringify(row.data).includes(`\\n${f.plugin.preset}:nudge\\n`),
      )
      expect(notes).toHaveLength(1)
      expect(notes[0]?.trust).toBe('trusted')
      const note = JSON.stringify(notes[0]?.data)
      expect(note).toContain('fusion_set_thinking({level:\\"medium\\"})')
      expect(note).toContain('fusion_switch_tier')
      expect(await session.scan({ type: `x/${f.plugin.owner}/thinking`, limit: 10 })).toEqual([])
      expect(await session.scan({ type: `x/${f.plugin.owner}/tier-switch`, limit: 10 })).toEqual([])
      // Check every frame, including Core's request-only current-plan reminder.
      expectAdjacent(requests, sent)
    })
  })

  it('delivers one same-turn guardrail after four process failures, then compacts it away', async () => {
    await fixture(api, async (f) => {
      f.script.push(
        ...[11, 12, 13, 14].map((code) => shell(`echo wire-failure-${code}; exit ${code}`)),
        read(),
        read(),
        text('first review complete'),
        text('second review complete'),
      )
      const session = await f.create(await f.open())
      await turn(session, 'Run the four fixture commands and read twice.')
      expect(f.capture.requests).toHaveLength(7)
      await turn(
        session,
        `Keep this later turn outside the summary. ${'later retained material '.repeat(70)}`,
      )
      const requests = f.capture.requests
      expect(requests).toHaveLength(8)
      assert(requests[0])
      const prefix = stableWire(requests[0])
      const sent = await receipts(session)
      expectAdjacent(requests, sent)
      await expectStableHashes(session, sent)
      for (const request of requests) expect(stableWire(request)).toEqual(prefix)
      expect(requests.map((request) => nudgeCount(request, f.plugin.preset))).toEqual([
        0, 0, 0, 0, 1, 1, 1, 1,
      ])
      const results = await toolResults(session, ['shell', 'shell', 'shell', 'shell', 'read', 'read'])
      for (const [i, code] of [11, 12, 13, 14].entries()) {
        expect(results[i]).toMatchObject({ isError: true, exitCode: code, providerExecuted: true })
        expect(JSON.stringify(results[i]?.content)).toContain(`wire-failure-${code}`)
      }
      expect(results[4]?.isError).not.toBe(true)
      expect(results[5]?.isError).not.toBe(true)
      const events = await session.scan({ type: `x/${f.plugin.owner}/nudge`, order: 'asc', limit: 10 })
      expect(events.map((row) => row.data)).toMatchObject([{ kind: 'fail-escalate' }])
      const notes = (await session.scan({ type: 'user/message', order: 'asc', limit: 100 })).filter((row) =>
        JSON.stringify(row.data).includes(`\\n${f.plugin.preset}:nudge\\n`),
      )
      expect(notes).toHaveLength(1)
      expect(notes[0]?.trust).toBe('trusted')

      f.script.push(text(compactMarker))
      await session.requestCompaction({ actor: session.d.actor, admissionId: 'wire-guardrail-summary' })
      await session.run({ until: 'turn-end', signal: new AbortController().signal })
      expect(requests).toHaveLength(9)
      const [begin] = await session.scan({ type: 'x/core/compaction-begin', limit: 10 })
      const [end] = await session.scan({ type: 'x/core/compaction-end', limit: 10 })
      assert(begin && end && notes[0])
      const [first, last] = (begin.data as { range: [number, number] }).range
      expect(first).toBeLessThanOrEqual(notes[0].seq)
      expect(last).toBeGreaterThanOrEqual(notes[0].seq)
      expect(end.seq).toBeGreaterThan(begin.seq)
      const replacement = (await session.scan({ type: 'assistant/message', order: 'desc', limit: 10 }))[0]
      expect(replacement).toMatchObject({
        surfaceOp: { op: 'replace' },
        data: { content: [{ text: compactMarker }] },
      })

      f.script.push(text('after compaction'), text('follow-up after compaction'))
      await turn(session, 'Continue after summarizing.')
      await turn(session, 'Continue once more.')
      expect(requests).toHaveLength(11)
      const [after, next] = requests.slice(9)
      assert(after && next)
      expectExtends(after, next)
      expect(after.raw).toContain(compactMarker)
      expect(nudgeCount(after, f.plugin.preset)).toBe(0)
      expect(nudgeCount(next, f.plugin.preset)).toBe(0)
      expect(stableWire(after)).toEqual(prefix)
      expect(stableWire(next)).toEqual(prefix)
      for (const request of requests)
        expect(request.raw).not.toContain('This context item no longer applies.')
    })
  }, 20_000)

  it('preserves every model prefix on tier round trips and fails closed on uncounted reasoning images', async () => {
    await fixture(
      api,
      async (f) => {
        const host = await f.open()
        const session = await f.create(host)
        f.script.push(
          tool('fusion_switch_tier', { tier: 'worker', handoff: 'Read the coordination Skill.' }),
          readSkill(coordinationSkill),
          tool('fusion_switch_tier', { tier: 'planner' }),
          read(),
          text('round trip complete'),
        )
        await turn(session, 'Use both tiers and return to the planner.')
        const requests = f.capture.requests
        expect(wireModels(requests)).toEqual([planner, worker, worker, planner, planner])
        expectAdjacent(requests, await receipts(session))
        assert(requests[0] && requests[2] && requests[3])
        expect(expectSkillCatalog(requests[3], true)).toEqual(expectSkillCatalog(requests[0], true))
        expectSkillCatalog(requests[2], true)
        expectWireRoutingResult(requests[2])
        const [toWorker, skill, toPlanner, readResult] = await toolResults(session, [
          'fusion_switch_tier',
          'skill_read',
          'fusion_switch_tier',
          'read',
        ])
        expectSkillRead(skill, coordinationSkill, routingHeading)
        for (const result of [toWorker, toPlanner, readResult]) expect(result?.isError).not.toBe(true)
        // Pi has no image counter. Core excludes reasoning maps from the Host fallback.
        const blocked = await f.create(host)
        await blocked.enqueue('next-turn', {
          kind: 'prompt',
          actor: blocked.d.actor,
          content: [
            { type: 'text', text: 'Assess this image before choosing a model.' },
            { type: 'image', data: png, mimeType: 'image/png' },
          ],
        })
        expect(await blocked.run({ until: 'turn-end', signal: AbortSignal.timeout(15000) })).toMatchObject({
          reason: 'budget',
        })
        expect(requests).toHaveLength(5)
      },
      { imageInput: 'reasoning' },
    )
  })

  it('refuses a text-only tier after admitted image input', async () => {
    await fixture(
      api,
      async (f) => {
        const imageSession = await f.create(await f.open())
        f.script.push(tool('fusion_switch_tier', { tier: 'worker' }), text('reviewed image on planner'))
        await turn(imageSession, 'Assess this image before choosing a model.', [
          { type: 'image', data: png, mimeType: 'image/png' },
        ])
        const imageRequests = f.capture.requests
        expect(wireModels(imageRequests)).toEqual([planner, planner])
        expect(imageRequests[0]?.raw).toContain(png)
        expectAdjacent(imageRequests, await receipts(imageSession))
        const [refusal] = await toolResults(imageSession, ['fusion_switch_tier'])
        expect(refusal?.isError).toBe(true)
        expect(JSON.stringify(refusal?.content)).toMatch(/image|visual/u)
        expect(await imageSession.scan({ type: `x/${f.plugin.owner}/tier-switch`, limit: 10 })).toEqual([])
      },
      { imageInput: 'plain' },
    )
  })

  it('recovers both roles, the main-only Skill, and the child model allowlist across a cold Host reopen', async () => {
    await fixture(api, async (f) => {
      const firstHost = await f.open()
      const session = await f.create(firstHost)
      f.script.push(
        tool('fusion_set_thinking', { level: 'default' }),
        tool('subagent_spawn', {
          task: 'Read independently.',
          isolation: 'shared',
          model: workerSelector,
          wait: true,
        }),
        text('worker first completion'),
        text('planner first completion'),
      )
      await turn(session, 'Delegate one read to the worker.')
      const results = await toolResults(session, ['fusion_set_thinking', 'subagent_spawn'])
      expect(results[1]?.isError, JSON.stringify(results[1])).not.toBe(true)
      const children = await session.d.children.list?.()
      expect(children).toHaveLength(1)
      const child = children?.[0]
      assert(child)
      expect(child).toMatchObject({ status: 'idle', continuable: true })
      expect(childAgentAllowlist(session.key)).toEqual({ models: [plannerSelector, workerSelector] })
      const beforeChild = firstHost.kernel.get(child.id)
      assert(beforeChild)
      // Spawn's ledger includes a read-only prefix; its own wire calls start at the child start
      // row, not at its parent's inherited receipts. Both streams are checked without dropping
      // any HTTP requests.
      const [childStart] = await beforeChild.scan({ type: 'session/start', order: 'desc', limit: 1 })
      assert(childStart)
      expect(childStart.data).toMatchObject({ preset: f.plugin.preset, delegation: { kind: 'spawn' } })
      expect(await receipts(beforeChild, childStart.seq)).toHaveLength(1)
      await firstHost.close()
      expect(childAgentAllowlist(session.key)).toBeUndefined()
      expect(childAgentAllowlist(child.id)).toBeUndefined()

      const host = await f.open()
      const reopened = await f.reopen(host, session.key)
      f.script.push(
        readSkill(coordinationSkill),
        text('planner after reopen'),
        readSkill(coordinationSkill),
        text('worker after reopen'),
      )
      await turn(reopened, 'Read the coordination Skill and continue the delegating session.')
      const childrenPort = reopened.d.children
      assert(childrenPort.sendMessage)
      const signal = new AbortController().signal
      await childrenPort.sendMessage(child.id, 'Continue the delegated session.', signal)
      // sendMessage acknowledges admission, not the child's two subsequent provider requests.
      await expect
        .poll(async () => (await childrenPort.list?.())?.find((entry) => entry.id === child.id), {
          timeout: 10_000,
        })
        .toMatchObject({ status: 'idle', text: 'worker after reopen' })
      const resumedChild = host.kernel.get(child.id)
      assert(resumedChild)
      const exactAllowlist = { models: [plannerSelector, workerSelector] }
      expect(childAgentAllowlist(reopened.key)).toEqual(exactAllowlist)
      // Core copies the owner's restriction when it binds the child. The worker prompt and the
      // absence of an own selection row below distinguish that role from a second main session.
      expect(childAgentAllowlist(resumedChild.key)).toEqual(exactAllowlist)
      const requests = f.capture.requests
      expect(wireModels(requests)).toEqual([
        planner,
        planner,
        worker,
        planner,
        planner,
        planner,
        worker,
        worker,
      ])
      const mainSent = await receipts(reopened)
      const childSent = await receipts(resumedChild, childStart.seq)
      expect(mainSent).toHaveLength(5)
      expect(childSent).toHaveLength(3)
      const [main0, main1, main2, main3, main4] = mainSent
      const [child0, child1, child2] = childSent
      assert(main0 && main1 && main2 && main3 && main4 && child0 && child1 && child2)
      expectAdjacent(requests, [main0, main1, child0, main2, main3, main4, child1, child2])
      await expectStableHashes(reopened, mainSent)
      await expectStableHashes(resumedChild, childSent, childStart.seq)
      const [first, , childFirst, , mainReopened, mainLoaded, childReopened, childRefused] = requests
      assert(first && childFirst && mainReopened && mainLoaded && childReopened && childRefused)
      const reopenedPrefix = expectSkillCatalog(mainReopened, true)
      expect(reopenedPrefix).toEqual(expectSkillCatalog(first, true))
      expect(reopenedPrefix.system).toContain(plannerProtocol)
      expect(mainReopened.raw).not.toContain(routingHeading)
      expectWireRoutingResult(mainLoaded)
      for (const request of [childFirst, childReopened, childRefused]) {
        const { system } = expectSkillCatalog(request, false)
        expect(system).toContain(workerProtocol)
        expect(system).not.toContain(plannerProtocol)
        expect(request.raw).not.toContain(routingHeading)
      }
      const [, , skill] = await toolResults(reopened, ['fusion_set_thinking', 'subagent_spawn', 'skill_read'])
      expectSkillRead(skill, coordinationSkill, routingHeading)
      const [refusal] = await toolResults(resumedChild, ['skill_read'], childStart.seq)
      expectCoordinationUnavailable(refusal)
      expect(await reopened.scan({ type: `x/${f.plugin.owner}/selection`, limit: 10 })).toHaveLength(1)
      expect(
        await resumedChild.scan({
          type: `x/${f.plugin.owner}/selection`,
          fromSeq: childStart.seq,
          limit: 10,
        }),
      ).toEqual([])
    })
  }, 20_000)
})

it.each(['read-only', 'workspace-write'] as const)(
  'honors an explicit %s permission on the installed bundle',
  async (permission) => {
    await fixture('openai-completions', async (f) => {
      const session = await f.create(await f.open(), { permission, withBundle: true })
      expect(session.preset.permission).toBe(permission)
      f.script.push(
        read(),
        tool('edit', {
          path: 'probe.txt',
          edits: [{ oldText: 'wire fixture original', newText: 'wire fixture edited' }],
        }),
        text('permission checked'),
      )
      await turn(session, 'Read the fixture and try editing it.')
      expect(f.capture.requests).toHaveLength(3)
      expectAdjacent(f.capture.requests, await receipts(session))
      const [readResult, editResult] = await toolResults(session, ['read', 'edit'])
      expect(readResult?.isError).not.toBe(true)
      expect(JSON.stringify(readResult?.content)).toContain('wire fixture original')
      assert(editResult)
      const readOnly = permission === 'read-only'
      expect(editResult.isError === true, JSON.stringify(editResult)).toBe(readOnly)
      expect(readFileSync(f.probe, 'utf8')).toBe(`wire fixture ${readOnly ? 'original' : 'edited'}\n`)
    })
  },
)

it('releases a closed main session’s model restriction before an ordinary Host reuses its default key', async () => {
  await fixture('openai-completions', async (f) => {
    const selectedHost = await f.open()
    const selected = await selectedHost.createSession({
      cwd: f.workspace,
      preset: f.plugin.preset,
      bundles: [f.plugin.bundle],
    })
    expect(childAgentAllowlist(selected.key)).toEqual({ models: [`${route}/gpt-5`, workerSelector] })
    await selectedHost.close()
    const afterClose = childAgentAllowlist(selected.key)

    const ordinaryHost = await f.open(false)
    const ordinary = await ordinaryHost.createSession({ cwd: f.workspace })
    expect(ordinary.key).toBe(selected.key)
    f.script.push(
      tool('tool_describe', { name: 'subagent_spawn' }),
      tool('subagent_spawn', {
        task: 'Continue without an explicit model.',
        isolation: 'shared',
        wait: true,
      }),
      text('ordinary child answered'),
      text('ordinary parent answered'),
    )
    await turn(ordinary, 'Delegate a task using the default model.')
    const [, spawned] = await toolResults(ordinary, ['tool_describe', 'subagent_spawn'])
    expect(spawned?.isError, JSON.stringify(spawned)).not.toBe(true)
    expect(afterClose).toBeUndefined()
    expect(await ordinary.d.children.list?.()).toMatchObject([
      { status: 'idle', text: 'ordinary child answered' },
    ])
    expect(wireModels(f.capture.requests)).toEqual([worker, worker, worker, worker])
    for (const request of f.capture.requests) {
      expect(stableWire(request).tools).not.toContain('"name":"fusion_set_thinking"')
      expect(stableWire(request).tools).not.toContain('"name":"fusion_switch_tier"')
    }
  })
})

it('switches a live session from ordinary single model (with image) into Fusion, updates pair, and exits cleanly back to single model', async () => {
  await fixture('openai-completions', async (f) => {
    const host = await f.open()
    const plannerId = plannerFor('openai-completions')
    const plannerSel = `${route}/${plannerId}`
    const localCred = { kind: 'local' }
    const service = host.profileServices
    assert(service)

    // 1. Start ordinary single-model session and read an image path before Fusion is active.
    writeFileSync(join(f.workspace, 'diagram.png'), Buffer.from(png, 'base64'))
    const session = await f.create(host, { selected: false })
    f.script.push(tool('read', { path: 'diagram.png' }), text('ordinary image read'))
    await turn(session, 'Inspect diagram.png first.')
    const ordinaryReq = f.capture.requests[0]
    assert(ordinaryReq)
    expect(wireModels([ordinaryReq])).toEqual([worker])
    expect(stableWire(ordinaryReq).tools).not.toContain('"name":"fusion_set_thinking"')
    expect(stableWire(ordinaryReq).system).not.toContain(plannerProtocol)
    expect(expectSkillCatalog(ordinaryReq, false).system).not.toContain(coordinationSkill)

    // 2. Switch mid-session into Fusion (activateNow + setPreset + setModel).
    await service.call(
      {
        extension: f.plugin.owner,
        service: 'fusion.stageSelection',
        operationId: randomUUID(),
        input: { sessionKey: session.key, planner: plannerSel, worker: workerSelector, activateNow: true },
      },
      localCred,
    )
    await host.setSessionPreset(session.key, f.plugin.preset)
    await session.setModel({ slot: 'primary', route, model: plannerId, thinking: 'high' })

    // Verify Fusion protocol, eager fusion_* tools, coordination Skill, live allowlist, and non-vision Worker block (due to pre-switch image).
    f.script.push(
      tool('fusion_switch_tier', { tier: 'worker', handoff: 'Try worker with image history.' }),
      text('stayed on planner'),
    )
    await turn(session, 'Switch to worker if allowed.')
    expect(childAgentAllowlist(session.key, session)).toEqual({ models: [plannerSel, workerSelector] })
    const [fusionReq] = f.capture.requests.slice(2)
    assert(fusionReq)
    expect(stableWire(fusionReq).tools).toContain('"name":"fusion_set_thinking"')
    expect(stableWire(fusionReq).tools).toContain('"name":"fusion_switch_tier"')
    expect(expectSkillCatalog(fusionReq, true).system).toContain(plannerProtocol)
    const [, switchRes] = await toolResults(session, ['read', 'fusion_switch_tier'])
    expect(switchRes?.isError).toBe(true)
    expect(JSON.stringify(switchRes?.content)).toMatch(/image|visual/i)

    // 3. Hot-update Fusion pair thinking mid-session.
    await service.call(
      {
        extension: f.plugin.owner,
        service: 'fusion.stageSelection',
        operationId: randomUUID(),
        input: {
          sessionKey: session.key,
          planner: plannerSel,
          worker: workerSelector,
          plannerThinking: 'low',
          activateNow: true,
        },
      },
      localCred,
    )
    await session.setModel({ slot: 'primary', route, model: plannerId, thinking: 'low' })
    f.script.push(text('updated planner thinking'))
    await turn(session, 'Confirm updated thinking.')
    const updatedReq = f.capture.requests.at(-1)
    assert(updatedReq)
    expectThinking(updatedReq, 'low')

    // 3b. Cold reopen while still in mid-session-switched Fusion restores allowlist immediately on open.
    await host.close()
    const fusionReopenedHost = await f.open()
    const fusionReopened = await f.reopen(fusionReopenedHost, session.key)
    expect(fusionReopened.preset.name).toBe(f.plugin.preset)
    expect(childAgentAllowlist(fusionReopened.key, fusionReopened)).toEqual({
      models: [plannerSel, workerSelector],
    })
    const reopenedService = fusionReopenedHost.profileServices
    assert(reopenedService)

    // 4. Exit Fusion back to single model (clear + setPreset standard + setModel worker).
    await reopenedService.call(
      {
        extension: f.plugin.owner,
        service: 'fusion.stageSelection',
        operationId: randomUUID(),
        input: { sessionKey: fusionReopened.key, clear: true },
      },
      localCred,
    )
    await fusionReopenedHost.setSessionPreset(fusionReopened.key, 'standard')
    await fusionReopened.setModel({ slot: 'primary', route, model: worker })
    f.script.push(text('back to single model'))
    await turn(fusionReopened, 'Answer as ordinary single model.')
    const exitedReq = f.capture.requests.at(-1)
    assert(exitedReq)
    expect(wireModels([exitedReq])).toEqual([worker])
    expect(stableWire(exitedReq).tools).not.toContain('"name":"fusion_set_thinking"')
    expect(stableWire(exitedReq).tools).not.toContain('"name":"fusion_switch_tier"')
    expect(expectSkillCatalog(exitedReq, false).system).not.toContain(plannerProtocol)
    expect(childAgentAllowlist(fusionReopened.key, fusionReopened)).toBeUndefined()
    expect(childAgentAllowlist(fusionReopened.key)).toBeUndefined()

    // 5. Cold reopen preserves single-model preset and clean allowlist.
    await fusionReopenedHost.close()
    const reopenedHost = await f.open()
    const reopened = await f.reopen(reopenedHost, session.key)
    expect(reopened.preset.name).toBe('standard')
    expect(reopened.preset.model.id.primary).toBe(worker)
    expect(childAgentAllowlist(reopened.key)).toBeUndefined()
  })
}, 20_000)
