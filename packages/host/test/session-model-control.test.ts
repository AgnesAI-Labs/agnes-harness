import { closeSync, mkdirSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ScriptedProvider } from '@agnes/ai/testkit'
import { childAgentAllowlist, HookEngine, HookRegistry, setChildAgentAllowlist } from '@agnes/core'
import type {
  ChildAgentPluginContext,
  ExtensionManifest,
  OwnedStore,
  PluginContextFacets,
  PrimaryModelSnapshot,
  ServiceContext,
  SessionModelControlPort,
} from '@agnes/extension-api'
import { bindExtensionInvocations } from '@agnes/host-extensions/assemble/extension-ports'
import { buildExtensionAPI } from '@agnes/host-extensions/ext-host/api-proxy'
import { DisposerBag } from '@agnes/host-extensions/ext-host/disposers'
import { leaseFor } from '@agnes/host-extensions/ext-host/lease'
import { pluginRowSource } from '@agnes/host-extensions/ext-host/row-extension-host'
import { hashDirectory, parseSource, type RuntimePluginSnapshot } from '@agnes/package-manager'
import { createPluginRow } from '@agnes/plugin-runtime/host'
import type { ModelRecord, RouteDecl, ServiceCapability } from '@agnes/protocol'
import { createPrivateDirectorySync, createPrivateFileSync } from '@agnes/system-node'
import { afterEach, expect, it, vi } from 'vitest'
import { createTestHost, type TestHostOptions } from '../testkit/index.js'
import { packageDirs, scratch, targetOf } from './assemble/plugin-extension-fixture.js'
import { fixtureTool } from './fixtures/tool.js'

const release = vi.hoisted(() => ({
  packageId: '@fixture/session-model',
  rowId: 'ext:fixture/session-model/main',
  ref: 'file:./bundled-plugins/session-model-fixture',
  root: '',
}))
// Inject only the synthetic release table. Production origin, row, digest and liveness checks still run.
vi.mock('@agnes/host-extensions/assemble/host-grants', async (load) => {
  const actual = await load<typeof import('@agnes/host-extensions/assemble/host-grants')>()
  return {
    ...actual,
    pinOptionalBundledRowGrants: (
      packages: Parameters<typeof actual.pinOptionalBundledRowGrants>[0],
      source: Parameters<typeof actual.pinOptionalBundledRowGrants>[1],
    ) =>
      actual.pinOptionalBundledRowGrants(
        packages,
        source,
        [
          {
            packageId: release.packageId,
            extensions: { [release.rowId]: { sessionModelControl: true } },
            package: {},
            seams: {},
          },
        ],
        (ref) => (ref === release.ref ? { root: release.root, path: 'shipped' } : undefined),
        [{ id: release.packageId, ref: release.ref }],
      ),
  }
})

afterEach(() => vi.unstubAllEnvs())

const deniedRow = 'ext:fixture/session-model/other'
const entryFile = 'model-control-fixture.mjs'
const inject = ['hooks', 'tools', 'services', 'childAgents']
const EMPTY = { type: 'object', properties: {}, additionalProperties: false } as const
const report = {
  name: 'models.inspect',
  scope: 'profile',
  kind: 'query',
  inputSchema: EMPTY,
  outputSchema: { type: 'object' },
  timeoutMs: 3000,
  maxResultBytes: 16384,
} satisfies ServiceCapability
const stage = {
  ...report,
  name: 'models.stage',
  kind: 'effect',
  effectPolicy: {
    isDestructive: false,
    isOpenWorld: false,
    replay: 'idempotent',
    requiresApproval: 'never',
    approvalScopes: [],
  },
} satisfies ServiceCapability

function releaseFixture() {
  release.root = scratch()
  const directory = join(release.root, 'shipped')
  mkdirSync(directory, { mode: 0o700 })
  const plugins = [
    { id: release.rowId, export: 'granted', capabilities: { services: [report, stage], store: true } },
    { id: deniedRow, export: 'ordinary', capabilities: { services: [report], store: true } },
  ].map((row) => ({ ...row, apiRange: '^5.0.0', runtime: 'in-process', inject }))
  writeFileSync(
    join(directory, 'package.json'),
    JSON.stringify({
      name: release.packageId,
      version: '1.0.0',
      type: 'module',
      exports: `./${entryFile}`,
      agnes: { plugins },
    }),
  )
  writeFileSync(join(directory, entryFile), 'export const version = "fixture"\n')
  const digest = hashDirectory(directory)
  const source: RuntimePluginSnapshot = {
    snapshot: {
      packageId: release.packageId,
      version: '1.0.0',
      profile: 'local-dev',
      source: parseSource(release.ref),
      snapshotId: digest,
      integrity: digest,
      treeIntegrity: digest,
      capabilityHash: 'session-model-fixture',
      directory,
      contributions: [],
    },
    generation: 1,
    trusted: true,
  }
  const target = targetOf(
    plugins.map((row) =>
      createPluginRow({
        id: row.id,
        plugin: `${source.snapshot.packageId}@${digest}/${row.export}`,
        snapshotDigest: digest,
        exportName: row.export,
        entryRevision: digest,
        extrasRevision: 'none',
        mountRevision: 'host-ordinary-row:v1',
        inject,
      }),
    ),
  )
  return { source, target }
}

const origin = 'http://127.0.0.1:1/v1'
const api = 'openai-completions'
const model = (id: string, overrides: Partial<ModelRecord> = {}): ModelRecord => ({
  id,
  name: id,
  api,
  route: 'gw',
  baseUrl: origin,
  reasoning: false,
  input: ['text'],
  cost: { input: 1, output: 2, cacheRead: 0.25, cacheWrite: 0.5 },
  contextWindow: 32000,
  maxTokens: 4096,
  toolCallFormats: ['native'],
  thinkingReplay: 'native',
  contract_id: null,
  ...overrides,
})
const first = model('initial')
const reasoner = model('reasoner', {
  reasoning: true,
  input: ['text', 'image'],
  thinkingLevelMap: { low: 'low', high: 'high' },
  defaultSettings: { thinking: 'low' },
})
const gw: RouteDecl = { route: 'gw', api, baseUrl: origin, keyless: true, models: [first, reasoner] }
const select = { route: gw.route, model: reasoner.id }

function profile(
  routes: RouteDecl[] = [gw],
  include: string[] = [],
  secretDir?: string,
): NonNullable<TestHostOptions['profileInputs']> {
  return {
    user: {
      name: 'local-dev',
      ...(secretDir ? { adapters: { secrets: { kind: 'file', path: secretDir } } } : {}),
      provider: { package: '@agnes/ai', routes, catalog: { include } },
    },
  }
}

type Install = (plugin: PluginContextFacets & ChildAgentPluginContext) => void
async function hostWithRows(options: TestHostOptions, granted: Install, ordinary?: Install) {
  const { source, target } = releaseFixture()
  const owner = pluginRowSource(release.rowId)
  const other = pluginRowSource(deniedRow)
  const { host } = await createTestHost({
    ...options,
    packageDirs,
    disableSessionTitle: true,
    runtimePluginCatalogue: [source],
    extensionLoader: {
      import: async (path) =>
        basename(path) === entryFile
          ? {
              granted: { inject, apply: granted },
              ordinary: { inject, apply: ordinary ?? (() => {}) },
            }
          : ((await import(pathToFileURL(path).href)) as Record<string, unknown>),
    },
    serviceAuthority: {
      async resolve() {
        return {
          source: 'fixture-client',
          subjectCredential: { kind: 'local' },
          grants: [
            { extension: owner, name: report.name, range: '*' },
            { extension: owner, name: stage.name, range: '*' },
            { extension: other, name: report.name, range: '*' },
          ],
        }
      },
    },
  })
  try {
    expect(await host.applyRuntimeTarget(target)).toMatchObject({ ok: true })
    const services = required(host.profileServices)
    return {
      host,
      inspect: (extension = owner) =>
        services.call({ extension, service: report.name, input: {} }, { kind: 'local' }),
      stage: () =>
        services.call(
          {
            extension: owner,
            service: stage.name,
            input: {},
            operationId: 'model-stage',
          },
          { kind: 'local' },
        ),
      other,
    }
  } catch (error) {
    await host.close()
    throw error
  }
}

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('Expected a fixture capability or record')
  return value
}

async function refusal(run: () => unknown) {
  try {
    await run()
    return 'allowed'
  } catch (error) {
    return (error as { code?: string }).code ?? String(error)
  }
}

it('changes the live primary only at the four admitted boundaries, rejects child and stale calls, and replays a cleared setting', async () => {
  const dataDir = scratch()
  const tool = fixtureTool('control_primary_fixture')
  const provider = new ScriptedProvider({
    models: [first, reasoner, model('undeclared', { route: 'not-in-profile' })],
    scripts: [
      [
        {
          type: 'toolcall_end',
          call: { toolUseId: 'change-model', name: tool.name, args: {}, ordinal: 0 },
          via: 'native',
        },
        { type: 'done', reason: 'toolUse' },
      ],
      [
        { type: 'text_delta', delta: 'done' },
        { type: 'done', reason: 'stop' },
      ],
    ],
  })
  const observed = new Map<string, unknown>()
  const snapshots: PrimaryModelSnapshot[] = []
  let startup: SessionModelControlPort | undefined
  let store: OwnedStore | undefined
  let beforeStepStore: OwnedStore | undefined
  let profilePort: SessionModelControlPort | undefined
  const f = await hostWithRows(
    { dataDir, provider, profileInputs: profile() },
    (plugin) => {
      const hooks = required(plugin.hooks)
      const services = required(plugin.services)
      const readOnly = async (event: string, context: { sessionModel?: SessionModelControlPort }) => {
        observed.set(event, await refusal(() => required(context.sessionModel).setPrimary(select)))
      }
      hooks.register('session_start', async ({ reason }, context) => {
        if (context.session.key === 'child') {
          await readOnly('child', context)
          return
        }
        if (context.session.key === 'human-fork') {
          observed.set(
            'human-fork',
            await required(context.sessionModel).setPrimary({ ...select, thinking: 'low' }),
          )
          return
        }
        if (reason !== 'new' || context.session.key !== 'root') return
        const models = required(context.sessionModel)
        const owned = required(context.store)
        startup = models
        store = owned
        observed.set('previous', models.current())
        observed.set(
          'staged',
          owned.transaction(() => {
            const value = owned.get('stage/root')
            owned.delete('stage/root')
            return value
          }),
        )
        snapshots.push(await models.setPrimary({ ...select, thinking: 'low' }))
      })
      hooks.register('before_step', async (_payload, context) => {
        if (observed.has('escaped')) return {}
        beforeStepStore = required(context.store)
        observed.set('beforeStepStore', beforeStepStore.get('stage/root') ?? null)
        const models = required(context.sessionModel)
        observed.set('escaped', await refusal(() => required(startup).setPrimary(select)))
        observed.set(
          'foreign route',
          await refusal(() => models.setPrimary({ route: 'not-in-profile', model: 'undeclared' })),
        )
        observed.set(
          'unsupported thinking',
          await refusal(() => models.setPrimary({ ...select, thinking: 'max' })),
        )
        snapshots.push(await models.setPrimary({ ...select, thinking: 'high' }))
        return {}
      })
      hooks.register('context', async (_payload, context) => {
        observed.set('hookStore', context.store)
        await readOnly('context', context)
        return {}
      })
      hooks.register('tool_result', async (_payload, context) => {
        await readOnly('tool_result', context)
        return {}
      })
      hooks.register('turn_stopping', async (_payload, context) => {
        snapshots.push(
          await required(context.sessionModel).setPrimary({
            route: gw.route,
            model: first.id,
            thinking: null,
          }),
        )
        return { action: 'stop' }
      })
      required(plugin.tools).register({
        ...tool,
        meta: { ...tool.meta, isReadOnly: false, isConcurrencySafe: false, replay: 'never' },
        async execute(_args, context) {
          snapshots.push(await required(context.sessionModel).setPrimary({ ...select, thinking: null }))
          return { content: [{ type: 'text', text: 'model adjusted' }] }
        },
      })
      services.register({
        ...stage,
        async handler(_input, context) {
          required(context.store).set('stage/root', 'staged-value')
          return { staged: true }
        },
      })
      services.register({
        ...report,
        async handler(_input, context) {
          const models = required(context.sessionModel)
          profilePort = models
          return {
            pending: required(context.store).get('stage/root') ?? null,
            current: await refusal(() => models.current()),
            write: await refusal(() => models.setPrimary(select)),
          }
        },
      })
    },
    (plugin) => {
      required(plugin.hooks).register('session_start', (_payload, context) => {
        observed.set('ungranted', { model: context.sessionModel, store: context.store })
      })
      required(plugin.services).register({
        ...report,
        async handler(_input, context) {
          return { granted: context.sessionModel !== undefined }
        },
      })
    },
  )
  try {
    await expect(f.stage()).resolves.toMatchObject({ state: 'completed', output: { staged: true } })
    const root = await f.host.createSession({ cwd: dataDir, key: 'root' })
    expect(observed.get('previous')).toEqual({ route: 'gw', model: first.id })
    expect(observed.get('ungranted')).toEqual({ model: undefined, store: undefined })
    expect(observed.get('staged')).toBe('staged-value')
    await expect(f.inspect()).resolves.toEqual({
      output: { pending: null, current: 'E_UNSUPPORTED', write: 'E_UNSUPPORTED' },
    })
    await expect(f.inspect(f.other)).resolves.toEqual({ output: { granted: false } })
    expect(() => required(store).get('stage/root')).toThrow('session model invocation expired')
    const expired = required(profilePort)
    expect(() => expired.catalog()).toThrow()
    await root.enqueue('next-turn', {
      content: [{ type: 'text', text: 'change model' }],
      actor: root.d.actor,
    })
    expect((await root.run({ until: 'turn-end', signal: root.ac.signal })).reason).toBe('completed')
    expect(snapshots).toEqual([
      { ...select, thinking: 'low' },
      { ...select, thinking: 'high' },
      select,
      { route: gw.route, model: first.id },
    ])
    expect(provider.calls.map(({ model, sampling }) => [model, sampling?.thinking])).toEqual([
      [reasoner.id, 'high'],
      [reasoner.id, undefined],
    ])
    for (const event of ['context', 'tool_result']) expect(observed.get(event)).toBe('E_UNSUPPORTED')
    expect(observed.get('escaped')).toBe('E_LEASE_EXPIRED')
    expect(observed.get('foreign route')).toBe('E_MODEL_UNSUPPORTED')
    expect(observed.get('unsupported thinking')).toBe('E_MODEL_UNSUPPORTED')
    expect(observed.get('beforeStepStore')).toBeNull()
    expect(() => required(beforeStepStore).get('stage/root')).toThrow('session model invocation expired')
    expect(observed.get('hookStore')).toBeUndefined()
    const switches = await root.scan({ type: 'x/core/model-switch', toSeq: root.lastSeq })
    expect(switches.map(({ data }) => data)).toEqual(
      snapshots.map((to) => expect.objectContaining({ slot: 'primary', to })),
    )
    const boundarySeq = root.lastSeq
    const child = await f.host.createSession({
      cwd: dataDir,
      key: 'child',
      parent: { key: root.key, boundarySeq },
      delegation: { kind: 'fork', creationId: 'c1', rootTaskId: 't1', generationDepth: 1 },
    })
    expect(observed.get('child')).toBe('E_UNSUPPORTED')
    expect(child.preset.model.id.primary).toBe(first.id)
    await child.close()
    const humanFork = await f.host.createSession({
      cwd: dataDir,
      key: 'human-fork',
      parent: { key: root.key, boundarySeq },
    })
    expect(observed.get('human-fork')).toEqual({ ...select, thinking: 'low' })
    expect(humanFork.preset.model.id.primary).toBe(reasoner.id)
    await humanFork.close()
    await root.close()
    const resumed = await f.host.createSession({ cwd: dataDir, key: 'root' })
    expect(resumed.preset.model.id.primary).toBe(first.id)
    expect(resumed.preset.model.thinking.primary).toBeUndefined()
    expect(await resumed.scan({ type: 'x/core/model-switch', toSeq: resumed.lastSeq })).toEqual(switches)

    const ordinary = await f.host.createSession({ cwd: dataDir, key: 'unselected' })
    expect(await ordinary.scan({ type: 'x/core/model-switch', toSeq: ordinary.lastSeq })).toEqual([])
    await ordinary.setModel({ slot: 'primary', ...select, thinking: 'low' })
    expect(ordinary.preset.model.thinking.primary).toBe('low')
  } finally {
    await f.host.close()
  }
})

it('projects only usable conversation models from the actual provider into scoped profile services', async () => {
  vi.stubEnv('AGNES_SECRET_ANTHROPIC_DEFAULT', undefined)
  const dataDir = scratch()
  const secrets = join(dataDir, 'keys')
  createPrivateDirectorySync(secrets)
  createPrivateDirectorySync(join(secrets, 'openrouter'))
  const secretFd = createPrivateFileSync(join(secrets, 'openrouter', 'account-fixture-r1'))
  try {
    writeFileSync(secretFd, 'fixture-key')
  } finally {
    closeSync(secretFd)
  }
  const credentialRef = 'secret://openrouter/account-fixture-r1'
  const protectedHeader = 'fixture-private-header'
  const routes: RouteDecl[] = [
    {
      ...gw,
      keyless: false,
      credentialRef,
      models: [
        { ...reasoner, headers: { authorization: protectedHeader }, pricingUnknown: true },
        first,
        model('no-tools', { toolCallFormats: [] }),
        model('text-embedding-3-small'),
      ],
    },
    {
      route: 'payload',
      api: 'typesafe-systemone',
      baseUrl: origin,
      keyless: true,
      models: [model('side-answerer', { route: 'payload', api: 'typesafe-systemone' })],
    },
    { route: 'local', api, baseUrl: origin, keyless: true, models: [model('device', { route: 'local' })] },
  ]
  const f = await hostWithRows(
    { dataDir, profileInputs: profile(routes, ['anthropic'], secrets) },
    (plugin) => {
      required(plugin.services).register({
        ...report,
        async handler(_input, context: ServiceContext) {
          return {
            models: required(context.sessionModel)
              .catalog()
              .map((entry) => ({
                ...entry,
                input: [...entry.input],
                thinkingLevels: [...entry.thinkingLevels],
              })),
          }
        },
      })
    },
  )
  try {
    expect(f.host.provider.models()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ route: 'anthropic' }),
        expect.objectContaining({ route: 'payload' }),
        expect.objectContaining({ id: 'no-tools' }),
      ]),
    )
    const result = await f.inspect()
    expect(result).toEqual({
      output: {
        models: [
          {
            route: gw.route,
            id: reasoner.id,
            name: reasoner.name,
            provider: 'openrouter',
            authType: 'api-key',
            isAccountPrimary: true,
            reasoning: true,
            input: ['text', 'image'],
            thinkingLevels: ['low', 'high'],
            defaultThinking: 'low',
            contextWindow: reasoner.contextWindow,
            cost: reasoner.cost,
            pricingUnknown: true,
          },
          expect.objectContaining({ id: first.id, isAccountPrimary: false, provider: 'openrouter' }),
          expect.objectContaining({ route: 'local', id: 'device', authType: 'keyless' }),
        ],
      },
    })
    const json = JSON.stringify(result)
    for (const excluded of [origin, credentialRef, 'fixture-key', protectedHeader])
      expect(json).not.toContain(excluded)
    const next = structuredClone(f.host.profile)
    next.provider.routes = required(next.provider.routes).filter((route) => route.route !== 'local')
    await f.host.applyModelProfile(next)
    const updated = await f.inspect()
    expect(JSON.stringify(updated)).not.toContain('"device"')
  } finally {
    await f.host.close()
  }
})

it('isolates same-key sessions, retains deployment limits, and refuses a delayed setter after reopen', async () => {
  const key = 'shared-allowlist-fixture'
  const primary = `${gw.route}/${first.id}`
  const secondary = `${gw.route}/${reasoner.id}`
  const deployment = { models: [primary, secondary], providers: ['in-process'] }
  let releaseStale = () => {}
  const delayed = new Promise<void>((resolve) => {
    releaseStale = resolve
  })
  let stale: Promise<string> | undefined
  let selectReplacement = false
  const firstDir = scratch()
  const secondDir = scratch()
  setChildAgentAllowlist(key, deployment)
  const options = (dataDir: string) => ({
    dataDir,
    provider: new ScriptedProvider({ models: [first, reasoner], scripts: [] }),
    profileInputs: profile(),
  })
  let firstHost: Awaited<ReturnType<typeof hostWithRows>> | undefined
  let nextHost: Awaited<ReturnType<typeof hostWithRows>> | undefined
  try {
    firstHost = await hostWithRows(options(firstDir), (plugin) => {
      required(plugin.hooks).register('session_start', (_payload, { session }) => {
        plugin.childAgents.setSessionAllowlist(session.key, { models: [primary, 'denied/outside'] })
        stale = delayed.then(() =>
          refusal(() => plugin.childAgents.setSessionAllowlist(session.key, undefined)),
        )
      })
    })
    const original = await firstHost.host.createSession({ cwd: firstDir, key })
    expect(childAgentAllowlist(key)).toEqual({ ...deployment, models: [primary] })
    nextHost = await hostWithRows(options(secondDir), (plugin) => {
      required(plugin.hooks).register('session_start', (_payload, { session }) => {
        if (selectReplacement) plugin.childAgents.setSessionAllowlist(session.key, { models: [secondary] })
      })
    })
    const ordinary = await nextHost.host.createSession({ cwd: secondDir, key })
    expect(original.d.children.models?.().map((m) => m.selector)).toEqual([primary])
    expect(ordinary.d.children.models?.().map((m) => m.selector)).toEqual([primary, secondary])
    await original.close()
    expect(childAgentAllowlist(key)).toEqual(deployment)
    await ordinary.close()
    selectReplacement = true
    await nextHost.host.createSession({ cwd: secondDir, key })
    expect(childAgentAllowlist(key)).toEqual({ ...deployment, models: [secondary] })
    releaseStale()
    await expect(required(stale)).resolves.toBe('E_CLOSED')
    expect(childAgentAllowlist(key)).toEqual({ ...deployment, models: [secondary] })
  } finally {
    releaseStale()
    try {
      await Promise.all([firstHost?.host.close(), nextHost?.host.close()])
    } finally {
      setChildAgentAllowlist(key, undefined)
    }
  }
})

it('revokes a manifest-backed port during an otherwise admitted model hook', async () => {
  const dataDir = scratch()
  const provider = new ScriptedProvider({
    models: [first, reasoner],
    scripts: [
      [
        { type: 'text_delta', delta: 'done' },
        { type: 'done', reason: 'stop' },
      ],
    ],
  })
  const { host } = await createTestHost({
    dataDir,
    provider,
    profileInputs: profile(),
    disableSessionTitle: true,
  })
  const bag = new DisposerBag()
  try {
    const manifest: ExtensionManifest = {
      id: 'fixture/control',
      version: '1.0.0',
      apiRange: '^5.0.0',
      entry: './index.js',
      capabilities: { hooks: ['before_step'] },
    }
    const lease = leaseFor(manifest, { ttlMs: 60000, now: Date.now() })
    const hooks = new HookRegistry()
    const ports = bindExtensionInvocations(
      {
        tools: host.kernel.tools,
        slots: host.kernel.slots,
        hooks,
        resources: host.kernel.resources,
        projections: host.kernel.projections,
        registrations: (source) => host.kernel.registrations(source),
        sessionModel: {
          catalog: () => [],
          validatePrimary: (selection) => host.validateModelSwitch({ slot: 'primary', ...selection }),
        },
      },
      (ref) => host.kernel.get(ref.key),
    )
    const platform = {
      shell: 'posix',
      fs: { caseSensitive: true, pathSep: '/' },
      terminal: { color: false },
    } as const
    const log = { debug() {}, info() {}, warn() {}, error() {} }
    const ext = buildExtensionAPI({
      manifest,
      packageIdentity: '@fixture/manifest-model',
      packageVersion: '1.0.0',
      hostGrants: { sessionModelControl: true },
      trust: 'trusted',
      lease,
      ports,
      bag,
      log,
      info: { agnesVersion: '0.0.0', apiVersion: '5.0.0', profileName: 'local-dev' },
      platform,
      signal: new AbortController().signal,
      isRegistering: () => true,
    })
    let rejected: string | undefined
    ext.registerHook('before_step', async (_payload, context) => {
      const models = required(context.sessionModel)
      await models.setPrimary({ ...select, thinking: 'high' })
      lease.revoke('test revocation')
      rejected = await refusal(() => models.setPrimary({ ...select, thinking: null }))
      return {}
    })
    const session = await host.createSession({ cwd: dataDir, key: 'manifest-control' })
    const engine = new HookEngine(
      { diag() {}, onFailure() {}, platform, leaseFor: () => lease.view() },
      hooks,
    )
    await engine.dispatch(
      'before_step',
      () => ({ turn: 1, step: 1, depth: 0, budget: { remaining: 10, cap: null } }),
      {
        session: { key: session.key, lane: session.lane, workspaceRoot: session.workspaceRoot },
        signal: session.ac.signal,
        log,
        replayed: false,
      },
    )
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'go' }], actor: session.d.actor })
    expect((await session.run({ until: 'turn-end', signal: session.ac.signal })).reason).toBe('completed')
    expect(rejected).toBe('E_LEASE_EXPIRED')
    expect(provider.calls[0]).toMatchObject({ model: reasoner.id, sampling: { thinking: 'high' } })
  } finally {
    await bag.disposeAllAsync()
    await host.close()
  }
})
