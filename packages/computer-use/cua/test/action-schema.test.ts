import { syntheticCall as call, proof, syntheticDesktop } from '@agnes/cua-testkit'
import { expect, it, vi } from 'vitest'
import { type ActionCatalog, createCuaApi, createRuntimeFor } from '../src/index.js'

const signal = new AbortController().signal
const request = { method: 'getActionSchema', params: { action: 'fresh' } } as const
const empty: NonNullable<ReturnType<ActionCatalog['lookup']>> = {
  type: 'object',
  properties: { argument: { not: {} } },
  required: [],
  additionalProperties: false,
}
const rules: ActionCatalog = {
  platform: 'darwin',
  providerBuild: 'provider-1',
  ruleVersion: 'rules-1',
  lookup: (name) => (name === 'fresh' ? empty : undefined),
}
const runtime = createRuntimeFor({ platform: 'darwin', backends: ['macos'] })

it('uses a versioned provider rule under the same review for the typed API, with no target or lease', async () => {
  const { ports, connection, state } = syntheticDesktop()
  const refuse = vi.fn(async (): Promise<never> => {
    throw Error('unexpected device path')
  })
  const verifyCommit = vi.fn(ports.verifyCommit)
  const service = runtime(
    {
      ...ports,
      actionCatalog: () => rules,
      verifyCommit,
      resolveTarget: refuse,
      readGrant: refuse,
      catalog: refuse,
      around: refuse,
    },
    connection,
  )
  const api = createCuaApi(async (op) => {
    const ready = await service.prepare(call, op, signal)
    if (ready.kind !== 'read') throw Error(JSON.stringify(ready))
    expect(await service.recheck(call, ready.reviewId, signal)).toEqual(ready)
    const permit = proof(ready)
    const result = await service.invokeOnce(call, permit, signal)
    await expect(service.invokeOnce(call, permit, signal)).rejects.toThrow()
    return result
  })
  try {
    await expect(api.getActionSchema(request.params)).resolves.toEqual(rules.lookup('fresh'))
    expect(verifyCommit).toHaveBeenCalledOnce()
    expect(refuse).not.toHaveBeenCalled()
    expect(state.opens).toBe(0)
    expect(state.operations).toEqual([])
  } finally {
    await service.close()
  }
})

it('refuses absent, foreign or incomplete catalogs instead of asking the active helper', async () => {
  const { ports, connection, state } = syntheticDesktop()
  let current: ActionCatalog | undefined
  const service = runtime({ ...ports, actionCatalog: () => current }, connection)
  try {
    const invalid: (ActionCatalog | undefined)[] = [
      undefined,
      { ...rules, platform: 'win32' },
      { ...rules, providerBuild: '' },
      { ...rules, ruleVersion: '' },
      { ...rules, lookup: () => undefined },
      { ...rules, lookup: () => ({ ...empty, required: ['argument'] }) },
      { ...rules, lookup: () => ({ ...empty, properties: { argument: {} } }) },
    ]
    for (current of invalid) {
      expect(await service.prepare(call, request, signal)).toMatchObject({ kind: 'deny' })
    }
    current = rules
    const ready = await service.prepare(call, request, signal)
    if (ready.kind !== 'read') throw Error(JSON.stringify(ready))
    current = { ...rules, providerBuild: 'provider-2' }
    await expect(service.invokeOnce(call, proof(ready), signal)).rejects.toThrow('STALE_REVIEW')
    expect(state.opens).toBe(0)
    expect(state.operations).toEqual([])
  } finally {
    await service.close()
  }
})

it('keeps cold reviews valid across a device dial and cancels them with their owning session', async () => {
  const { ports, connection, state } = syntheticDesktop()
  const start = vi.fn(async () => connection)
  const service = runtime({ ...ports, actionCatalog: () => rules }, start)
  try {
    const cold = await service.prepare(call, request, signal)
    if (cold.kind !== 'read') throw Error(JSON.stringify(cold))
    expect(start).not.toHaveBeenCalled()
    const other = { ...call, toolUseId: 'another' }
    const device = await service.prepare(other, { method: 'getCapabilities', params: {} }, signal)
    expect(device.kind).toBe('read')
    expect(start).toHaveBeenCalledOnce()
    await expect(service.invokeOnce(call, proof(cold), signal)).resolves.toEqual(empty)
    const pending = await service.prepare(call, request, signal)
    if (pending.kind !== 'read') throw Error(JSON.stringify(pending))
    await service.control(call.session, 'stop', signal)
    await expect(service.invokeOnce(call, proof(pending), signal)).rejects.toThrow('STALE_REVIEW')
    expect(state.opens).toBe(0)
    expect(state.operations).toEqual([])
  } finally {
    await service.close()
  }
})

it('projects a trusted schema independently of live AX support while respecting admitted methods', async () => {
  const { ports, state, connection, probe } = syntheticDesktop()
  const service = runtime({ ...ports, actionCatalog: () => rules }, connection)
  async function summary() {
    const ready = await service.prepare(call, { method: 'getCapabilities', params: {} }, signal)
    if (ready.kind !== 'read') throw Error(JSON.stringify(ready))
    const result = await service.invokeOnce(call, proof(ready), signal)
    if (!('methods' in result)) throw Error('expected capabilities')
    return result.methods
  }
  try {
    probe.change({ permissions: { accessibility: false, screenRecording: false } })
    expect(await summary()).toEqual(['getCapabilities', 'getActionSchema'])
    state.facts.admitted = ['getCapabilities']
    expect(await summary()).toEqual(['getCapabilities'])
  } finally {
    await service.close()
  }
})
