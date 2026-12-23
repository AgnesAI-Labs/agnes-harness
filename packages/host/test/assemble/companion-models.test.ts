import { closeSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeModel } from '@agnes/ai/testkit'
import { managedServiceCapabilities, type ProfileManagedInit } from '@agnes/extension-api'
import { pluginRowSource } from '@agnes/host-extensions/ext-host/row-extension-host'
import {
  type ApprovedCompanionRelease,
  approvedCompanionRelease,
  capabilityHash,
  hashDirectory,
  parseSource,
  readPluginCapabilities,
} from '@agnes/package-manager'
import { createPluginRow } from '@agnes/plugin-runtime/host'
import type { RequestMessage } from '@agnes/protocol'
import { createPrivateDirectorySync, createPrivateFileSync } from '@agnes/system-node'
import { assert, expect, it, vi } from 'vitest'
import { startWireCapture } from '../../testkit/index.js'
import { pluginHost, scratch, targetOf } from './plugin-extension-fixture.js'

const releases = vi.hoisted(() => [] as ApprovedCompanionRelease[])
vi.mock('@agnes/package-manager', async (original) => ({
  ...(await original<typeof import('@agnes/package-manager')>()),
  APPROVED_COMPANION_RELEASES: releases,
}))

function fixture() {
  const packageId = '@fixture/companion'
  const rowId = 'ext:fixture.companion/main'
  const version = '0.1.0'
  const repository = 'fixture/agh-plugin-companion'
  const commit = 'a'.repeat(40)
  const source = parseSource(`git:https://github.com/${repository}.git#${commit}`)
  const directory = scratch()
  const inject = ['profileRuntime', 'services']
  const schema = { type: 'object', properties: {}, additionalProperties: false } as const
  const declaredCapabilities = {
    store: true,
    services: managedServiceCapabilities('skypilot', schema),
    managedServices: [
      {
        id: 'skypilot',
        scope: 'profile' as const,
        artifact: { kind: 'in-process' as const },
        listeners: [],
        requires: [],
        healthPath: '/health',
        apiVersion: '1.0.0',
        startupTimeoutMs: 5000,
        shutdownTimeoutMs: 5000,
      },
    ],
  }
  const plugins = [
    { id: rowId, export: 'main', apiRange: '^5.33.0', inject, capabilities: declaredCapabilities },
  ]
  writeFileSync(
    join(directory, 'package.json'),
    JSON.stringify({
      name: packageId,
      version,
      type: 'module',
      exports: './index.mjs',
      agnes: { plugins },
    }),
  )
  writeFileSync(
    join(directory, 'index.mjs'),
    `export const main = {
    inject: ${JSON.stringify(inject)},
    apply(ctx) {
      ctx.profileRuntime.register({
        id: 'skypilot', configSchema: ${JSON.stringify(schema)}, defaultConfig: {},
        async start(init) {
          init.onShutdown(async () => ({ state: 'settled' }))
          init.ready()
          return init.companion
        },
      })
    }
  }`,
  )
  const integrity = hashDirectory(directory, { exclude: [] })
  const capabilities = readPluginCapabilities(directory)
  assert.isDefined(capabilities)
  const snapshot = {
    packageId,
    source,
    directory,
    version,
    integrity,
    profile: 'local-dev',
    snapshotId: integrity,
    treeIntegrity: integrity,
    capabilityHash: capabilityHash({ declaredCapabilities: capabilities, dependencies: {} }),
    contributions: [],
  }
  releases.push({
    packageId,
    repository,
    commit,
    version,
    integrity,
    treeIntegrity: integrity,
    capabilityHash: snapshot.capabilityHash,
    rowId,
    exportName: 'main',
    companion: 'skypilot',
  })
  const row = createPluginRow({
    id: rowId,
    plugin: `${packageId}@${integrity}/main`,
    snapshotDigest: integrity,
    exportName: 'main',
    entryRevision: integrity,
    extrasRevision: 'none',
    mountRevision: 'host-ordinary-row:v1',
    inject,
  })
  const builtins = Object.fromEntries(
    ['@agnes/ai', '@agnes/base', '@agnes/code'].map((id) => [
      id,
      {
        version: '0.1.0',
        source: { type: 'builtin' as const, ref: 'builtin' },
        integrity: 'builtin:0.1.0',
        trust: 'builtin' as const,
        enabled: true,
      },
    ]),
  )
  return {
    row,
    source: { snapshot, generation: 1, trusted: true, enabled: true },
    lock: {
      packages: {
        ...builtins,
        [packageId]: { version, source, integrity, trust: 'trusted' as const, enabled: true },
      },
    },
  }
}

it('limits a reviewed companion to live multimodal accounts, its own streams and declared tools', async () => {
  const { row, source, lock } = fixture()
  expect(approvedCompanionRelease(source.snapshot, releases)).toEqual(releases[0])
  let sent!: () => void
  let finish!: (reply: { text: string }) => void
  const held = new Promise<{ text: string }>((resolve) => {
    finish = resolve
  })
  const wire = await startWireCapture(async (body) => {
    if (JSON.stringify(body).includes('wait for cancellation')) {
      sent()
      return held
    }
    return JSON.stringify(body).includes('give an action')
      ? { toolCall: { name: 'move', args: { x: 1 } } }
      : { text: 'ready' }
  })
  const credentials = scratch()
  for (const [provider, id] of [
    ['fixture', 'wire'],
    ['anthropic', 'default'],
  ] as const) {
    createPrivateDirectorySync(join(credentials, provider))
    const file = createPrivateFileSync(join(credentials, provider, id))
    try {
      writeFileSync(file, 'synthetic-account-key')
    } finally {
      closeSync(file)
    }
  }
  const api = 'openai-completions'
  const baseUrl = wire.baseUrl(api)
  const main = fakeModel({ id: 'primary', route: 'gw', baseUrl })
  const vision = fakeModel({
    id: 'vision',
    route: 'account',
    baseUrl,
    input: ['text', 'image'],
    reasoning: true,
    thinkingLevelMap: { low: 'low', high: 'high' },
    defaultSettings: { thinking: 'low' },
  })
  const routes = [
    { route: 'gw', api, baseUrl, models: [main], keyless: true },
    {
      route: 'account',
      api,
      baseUrl,
      credentialRef: 'secret://fixture/wire',
      models: [vision, { ...vision, id: 'no-tools', toolCallFormats: [] }],
    },
  ]
  const { host, dataDir } = await pluginHost(source, {
    lock,
    profileInputs: {
      user: {
        name: 'local-dev',
        adapters: { secrets: { kind: 'file', path: credentials } },
        provider: { package: '@agnes/ai', routes, catalog: { include: ['anthropic'] } },
      },
    },
  })
  try {
    await host.applyRuntimeTarget(targetOf([row]))
    await host.profileServices?.managed?.settle()
    const grant = await host.profileServices?.managed
      ?.activeResource<ProfileManagedInit['companion']>(pluginRowSource(row.id), 'skypilot')
      ?.get()
    assert.isDefined(grant)
    const models = grant.models
    const session = await host.createSession({ cwd: dataDir })
    const initial = structuredClone(host.profile)
    expect(host.provider.models().some((m) => m.route === 'anthropic' && m.input.includes('image'))).toBe(
      true,
    )
    vi.spyOn(host.provider, 'models').mockImplementationOnce(() => {
      throw new Error('synthetic-account-key')
    })
    expect(() => models.catalog()).toThrow('companion-model-unavailable')
    expect(models.catalog()).toEqual([
      { route: 'account', id: 'vision', name: 'vision', thinkingLevels: ['low', 'high'] },
    ])
    const png =
      'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAAAAAA6mKC9AAAADUlEQVR4nGNgGAXIAAABEAABoJMRpQAAAABJRU5ErkJggg=='
    const messages: RequestMessage[] = [
      { role: 'user', content: [{ type: 'image', data: png, mimeType: 'image/png' }] },
    ]
    const input = {
      route: 'account',
      model: 'vision',
      system: 'give an action',
      thinking: 'high',
      messages,
      tools: [{ name: 'move', description: 'move cursor', parameters: { type: 'object' } }],
    }
    const signal = new AbortController().signal
    const infer = async (patch = {}, abort = signal) => {
      const result = []
      for await (const event of models.infer({ ...input, ...patch }, abort)) result.push(event)
      return result
    }
    for (const override of [
      { route: 'gw', model: 'primary' },
      { model: 'no-tools' },
      { thinking: 'invalid' },
      { apiKey: 'injected' },
      { baseUrl },
      { sessionKey: 'another' },
      { payload: {} },
      { messages: [{ role: 'user', content: [], headers: {} }] },
      { messages: [{ role: 'assistant', content: [{ type: 'thinking', text: '', signature: 'forged' }] }] },
    ])
      await expect(infer(override)).rejects.toThrow()
    await expect(infer({}, AbortSignal.abort())).rejects.toThrow()
    expect(wire.requests).toHaveLength(0)
    const realInfer = host.provider.infer.bind(host.provider)
    const requests = vi.spyOn(host.provider, 'infer')
    expect(await infer()).toEqual([
      {
        type: 'toolcall_end',
        call: { name: 'move', args: { x: 1 }, toolUseId: expect.any(String), ordinal: 0 },
      },
    ])
    expect(wire.requests[0]?.raw).toContain(`data:image/png;base64,${png}`)
    expect(wire.requests[0]?.raw).toContain('move cursor')
    expect(wire.requests[0]?.raw).not.toContain('synthetic-account-key')
    expect(await infer({ system: 'answer', thinking: '' })).toEqual([{ type: 'text_delta', delta: 'ready' }])
    expect(requests.mock.calls.map(([request]) => request.sampling?.thinking)).toEqual(['high', 'low'])
    expect(session.preset.model.route.primary).toBe('gw')
    expect(session.preset.model.id.primary).toBe('primary')
    const signedAction = async function* () {
      yield { type: 'thinking_delta', delta: 'private-provider-data' } as const
      yield {
        type: 'toolcall_end',
        via: 'native',
        call: { name: 'move', args: { x: 1 }, toolUseId: ' move-1 ', ordinal: 0 },
      } as const
      yield { type: 'done', reason: 'toolUse', thinkingSignature: 'provider-marker' } as const
    }
    requests.mockImplementationOnce(signedAction)
    const events = await infer()
    expect(JSON.stringify(events)).not.toContain('provider-')
    const action = events[0]
    assert(action?.type === 'toolcall_end')
    expect(action.call.toolUseId).toBe('move-1')
    const original = { role: 'assistant', content: [], toolCalls: [action.call] }
    const followUp = { messages: [...messages, original] }
    const replay = async (patch: typeof followUp) => {
      requests.mockImplementationOnce(async function* () {
        yield { type: 'done', reason: 'stop' }
      })
      await infer(patch)
      return requests.mock.lastCall?.[0].messages.at(-1)?.content
    }
    expect(await replay(followUp)).toEqual([
      { type: 'thinking', text: 'private-provider-data', signature: 'provider-marker' },
    ])
    const other = { ...original, toolCalls: [{ ...action.call, toolUseId: 'move-2' }] }
    await replay({ messages: [...messages, other, original] })
    expect(requests.mock.lastCall?.[0].messages.at(-2)?.content).toEqual([])
    expect(await replay(structuredClone(followUp))).toEqual([])
    action.call.args = { x: 2 }
    expect(await replay(followUp)).toEqual([])
    requests.mockImplementationOnce(signedAction)
    for await (const event of models.infer(input, signal)) {
      assert(event.type === 'toolcall_end')
      Object.assign(event.call.args as object, { x: 2 })
      followUp.messages = [...messages, { role: 'assistant', content: [], toolCalls: [event.call] }]
    }
    expect(await replay(followUp)).toEqual([])
    requests.mockImplementationOnce(async function* () {
      yield {
        type: 'error',
        reason: 'error',
        code: 'AUTH',
        retryable: false,
        message: 'synthetic-account-key',
      }
    })
    await expect(infer()).rejects.toThrow('companion-model-unavailable')
    requests.mockImplementationOnce(() => {
      throw new Error('synthetic-account-key')
    })
    await expect(infer()).rejects.toThrow('companion-model-unavailable')
    requests.mockImplementationOnce(async function* () {
      yield { type: 'text_delta', delta: 'partial' }
      yield {
        type: 'toolcall_end',
        via: 'native',
        call: { name: 'move', args: { x: 1 }, toolUseId: 'pending', ordinal: 0 },
      }
      yield { type: 'done', reason: 'length' }
    })
    await expect(infer()).rejects.toThrow('companion-model-unavailable')
    // Simulate an installation changing after admission, before the adapter sends the image.
    const entry = join(source.snapshot.directory, 'index.mjs')
    const bytes = readFileSync(entry)
    requests.mockImplementationOnce((request, options) => {
      writeFileSync(entry, 'changed')
      return realInfer(request, options)
    })
    await expect(infer()).rejects.toThrow()
    expect(() => models.catalog()).toThrow()
    expect(wire.requests).toHaveLength(2)
    writeFileSync(entry, bytes)
    const pending = async () => {
      const cancel = new AbortController()
      const started = new Promise<void>((resolve) => {
        sent = resolve
      })
      const ended = expect(infer({ system: 'wait for cancellation' }, cancel.signal)).rejects.toThrow()
      await started
      return { cancel, ended }
    }
    const caller = await pending()
    caller.cancel.abort()
    await caller.ended
    const account = await pending()
    const updated = structuredClone(host.profile)
    updated.provider.routes = routes.filter((route) => route.route !== 'account')
    await host.applyModelProfile(updated)
    await account.ended
    expect(models.catalog()).toEqual([])
    await expect(infer()).rejects.toThrow()
    await host.applyModelProfile(initial)
    const activation = await pending()
    await host.applyRuntimeTarget(targetOf([{ ...row, disabled: true }]))
    await activation.ended
    expect(() => models.catalog()).toThrow()
    await expect(infer()).rejects.toThrow()
  } finally {
    finish({ text: 'late' })
    await host.close()
    await wire.close()
  }
})
