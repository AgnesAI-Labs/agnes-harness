import { setChildAgentAllowlist } from '@agnes/core-child-control/child/allowlist'
import { presetDefaults } from '@agnes/core-common/step/preset'
import { MemoryStorage } from '@agnes/core-ledger/log/memory-storage'
import type { ModelRecord } from '@agnes/protocol'
import { describe, expect, it } from 'vitest'
import { setChildModelScope } from '../src/child/model-scope.js'
import { Kernel } from '../src/kernel.js'
import { resolvedModelRecord } from '../src/step/model-tools.js'
import { noopHooks } from '../src/step/session.js'
import { defaultLoops } from '../testkit/loops.js'
import { fakeProvider, textTurn } from './helpers/fake-provider.js'
import { fakeSeams } from './helpers/fake-seams.js'
import { actor, noTimers, testFsOps } from './helpers/open-session.js'

const record = (route: string, id: string, api = 'openai-completions'): ModelRecord => ({
  id,
  name: id,
  api,
  route,
  baseUrl: 'https://example.invalid/v1',
  reasoning: false,
  input: ['text'],
  cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 8192,
  maxTokens: 128,
  toolCallFormats: ['native'],
  thinkingReplay: 'native',
  contract_id: null,
})
const chat = record('gw', 'chat-1')
const payloadOnly = record('jev', 'jev-1', 'typesafe-systemone')
const mixed = record('mixed', 'mixed-1')
const twinA = record('twin-a', 'twin-1')
const twinB = record('twin-b', 'twin-1')
const logger = { debug() {}, info() {}, warn() {}, error() {} }

async function parentSession(preset = presetDefaults()) {
  const provider = Object.assign(fakeProvider([textTurn('child says hi')]), {
    models: () => [chat, payloadOnly, mixed],
  })
  const kernel = Kernel.create({
    loops: defaultLoops(),
    storage: new MemoryStorage(),
    seams: fakeSeams(),
    provider,
    contract: { contract_id: null, parser_version: '1' },
    preset: { ...preset, treeBudgetCredits: 100, generationLimit: 1, maxFanOut: 4 },
    fsOps: testFsOps(),
    netFetch: async () => new Response(''),
    logger,
    timers: noTimers,
    clock: () => 1_757_203_200_000,
  })
  const parent = await kernel.session('parent', {
    actor,
    resolvedProfileHash: 'h1',
    cwd: '/w',
    writerRunId: 'r1',
  })
  return { kernel, parent, provider }
}
const noPayloadOnly = (model: { route: string }) => model.route !== 'jev'
const start = (parent: Awaited<ReturnType<typeof parentSession>>['parent'], model: string) =>
  parent.d.children.create({ parent: parent.key, cwd: '/w', input: 'task', model })

describe('models a child agent can choose', () => {
  it('lists every model of the provider when the host limits nothing', async () => {
    const { kernel, parent } = await parentSession()
    try {
      expect((await parent.d.children.models?.())?.map((model) => model.selector)).toEqual([
        'gw/chat-1',
        'jev/jev-1',
        'mixed/mixed-1',
      ])
    } finally {
      await kernel.close()
    }
  })

  it('leaves out the models the host excludes, and keeps a mixed adapter', async () => {
    const { kernel, parent, provider } = await parentSession()
    try {
      setChildModelScope(provider, noPayloadOnly)
      expect((await parent.d.children.models?.())?.map((model) => model.selector)).toEqual([
        'gw/chat-1',
        'mixed/mixed-1',
      ])
    } finally {
      await kernel.close()
    }
  })

  it('refuses to start a child on an excluded model, named by route, by id or by slot', async () => {
    const preset = presetDefaults()
    preset.model.route.fast = 'jev'
    const { kernel, parent, provider } = await parentSession(preset)
    try {
      setChildModelScope(provider, noPayloadOnly)
      for (const selector of ['jev/jev-1', 'jev-1', 'fast'])
        await expect(start(parent, selector)).rejects.toMatchObject({
          code: 'E_MODEL_UNKNOWN',
          detail: { model: selector },
        })
      // The same selectors are accepted for models the host did not exclude.
      for (const selector of ['gw/chat-1', 'mixed/mixed-1', 'mixed-1'])
        expect((await start(parent, selector)).key).toBeDefined()
    } finally {
      await kernel.close()
    }
  })

  it('says the route has no credentials when the host excluded the model for that reason', async () => {
    const { kernel, parent, provider } = await parentSession()
    try {
      setChildModelScope(provider, (model) => (model.route === 'mixed' ? 'no-credential' : true))
      expect((await parent.d.children.models?.())?.map((model) => model.selector)).toEqual([
        'gw/chat-1',
        'jev/jev-1',
      ])
      for (const selector of ['mixed/mixed-1', 'mixed-1']) {
        const refusal = await start(parent, selector).catch((error: unknown) => error)
        expect(refusal).toMatchObject({
          code: 'E_MODEL_UNKNOWN',
          detail: { model: selector, route: 'mixed', reason: 'no-credential' },
        })
        expect((refusal as Error).message).toContain(`${selector}`)
        expect((refusal as Error).message).toContain('route mixed has no credentials')
      }
      // No child record was written for the refused starts.
      expect(await parent.d.children.list?.()).toEqual([])
      // A name nothing publishes keeps the plain refusal.
      await expect(start(parent, 'nowhere-1')).rejects.toMatchObject({
        code: 'E_MODEL_UNKNOWN',
        detail: { model: 'nowhere-1' },
      })
    } finally {
      await kernel.close()
    }
  })

  it('gives the no-credentials reason for a bare id that two excluded routes publish', async () => {
    const { kernel, parent, provider } = await parentSession()
    try {
      provider.models = () => [chat, twinA, twinB]
      setChildModelScope(provider, (model) => (model.route.startsWith('twin') ? 'no-credential' : true))
      const refusal = await start(parent, 'twin-1').catch((error: unknown) => error)
      expect(refusal).toMatchObject({
        code: 'E_MODEL_UNKNOWN',
        detail: { model: 'twin-1', route: 'twin-a', reason: 'no-credential' },
      })
      expect((refusal as Error).message).toContain('route twin-a has no credentials')
      // One of the two with credentials is the only choice, so the bare id resolves to it.
      setChildModelScope(provider, (model) => (model.route === 'twin-a' ? 'no-credential' : true))
      expect((await start(parent, 'twin-1')).key).toBeDefined()
    } finally {
      await kernel.close()
    }
  })

  it.each([false, true])(
    'uses the correct wire target when a qualified selector also exists as a bare id (restricted=%s)',
    async (restricted) => {
      const { kernel, parent, provider } = await parentSession()
      const id = 'publisher/chat-2'
      const selector = `direct/${id}`
      const direct = record('direct', id)
      const relay = record('relay', selector)
      try {
        provider.models = () => [chat, direct, relay]
        if (restricted) {
          setChildAgentAllowlist(parent.key, { models: [selector] }, { session: parent, owner: 'fixture' })
          expect(parent.d.children.models?.()).toEqual([{ id, route: direct.route, selector }])
        }
        let startupModels: string[] | undefined
        kernel.o.hooksFactory = (session) => ({
          ...noopHooks,
          async sessionStart() {
            startupModels = (await session.d.children.models?.())?.map((model) => model.selector)
          },
        })
        const child = await start(parent, selector)
        if (restricted) expect(startupModels).toEqual([selector])
        else expect(startupModels).toContain(`relay/${selector}`)
        await child.run('task')
        const [sent] = await kernel.o.storage.scan(child.key, {
          type: 'request/sent',
          order: 'desc',
          limit: 1,
        })
        expect(sent?.data).toMatchObject({
          model: restricted ? { route: direct.route, id } : { route: relay.route, id: selector },
        })
        if (restricted) {
          setChildModelScope(provider, (model) => (model.route === 'direct' ? 'no-credential' : true))
          await expect(start(parent, selector)).rejects.toMatchObject({
            code: 'E_MODEL_UNKNOWN',
            detail: { route: direct.route, reason: 'no-credential' },
          })
          provider.models = () => [chat, relay]
          await expect(start(parent, selector)).rejects.toMatchObject({ code: 'E_MODEL_UNKNOWN' })
        }
      } finally {
        await kernel.close()
      }
    },
  )

  it('keeps deployment bare slash-containing model ids and narrows bare deployment rules to qualified plugin routes', async () => {
    const { kernel, parent, provider } = await parentSession()
    const openrouter = record('openrouter', 'anthropic/claude-sonnet-4')
    try {
      provider.models = () => [chat, openrouter]
      setChildAgentAllowlist(parent.key, { models: ['anthropic/claude-sonnet-4'] })
      expect(parent.d.children.models?.()).toEqual([
        {
          id: 'anthropic/claude-sonnet-4',
          route: 'openrouter',
          selector: 'openrouter/anthropic/claude-sonnet-4',
        },
      ])
      const bareChild = await start(parent, 'anthropic/claude-sonnet-4')
      await bareChild.run('task')
      const [bareSent] = await kernel.o.storage.scan(bareChild.key, {
        type: 'request/sent',
        order: 'desc',
        limit: 1,
      })
      expect(bareSent?.data).toMatchObject({
        model: { route: 'openrouter', id: 'anthropic/claude-sonnet-4' },
      })
    } finally {
      setChildAgentAllowlist(parent.key, undefined)
      await kernel.close()
    }

    const narrowed = await parentSession()
    try {
      narrowed.provider.models = () => [chat, openrouter]
      setChildAgentAllowlist(narrowed.parent.key, { models: ['chat-1'] })
      setChildAgentAllowlist(
        narrowed.parent.key,
        { models: ['gw/chat-1'] },
        { session: narrowed.parent, owner: 'plugin' },
      )
      expect(narrowed.parent.d.children.models?.()).toEqual([
        { id: 'chat-1', route: 'gw', selector: 'gw/chat-1' },
      ])
      const narrowedChild = await start(narrowed.parent, 'gw/chat-1')
      await narrowedChild.run('task')
      const [narrowedSent] = await narrowed.kernel.o.storage.scan(narrowedChild.key, {
        type: 'request/sent',
        order: 'desc',
        limit: 1,
      })
      expect(narrowedSent?.data).toMatchObject({ model: { route: 'gw', id: 'chat-1' } })
    } finally {
      setChildAgentAllowlist(narrowed.parent.key, undefined)
      await narrowed.kernel.close()
    }
  })

  it('does not change what the provider publishes, so a side call can still target the model', async () => {
    const { kernel, provider } = await parentSession()
    try {
      setChildModelScope(provider, noPayloadOnly)
      expect(provider.models().map((model) => `${model.route}/${model.id}`)).toContain('jev/jev-1')
      expect(resolvedModelRecord(provider, { route: 'jev', model: 'jev-1' })).toMatchObject({ id: 'jev-1' })
    } finally {
      await kernel.close()
    }
  })
})
