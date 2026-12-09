import { knownModel } from '@agnes/ai'
import type { ConfigModel, ModelRecord } from '@agnes/protocol'
import { expect, it, vi } from 'vitest'
import { catalogueRecords, dynamicCatalogues } from '../src/configuration-dynamic.js'

const scope = {
  provider: 'deepseek',
  account: 'a',
  endpoint: 'https://example.invalid/v1',
  key: 'sample',
  revision: 1,
}
const list = {
  ids: ['model'],
  inputs: { model: ['text', 'image'] as const },
  contextWindows: { model: 8192 },
}
const current = async () => true
function pendingList() {
  let resolve!: (value: { ids: string[] }) => void
  const promise = new Promise<{ ids: string[] }>((r) => {
    resolve = r
  })
  return { resolve, promise }
}

it('applies a recovered read even after an unrelated revision and retries a pending activation', async () => {
  const cache = dynamicCatalogues(() => true, knownModel),
    activate = vi.fn().mockRejectedValueOnce({ code: 'CONFIG_APPLY_PENDING' }).mockResolvedValue(undefined)
  const refresh = (revision: number, changed?: () => Promise<void>) =>
    cache.refresh({ ...scope, revision }, async () => list, current, [], [], true, changed)
  await refresh(1)
  expect(
    (
      await cache.installed({ ...scope, revision: 2 }, () => {
        throw Error('unexpected probe')
      })
    )[0]?.id,
  ).toBe('model')
  await refresh(2, activate)
  await refresh(2, activate)
  await refresh(2, activate)
  expect(activate).toHaveBeenCalledTimes(2)
  expect(await cache.installed({ ...scope, key: 'other' }, async () => {})).toEqual([])
})

it.each([true, false])(
  'cold installed readers join the newer test, old response first %s',
  async (oldFirst) => {
    const cache = dynamicCatalogues(() => true, knownModel),
      old = pendingList(),
      fresh = pendingList()
    const load = () => cache.refresh(scope, () => old.promise, current, [], [], true)
    const first = cache.installed(scope, load),
      second = cache.installed(scope, load)
    const replacement = cache.refresh(scope, () => fresh.promise, current, [], [], true)
    if (oldFirst) {
      old.resolve({ ids: ['old'] })
      await Promise.resolve()
    }
    fresh.resolve({ ids: ['new'] })
    await replacement
    if (!oldFirst) old.resolve({ ids: ['old'] })
    for (const result of await Promise.all([first, second])) expect(result.map((m) => m.id)).toEqual(['new'])
  },
)

it('retains migrated text overrides across refreshes while discarding a context default below a raised minimum', async () => {
  const cache = dynamicCatalogues(() => true, knownModel)
  const legacy: ConfigModel = {
    id: 'model',
    name: 'model',
    input: ['text'],
    defaultSettings: { contextWindow: 1024 },
  }
  const run = (saved: ConfigModel[]) => cache.refresh(scope, async () => list, current, [], saved, false)
  const first = await run([legacy])
  expect(first.models[0]).toMatchObject({ input: ['text'], inputUserOverride: true, maxTokens: 8192 })
  expect(first.models[0]).not.toHaveProperty('defaultSettings')
  expect((await run(first.models)).models).toEqual(first.models)
  expect((await run([])).models[0]).toMatchObject({ input: ['text', 'image'] })
})

it('uses known defaults for a newly discovered model while honoring reported input', async () => {
  const id = 'glm-5.3'
  const cache = dynamicCatalogues(() => true, knownModel)
  const listing = await cache.refresh(scope, async () => ({ ids: [id] }), current, [], [], false)
  expect(listing.models[0]).toMatchObject({ input: ['text', 'image'], maxTokens: 131_072 })
  const narrowed = await cache.refresh(
    scope,
    async () => ({ ids: [id], inputs: { [id]: ['text'] } }),
    current,
    [],
    [],
    false,
  )
  const entry = { id: 'deepseek', api: 'openai-completions', baseUrl: scope.endpoint }
  expect(catalogueRecords(entry, 'api-key', narrowed.models, [], knownModel)[0]?.record).toMatchObject({
    input: ['text'],
    thinkingReplay: 'native',
  })
})

it('requires exact billing endpoint and protocol for static and dynamic reviewed rates, including free tariffs', () => {
  for (const id of ['openai', 'deepseek']) {
    const entry = { id, baseUrl: scope.endpoint, api: 'openai-completions' }
    const reviewed = {
      id: 'm',
      name: 'M',
      api: entry.api,
      baseUrl: entry.baseUrl,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    } as ModelRecord
    const records = (override: Partial<typeof entry>) =>
      catalogueRecords(
        { ...entry, ...override },
        'api-key',
        [{ id: 'm', name: 'M' }],
        [reviewed],
        knownModel,
      )[0]!.record
    expect(records({}).pricingUnknown).toBeUndefined()
    expect(records({ api: 'anthropic-messages' }).pricingUnknown).toBe(true)
    expect(records({ baseUrl: 'https://relay.invalid/v1' }).pricingUnknown).toBe(true)
  }
})

it('follows all superseding generations before completing a cold three-way installed read', async () => {
  const cache = dynamicCatalogues(() => true, knownModel)
  const [a, b, c] = [pendingList(), pendingList(), pendingList()] as const
  const refresh = (p: ReturnType<typeof pendingList>) =>
    cache.refresh(scope, () => p.promise, current, [], [], true)
  const cold = cache.installed(scope, () => refresh(a))
  const middle = refresh(b).catch((e) => e.code)
  a.resolve({ ids: ['A'] })
  await new Promise<void>((resolve) => setImmediate(resolve))
  const latest = refresh(c)
  b.resolve({ ids: ['B'] })
  expect(await middle).toBe('CONFIG_REVISION_CONFLICT')
  let settled = false
  void cold.then(() => {
    settled = true
  })
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(settled).toBe(false)
  c.resolve({ ids: ['C'] })
  await latest
  expect((await cold).map((m) => m.id)).toEqual(['C'])
})
it('retries an unchanged saved catalogue until its activation succeeds', async () => {
  const cache = dynamicCatalogues(() => true, knownModel)
  const probe = (changed?: () => Promise<void>) =>
    cache.refresh(scope, async () => list, current, [], [], true, changed)
  const { models } = await probe()
  const ack = cache.saved(scope, models)
  const apply = vi.fn().mockRejectedValueOnce({ code: 'CONFIG_APPLY_PENDING' }).mockResolvedValue(undefined)
  await probe(apply)
  await probe(apply)
  await probe(apply)
  expect(apply).toHaveBeenCalledTimes(2)
  const newer = cache.saved(scope, models)
  ack()
  await probe(apply)
  newer()
  await probe(apply)
  expect(apply).toHaveBeenCalledTimes(3)
})
