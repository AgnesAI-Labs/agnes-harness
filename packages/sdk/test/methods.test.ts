import { assert, describe, expect, it } from 'vitest'
import { localAuth } from '../src/auth.js'
import { createClient } from '../src/client.js'
import { memoryJournal } from '../src/journal.js'
import { fakeEndpoint, type Handler } from './helpers/fake-endpoint.js'

const providers = { local: () => localAuth() }

// Handlers return exactly the shape each method's real generated result schema allows
// (additionalProperties: false throughout _agnes/v1) - a kitchen-sink echo object would
// fail checkResult() now that these four methods carry real schemas (protocol 67348f1),
// unlike when Task 11 was drafted against an unvalidated method table.
function harness(setModel: Handler = () => ({ effectiveFromSeq: 2 })) {
  const f = fakeEndpoint({
    initialize: fakeEndpoint({}).initialize,
    'session/new': () => ({ sessionId: 'new-session' }),
    '_agnes/v1/session.attach': () => ({ generation: 1, lastSeq: 0, resolvedProfileHash: null }),
    '_agnes/v1/session.setPreset': () => ({ effectiveFromSeq: 2 }),
    '_agnes/v1/session.setModel': setModel,
    '_agnes/v1/session.setYolo': () => ({ effectiveFromSeq: 2 }),
    '_agnes/v1/session.setToolFilter': () => ({ effectiveFromSeq: 2, filter: { deny: ['bash'] } }),
    '_agnes/v1/session.list': () => ({ items: [] }),
    '_agnes/v1/workspace.list': () => ({ items: [] }),
    '_agnes/v1/workspace.add': () => ({
      workspace: {
        path: '/canonical',
        name: 'canonical',
        lastUsedAt: null,
        sessionCount: 0,
        available: true,
      },
    }),
    '_agnes/v1/submit': () => ({ replayed: false, result: { sessionId: 'child' } }),
    '_agnes/v1/submit.ack': () => ({}),
    '_agnes/v1/approval.decide': (p) => ({
      digest: '0'.repeat(64),
      commandId: (p as { commandId: string }).commandId,
      revision: 2,
      seq: 3,
    }),
    '_agnes/v1/approvalGrants.list': () => ({ grants: [] }),
    '_agnes/v1/approvalGrants.revoke': () => ({
      grantId: 'grant-1',
      policyDigest: `sha256-${'a'.repeat(64)}`,
      actorId: 'local',
      actorOrg: 'local',
      toolId: 'computer_use',
      scope: 'cua:click:background',
      policyVersion: 'computer-use-v1',
      sourceDecisionId: 'decision-fixture',
      issuer: { id: 'reviewer', org: 'local', role: 'user', deptPath: [], attrs: {} },
      definitionFingerprint: 'd'.repeat(64),
      policyBinding: 'e'.repeat(64),
      createdAt: '2026-09-19T00:00:00Z',
      revokedAt: '2026-09-19T01:00:00Z',
    }),
    '_agnes/v1/surfaces.mounts': () => ({
      mounts: [
        {
          package: 'agnes/demo-surface',
          surfaceId: 'demo',
          mount: '/demo',
          host: '127.0.0.1',
          port: 51234,
        },
      ],
    }),
  })
  const c = createClient({
    transport: { kind: 'inproc', endpoint: f.endpoint },
    journal: memoryJournal(),
    authProviders: providers,
  })
  return { f, c, s: () => c.session.attach('s') }
}

describe('method surface: setPreset / setModel / session.list / session.fork', () => {
  const { f, c, s } = harness()

  it.each([
    [
      'session.setPreset',
      async () => (await s()).setPreset('code'),
      '_agnes/v1/session.setPreset',
      { sessionId: 's', preset: 'code' },
    ],
    [
      'session.setModel',
      async () => (await s()).setModel({ slot: 'primary', route: 'gw', model: 'm' }),
      '_agnes/v1/session.setModel',
      { sessionId: 's', slot: 'primary', route: 'gw', model: 'm' },
    ],
    [
      'session.setModel with thinking',
      async () => (await s()).setModel({ slot: 'primary', route: 'gw', model: 'm', thinking: 'high' }),
      '_agnes/v1/session.setModel',
      { sessionId: 's', slot: 'primary', route: 'gw', model: 'm', thinking: 'high' },
    ],
    [
      'session.setYolo',
      async () => (await s()).setYolo(true),
      '_agnes/v1/session.setYolo',
      { sessionId: 's', enabled: true },
    ],
    [
      'session.setToolFilter',
      async () => (await s()).setToolFilter({ deny: ['bash'] }, { commandId: 'tf1' }),
      '_agnes/v1/session.setToolFilter',
      { sessionId: 's', commandId: 'tf1', deny: ['bash'] },
    ],
    ['session.list', () => c.session.list({ limit: 5 }), '_agnes/v1/session.list', { limit: 5 }],
    [
      'approval.decide',
      () =>
        c.approval.decide({
          sessionId: 's',
          id: 'd1',
          revision: 1,
          commandId: 'c1',
          response: { option: 'allowed-once', value: null },
        }),
      '_agnes/v1/approval.decide',
      {
        sessionId: 's',
        id: 'd1',
        revision: 1,
        commandId: 'c1',
        response: { option: 'allowed-once', value: null },
      },
    ],
    [
      'approval.decide permanent',
      () =>
        c.approval.decide({
          sessionId: 's',
          id: 'd2',
          revision: 1,
          commandId: 'c2',
          response: { option: 'allowed-permanent', value: null },
        }),
      '_agnes/v1/approval.decide',
      {
        sessionId: 's',
        id: 'd2',
        revision: 1,
        commandId: 'c2',
        response: { option: 'allowed-permanent', value: null },
      },
    ],
    [
      'approval.listGrants',
      () =>
        c.approval.listGrants('s', {
          toolId: 'computer_use',
          scope: 'cua:click:background',
          policyVersion: 'computer-use-v1',
        }),
      '_agnes/v1/approvalGrants.list',
      {
        sessionId: 's',
        toolId: 'computer_use',
        scope: 'cua:click:background',
        policyVersion: 'computer-use-v1',
      },
    ],
    [
      'approval.revokeGrant',
      () =>
        c.approval.revokeGrant(
          's',
          {
            toolId: 'computer_use',
            scope: 'cua:click:background',
            policyVersion: 'computer-use-v1',
          },
          'grant-1',
        ),
      '_agnes/v1/approvalGrants.revoke',
      {
        sessionId: 's',
        toolId: 'computer_use',
        scope: 'cua:click:background',
        policyVersion: 'computer-use-v1',
        grantId: 'grant-1',
      },
    ],
  ] as const)('%s sends the right method and params', async (_n, run, method, params) => {
    await run()
    expect(f.calls.at(-1)).toEqual({ method, params })
  })

  it('round-trips model switch references and never retries without the condition on an old daemon', async () => {
    const method = '_agnes/v1/session.setModel'
    const modelSwitch = { seq: 2, id: '01JABCDEFGHJKMNPQRSTVWXYZ0' }
    const selection = { slot: 'primary', route: 'gw', model: 'm' } as const
    const {
      f: peer,
      c: client,
      s: attach,
    } = harness((params) => {
      const { ifModelSwitch, model } = params as Record<string, unknown>
      if (model === 'old' && ifModelSwitch !== undefined)
        throw { code: -32602, message: 'INVALID_PARAMS', data: { code: 'INVALID_PARAMS' } }
      if (ifModelSwitch === null) return { effectiveFromSeq: 2, modelSwitch }
      return { effectiveFromSeq: 3 }
    })
    const session = await attach()
    const first = await session.setModel({ ...selection, ifModelSwitch: null })
    assert.isDefined(first.modelSwitch)
    expect(first.modelSwitch).toEqual(modelSwitch)
    await expect(session.setModel({ ...selection, ifModelSwitch: first.modelSwitch })).rejects.toMatchObject({
      kind: 'protocol-violation',
    })
    const old = { ...selection, model: 'old', ifModelSwitch: modelSwitch }
    await expect(session.setModel(old)).rejects.toMatchObject({ code: -32602 })
    expect(peer.calls.filter((call) => call.method === method).map((call) => call.params)).toEqual([
      { sessionId: 's', ...selection, ifModelSwitch: null },
      { sessionId: 's', ...selection, ifModelSwitch: modelSwitch },
      { sessionId: 's', ...old },
    ])
    await client.close()
  })

  it('fork returns a fresh Session handle with the child id', async () => {
    const child = await c.session.fork('s', 7)
    expect(child.id).toBe('child')
    const submit = f.calls.findLast((call) => call.method === '_agnes/v1/submit')
    expect(submit?.params).toMatchObject({
      clientId: expect.any(String),
      commandId: expect.any(String),
      kind: 'fork',
      payload: { sessionId: 's', at: 7, childKey: expect.stringMatching(/^agnes:fork:/) },
    })
  })

  it('exposes explicit workspace add without making session.new an implicit add', async () => {
    expect(await c.workspace.list()).toEqual({ items: [] })
    expect((await c.workspace.add('/raw')).workspace.path).toBe('/canonical')
    await c.session.new({ cwd: '/raw', sessionKey: 'stable' })
    expect(f.calls.findLast((call) => call.method === 'session/new')?.params).toMatchObject({
      cwd: '/raw',
      _meta: { 'ai.agnes.harness': { sessionKey: 'stable' } },
    })
    expect(f.calls.filter((call) => call.method === '_agnes/v1/workspace.add')).toHaveLength(1)
  })

  it('approval.decide returns the server sequence without accepting a caller-supplied Actor', async () => {
    await expect(
      c.approval.decide({
        sessionId: 's',
        id: 'd2',
        revision: 1,
        commandId: 'c2',
        response: { option: 'rejected', value: null },
      }),
    ).resolves.toEqual({ digest: '0'.repeat(64), commandId: 'c2', revision: 2, seq: 3 })
    await expect(
      c.approval.decide({
        sessionId: 's',
        id: 'd2',
        revision: 1,
        commandId: 'c2',
        response: { option: 'rejected', value: null },
        // @ts-expect-error canonical answer bodies cannot inject an Actor
        actor: 'somebody-else',
      }),
    ).rejects.toMatchObject({ kind: 'protocol-violation' })
  })

  it('exposes the current Surface mount table', async () => {
    await expect(c.surfaces.mounts()).resolves.toEqual({
      mounts: [
        {
          package: 'agnes/demo-surface',
          surfaceId: 'demo',
          mount: '/demo',
          host: '127.0.0.1',
          port: 51234,
        },
      ],
    })
    expect(f.calls.at(-1)).toEqual({ method: '_agnes/v1/surfaces.mounts', params: {} })
  })
})
