import type { Client } from '@agnes/sdk'
import { expect, it, vi } from 'vitest'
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
      if (approved) configuration = structuredClone(params.input)
      const receipt = { state: approved ? 'completed' : 'approval-required', operationId: params.operationId }
      receipts.set(params.operationId, receipt)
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
    },
    extensions: {
      readOperation: vi.fn(async ({ operationId }: { operationId: string }) => {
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
    api: channelWorkbench(client),
    client,
    call,
    setConfiguration: (value: typeof configuration) => {
      configuration = value
    },
    setBindings: (value: typeof bindings) => {
      bindings = value
    },
  }
}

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
  expect((await f.api.overview()).channels[0]!.instances).toMatchObject([{ id: 'keep' }])
  expect(
    f.call.mock.calls
      .filter(([, p]) => p.service === 'channel.configure')
      .every(
        ([, p]) =>
          p.expectedConfigurationRevision === params.configurationRevision &&
          JSON.stringify(p.input) === JSON.stringify({ instances: [keep] }),
      ),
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

it('returns only visible connection summaries and owned binding and session labels', async () => {
  const f = fixture()
  f.setConfiguration({
    instances: [
      {
        id: 'existing-bot',
        label: 'Chat bot',
        mode: 'shared',
        workspace: 'D:/owned',
        agent: 'default',
        credentialRefs: { account: 'secret://generic/account' },
        config: { appId: 'private-app' },
        allowFrom: ['private-user'],
      },
    ],
  })
  f.setBindings([
    { sessionId: 'owned', targetId: 'peer', label: 'Team', state: 'active' },
    { sessionId: 'private', targetId: 'secret-peer', label: 'Private team', state: 'active' },
  ])
  expect(await f.api.overview()).toEqual({
    channels: [
      {
        provider: expect.objectContaining({ extension: 'plugin/chat' }),
        configurationRevision: expect.any(String),
        instances: [
          {
            id: 'existing-bot',
            label: 'Chat bot',
            connection: { channel: 'connected', daemon: 'connected' },
            version: 7,
            bindings: [
              {
                sessionId: 'owned',
                sessionTitle: 'Owned session',
                label: 'Team',
                state: 'active',
                session: { sessionId: 'owned', title: 'Owned session', cwd: 'D:/owned' },
              },
            ],
            unavailable: true,
            statusUnavailable: false,
            recovery: false,
          },
        ],
      },
    ],
  })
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
