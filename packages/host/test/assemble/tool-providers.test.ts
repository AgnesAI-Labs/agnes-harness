import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { toolPolicyPlugin } from '@agnes/base'
import { Context } from '@agnes/cordis'
import { toolPolicyKind } from '@agnes/extension-api'
import { installToolProviders } from '@agnes/host-providers/assemble/tool-providers'
import { expect, it } from 'vitest'
import { policy } from '../../../../examples/policies/read-only/policy.mjs'
import { createTestHost } from '../../testkit/index.js'

it('registers the Base default and custom policies through plugin fibers and fails closed after unload', async () => {
  const root = new Context()
  installToolProviders(root)
  // Every fiber of this bare tree stands for a bundled @agnes/base row.
  root.providers.verifyRows({
    lookup: () => ({ trustTier: 'builtin', packageId: 'builtin', ownerPackage: '@agnes/base' }),
  } as never)
  const builtin = root.plugin(toolPolicyPlugin)
  const reviewPorts = { reserve: () => true, model: async () => ({ text: '{}', model: 'script', cost: 0 }) }
  const custom = root.plugin((ctx) => {
    ctx.providers.registerHost(toolPolicyKind, '@agnes-example/read-only-policy', {
      ...policy,
      id: 'custom-read-only',
      settings: async (context, signal) => {
        signal.throwIfAborted()
        return { policy: context.policy, config: { owner: context.profile } }
      },
      decide: (input, signal, ports) => {
        expect(ports).toBe(reviewPorts)
        return policy.decide(input, signal)
      },
    })
  })
  await expect
    .poll(() => root.providers.catalog().filter((entry) => entry.kind === 'tool-policy').length)
    .toBe(5)
  const safety = {
    workspaceRoot: '/synthetic',
    call: { name: 'write' },
    policy: { isReadOnly: false, requiresApproval: 'never' },
    tainted: false,
    fullAccess: true,
    approvalMode: 'off',
  } as never
  await expect(
    Promise.resolve(
      root.providers.resolve(toolPolicyKind, 'default').decide(safety, new AbortController().signal),
    ),
  ).resolves.toMatchObject({ effect: 'allow' })
  expect(root.providers.catalog().filter((entry) => entry.kind === 'tool-policy')).toContainEqual(
    expect.objectContaining({
      id: 'default',
      version: '1.0.0',
      sourcePackage: '@agnes/base',
    }),
  )
  expect(root.providers.catalog().filter((entry) => entry.kind === 'tool-runtime')).toContainEqual(
    expect.objectContaining({
      id: 'default',
      version: '1.0.0',
      sourcePackage: '@agnes/core',
    }),
  )
  const selected = root.providers.resolve(toolPolicyKind, 'custom-read-only')
  expect(
    await selected.settings!(
      { policy: 'custom-read-only', profile: 'custom', dataDir: '/synthetic', approvalMode: 'manual' },
      new AbortController().signal,
    ),
  ).toEqual({ policy: 'custom-read-only', config: { owner: 'custom' } })
  expect(
    await selected.decide(
      { policy: { isReadOnly: true, isDestructive: false } } as never,
      new AbortController().signal,
      reviewPorts,
    ),
  ).toMatchObject({ effect: 'allow' })
  expect(Object.isFrozen(root.providers.catalog().filter((entry) => entry.kind === 'tool-policy')[0])).toBe(
    true,
  )
  await custom.dispose()
  expect(() => root.providers.resolve(toolPolicyKind, 'custom-read-only')).toThrow('not registered')
  await expect(selected.decide({} as never, new AbortController().signal)).rejects.toThrow()
  await expect(
    selected.settings!(
      { policy: 'custom-read-only', profile: 'custom', dataDir: '/synthetic', approvalMode: 'manual' },
      new AbortController().signal,
    ),
  ).rejects.toThrow()
  await builtin.dispose()
  expect(() => root.providers.resolve(toolPolicyKind, 'default')).toThrow('not registered')
  await root.fiber.dispose()
})

it('clamps the first Host loop listener replacement before delivering it to the second', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agnes-loop-result-'))
  const { host } = await createTestHost({ dataDir, script: [], disableSessionTitle: true })
  try {
    const s = await host.createSession({ key: 'preview', cwd: dataDir })
    const seen: number[] = []
    s.loopEvents.on('after_tool_result', () => ({
      result: { content: [{ type: 'text', text: '中'.repeat(50000) }] },
    }))
    s.loopEvents.on('after_tool_result', ({ result }) => {
      const block = result.content[0]
      seen.push(block?.type === 'text' ? Buffer.byteLength(block.text) : 0)
      return {}
    })
    await s.loopEvents.dispatch(
      'after_tool_result',
      { result: { content: [{ type: 'text', text: 'ok' }] } } as never,
      { session: { key: s.key, lane: s.lane, workspaceRoot: dataDir }, signal: s.ac.signal },
      2048,
    )
    expect(seen).toEqual([2046])
  } finally {
    await host.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

it('disposes loop event registrations with their owner', async () => {
  const root = new Context()
  installToolProviders(root)
  const plugin = root.plugin((ctx) => {
    ctx.loopEvents.on('before_model_request', () => ({ patch: { maxTokens: 21 } }))
  })
  const context = {
    session: { key: 's', lane: 'main', workspaceRoot: '/synthetic' },
    signal: new AbortController().signal,
  }
  const payload = {
    request: { model: 'm', slot: 'primary', messageCount: 1, toolNames: [], samplingParams: {} },
    slot: 'primary',
    model: 'm',
    attempt: 1,
  }
  await expect
    .poll(async () => root.loopEvents.dispatch('before_model_request', payload, context))
    .toEqual({ patch: { maxTokens: 21 } })
  await plugin.dispose()
  expect(await root.loopEvents.dispatch('before_model_request', payload, context)).toEqual({})
  await root.fiber.dispose()
})
