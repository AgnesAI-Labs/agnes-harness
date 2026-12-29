import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseSemver } from '@agnes/extension-api'
import { afterEach, expect, it, vi } from 'vitest'
import { CHANNEL_SUITE_COLLECTION_ID, projectCommunitySnapshot } from '../src/packages/community-catalog.js'
import { openCommunityDiscovery } from '../src/packages/community-discovery.js'
import { COMMUNITY_INDEX_URL, indexedCommunityCatalog } from '../src/packages/community-index.js'

/**
 * Fake timers and the clock of `Date`, but not the monotonic clocks (`performance`, `hrtime`). On Windows a cache write
 * the destination refuses retries for 100 ms by `performance.now()` (see `replacePublishedFileSync`); a faked one never
 * advances while the write spins, so the 'storage' case below, whose cache path is a directory, would never return.
 */
const fakeTimers = () =>
  vi.useFakeTimers({
    toFake: [
      'setTimeout',
      'clearTimeout',
      'setImmediate',
      'clearImmediate',
      'setInterval',
      'clearInterval',
      'Date',
    ],
  })
const directories: string[] = []
const owners: Awaited<ReturnType<typeof openCommunityDiscovery>>[] = []
afterEach(async () => {
  for (const owner of owners.splice(0)) await owner.close()
  vi.useRealTimers()
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})
const entry = (url = 'https://github.com/example/plugin-1', name = '@example/plugin') => ({
  name,
  title: { en: 'Plugin', 'zh-cn': '插件' },
  description: { en: '<script>not markup</script>', 'zh-cn': '简介' },
  author: 'Example Author',
  repository: { url },
  versions: [{ version: '1.0.0', source: { type: 'git', url, commit: 'a'.repeat(40) } }],
})
const fixtureSource = {
  type: 'git' as const,
  ref: `git:https://github.com/example/plugin-1.git#${'a'.repeat(40)}`,
}
const index = (plugins: unknown[] = [entry()]) => ({ format: 1, plugins })
async function setup(fetcher: typeof fetch = async () => Response.json(index()), config?: unknown) {
  const directory = await mkdtemp(join(tmpdir(), 'agh-community-'))
  directories.push(directory)
  if (config !== undefined)
    await writeFile(join(directory, 'community-discovery.json'), JSON.stringify(config))
  const network = vi.fn<typeof fetch>(async (url, init) => {
    expect(String(url)).toBe(COMMUNITY_INDEX_URL)
    expect(init?.redirect).toBe('error')
    return fetcher(url, init)
  })
  const owner = await openCommunityDiscovery({ directory, fetch: network, random: () => 0 })
  owners.push(owner)
  return { owner, directory, network }
}

it('uses only the index selection for host and community picks and clears it on omission', async () => {
  const host = 'official:@agnes/conversation-ui'
  const extra = `official:@future/${'a'.repeat(206)}`
  const base = index([entry()])
  const order = [host, '@example/plugin', extra, 'official:sample']
  expect(indexedCommunityCatalog(base).featured).toBeUndefined()
  for (const featured of [[], null, 1, [host, host], ['official:'], ['official:@bad/../x'], [`${extra}x`]])
    expect(indexedCommunityCatalog({ ...base, metadata: { featured } }).featured).toBeUndefined()
  fakeTimers()
  let data: unknown = { ...base, metadata: { sortKeys: {} } }
  const { owner } = await setup(async () => Response.json(data))
  expect((await owner.refresh()).featured).toBeUndefined()
  for (const featured of [order, [], [...order].reverse(), undefined]) {
    vi.setSystemTime(Date.now() + 11_000)
    data = featured ? { ...base, metadata: { featured } } : base
    expect((await owner.refresh()).featured).toEqual(featured?.length ? featured : undefined)
  }
})

it('keeps uncapped editorial order across refresh and restart, gated by wire version', async () => {
  const plugins = Array.from({ length: 101 }, (_, i) =>
    entry(`https://github.com/example/p-${i}`, `@example/p-${i}`),
  )
  const order = plugins.map((row) => row.name).reverse()
  fakeTimers()
  let featured: unknown = order
  const { owner, directory, network } = await setup(async () =>
    Response.json({ ...index(plugins), metadata: { featured } }),
  )
  const first = await owner.refresh()
  expect(first.featured).toEqual(order)
  expect(first.items.map((row) => row.id)).toEqual([...order].reverse())
  for (const version of [2, 3] as const)
    expect(projectCommunitySnapshot(first, version)).not.toHaveProperty('featured')
  expect(projectCommunitySnapshot(first, 4).featured).toEqual(order)
  await owner.close()
  const reloaded = await openCommunityDiscovery({ directory, fetch: network })
  owners.push(reloaded)
  expect(reloaded.read().featured).toEqual(order)
  for (featured of [[], 'all', [order[0], order[0]], [order[0], 'unknown'], [null]]) {
    vi.setSystemTime(Date.now() + 11_000)
    const next = await reloaded.refresh()
    expect(next.state).toBe('ready')
    expect(next.featured).toBeUndefined()
    expect(next.items).toHaveLength(plugins.length)
  }
})

it('overlays complete local pins offline and across official refresh and cache reuse', async () => {
  fakeTimers()
  const upstream = {
    ...entry(),
    versions: [{ ...entry().versions[0], provides: ['channel'] }],
  }
  const other = entry('https://github.com/example/other', '@example/other')
  const fork = entry('https://github.com/fork/plugin')
  const localOnly = entry('https://github.com/fork/local-only', '@example/local-only')
  const overrides = [fork, localOnly].map((row) => ({
    ...row,
    versions: row.versions.map((release) => ({
      ...release,
      version: '1.1.0',
      provides: ['channel'],
      source: { ...release.source, commit: 'b'.repeat(40) },
    })),
  }))
  let online = false
  const { owner, directory, network } = await setup(
    async () =>
      online
        ? Response.json({ ...index([other, upstream]), metadata: { featured: [upstream.name, other.name] } })
        : new Response('', { status: 503 }),
    { overrides },
  )
  const localPin = {
    version: '1.1.0',
    source: { type: 'git', ref: `git:https://github.com/fork/plugin.git#${'b'.repeat(40)}` },
  }
  expect(owner.read()).toMatchObject({ state: 'pending', totalReported: 2 })
  expect(network).not.toHaveBeenCalled()
  owner.start()
  await vi.advanceTimersByTimeAsync(10_000)
  await vi.waitFor(() => expect(owner.read().state).toBe('failed'))
  expect(projectCommunitySnapshot(owner.read(), 2).items[0]?.versions).toEqual([localPin])
  online = true
  await vi.advanceTimersByTimeAsync(60_000)
  await vi.waitFor(() => expect(owner.read().state).toBe('ready'))
  const reviewed = owner.read()
  expect(reviewed.totalReported).toBe(3)
  expect(reviewed.featured).toEqual([other.name])
  expect(reviewed.items.map((row) => row.fullName)).toEqual([
    'example/other',
    'fork/plugin',
    'fork/local-only',
  ])
  expect(projectCommunitySnapshot(reviewed, 2).items[1]?.versions).toEqual([localPin])
  expect(projectCommunitySnapshot(reviewed, 3).items[1]?.versions).toEqual([
    { ...localPin, provides: ['channel'], compatibility: { kind: 'undeclared' } },
  ])
  expect(reviewed.collections?.find((row) => row.id === CHANNEL_SUITE_COLLECTION_ID)?.memberIds).toEqual([
    fork.name,
    localOnly.name,
  ])
  const cache = JSON.parse(await readFile(join(directory, 'community-discovery-cache.json'), 'utf8'))
  expect(cache.snapshot.items.map((row: { fullName: string }) => row.fullName)).toEqual([
    'example/other',
    'example/plugin-1',
  ])
  await owner.close()
  const reopened = await openCommunityDiscovery({ directory, fetch: network, random: () => 0 })
  owners.push(reopened)
  expect(reopened.read()).toEqual(reviewed)
  expect(network).toHaveBeenCalledTimes(2)
})

it('fakes the timers these cases advance, but not the monotonic clock a bounded synchronous retry waits by', () => {
  fakeTimers()
  const start = performance.now()
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5)
  expect(performance.now()).toBeGreaterThan(start)
})

it('restores v4 offline, synchronizes once, and keeps facts rather than verdicts in v5', async () => {
  fakeTimers()
  const candidate = entry()
  const updated = index([
    {
      ...candidate,
      versions: candidate.versions.map((version) => ({
        ...version,
        provides: ['tool', 'skills'],
        publishTimestamp: 1795593000,
        engines: { agh: ' >=1.2.3-rc.1 <2.0.0 ' },
      })),
    },
  ])
  const { owner: unused, directory, network } = await setup(async () => Response.json(updated))
  await unused.close()
  const cache = join(directory, 'community-discovery-cache.json')
  const oldVersion = { version: '1.0.0', source: fixtureSource }
  const legacy = {
    state: 'ready',
    lastSuccessAt: new Date(Date.now() - 1000).toISOString(),
    nextAttemptAt: new Date(Date.now() + 10_000).toISOString(),
    error: null,
    totalReported: 1,
    items: [{ id: 'old', fullName: 'example/plugin-1', description: '', versions: [oldVersion] }],
  }
  await writeFile(
    cache,
    JSON.stringify({ version: 4, fingerprint: `index-v4|${COMMUNITY_INDEX_URL}`, snapshot: legacy }),
  )
  const owner = await openCommunityDiscovery({ directory, fetch: network, random: () => 0 })
  owners.push(owner)
  expect(owner.read()).toEqual(legacy)
  const installed = parseSemver('1.2.3-rc.2+build.9')
  expect(projectCommunitySnapshot(owner.read(), 2)).toEqual(legacy)
  expect(projectCommunitySnapshot(owner.read(), 3, installed).items[0]?.versions).toEqual([
    { ...oldVersion, compatibility: { kind: 'unknown' } },
  ])
  expect(network).not.toHaveBeenCalled()
  owner.start()
  owner.start()
  await vi.advanceTimersByTimeAsync(1500)
  await vi.waitFor(() => expect(owner.read().items[0]?.id).toBe('@example/plugin'))
  expect(network).toHaveBeenCalledOnce()
  const snapshot = owner.read()
  expect(snapshot.items).toMatchObject([
    {
      id: '@example/plugin',
      name: '@example/plugin',
      fullName: 'example/plugin-1',
      author: 'Example Author',
      summary: { en: '<script>not markup</script>', 'zh-cn': '简介' },
      versions: [
        {
          version: '1.0.0',
          source: fixtureSource,
          provides: ['tool', 'skills'],
          publishTimestamp: 1795593000,
          aghEngine: { kind: 'range', range: '>=1.2.3-rc.1 <2.0.0' },
        },
      ],
    },
  ])
  expect(snapshot.items[0]).not.toHaveProperty('stars')
  snapshot.items.length = 0
  expect(owner.read().items).toHaveLength(1)
  const recorded = JSON.parse(await readFile(cache, 'utf8'))
  expect(recorded).toEqual({
    version: 6,
    fingerprint: `index-v6|${COMMUNITY_INDEX_URL}`,
    snapshot: owner.read(),
  })
  expect(recorded.snapshot.items[0].versions[0]).not.toHaveProperty('compatibility')
  await owner.close()
  const reloaded = await openCommunityDiscovery({ directory, fetch: network, random: () => 0 })
  owners.push(reloaded)
  expect(reloaded.read().lastSuccessAt).toBe(snapshot.lastSuccessAt)
  expect(reloaded.read().items).toEqual(recorded.snapshot.items)
  expect(projectCommunitySnapshot(reloaded.read(), 2).items[0]?.versions).toEqual([oldVersion])
  const range = '>=1.2.3-rc.1 <2.0.0'
  for (const [release, kind] of [
    [installed, 'declared-compatible'],
    [parseSemver('2.0.0'), 'incompatible'],
    [null, 'unknown'],
  ] as const) {
    expect(projectCommunitySnapshot(reloaded.read(), 3, release).items[0]?.versions).toEqual([
      {
        ...oldVersion,
        provides: ['tool', 'skills'],
        publishTimestamp: 1795593000,
        compatibility: { kind, range },
      },
    ])
  }
  const before = network.mock.calls.length
  reloaded.start()
  await vi.advanceTimersByTimeAsync(1000)
  expect(network.mock.calls).toHaveLength(before)
  await vi.advanceTimersByTimeAsync(6 * 3600_000)
  await vi.waitFor(() => expect(network).toHaveBeenCalledTimes(before + 1))
})

it('drops malformed per-version hints without dropping the selected release or its fixed source', async () => {
  fakeTimers()
  const candidate = entry()
  const badTimes = [0, -1, 253402300800, 1795593000000, '1795593000', 1.5]
  const badTypes = [undefined, [], ['tool', 'other'], ['tool', 'tool'], 'skills', null]
  const badEngines = [
    null,
    [],
    { agh: '' },
    { agh: 1 },
    { agh: '^1.0.0 || *' },
    { agh: ` ${' '.repeat(500)}*` },
  ]
  const mixed = index([
    {
      ...candidate,
      versions: candidate.versions.flatMap((version) => [
        { ...version, publishTimestamp: 1, provides: ['service'], engines: { node: '>=24' } },
        { ...version, version: '2.0.0', publishTimestamp: 253402300799, engines: { agh: '*' } },
        ...badTimes.map((publishTimestamp, i) => ({
          ...version,
          version: `3.0.${i}`,
          publishTimestamp,
          provides: badTypes[i],
          engines: badEngines[i],
        })),
      ]),
    },
  ])
  const { owner, network } = await setup(async () => Response.json(mixed))
  owner.start()
  await vi.advanceTimersByTimeAsync(10_000)
  await vi.waitFor(() => expect(owner.read().state).toBe('ready'))
  expect(projectCommunitySnapshot(owner.read(), 3, parseSemver('2.0.0-pre')).items[0]?.versions).toEqual([
    {
      version: '1.0.0',
      source: fixtureSource,
      publishTimestamp: 1,
      provides: ['service'],
      compatibility: { kind: 'undeclared' },
    },
    {
      version: '2.0.0',
      source: fixtureSource,
      publishTimestamp: 253402300799,
      compatibility: { kind: 'declared-compatible', range: '*' },
    },
    ...badTimes.map((_, i) => ({
      version: `3.0.${i}`,
      source: fixtureSource,
      compatibility: { kind: 'unknown' },
    })),
  ])
  expect(network).toHaveBeenCalledOnce()
})

it('retains the previous complete snapshot on failure and respects server retry delay', async () => {
  fakeTimers()
  let limited = false
  const { owner, network } = await setup(async () =>
    limited ? new Response('', { status: 429, headers: { 'retry-after': '3600' } }) : Response.json(index()),
  )
  owner.start()
  await vi.advanceTimersByTimeAsync(10_000)
  await vi.waitFor(() => expect(owner.read().state).toBe('ready'))
  const original = owner.read()
  limited = true
  await vi.advanceTimersByTimeAsync(6 * 3600_000)
  await vi.waitFor(() => expect(owner.read().state).toBe('failed'))
  expect(owner.read()).toMatchObject({
    items: original.items,
    lastSuccessAt: original.lastSuccessAt,
    error: 'rate-limit',
  })
  const before = network.mock.calls.length
  await vi.advanceTimersByTimeAsync(30 * 60_000)
  expect(network.mock.calls).toHaveLength(before)
  await owner.close()
  await vi.advanceTimersByTimeAsync(24 * 3600_000)
  expect(network.mock.calls).toHaveLength(before)
})

it.each([
  'disabled',
  'invalid',
  'invalid-override',
  'legacy-topic',
  'legacy-disabled',
  'corrupt-cache',
  'invalid-v5-cache',
  'legacy-cache',
  'empty',
  'storage',
] as const)('handles %s without executing repository code', async (mode) => {
  fakeTimers()
  const { owner: unused, directory } = await setup()
  await unused.close()
  const configurations: Partial<Record<typeof mode, unknown>> = {
    disabled: { enabled: false, overrides: [entry()] },
    invalid: { topics: ['secret-topic'] },
    'invalid-override': {
      overrides: [{ ...entry(), repository: { url: 'https://github.com/fork/plugin' } }],
    },
    'legacy-topic': { topics: ['agh-plugin', 'dsh-plugin'] },
    'legacy-disabled': { enabled: false, topics: ['agh-plugin', 'dsh-plugin'] },
  }
  const config = configurations[mode]
  if (config) await writeFile(join(directory, 'community-discovery.json'), JSON.stringify(config))
  if (mode === 'corrupt-cache') await writeFile(join(directory, 'community-discovery-cache.json'), 'not JSON')
  if (mode === 'legacy-cache')
    await writeFile(
      join(directory, 'community-discovery-cache.json'),
      JSON.stringify({
        version: 2,
        fingerprint: 'agh-plugin',
        snapshot: { ...unused.read(), items: [{ id: 1, fullName: 'unlisted/plugin', description: '' }] },
      }),
    )
  if (mode === 'invalid-v5-cache')
    await writeFile(
      join(directory, 'community-discovery-cache.json'),
      JSON.stringify({
        version: 5,
        fingerprint: `index-v5|${COMMUNITY_INDEX_URL}`,
        snapshot: {
          ...unused.read(),
          state: 'ready',
          totalReported: 1,
          items: [
            {
              id: 'unlisted/plugin',
              fullName: 'unlisted/plugin',
              description: '',
              versions: [
                {
                  version: '1.0.0',
                  source: fixtureSource,
                  aghEngine: { kind: 'range', range: '^1.0.0' },
                  compatibility: { kind: 'declared-compatible', range: '^1.0.0' },
                },
              ],
            },
          ],
        },
      }),
    )
  if (mode === 'storage') await mkdir(join(directory, 'community-discovery-cache.json'))
  const network = vi.fn<typeof fetch>(async () => Response.json(index(mode === 'empty' ? [] : undefined)))
  const owner = await openCommunityDiscovery({ directory, fetch: network, random: () => 0 })
  owners.push(owner)
  expect(owner.read().items).toEqual([])
  owner.start()
  await vi.advanceTimersByTimeAsync(10_000)
  if (['disabled', 'invalid', 'invalid-override', 'legacy-disabled'].includes(mode)) {
    expect(network).not.toHaveBeenCalled()
    expect(owner.read()).toMatchObject({
      state: 'disabled',
      error: mode === 'invalid' || mode === 'invalid-override' ? 'configuration' : null,
    })
  } else {
    await vi.waitFor(() => expect(owner.read().state).toBe(mode === 'storage' ? 'failed' : 'ready'))
    if (mode === 'empty' || mode === 'storage') expect(owner.read().items).toEqual([])
    else expect(owner.read().items).toHaveLength(1)
    if (config)
      expect(JSON.parse(await readFile(join(directory, 'community-discovery.json'), 'utf8'))).toEqual(config)
  }
})

it.each(['network', 'rate-limit', 'oversized', 'bad-json'] as const)(
  'fails closed without a cache when the index has a %s failure',
  async (failure) => {
    fakeTimers()
    let limitedAt = 0
    const { owner } = await setup(async () => {
      if (failure === 'network') return new Response('', { status: 503 })
      if (failure === 'rate-limit') {
        limitedAt = Date.now()
        return new Response('', { status: 429, headers: { 'retry-after': '3600' } })
      }
      return new Response(failure === 'oversized' ? 'x'.repeat(2 * 1024 * 1024 + 1) : 'not JSON')
    })
    owner.start()
    await vi.advanceTimersByTimeAsync(10_000)
    await vi.waitFor(() => expect(owner.read().state).toBe('failed'))
    expect(owner.read()).toMatchObject({
      items: [],
      lastSuccessAt: null,
      error: ['oversized', 'bad-json'].includes(failure) ? 'invalid-data' : failure,
    })
    if (failure === 'rate-limit')
      expect(Date.parse(owner.read().nextAttemptAt ?? '')).toBeGreaterThanOrEqual(limitedAt + 3600_000)
  },
)

it('cancels an in-flight index response and never publishes after the owner closes', async () => {
  fakeTimers()
  let cancelled = false
  const { owner, directory } = await setup(
    async (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => {
            cancelled = true
            reject(init.signal?.reason)
          },
          { once: true },
        )
      }),
  )
  owner.start()
  await vi.advanceTimersByTimeAsync(10_000)
  expect(owner.read().state).toBe('syncing')
  await owner.close()
  expect(cancelled).toBe(true)
  expect(owner.read().lastSuccessAt).toBeNull()
  await expect(readFile(join(directory, 'community-discovery-cache.json'))).rejects.toMatchObject({
    code: 'ENOENT',
  })
})

it.each([
  [1101, 0],
  [300, 2000],
  [600, 2000],
])('retains all %i entries with %i-character summaries across refresh and restart', async (size, length) => {
  fakeTimers()
  let listed = Array.from({ length: size }, (_, i) => ({
    ...entry(`https://github.com/example/plugin-${i}`, `@example/plugin-${i}`),
    ...(length ? { description: 'x'.repeat(length) } : {}),
  }))
  const { owner, directory } = await setup(async () => Response.json(index(listed)))
  owner.start()
  await vi.advanceTimersByTimeAsync(10_000)
  await vi.waitFor(() => expect(owner.read().state).toBe('ready'))
  expect(owner.read().items).toHaveLength(size)
  expect(owner.read().totalReported).toBe(size)
  const restarted = await openCommunityDiscovery({ directory, random: () => 0 })
  owners.push(restarted)
  expect(restarted.read().items).toEqual(owner.read().items)
  listed = [entry('https://github.com/Example/plugin-1.git/')]
  await vi.advanceTimersByTimeAsync(6 * 3600_000)
  await vi.waitFor(() => expect(owner.read().items).toHaveLength(1))
  expect(owner.read().items[0]?.fullName).toBe('example/plugin-1')
  listed = []
  await vi.advanceTimersByTimeAsync(6 * 3600_000)
  await vi.waitFor(() => expect(owner.read()).toMatchObject({ totalReported: 0, items: [] }))
})

it.each([
  { format: 2, plugins: [entry()] },
  { format: 1 },
  index([entry('https://github.com.attacker.example/example/plugin-1')]),
  index([entry('https://github.com/example/plugin-1?other=1')]),
  index([entry('https://user:password@github.com/example/plugin-1')]),
  index([entry(), entry()]),
  index([{ ...entry(), versions: [...entry().versions, ...entry().versions] }]),
  index([{ ...entry(), versions: [] }]),
  index([{ ...entry(), author: { name: 'unsupported' } }]),
  index([{ ...entry(), description: { en: 42 } }]),
  index([
    {
      ...entry(),
      versions: [
        {
          version: '1.0.0',
          source: { type: 'git', url: 'https://github.com/other/plugin', commit: 'a'.repeat(40) },
        },
      ],
    },
  ]),
  index([
    {
      ...entry(),
      versions: [
        {
          version: '1.0.0',
          source: { type: 'git', url: 'https://github.com/example/plugin-1', commit: 'main' },
        },
      ],
    },
  ]),
])('rejects malformed index identity and retains the latest complete snapshot: %j', async (body) => {
  fakeTimers()
  let valid = true
  const { owner, network } = await setup(async () => Response.json(valid ? index() : body))
  owner.start()
  await vi.advanceTimersByTimeAsync(10_000)
  await vi.waitFor(() => expect(owner.read().state).toBe('ready'))
  const { items, lastSuccessAt } = owner.read()
  valid = false
  await vi.advanceTimersByTimeAsync(6 * 3600_000)
  await vi.waitFor(() => expect(owner.read().state).toBe('failed'))
  expect(owner.read()).toMatchObject({ error: 'invalid-data', lastSuccessAt, items })
  expect(network).toHaveBeenCalledTimes(2)
})

it('projects a logical channel-suite collection from format-1 indexes without collections while preserving v2 compatibility', async () => {
  fakeTimers()
  const channelEntry = (slug: string, name: string, author = 'Channel Author') => ({
    ...entry(`https://github.com/acme/${slug}`, name),
    author,
    versions: [
      {
        version: '1.0.0',
        source: { type: 'git', url: `https://github.com/acme/${slug}`, commit: 'b'.repeat(40) },
        provides: ['channel'],
        engines: { agh: '^1.0.0' },
      },
    ],
  })
  const rawIndex = index([
    channelEntry('channel-feishu', '@acme/channel-feishu'),
    channelEntry('channel-dingtalk', '@acme/channel-dingtalk'),
    channelEntry('community-telegram', '@community/channel-telegram', 'Community Dev'),
    entry('https://github.com/acme/search-tool', '@acme/search-tool'),
  ])

  const parsed = indexedCommunityCatalog(rawIndex)
  expect(parsed.items).toHaveLength(4)
  expect(parsed.collections).toEqual([
    expect.objectContaining({
      id: CHANNEL_SUITE_COLLECTION_ID,
      provides: ['channel'],
      memberIds: ['@acme/channel-feishu', '@acme/channel-dingtalk', '@community/channel-telegram'],
    }),
  ])

  const { owner } = await setup(async () => Response.json(rawIndex))
  owner.start()
  await vi.advanceTimersByTimeAsync(10_000)
  await vi.waitFor(() => expect(owner.read().state).toBe('ready'))

  const v3 = projectCommunitySnapshot(owner.read(), 3, parseSemver('1.2.0'))
  expect(v3.items.map((item) => item.id)).toEqual([
    '@acme/channel-feishu',
    '@acme/channel-dingtalk',
    '@community/channel-telegram',
    '@acme/search-tool',
  ])
  expect(v3.collections).toEqual([
    expect.objectContaining({
      id: CHANNEL_SUITE_COLLECTION_ID,
      provides: ['channel'],
      memberIds: ['@acme/channel-feishu', '@acme/channel-dingtalk', '@community/channel-telegram'],
    }),
  ])

  const v2 = projectCommunitySnapshot(owner.read(), 2)
  expect(v2).not.toHaveProperty('collections')
})

it('preserves valid declared collections, filters unknown members, and keeps third-party channel plugins listed equally', () => {
  const channelEntry = (slug: string, name: string) => ({
    ...entry(`https://github.com/acme/${slug}`, name),
    versions: [
      {
        version: '1.0.0',
        source: { type: 'git', url: `https://github.com/acme/${slug}`, commit: 'c'.repeat(40) },
        provides: ['channel'],
      },
    ],
  })
  const rawIndex = {
    format: 1,
    plugins: [
      channelEntry('channel-feishu', '@acme/channel-feishu'),
      channelEntry('channel-wecom', '@acme/channel-wecom'),
      channelEntry('community-slack', '@community/channel-slack'),
    ],
    collections: [
      {
        id: 'channel-suite',
        name: 'Official Messaging Channels',
        description: 'Curated IM connectors.',
        provides: ['channel'],
        memberIds: ['@acme/channel-feishu', '@acme/channel-wecom', '@ghost/missing-channel'],
        curated: true,
      },
      {
        id: 'empty-after-filter',
        name: 'Ghost Suite',
        provides: ['channel'],
        memberIds: ['@ghost/only-missing'],
      },
      {
        id: 'INVALID ID!',
        name: 'Bad',
        provides: ['channel'],
        memberIds: ['@acme/channel-feishu'],
      },
    ],
  }
  const parsed = indexedCommunityCatalog(rawIndex)
  expect(parsed.items.map((item) => item.id)).toEqual([
    '@acme/channel-feishu',
    '@acme/channel-wecom',
    '@community/channel-slack',
  ])
  expect(parsed.collections).toEqual([
    {
      id: 'channel-suite',
      name: 'Official Messaging Channels',
      description: 'Curated IM connectors.',
      provides: ['channel'],
      memberIds: ['@acme/channel-feishu', '@acme/channel-wecom'],
      curated: true,
    },
  ])
})

it('truncates declared collections with >64 valid members instead of dropping them, and scans all versions for synthesized channel-suite', () => {
  const plugins = Array.from({ length: 70 }, (_, i) => ({
    ...entry(`https://github.com/acme/plug-${i}`, `@acme/plug-${i}`),
    versions:
      i === 0
        ? [
            {
              version: '2.0.0',
              source: { type: 'git', url: `https://github.com/acme/plug-${i}`, commit: 'd'.repeat(40) },
            },
            {
              version: '1.0.0',
              source: { type: 'git', url: `https://github.com/acme/plug-${i}`, commit: 'e'.repeat(40) },
              provides: ['channel'],
            },
          ]
        : [
            {
              version: '1.0.0',
              source: { type: 'git', url: `https://github.com/acme/plug-${i}`, commit: 'd'.repeat(40) },
            },
          ],
  }))
  const rawIndex = {
    format: 1,
    plugins,
    collections: [
      {
        id: 'big-suite',
        name: 'Big Collection',
        provides: ['tool'],
        memberIds: plugins.map((p) => p.name),
      },
    ],
  }
  const parsed = indexedCommunityCatalog(rawIndex)
  const big = parsed.collections?.find((c) => c.id === 'big-suite')
  expect(big).toBeDefined()
  expect(big?.memberIds).toHaveLength(64)

  // Plugin 0 declares provides: ['channel'] on versions[1] (not versions[0]) -> must appear in synthesized channel-suite.
  const channelSuite = parsed.collections?.find((c) => c.id === CHANNEL_SUITE_COLLECTION_ID)
  expect(channelSuite?.memberIds).toEqual(['@acme/plug-0'])

  const projected = projectCommunitySnapshot(
    {
      state: 'ready',
      lastSuccessAt: null,
      nextAttemptAt: null,
      error: null,
      totalReported: parsed.items.length,
      items: parsed.items,
      ...(parsed.collections ? { collections: parsed.collections } : {}),
    },
    3,
  )
  expect(projected.collections?.find((c) => c.id === CHANNEL_SUITE_COLLECTION_ID)?.memberIds).toEqual([
    '@acme/plug-0',
  ])
})

it('refreshes on demand with Cache-Control: no-cache, coalesces concurrent calls, enforces 10s cooldown, and preserves overrides', async () => {
  fakeTimers()
  const first = entry('https://github.com/example/plugin-1', '@example/plugin-1')
  const added = entry('https://github.com/example/plugin-2', '@example/plugin-2')
  const localOnly = entry('https://github.com/fork/local-only', '@example/local-only')
  let plugins = [first]
  let releaseConcurrent: (() => void) | undefined
  let holdNext = false
  const headersSeen: Array<Record<string, string>> = []
  const { owner, directory, network } = await setup(
    async (_url, init) => {
      headersSeen.push(Object.fromEntries(new Headers(init?.headers).entries()))
      if (holdNext) {
        holdNext = false
        await new Promise<void>((resolve) => {
          releaseConcurrent = resolve
        })
      }
      return Response.json(index(plugins))
    },
    { overrides: [localOnly] },
  )
  owner.start()
  await vi.advanceTimersByTimeAsync(10_000)
  await vi.waitFor(() => expect(owner.read().state).toBe('ready'))
  expect(network).toHaveBeenCalledTimes(1)
  expect(headersSeen[0]?.['cache-control']).toBeUndefined()
  expect(owner.read().items.map((item) => item.id)).toEqual(['@example/plugin-1', '@example/local-only'])

  plugins = [first, added]
  const syncedAt = Date.parse(owner.read().lastSuccessAt ?? '')
  await vi.advanceTimersByTimeAsync(Math.max(0, syncedAt + 9_999 - Date.now()))
  const cooled = await owner.refresh()
  expect(network).toHaveBeenCalledTimes(1)
  expect(cooled.items.map((item) => item.id)).toEqual(['@example/plugin-1', '@example/local-only'])

  await vi.advanceTimersByTimeAsync(Math.max(1, syncedAt + 10_000 - Date.now()))
  const refreshTime = Date.now()
  holdNext = true
  const p1 = owner.refresh()
  const p2 = owner.refresh()
  expect(network).toHaveBeenCalledTimes(2)
  releaseConcurrent?.()
  const [r1, r2] = await Promise.all([p1, p2])
  expect(headersSeen[1]?.['cache-control']).toBe('no-cache')
  expect(r1.items.map((item) => item.id)).toEqual([
    '@example/plugin-1',
    '@example/plugin-2',
    '@example/local-only',
  ])
  expect(r2).toEqual(r1)
  expect(Date.parse(r1.nextAttemptAt ?? '')).toBeGreaterThanOrEqual(refreshTime + 6 * 3600_000)
  const persisted = JSON.parse(await readFile(join(directory, 'community-discovery-cache.json'), 'utf8'))
  expect(persisted.snapshot.items.map((item: { id: string }) => item.id)).toEqual([
    '@example/plugin-1',
    '@example/plugin-2',
  ])
})

it('bypasses ordinary error backoff on manual refresh, respects rate-limit retryAt across restart, and stays fail-closed when disabled', async () => {
  fakeTimers()
  const first = entry('https://github.com/example/plugin-1', '@example/plugin-1')
  const recovered = entry('https://github.com/example/plugin-2', '@example/plugin-2')
  let mode: 'ok' | 'network' | 'invalid-data' | 'rate-limit' | 'recovered' = 'ok'
  const { owner, directory, network } = await setup(async () => {
    if (mode === 'network') return new Response('', { status: 503 })
    if (mode === 'invalid-data') return new Response('not JSON')
    if (mode === 'rate-limit') return new Response('', { status: 429, headers: { 'retry-after': '120' } })
    return Response.json(index(mode === 'recovered' ? [first, recovered] : [first]))
  })
  owner.start()
  await vi.advanceTimersByTimeAsync(10_000)
  await vi.waitFor(() => expect(owner.read().state).toBe('ready'))

  await vi.advanceTimersByTimeAsync(10_000)
  mode = 'network'
  const failedNet = await owner.refresh()
  expect(failedNet).toMatchObject({ state: 'failed', error: 'network' })
  expect(failedNet.items.map((item) => item.id)).toEqual(['@example/plugin-1'])

  mode = 'invalid-data'
  const failedData = await owner.refresh()
  expect(failedData).toMatchObject({ state: 'failed', error: 'invalid-data' })
  expect(failedData.items.map((item) => item.id)).toEqual(['@example/plugin-1'])

  mode = 'recovered'
  const afterRecovery = await owner.refresh()
  expect(afterRecovery).toMatchObject({ state: 'ready', error: null })
  expect(afterRecovery.items.map((item) => item.id)).toEqual(['@example/plugin-1', '@example/plugin-2'])

  await vi.advanceTimersByTimeAsync(10_000)
  mode = 'rate-limit'
  const limited = await owner.refresh()
  expect(limited).toMatchObject({ state: 'failed', error: 'rate-limit' })
  expect(limited.items.map((item) => item.id)).toEqual(['@example/plugin-1', '@example/plugin-2'])
  const callsAtLimit = network.mock.calls.length

  mode = 'recovered'
  await vi.advanceTimersByTimeAsync(60_000)
  expect((await owner.refresh()).error).toBe('rate-limit')
  expect(network).toHaveBeenCalledTimes(callsAtLimit)

  await owner.close()
  const reopenedNetwork = vi.fn<typeof fetch>(async () => Response.json(index([first, recovered])))
  const reopened = await openCommunityDiscovery({ directory, fetch: reopenedNetwork, random: () => 0 })
  owners.push(reopened)
  expect((await reopened.refresh()).error).toBe('rate-limit')
  expect(reopenedNetwork).not.toHaveBeenCalled()

  await vi.advanceTimersByTimeAsync(60_000)
  const unblocked = await reopened.refresh()
  expect(unblocked).toMatchObject({ state: 'ready', error: null })
  expect(reopenedNetwork).toHaveBeenCalledTimes(1)

  for (const config of [{ enabled: false }, { topics: ['secret-topic'] }]) {
    const disabled = await setup(async () => Response.json(index()), config)
    const result = await disabled.owner.refresh()
    expect(disabled.network).not.toHaveBeenCalled()
    expect(result.state).toBe('disabled')
  }
})

it('does not wedge manual refresh on a backward wall-clock jump and aligns in-memory rate-limit backoff with nextAttemptAt', async () => {
  const first = entry('https://github.com/example/plugin-1', '@example/plugin-1')
  const added = entry('https://github.com/example/plugin-2', '@example/plugin-2')
  let clock = 1_700_000_000_000
  let mode: 'first' | 'added' | 'network' | 'rate-limit-short' = 'first'
  const directory = await mkdtemp(join(tmpdir(), 'agh-community-'))
  directories.push(directory)
  const network = vi.fn<typeof fetch>(async () => {
    if (mode === 'network') return new Response('', { status: 503 })
    if (mode === 'rate-limit-short')
      return new Response('', { status: 429, headers: { 'retry-after': '60' } })
    return Response.json(index(mode === 'added' ? [first, added] : [first]))
  })
  const owner = await openCommunityDiscovery({
    directory,
    fetch: network,
    now: () => clock,
    random: () => 0,
  })
  owners.push(owner)

  const initial = await owner.refresh()
  expect(initial.items.map((item) => item.id)).toEqual(['@example/plugin-1'])
  expect(network).toHaveBeenCalledTimes(1)

  mode = 'added'
  clock -= 60_000
  const afterClockJump = await owner.refresh()
  expect(network).toHaveBeenCalledTimes(2)
  expect(afterClockJump.items.map((item) => item.id)).toEqual(['@example/plugin-1', '@example/plugin-2'])

  clock += 10_000
  mode = 'network'
  await owner.refresh()
  mode = 'rate-limit-short'
  const limited = await owner.refresh()
  expect(limited).toMatchObject({ state: 'failed', error: 'rate-limit' })
  const callsAtLimit = network.mock.calls.length
  const nextAttemptMs = Date.parse(limited.nextAttemptAt ?? '')
  expect(nextAttemptMs).toBe(clock + 300_000)

  mode = 'added'
  clock += 120_000
  expect((await owner.refresh()).error).toBe('rate-limit')
  expect(network).toHaveBeenCalledTimes(callsAtLimit)

  clock = nextAttemptMs
  const recovered = await owner.refresh()
  expect(recovered).toMatchObject({ state: 'ready', error: null })
  expect(network).toHaveBeenCalledTimes(callsAtLimit + 1)
})

it('projects reviewed showcases only in v4 and ignores invalid, duplicate and unlisted rows', async () => {
  const example = { id: entry().name, icon: 'code', zh: ['甲', '乙', '丙'], en: ['A', 'B', 'C'] }
  const showcases = [
    { ...example, id: 'unlisted' },
    { ...example, en: ['partial'] },
    { id: example.id, gallery: [{ thumb: '../etc', src: 'https://example.org' }] },
    example,
    { ...example, icon: 'send' },
  ]
  const data = { ...index(), metadata: { showcases } }
  const { owner } = await setup(async () => Response.json(data))
  const ready = await owner.refresh()
  expect(projectCommunitySnapshot(ready, 4).showcases).toEqual([example])
  for (const version of [2, 3] as const)
    expect(projectCommunitySnapshot(ready, version).showcases).toBeUndefined()
})

it('retains a gallery and its localized fallback without exposing the publishing marker', async () => {
  const example = {
    id: entry().name,
    icon: 'code',
    zh: ['甲', '乙', '丙'],
    en: ['A', 'B', 'C'],
    gallery: [{ thumb: 'a'.repeat(64), src: 'b'.repeat(64) }],
  }
  const showcases = [{ ...example, factoryDigest: 'f'.repeat(64) }]
  const { owner } = await setup(async () => Response.json({ ...index(), metadata: { showcases } }))
  expect(projectCommunitySnapshot(await owner.refresh(), 4).showcases).toEqual([example])
})

it.each([5, 6])('keeps v%i cache visible and refreshes pre-showcase formats promptly', async (version) => {
  fakeTimers()
  const { directory, owner } = await setup()
  const snapshot = await owner.refresh()
  await owner.close()
  const example = { id: entry().name, icon: 'code', zh: ['甲', '乙', '丙'], en: ['A', 'B', 'C'] }
  const network = vi.fn(async () => Response.json({ ...index(), metadata: { showcases: [example] } }))
  await writeFile(
    join(directory, 'community-discovery-cache.json'),
    JSON.stringify({ version, fingerprint: `index-v${version}|${COMMUNITY_INDEX_URL}`, snapshot }),
  )
  const next = await openCommunityDiscovery({ directory, fetch: network })
  owners.push(next)
  expect(next.read().items).toEqual(snapshot.items)
  next.start()
  await vi.advanceTimersByTimeAsync(1500)
  if (version === 6) {
    expect(network).not.toHaveBeenCalled()
    return
  }
  expect(network).toHaveBeenCalledTimes(1)
  await vi.waitFor(() => expect(next.read().showcases).toEqual([example]))
  expect(next.read().items).toEqual(snapshot.items)
})
