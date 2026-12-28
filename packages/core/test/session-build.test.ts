import { presetDefaults } from '@agnes/core-common/step/preset'
import { MemoryStorage } from '@agnes/core-ledger/log/memory-storage'
import type { SessionStart } from '@agnes/protocol'
import { expect, it } from 'vitest'
import { contextStartRow } from '../src/context-session-open.js'
import { Kernel } from '../src/kernel.js'
import { defaultLoops } from '../testkit/loops.js'
import { fakeProvider, textTurn } from './helpers/fake-provider.js'
import { fakeSeams } from './helpers/fake-seams.js'
import { actor, noTimers, testFsOps } from './helpers/open-session.js'

const build = { commit: 'a'.repeat(40), platform: { os: 'linux', arch: 'x64' } }
const sessionOpts = { actor, resolvedProfileHash: 'h1', cwd: '/w', writerRunId: 'r1' }

function kernelOptions(
  storage: MemoryStorage,
  over: Partial<Parameters<typeof Kernel.create>[0]> = {},
): Parameters<typeof Kernel.create>[0] {
  return {
    loops: defaultLoops(),
    storage,
    seams: fakeSeams(),
    provider: fakeProvider([textTurn('ok')]),
    contract: { contract_id: null, parser_version: '1' },
    preset: presetDefaults(),
    fsOps: testFsOps(),
    netFetch: async () => new Response(''),
    timers: noTimers,
    clock: () => 1_757_203_200_000,
    ...over,
  }
}

const ownStart = async (storage: MemoryStorage, key: string) =>
  (await storage.scan(key, { type: 'session/start', limit: 10 }))
    .map((row) => row.data as SessionStart)
    .find((data) => data.key === key)

it('names the build in the first row of a session and of a fork of it', async () => {
  const storage = new MemoryStorage()
  const kernel = await Kernel.create(kernelOptions(storage, { build }))
  const parent = await kernel.session('parent', sessionOpts)
  expect(await ownStart(storage, 'parent')).toMatchObject(build)

  await kernel.session('fork', {
    ...sessionOpts,
    writerRunId: 'r2',
    parent: { key: 'parent', boundarySeq: parent.lastSeq },
  })
  expect(await ownStart(storage, 'fork')).toMatchObject({ parent: { key: 'parent' }, ...build })
  await kernel.close()
})

it('leaves the build out when the host does not know it', async () => {
  const storage = new MemoryStorage()
  const kernel = await Kernel.create(kernelOptions(storage))
  await kernel.session('plain', sessionOpts)
  const start = await ownStart(storage, 'plain')
  expect(start).toBeDefined()
  expect(start).not.toHaveProperty('commit')
  expect(start).not.toHaveProperty('platform')
  await kernel.close()
})

it('names the build in the first row of a session with a context pipeline', async () => {
  const options = kernelOptions(new MemoryStorage(), { build })
  const loop = { id: 'agnes.default', version: '1.0.0' }
  expect(await contextStartRow('v2', sessionOpts, presetDefaults(), loop, options)).toMatchObject(build)
  const { build: _unknown, ...without } = options
  expect(await contextStartRow('v2', sessionOpts, presetDefaults(), loop, without)).not.toHaveProperty(
    'commit',
  )
})
