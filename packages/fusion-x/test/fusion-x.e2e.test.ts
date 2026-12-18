import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createLoader,
  fetchSource,
  type Host,
  type HostSession,
  parseSource,
  pluginRowSource,
} from '@agnes/host'
import { fakeModel } from '@agnes/host/author-testkit'
import { type CapturedRequest, createTestHost, startWireCapture, type WireReply } from '@agnes/host/testkit'
import {
  jcs,
  type RequestSent,
  type RouteDecl,
  sha256Hex,
  type ToolCall,
  type ToolResult,
} from '@agnes/protocol'
import { afterAll, beforeAll, expect, it } from 'vitest'

const version = '0.1.0'
const profile = 'local-dev'
const api = 'openai-completions'
const plannerId = 'gpt-5'
const workerId = 'gpt-5-mini'
const route = 'openai'
const planner = `${route}/${plannerId}`
const worker = `${route}/${workerId}`
const previewService = 'fusion.previewSelection'
const stageService = 'fusion.stageSelection'
const localCredential = { kind: 'local' }
const manifest: {
  name: string
  agnes: {
    plugins: [
      { id: string; capabilities: { projections: Array<{ name: string; inputEventTypes: string[] }> } },
    ]
    bundles: Record<
      string,
      { launch: { preset: string }; profile?: unknown; presets?: Record<string, unknown> }
    >
  }
} = JSON.parse(
  readFileSync(
    new URL('../../package-manager/bundled-plugins/fusion-x/package.json', import.meta.url),
    'utf8',
  ),
)
const [entry] = manifest.agnes.plugins
const owner = pluginRowSource(entry.id)
const fusionBundleDoc = manifest.agnes.bundles['fusion-x']
const preset = fusionBundleDoc?.launch.preset
assert(preset && fusionBundleDoc)
const bundle = `${manifest.name}#fusion-x`
const selectionEvent = `x/${owner}/selection`
const bundleCatalog = {
  [bundle]: {
    id: bundle,
    sourcePackage: manifest.name,
    document: fusionBundleDoc,
  },
}

let sharedRoot = ''
let sharedLoaderCache = ''
let sharedSource: ReturnType<typeof parseSource>
let sharedRelease: Awaited<ReturnType<typeof fetchSource>>
let previousWireSecret: string | undefined

beforeAll(async () => {
  previousWireSecret = process.env.AGNES_SECRET_TEST_WIRE
  process.env.AGNES_SECRET_TEST_WIRE = 'synthetic-wire-capture'
  sharedRoot = realpathSync(mkdtempSync(join(tmpdir(), 'agh-fusion-release-shared-')))
  sharedLoaderCache = join(sharedRoot, 'loader-cache')
  sharedSource = parseSource('file:./bundled-plugins/fusion-x')
  sharedRelease = await fetchSource(sharedSource, join(sharedRoot, 'release'), { cwd: sharedRoot })
})

afterAll(() => {
  if (previousWireSecret === undefined) delete process.env.AGNES_SECRET_TEST_WIRE
  else process.env.AGNES_SECRET_TEST_WIRE = previousWireSecret
  if (sharedRoot) rmSync(sharedRoot, { recursive: true, force: true })
})

async function openPlugin(root: string, baseUrl: string, extraRoutes: readonly RouteDecl[]): Promise<Host> {
  // The author-test Host uses its supplied live snapshot catalogue for trust instead of a profile
  // lock. The runtime still verifies the fetched release tree and grants only the shipped row.
  const sources = [
    {
      snapshot: {
        snapshotId: sharedRelease.integrity,
        profile,
        packageId: manifest.name,
        version: sharedRelease.version,
        source: sharedSource,
        integrity: sharedRelease.integrity,
        treeIntegrity: sharedRelease.integrity,
        capabilityHash: `sha256-${sha256Hex(jcs(entry.capabilities))}`,
        directory: sharedRelease.dir,
        contributions: [],
      },
      trusted: true,
      generation: 1,
      enabled: true,
    },
  ]
  const { host } = await createTestHost({
    dataDir: root,
    presets: {
      standard: {
        name: 'standard',
        extends: 'base',
        model: { route: { primary: { route, model: workerId } } },
      },
    },
    lock: {
      schemaVersion: 1,
      profile,
      agnesVersion: version,
      resolvedProfileHash: `sha256-${'0'.repeat(64)}`,
      policySnapshot: { capabilityCeiling: ['tools', 'hooks', 'services', 'store', 'events', 'projections'] },
      seams: {},
      packages: {
        [manifest.name]: {
          version: sharedRelease.version,
          source: sharedSource,
          integrity: sharedRelease.integrity,
          trust: 'trusted',
          enabled: true,
        },
      },
    } as NonNullable<Parameters<typeof createTestHost>[0]['lock']>,
    profileInputs: {
      bundleCatalog: bundleCatalog as NonNullable<
        NonNullable<Parameters<typeof createTestHost>[0]['profileInputs']>['bundleCatalog']
      >,
      user: {
        name: profile,
        composition: { plugins: { [entry.id]: { enabled: true } } },
        adapters: { secrets: { kind: 'env' } },
        provider: {
          package: '@agnes/ai',
          routes: [
            {
              api,
              route,
              baseUrl,
              credentialRef: 'secret://test/wire',
              models: [
                fakeModel({ api, route, baseUrl, id: workerId }),
                fakeModel({
                  api,
                  route,
                  baseUrl,
                  id: plannerId,
                  reasoning: true,
                  input: ['text', 'image'],
                  thinkingLevelMap: { high: 'high' },
                }),
              ],
            },
            ...extraRoutes,
          ],
        },
      },
    },
    packageDirs: { '@agnes/base': fileURLToPath(new URL('../../base/', import.meta.url)) },
    disableSessionTitle: true,
    treeBudgetCredits: 10_000,
    extensionLoader: createLoader({
      cacheDir: sharedLoaderCache,
      hostRoot: process.cwd(),
      agnesVersion: version,
    }),
    runtimePluginSnapshots: sources,
    runtimePluginSources: async () => sources,
    serviceAuthority: {
      async resolve(credential) {
        assert.equal(credential, localCredential)
        return {
          source: 'client-web',
          subjectCredential: localCredential,
          grants: [previewService, stageService].map((name) => ({ extension: owner, name, range: '*' })),
        }
      },
    },
  })
  return host
}

async function fixture(
  replies: WireReply[],
  run: (host: Host, root: string, requests: readonly CapturedRequest[]) => Promise<void>,
  extraRoutes: readonly RouteDecl[] = [],
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agh-fusion-release-')))
  const capture = await startWireCapture(() => replies.shift() ?? { text: 'unexpected extra request' })
  let host: Host | undefined
  try {
    host = await openPlugin(root, capture.baseUrl(api), extraRoutes)
    await run(host, root, capture.requests)
    expect(replies).toEqual([])
  } finally {
    try {
      await host?.close()
    } finally {
      await capture.close()
      rmSync(root, { recursive: true, force: true })
    }
  }
}

const tool = (name: string, args: Record<string, unknown>): WireReply => ({ toolCall: { name, args } })

async function prompt(session: HostSession, text: string) {
  await session.enqueue('next-turn', {
    actor: session.d.actor,
    kind: 'prompt',
    content: [{ type: 'text', text }],
  })
  const outcome = await session.run({ until: 'turn-end', signal: new AbortController().signal })
  expect(outcome, JSON.stringify(outcome)).toMatchObject({ reason: 'completed' })
}

it('consumes a real profile stage only for its session key and starts on the manually locked planner', async () => {
  await fixture([{ text: 'independent answer' }, { text: 'manual answer' }], async (host, cwd, requests) => {
    expect(owner).toBe('plugin/6917775c7c7e027e')
    expect(entry.capabilities.projections.find(({ name }) => name === 'fusion')?.inputEventTypes).toContain(
      selectionEvent,
    )
    const service = host.profileServices
    assert(service)
    const extension = owner
    const key = randomUUID()
    const operationId = randomUUID()
    const choices = { planner: worker, worker: planner }
    const opened = await service.call({ extension, service: previewService, input: choices }, localCredential)
    const selection = {
      schemaVersion: 1,
      mode: { planner: 'manual', worker: 'manual' },
      planner: { route, model: workerId, selector: worker },
      worker: { route, model: plannerId, selector: planner },
    }
    expect(opened).toMatchObject({
      output: { eligible: true, distinctCanonicalCount: 2, resolvedSelection: selection },
    })
    assert(
      'output' in opened &&
        opened.output &&
        typeof opened.output === 'object' &&
        'resolvedSelection' in opened.output,
    )
    const receipt = await service.call(
      { extension, service: stageService, operationId, input: { sessionKey: key, ...choices } },
      localCredential,
    )
    expect(receipt).toMatchObject({
      state: 'completed',
      operationId,
      output: { staged: true, resolvedSelection: opened.output.resolvedSelection },
    })
    await expect(
      service.readOperation({ extension, service: stageService, operationId }, localCredential),
    ).resolves.toEqual(receipt)

    const unrelated = await host.createSession({ cwd, key: randomUUID(), preset })
    await prompt(unrelated, 'Start with automatic selection.')
    const manual = await host.createSession({ cwd, key, preset })
    await prompt(manual, 'Start with the explicit planner.')
    const requestsModels = requests.map(({ body }) => {
      assert(body && typeof body === 'object' && 'model' in body)
      return body.model
    })
    expect(requestsModels).toEqual([plannerId, workerId])
    const autoRows = await unrelated.scan({ type: selectionEvent, limit: 10 })
    expect(autoRows.map((row) => row.data)).toMatchObject([
      {
        mode: { planner: 'auto', worker: 'auto' },
        planner: { model: plannerId },
        worker: { model: workerId },
      },
    ])
    const manualRows = await manual.scan({ type: selectionEvent, limit: 10 })
    expect(manualRows.map((row) => row.data)).toEqual([opened.output.resolvedSelection])
  })
})

it('refuses forking and spawning incompatible targets, then spawns after clearing explicit thinking', async () => {
  await fixture(
    [
      tool('tool_describe', { name: 'subagent_fork' }),
      tool('tool_describe', { name: 'subagent_spawn' }),
      tool('subagent_fork', { question: 'Fork the task', model: planner, isolation: 'shared' }),
      tool('subagent_spawn', {
        task: 'Use an unknown target',
        model: `${route}/not-locked`,
        isolation: 'shared',
        wait: true,
      }),
      tool('subagent_spawn', {
        task: 'Use an incompatible target',
        model: worker,
        isolation: 'shared',
        wait: true,
      }),
      tool('subagent_spawn', { task: 'Missing isolation', model: planner, wait: true }),
      tool('subagent_spawn', {
        task: 'Unshared isolation',
        model: planner,
        isolation: 'worktree',
        wait: true,
      }),
      { text: 'delegation refused' },
      tool('fusion_set_thinking', { level: 'default' }),
      tool('subagent_spawn', {
        task: 'Use the selected worker',
        model: worker,
        isolation: 'shared',
        wait: true,
      }),
      { text: 'worker delivered proof' },
      { text: 'planner received proof' },
    ],
    async (host, cwd, requests) => {
      const session = await host.createSession({ cwd, key: randomUUID(), preset })
      await prompt(session, 'Try each disallowed delegation.')
      expect(await session.d.children.list?.()).toEqual([])
      expect(requests).toHaveLength(8)
      const results = await session.scan({ type: 'tool/result', order: 'asc', limit: 20 })
      const calls = (await session.scan({ type: 'tool/call', order: 'asc', limit: 20 })).map(
        (row) => row.data as ToolCall,
      )
      const matching = new Map(
        results.map((row) => {
          const result = row.data as ToolResult
          return [result.toolUseId, result]
        }),
      )
      const refused = calls.filter((call) => call.name === 'subagent_fork' || call.name === 'subagent_spawn')
      expect(refused.map((call) => call.name)).toEqual([
        'subagent_fork',
        'subagent_spawn',
        'subagent_spawn',
        'subagent_spawn',
        'subagent_spawn',
      ])
      const reasons = [
        /does not allow subagent_fork/u,
        /an exact selector/u,
        /thinking level.*high.*is not supported/u,
        /isolation.*shared/u,
        /isolation.*shared/u,
      ]
      for (const [i, call] of refused.entries()) {
        const result = matching.get(call.toolUseId)
        expect(result?.isError).toBe(true)
        const reason = reasons[i]
        assert(reason)
        expect(JSON.stringify(result?.content)).toMatch(reason)
      }

      await prompt(session, 'Clear thinking and retry the selected worker.')
      expect(await session.d.children.list?.()).toMatchObject([
        { status: 'idle', text: 'worker delivered proof' },
      ])
      expect(
        requests.map(({ body }) => {
          assert(body && typeof body === 'object' && 'model' in body)
          return body.model
        }),
      ).toEqual([...Array.from({ length: 10 }, () => plannerId), workerId, plannerId])
    },
  )
}, 20_000)

it('dispatches a locked selector only to its route even when another route has that exact bare model ID', async () => {
  const unlocked = await startWireCapture(() => ({ text: 'unexpected request to the unlocked route' }))
  const otherRoute = 'openrouter'
  const baseUrl = unlocked.baseUrl(api)
  try {
    await fixture(
      [
        tool('subagent_spawn', {
          task: 'Read the shared fixture independently.',
          model: planner,
          isolation: 'shared',
          wait: true,
        }),
        tool('read', { path: 'shared.txt' }),
        { text: 'child read the shared file on the locked route' },
        { text: 'parent received the result' },
      ],
      async (host, cwd, requests) => {
        writeFileSync(join(cwd, 'shared.txt'), 'shared file from parent workspace\n')
        const key = randomUUID()
        const service = host.profileServices
        assert(service)
        expect(
          await service.call(
            {
              extension: owner,
              service: stageService,
              operationId: randomUUID(),
              input: { sessionKey: key, planner, worker },
            },
            localCredential,
          ),
        ).toMatchObject({
          state: 'completed',
          output: {
            staged: true,
            resolvedSelection: { planner: { route, model: plannerId }, worker: { route, model: workerId } },
          },
        })
        const session = await host.createSession({ cwd, key, preset })
        // The unfiltered catalog really has both interpretations. Only the exact route is
        // selectable by children of the constrained session, even before dispatch.
        const ordinary = await host.createSession({ cwd, key: randomUUID() })
        expect(ordinary.d.children.models?.()).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ route, id: plannerId }),
            expect.objectContaining({ route: otherRoute, id: planner }),
          ]),
        )
        expect(session.d.children.models?.()).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ route, id: plannerId }),
            expect.objectContaining({ route, id: workerId }),
          ]),
        )
        expect(session.d.children.models?.()).not.toContainEqual(
          expect.objectContaining({ route: otherRoute }),
        )
        await prompt(session, 'Delegate to the exact locked planner account.')
        expect(unlocked.requests).toHaveLength(0)
        expect(requests).toHaveLength(4)
        const children = await session.d.children.list?.()
        expect(children).toMatchObject([
          { status: 'idle', text: 'child read the shared file on the locked route' },
        ])
        const child = children?.[0] && host.kernel.get(children[0].id)
        assert(child)
        expect(child.d.cwd).toBe(cwd)
        const [childStart] = await child.scan({ type: 'session/start', order: 'desc', limit: 1 })
        assert(childStart)
        const sent = await child.scan({
          type: 'request/sent',
          fromSeq: childStart.seq,
          order: 'asc',
          limit: 10,
        })
        expect(sent.map((row) => (row.data as RequestSent).model)).toMatchObject([
          { route, id: plannerId },
          { route, id: plannerId },
        ])
        const [result] = await child.scan({ type: 'tool/result', fromSeq: childStart.seq, limit: 10 })
        expect(result?.data).toMatchObject({
          content: [{ type: 'text', text: expect.stringContaining('shared file from parent workspace') }],
        })
        expect(result?.data).not.toMatchObject({ isError: true })
      },
      [
        {
          api,
          route: otherRoute,
          baseUrl,
          credentialRef: 'secret://test/wire',
          models: [
            fakeModel({
              api,
              baseUrl,
              route: otherRoute,
              id: planner,
              reasoning: true,
              thinkingLevelMap: { high: 'high' },
            }),
          ],
        },
      ],
    )
  } finally {
    await unlocked.close()
  }
})
