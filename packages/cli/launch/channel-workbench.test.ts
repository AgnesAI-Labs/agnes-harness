import { jcs, sha256Hex } from '@agnes/protocol'
import type { Client } from '@agnes/sdk'
import { expect, it, vi } from 'vitest'
import { ChannelRefusal } from './channel-dedicated.js'
import { channelWorkbench } from './channel-workbench.js'

function fixture(
  installedChannels?: Array<{
    packageId: string
    state: 'active' | 'disabled' | 'failed' | 'untrusted'
    displayName?: string
  }>,
) {
  let approved = true
  let recovery = false
  let configuration = { instances: [] as Record<string, unknown>[] }
  let bindings: Record<string, unknown>[] = []
  const receipts = new Map<string, Record<string, unknown>>()
  const expectations = new Map<string, string>()
  const hooks: { workspaces?: () => void } = {}
  const call = vi.fn(async (method: string, params: any) => {
    if (method === '_agnes/v1/channels.catalog')
      return {
        providers: [
          {
            extension: 'plugin/chat',
            bindingAvailable: true,
            manifest: { id: 'chat', credentials: { required: ['appId', 'appSecret'], optional: ['token'] } },
          },
        ],
        ...(installedChannels !== undefined ? { installedChannels } : {}),
      }
    if (params.service === 'channel.configuration') return { output: structuredClone(configuration) }
    if (params.service === 'channel.check')
      return {
        output: {
          instances: configuration.instances.map((instance) => ({
            id: instance.id,
            version: 7,
            connection: recovery ? null : { channel: 'connected', daemon: 'connected' },
            recovery,
            bindings,
          })),
        },
      }
    if (params.service === 'channel.configure') {
      // The Host compares a stated revision before review and again in the write transaction.
      const stale =
        params.expectedConfigurationRevision !== undefined &&
        sha256Hex(jcs(configuration)) !== params.expectedConfigurationRevision
      if (approved && !stale) configuration = structuredClone(params.input)
      const receipt = stale
        ? { state: 'refused', operationId: params.operationId, code: 'REVISION_CONFLICT' }
        : { state: approved ? 'completed' : 'approval-required', operationId: params.operationId }
      receipts.set(params.operationId, receipt)
      if (params.expectedConfigurationRevision)
        expectations.set(params.operationId, params.expectedConfigurationRevision)
      return receipt
    }
    throw new Error('unexpected call')
  })
  const client = {
    call,
    session: {
      list: vi.fn(async () => ({
        items: [
          { sessionId: 'owned', title: 'Owned session', cwd: 'D:/owned' },
          { sessionId: 'other', title: 'Other session', cwd: 'D:/other' },
        ],
      })),
      runtime: vi.fn(async () => ({ loop: { id: 'agnes.default' } })),
    },
    packages: { list: vi.fn(async () => ({ packages: [] })) },
    workspace: {
      list: vi.fn(async () => {
        hooks.workspaces?.()
        return {
          items: [
            { workspaceId: 'w-team', name: 'Team', path: '/work/team', available: true },
            { workspaceId: 'w-gone', name: 'Gone', path: '/work/gone', available: false },
            { name: 'Unregistered', path: '/work/legacy', available: true },
          ],
        }
      }),
    },
    extensions: {
      readOperation: vi.fn(async ({ operationId }: { operationId: string }) => {
        const expected = expectations.get(operationId)
        // The Host settles a pending configuration whose stored revision moved since review.
        if (
          receipts.get(operationId)?.state === 'approval-required' &&
          expected &&
          sha256Hex(jcs(configuration)) !== expected
        )
          receipts.set(operationId, { state: 'refused', operationId, code: 'REVISION_CONFLICT' })
        const receipt = receipts.get(operationId)
        if (receipt) return receipt
        throw Object.assign(new Error('unknown operation'), { data: { code: 'CAPABILITY_DENIED' } })
      }),
    },
  } as unknown as Client
  return {
    setRecovery: (value: boolean) => {
      recovery = value
    },
    setApproved: (value: boolean) => {
      approved = value
    },
    api: channelWorkbench(client, 'local-dev'),
    client,
    call,
    setConfiguration: (value: typeof configuration) => {
      configuration = value
    },
    setBindings: (value: typeof bindings) => {
      bindings = value
    },
    hooks,
    configuration: () => configuration,
  }
}

it('derives connection identity from the owned session, merges connections and replays a completed receipt', async () => {
  const f = fixture()
  const context = await f.api.context('plugin/chat', 'owned')
  const overview = await f.api.overview()
  const params = {
    extension: 'plugin/chat',
    sessionId: 'owned',
    instanceId: context.instanceId,
    configurationRevision: overview.channels[0]!.configurationRevision,
    operationId: 'configure-1',
    credentialRefs: refs,
  }
  expect(context).toMatchObject({ workspace: 'D:/owned', agent: 'default', title: 'Owned session' })
  expect(await f.api.configure(params)).toMatchObject({ receipt: { state: 'completed' } })
  const current = await f.api.overview()
  expect(current.channels[0]!.instances[0]).toMatchObject({
    id: context.instanceId,
    workspace: 'D:/owned',
    intendedSession: { sessionId: 'owned' },
  })
  expect(await f.api.configure(params)).toMatchObject({ receipt: { state: 'completed' } })
  expect(f.call.mock.calls.filter(([, p]) => p.service === 'channel.configure')).toHaveLength(1)
  const next = await f.api.context('plugin/chat', 'other')
  await f.api.configure({
    ...params,
    sessionId: 'other',
    instanceId: next.instanceId,
    replaceId: context.instanceId,
    operationId: 'configure-2',
    configurationRevision: current.channels[0]!.configurationRevision,
  })
  expect((await f.api.overview()).channels[0]!.instances).toMatchObject([
    { id: next.instanceId, workspace: 'D:/other', intendedSession: { sessionId: 'other' } },
  ])
  expect((await f.api.overview()).channels[0]!.instances).toHaveLength(1)
})

it('removes only the reviewed instance through native approval and reconciles its completed operation', async () => {
  const f = fixture()
  const keep = {
    id: 'keep',
    workspace: 'D:/other',
    agent: 'default',
    credentialRefs: { account: 'secret://generic/keep' },
    config: { enabled: true },
  }
  f.setConfiguration({ instances: [{ id: 'remove', workspace: 'D:/owned' }, keep] })
  f.setBindings([{ sessionId: 'owned', targetId: 'peer', label: 'Team', state: 'active' }])
  f.setRecovery(true)
  expect((await f.api.overview()).channels[0]!.instances[0]).toMatchObject({
    connection: null,
    recovery: true,
    unavailable: false,
    statusUnavailable: false,
  })
  const params = {
    extension: 'plugin/chat',
    instanceId: 'remove',
    operationId: 'remove-1',
    expectedVersion: 7,
    configurationRevision: (await f.api.overview()).channels[0]!.configurationRevision,
  }
  f.setApproved(false)
  expect(await f.api.remove(params)).toMatchObject({ receipt: { state: 'approval-required' } })
  expect((await f.api.overview()).channels[0]!.instances).toHaveLength(2)
  f.setApproved(true)
  expect(await f.api.remove(params)).toMatchObject({ receipt: { state: 'completed' } })
  expect(await f.api.remove(params)).toMatchObject({ receipt: { state: 'completed' } })
  expect((await f.api.overview()).channels[0]!.instances).toMatchObject([keep])
  expect(
    f.call.mock.calls
      .filter(([, p]) => p.service === 'channel.configure')
      .every(([, p]) => JSON.stringify(p.input) === JSON.stringify({ instances: [keep] })),
  ).toBe(true)
})

it.each(['configuration', 'binding', 'foreign-binding', 'missing', 'provider', 'health'])(
  'refuses deletion on a changed or inaccessible %s before configuring',
  async (failure) => {
    const f = fixture()
    f.setConfiguration({ instances: [{ id: 'remove', workspace: 'D:/owned' }] })
    const configurationRevision = (await f.api.overview()).channels[0]!.configurationRevision
    if (failure === 'foreign-binding') f.setBindings([{ sessionId: 'private' }])
    if (failure === 'health') {
      const original = f.call.getMockImplementation()!
      f.call.mockImplementation(async (method, params) =>
        params.service === 'channel.check' ? { output: { instances: [] } } : original(method, params),
      )
    }
    await expect(
      f.api.remove({
        extension: failure === 'provider' ? 'foreign' : 'plugin/chat',
        instanceId: failure === 'missing' ? 'missing' : 'remove',
        operationId: 'remove-failure',
        expectedVersion: failure === 'binding' ? 8 : 7,
        configurationRevision: failure === 'configuration' ? 'stale' : configurationRevision,
      }),
    ).rejects.toThrow()
    expect(f.call.mock.calls.some(([, p]) => p.service === 'channel.configure')).toBe(false)
  },
)

it('refuses foreign sessions, stale configuration and forged instance identities before mutation', async () => {
  const f = fixture()
  await expect(f.api.context('plugin/chat', 'foreign')).rejects.toThrow()
  const context = await f.api.context('plugin/chat', 'owned')
  const params = {
    extension: 'plugin/chat',
    sessionId: 'owned',
    instanceId: context.instanceId,
    operationId: 'operation',
    credentialRefs: {},
    configurationRevision: 'stale',
  }
  await expect(f.api.configure(params)).rejects.toThrow('changed')
  await expect(f.api.configure({ ...params, instanceId: 'channel-1' })).rejects.toThrow()
  expect(f.call.mock.calls.some(([, p]) => p.service === 'channel.configure')).toBe(false)
})

it('shows authorized session names and hides inaccessible binding identities while blocking replacement', async () => {
  const f = fixture()
  f.setConfiguration({
    instances: [{ id: 'old', workspace: 'D:/owned', agent: 'default', credentialRefs: {} }],
  })
  f.setBindings([
    { sessionId: 'owned', targetId: 'peer', label: 'Team', state: 'active' },
    { sessionId: 'private', targetId: 'secret-peer', label: 'Private team', state: 'active' },
  ])
  const overview = await f.api.overview()
  expect(overview.channels[0]!.instances[0]).toMatchObject({
    unavailable: true,
    bindings: [{ sessionId: 'owned', sessionTitle: 'Owned session', label: 'Team' }],
  })
  expect(JSON.stringify(overview)).not.toContain('Private team')
  const context = await f.api.context('plugin/chat', 'owned')
  await expect(
    f.api.configure({
      extension: 'plugin/chat',
      sessionId: 'owned',
      instanceId: context.instanceId,
      replaceId: 'old',
      operationId: 'operation',
      configurationRevision: overview.channels[0]!.configurationRevision,
      credentialRefs: refs,
    }),
  ).rejects.toThrow()
})

it('fails closed on missing health/bindings and enforces prototype-safe credentialRefs validation in legacy configure()', async () => {
  const f = fixture()
  f.setConfiguration({
    instances: [{ id: 'old', workspace: 'D:/owned', agent: 'default', credentialRefs: refs }],
  })
  const rev = (await f.api.overview()).channels[0]!.configurationRevision!
  const context = await f.api.context('plugin/chat', 'owned')

  // 1. replaceId with missing health entry or missing health.bindings must fail closed (never overwrite)
  const origCall = f.call.getMockImplementation()!
  for (const checkInstances of [[], [{ id: 'old', version: 7, connection: null }]]) {
    f.call.mockImplementation(async (method, params) =>
      params?.service === 'channel.check'
        ? { output: { instances: checkInstances } }
        : origCall(method, params),
    )
    await expect(
      f.api.configure({
        extension: 'plugin/chat',
        sessionId: 'owned',
        instanceId: context.instanceId,
        replaceId: 'old',
        operationId: `legacy-missing-health-${checkInstances.length}`,
        configurationRevision: rev,
        credentialRefs: refs,
      }),
    ).rejects.toThrow()
  }
  f.call.mockImplementation(origCall)

  // 2. Invalid credentialRefs (missing required, undeclared, non-secret://, prototype __proto__) are refused
  for (const badRefs of [
    {},
    { appId: refs.appId },
    { ...refs, extra: 'secret://generic/x' },
    { appId: 'not-a-secret-ref', appSecret: refs.appSecret },
    JSON.parse(
      '{"__proto__":"secret://generic/pwn","appId":"secret://generic/a","appSecret":"secret://generic/b"}',
    ),
  ]) {
    await expect(
      f.api.configure({
        extension: 'plugin/chat',
        sessionId: 'owned',
        instanceId: context.instanceId,
        operationId: `legacy-bad-refs-${JSON.stringify(badRefs)}`,
        configurationRevision: rev,
        credentialRefs: badRefs,
      }),
    ).rejects.toThrow()
  }

  // 3. Prototype-chain required key (`toString`) cannot be satisfied via Object.prototype.toString
  f.call.mockImplementation(async (method, params) => {
    if (method === '_agnes/v1/channels.catalog')
      return {
        providers: [
          {
            extension: 'plugin/chat',
            bindingAvailable: true,
            manifest: { id: 'chat', credentials: { required: ['toString'], optional: ['constructor'] } },
          },
        ],
      }
    return origCall(method, params)
  })
  await expect(
    f.api.configure({
      extension: 'plugin/chat',
      sessionId: 'owned',
      instanceId: context.instanceId,
      operationId: 'legacy-proto-required',
      configurationRevision: rev,
      credentialRefs: {},
    }),
  ).rejects.toThrow()
  expect(configures(f)).toHaveLength(0)
})

const refs = { appId: 'secret://generic/app-id', appSecret: 'secret://generic/app-secret' }
const bound = {
  id: 's-123456abcdef-123456',
  workspace: 'D:/owned',
  agent: 'default',
  credentialRefs: { appId: 'secret://generic/old' },
  allowFrom: ['owner'],
  requireMention: true,
  config: { mode: 'stream' },
}
async function dedicated(f: ReturnType<typeof fixture>) {
  f.setConfiguration({ instances: [structuredClone(bound)] })
  const context = await f.api.dedicatedContext('plugin/chat')
  const configurationRevision = (await f.api.overview()).channels[0]!.configurationRevision!
  return {
    context,
    params: {
      extension: 'plugin/chat',
      workspaceId: 'w-team',
      instanceId: context.instanceId,
      credentialRefs: refs,
      operationId: 'dedicated-1',
      configurationRevision,
    },
  }
}
const configures = (f: ReturnType<typeof fixture>) =>
  f.call.mock.calls.filter(([, p]) => p.service === 'channel.configure')

it('creates a dedicated connection without a session and appends it only to the reviewed revision', async () => {
  const f = fixture()
  const { context, params } = await dedicated(f)
  expect(context).toEqual({
    instanceId: expect.stringMatching(/^d-[a-f0-9]{12}$/),
    agent: 'default',
    agentTitle: { en: 'Default assistant', 'zh-CN': '默认助手' },
    workspaces: [{ workspaceId: 'w-team', name: 'Team', path: '/work/team' }],
  })
  f.setApproved(false)
  expect(await f.api.configureDedicated(params)).toEqual({
    receipt: { state: 'approval-required', operationId: 'dedicated-1' },
    instanceId: context.instanceId,
  })
  expect(configures(f)[0]![1]).toMatchObject({
    expectedConfigurationRevision: params.configurationRevision,
    operationId: 'dedicated-1',
  })
  expect(f.configuration().instances).toEqual([bound])
  f.setApproved(true)
  expect(await f.api.configureDedicated(params)).toMatchObject({ receipt: { state: 'completed' } })
  expect(await f.api.configureDedicated(params)).toMatchObject({ receipt: { state: 'completed' } })
  expect(configures(f)).toHaveLength(2)
  expect(f.configuration().instances).toEqual([
    bound,
    {
      id: context.instanceId,
      workspace: '/work/team',
      agent: 'default',
      credentialRefs: refs,
      config: {},
      allowFrom: [],
      requireMention: true,
    },
  ])
  const [kept, created] = (await f.api.overview()).channels[0]!.instances
  expect(kept).toMatchObject({ id: bound.id, workspace: bound.workspace })
  expect(created).toMatchObject({ id: context.instanceId, bindings: [], unavailable: false })
  expect(created?.intendedSession).toBeUndefined()
  // No session is read, bound or entered: the flow ends once the connection exists.
  expect(
    f.call.mock.calls.some(
      ([method]) => method !== '_agnes/v1/channels.catalog' && !method.includes('callScoped'),
    ),
  ).toBe(false)
  expect(f.call.mock.calls.some(([, p]) => ['channel.bind', 'channel.session'].includes(p?.service))).toBe(
    false,
  )
  expect(f.client.session.runtime).not.toHaveBeenCalled()
})

it.each(['before-read', 'between-read-and-prepare', 'during-approval'] as const)(
  'refuses a dedicated connection when the configuration changed %s and keeps the other change',
  async (moment) => {
    const f = fixture()
    const { params } = await dedicated(f)
    const other = { ...structuredClone(bound), id: 'd-0123456789ab', workspace: '/work/other' }
    const change = () => f.setConfiguration({ instances: [structuredClone(bound), other] })
    if (moment === 'before-read') change()
    if (moment === 'between-read-and-prepare') f.hooks.workspaces = change
    if (moment === 'during-approval') {
      f.setApproved(false)
      expect(await f.api.configureDedicated(params)).toMatchObject({
        receipt: { state: 'approval-required' },
      })
      change()
      f.setApproved(true)
    }
    const conflict = { state: 'refused', operationId: 'dedicated-1', code: 'REVISION_CONFLICT' }
    expect(await f.api.configureDedicated(params)).toEqual({
      receipt: conflict,
      instanceId: params.instanceId,
    })
    expect(f.configuration().instances).toEqual([bound, other])
    // Every refusal is the Host's journaled receipt: a stale form is still sent, a pending one settled.
    expect(configures(f)).toHaveLength(1)
    expect(await f.client.extensions.readOperation(params as never)).toEqual(conflict)
  },
)

it.each([
  ['an existing connection', { instanceId: 'd-0123456789ab' }],
  ['a session connection identity', { instanceId: 's-abcdefabcdef-abcdef' }],
  ['a forged identity', { instanceId: 'channel-1' }],
  ['an unregistered workspace', { workspaceId: 'w-missing' }],
  ['an unavailable workspace', { workspaceId: 'w-gone' }],
  ['another provider', { extension: 'plugin/other' }],
  ['an undeclared credential', { credentialRefs: { ...refs, unknown: 'secret://generic/x' } }],
  ['a missing required credential', { credentialRefs: { appId: refs.appId } }],
])('refuses a dedicated request that targets %s before configuring', async (_name, change) => {
  const f = fixture()
  const { params } = await dedicated(f)
  f.setConfiguration({
    instances: [structuredClone(bound), { ...structuredClone(bound), id: 'd-0123456789ab' }],
  })
  const configurationRevision = (await f.api.overview()).channels[0]!.configurationRevision!
  await expect(
    f.api.configureDedicated({ ...params, configurationRevision, ...change }),
  ).rejects.toBeInstanceOf(ChannelRefusal)
  expect(configures(f)).toHaveLength(0)
})

it('availability calls only channels.catalog without fanning out session.list or channel.check', async () => {
  const installed = [
    { packageId: '@sample/chat', state: 'active' as const, displayName: 'Chat' },
    { packageId: '@sample/slack', state: 'disabled' as const },
  ]
  const f = fixture(installed)
  const result = await f.api.availability()
  expect(result).toMatchObject({
    providers: [{ extension: 'plugin/chat', manifest: { id: 'chat' } }],
    installedChannels: installed,
  })
  expect(f.call).toHaveBeenCalledTimes(1)
  expect(f.call).toHaveBeenCalledWith('_agnes/v1/channels.catalog', {})
  expect(f.client.session.list).not.toHaveBeenCalled()

  // Backward compatibility when an older daemon omits installedChannels.
  const legacy = fixture()
  expect(await legacy.api.availability()).toMatchObject({
    providers: [{ extension: 'plugin/chat' }],
    installedChannels: [],
  })
})

it('configureConnection creates standalone bot-* connections, edits bot/s/d connections, and enforces validation', async () => {
  const f = fixture()
  f.setConfiguration({
    instances: [
      structuredClone(bound),
      {
        id: 'd-0123456789ab',
        workspace: '/work/team',
        agent: 'default',
        credentialRefs: refs,
        allowFrom: [],
        requireMention: true,
        config: {},
      },
    ],
  })
  const initialRev = (await f.api.overview()).channels[0]!.configurationRevision!

  // Create standalone v2 bot connection without sessionId
  f.setApproved(false)
  const createParams = {
    extension: 'plugin/chat',
    label: 'Ops Bot',
    mode: 'shared',
    allowedWorkspaces: ['/work/team'],
    unboundPolicy: 'guide',
    credentialRefs: refs,
    allowFrom: ['alice'],
    requireMention: true,
    config: { mode: 'stream' },
    operationId: 'conn-create-1',
    configurationRevision: initialRev,
  }
  const pending = await f.api.configureConnection(createParams)
  expect(pending.instanceId).toMatch(/^bot-chat-[a-f0-9]{6}$/)
  expect(pending.receipt).toEqual({ state: 'approval-required', operationId: 'conn-create-1' })

  // Retry after approval reuses the same generated instanceId and replays cleanly
  f.setApproved(true)
  const completed = await f.api.configureConnection(createParams)
  expect(completed.instanceId).toBe(pending.instanceId)
  expect(completed.receipt).toEqual({ state: 'completed', operationId: 'conn-create-1' })
  const replayed = await f.api.configureConnection(createParams)
  expect(replayed.instanceId).toBe(pending.instanceId)
  expect(replayed.receipt).toEqual({ state: 'completed', operationId: 'conn-create-1' })
  expect(configures(f)).toHaveLength(2)

  // Overview surfaces v2 fields and per-binding mode/verbosity
  f.setBindings([
    {
      sessionId: 'owned',
      targetId: 'a'.repeat(32),
      label: 'Team chat',
      mode: 'notify-approve',
      verbosity: 'concise',
      state: 'active',
    },
  ])
  const afterCreate = await f.api.overview()
  const createdInstance = afterCreate.channels[0]!.instances.find((i) => i.id === completed.instanceId)
  expect(createdInstance).toMatchObject({
    id: completed.instanceId,
    label: 'Ops Bot',
    mode: 'shared',
    allowedWorkspaces: ['/work/team'],
    unboundPolicy: 'guide',
    bindings: [
      {
        sessionId: 'owned',
        mode: 'notify-approve',
        verbosity: 'concise',
      },
    ],
  })

  // Edit existing bot-*, legacy s-*, and legacy d-* connections
  for (const [index, id] of [completed.instanceId, bound.id, 'd-0123456789ab'].entries()) {
    const rev = (await f.api.overview()).channels[0]!.configurationRevision!
    const edited = await f.api.configureConnection({
      extension: 'plugin/chat',
      instanceId: id,
      label: `Updated ${index}`,
      mode: id.startsWith('d-') ? 'dedicated' : 'shared',
      unboundPolicy: 'auto-create',
      workspace: '/work/team',
      agent: 'default',
      credentialRefs: refs,
      allowFrom: ['alice'],
      requireMention: false,
      operationId: `conn-edit-${index}`,
      configurationRevision: rev,
    })
    expect(edited).toMatchObject({ instanceId: id, receipt: { state: 'completed' } })
  }

  // Reject stale revision, invalid auto-create policy, unavailable workspace, unknown instanceId, and inaccessible bindings
  const currentRev = (await f.api.overview()).channels[0]!.configurationRevision!
  const beforeInvalidCount = configures(f).length
  await expect(
    f.api.configureConnection({
      ...createParams,
      operationId: 'stale-op',
      configurationRevision: 'stale-rev',
    }),
  ).rejects.toThrow()
  for (const bad of [
    // auto-create missing allowFrom
    { unboundPolicy: 'auto-create', workspace: '/work/team', agent: 'default', allowFrom: [] },
    // auto-create missing workspace
    { unboundPolicy: 'auto-create', agent: 'default', allowFrom: ['alice'] },
    // auto-create missing agent
    { unboundPolicy: 'auto-create', workspace: '/work/team', allowFrom: ['alice'] },
    // unregistered / unavailable workspace
    { workspace: '/work/gone' },
    { workspace: '/work/legacy' },
    { allowedWorkspaces: ['/work/gone'] },
    // nonexistent instanceId
    { instanceId: 'bot-chat-ffffff' },
    // invalid mode / policy
    { mode: 'invalid' },
    { unboundPolicy: 'invalid' },
  ]) {
    await expect(
      f.api.configureConnection({
        extension: 'plugin/chat',
        credentialRefs: refs,
        operationId: `bad-${JSON.stringify(bad)}`,
        configurationRevision: currentRev,
        ...bad,
      }),
    ).rejects.toBeInstanceOf(ChannelRefusal)
  }

  // Editing an instance that has inaccessible bindings is refused
  f.setBindings([{ sessionId: 'private', targetId: 'b'.repeat(32), label: 'Secret', state: 'active' }])
  await expect(
    f.api.configureConnection({
      extension: 'plugin/chat',
      instanceId: completed.instanceId,
      label: 'Hijack attempt',
      credentialRefs: refs,
      operationId: 'hijack-op',
      configurationRevision: currentRev,
    }),
  ).rejects.toBeInstanceOf(ChannelRefusal)

  // Editing fails closed when channel.check omits the instance or omits health.bindings
  const origCall = f.call.getMockImplementation()!
  for (const checkInstances of [[], [{ id: completed.instanceId, version: 7, connection: null }]]) {
    f.call.mockImplementationOnce(async (method, params) => origCall(method, params))
    f.call.mockImplementationOnce(async (method, params) => origCall(method, params))
    f.call.mockImplementationOnce(async (_method, _params) => ({ output: { instances: checkInstances } }))
    await expect(
      f.api.configureConnection({
        extension: 'plugin/chat',
        instanceId: completed.instanceId,
        label: 'Missing health attempt',
        credentialRefs: refs,
        operationId: `missing-health-${checkInstances.length}`,
        configurationRevision: currentRev,
      }),
    ).rejects.toBeInstanceOf(ChannelRefusal)
  }
  expect(configures(f)).toHaveLength(beforeInvalidCount)
})

it('refuses prototype-chain credential keys (toString/constructor/__proto__) in configureConnection and configureDedicated', async () => {
  const f = fixture()
  const original = f.call.getMockImplementation()!
  f.call.mockImplementation(async (method, params) => {
    if (method === '_agnes/v1/channels.catalog')
      return {
        providers: [
          {
            extension: 'plugin/chat',
            bindingAvailable: true,
            manifest: { id: 'chat', credentials: { required: ['toString'], optional: ['constructor'] } },
          },
        ],
      }
    return original(method, params)
  })
  const rev = (await f.api.overview()).channels[0]!.configurationRevision!
  // Omitting required key `toString` must NOT pass via Object.prototype.toString
  await expect(
    f.api.configureConnection({
      extension: 'plugin/chat',
      credentialRefs: {},
      operationId: 'proto-conn-1',
      configurationRevision: rev,
    }),
  ).rejects.toBeInstanceOf(ChannelRefusal)
  // JSON-parsed __proto__ key must be refused
  await expect(
    f.api.configureConnection({
      extension: 'plugin/chat',
      credentialRefs: JSON.parse('{"__proto__":"secret://generic/pwn","toString":"secret://generic/ok"}'),
      operationId: 'proto-conn-2',
      configurationRevision: rev,
    }),
  ).rejects.toBeInstanceOf(ChannelRefusal)
  // Dedicated flow must also refuse missing `toString` required key rather than reading Object.prototype.toString
  const dedicatedCtx = await f.api.dedicatedContext('plugin/chat')
  await expect(
    f.api.configureDedicated({
      extension: 'plugin/chat',
      workspaceId: 'w-team',
      instanceId: dedicatedCtx.instanceId,
      credentialRefs: {},
      operationId: 'proto-ded-1',
      configurationRevision: rev,
    }),
  ).rejects.toBeInstanceOf(ChannelRefusal)
  expect(configures(f)).toHaveLength(0)
})

it('forwards sessionList, sessionBind, sessionUpdate, and sessionUnbind to host-native session.channels RPCs', async () => {
  const f = fixture()
  const original = f.call.getMockImplementation()!
  f.call.mockImplementation(async (method, params) => {
    if (method === '_agnes/v1/session.channels.list') return { channels: [] } as never
    if (method.startsWith('_agnes/v1/session.channels.')) return { version: 1, bindings: [] } as never
    return original(method, params)
  })
  expect(await f.api.sessionList({ sessionId: 'owned' })).toEqual({ channels: [] })
  expect(
    await f.api.sessionBind({
      sessionId: 'owned',
      extension: 'plugin/chat',
      instanceId: 'bot-chat-123456',
      targetId: 'a'.repeat(32),
      mode: 'sync',
      verbosity: 'concise',
      expectedVersion: 0,
      commandId: 'cmd-1',
    }),
  ).toEqual({ version: 1, bindings: [] })
  expect(
    await f.api.sessionUpdate({
      sessionId: 'owned',
      extension: 'plugin/chat',
      instanceId: 'bot-chat-123456',
      mode: 'notify-approve',
      expectedVersion: 1,
      commandId: 'cmd-2',
    }),
  ).toEqual({ version: 1, bindings: [] })
  expect(
    await f.api.sessionUnbind({
      sessionId: 'owned',
      extension: 'plugin/chat',
      instanceId: 'bot-chat-123456',
      expectedVersion: 2,
      commandId: 'cmd-3',
    }),
  ).toEqual({ version: 1, bindings: [] })
  expect(f.call).toHaveBeenCalledWith('_agnes/v1/session.channels.list', { sessionId: 'owned' })
  expect(f.call).toHaveBeenCalledWith(
    '_agnes/v1/session.channels.bind',
    expect.objectContaining({ sessionId: 'owned', commandId: 'cmd-1' }),
  )
  expect(f.call).toHaveBeenCalledWith(
    '_agnes/v1/session.channels.update',
    expect.objectContaining({ sessionId: 'owned', mode: 'notify-approve', commandId: 'cmd-2' }),
  )
  expect(f.call).toHaveBeenCalledWith(
    '_agnes/v1/session.channels.unbind',
    expect.objectContaining({ sessionId: 'owned', commandId: 'cmd-3' }),
  )
})

it('forwards authStart, authPoll, authSubmitCode, and authCancel to host-native channels.auth RPCs', async () => {
  const f = fixture()
  const attemptId = 'a'.repeat(32)
  const original = f.call.getMockImplementation()!
  f.call.mockImplementation(async (method, params) => {
    if (method === '_agnes/v1/channels.auth.start')
      return {
        attemptId,
        state: 'qr',
        qrPayload: 'https://auth.example.com/qr',
        expiresAt: '2026-12-03T15:00:00.000Z',
      } as never
    if (method === '_agnes/v1/channels.auth.poll') return { attemptId, state: 'scanned' } as never
    if (method === '_agnes/v1/channels.auth.submitCode')
      return {
        attemptId,
        state: 'completed',
        credentialRefs: { botToken: 'secret://chat/ch-chat-0123-bottoken' },
      } as never
    if (method === '_agnes/v1/channels.auth.cancel') return { cancelled: true } as never
    return original(method, params)
  })
  expect(await f.api.authStart({ extension: 'plugin/chat', mode: 'qr' })).toMatchObject({
    attemptId,
    state: 'qr',
  })
  expect(await f.api.authPoll({ attemptId })).toEqual({ attemptId, state: 'scanned' })
  expect(await f.api.authSubmitCode({ attemptId, code: '123456' })).toMatchObject({
    attemptId,
    state: 'completed',
  })
  expect(await f.api.authCancel({ attemptId })).toEqual({ cancelled: true })
  expect(f.call).toHaveBeenCalledWith('_agnes/v1/channels.auth.start', {
    extension: 'plugin/chat',
    mode: 'qr',
  })
  expect(f.call).toHaveBeenCalledWith('_agnes/v1/channels.auth.poll', { attemptId })
  expect(f.call).toHaveBeenCalledWith('_agnes/v1/channels.auth.submitCode', { attemptId, code: '123456' })
  expect(f.call).toHaveBeenCalledWith('_agnes/v1/channels.auth.cancel', { attemptId })
})

it('legacy configure() skips channel.check when creating a new instance and rejects duplicate IDs when replaceId targets another instance', async () => {
  const f = fixture()
  const context = await f.api.context('plugin/chat', 'owned')
  const rev0 = (await f.api.overview()).channels[0]!.configurationRevision!

  // 1. Creating a brand-new instance (no replaceId) must succeed without calling channel.check
  const origCall = f.call.getMockImplementation()!
  f.call.mockImplementation(async (method, params) => {
    if (params?.service === 'channel.check') throw new Error('channel.check must not be called on create')
    return origCall(method, params)
  })
  const created = await f.api.configure({
    extension: 'plugin/chat',
    sessionId: 'owned',
    instanceId: context.instanceId,
    configurationRevision: rev0,
    operationId: 'legacy-create-no-check',
    credentialRefs: refs,
  })
  expect(created).toMatchObject({ receipt: { state: 'completed' }, instanceId: context.instanceId })
  expect(f.call.mock.calls.filter(([, p]) => p?.service === 'channel.check')).toHaveLength(1) // only the earlier overview() call
  f.call.mockImplementation(origCall)

  // 2. replaceId targeting a DIFFERENT existing instance must still reject colliding identity.instanceId
  const second = await f.api.context('plugin/chat', 'other')
  f.setConfiguration({
    instances: [
      { id: context.instanceId, workspace: 'D:/owned', agent: 'default', credentialRefs: refs },
      { id: second.instanceId, workspace: 'D:/other', agent: 'default', credentialRefs: refs },
    ],
  })
  const rev1 = (await f.api.overview()).channels[0]!.configurationRevision!
  const beforeCount = configures(f).length
  await expect(
    f.api.configure({
      extension: 'plugin/chat',
      sessionId: 'owned',
      instanceId: context.instanceId,
      replaceId: second.instanceId,
      configurationRevision: rev1,
      operationId: 'legacy-dup-replace',
      credentialRefs: refs,
    }),
  ).rejects.toThrow()
  expect(configures(f)).toHaveLength(beforeCount)
})
