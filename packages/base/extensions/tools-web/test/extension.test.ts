import type { SearchProvider } from '@agnes/extension-api'
import type { ExtensionAPI } from '@agnes/extension-api/host'
import { extensionFactoryOf } from '@agnes/plugin-runtime/bundled'
import { describe, expect, it } from 'vitest'
import { createToolsWebExtension } from '../src/index.js'

function fakeApi() {
  const live = new Set<string>()
  const hooks = new Map<string, () => Promise<unknown>>()
  return {
    api: {
      registerTool: (tool: { name: string }) => {
        live.add(tool.name)
        return () => live.delete(tool.name)
      },
      registerHook: (event: string, handler: () => Promise<unknown>) => {
        hooks.set(event, handler)
        return () => hooks.delete(event)
      },
      ctx: { log: { debug() {}, info() {}, warn() {}, error() {} } },
    } as unknown as ExtensionAPI,
    tools: () => [...live].sort(),
    hooks,
  }
}

const provider = (ready: () => boolean): SearchProvider => ({ ready, search: async () => [] })

describe('tools-web offers web_search only while a search backend is usable', () => {
  it('without a provider only web_fetch is registered', () => {
    const { api, tools } = fakeApi()
    extensionFactoryOf(createToolsWebExtension())(api)
    expect(tools()).toEqual(['web_fetch'])
  })

  it('a provider that is not ready hides web_search; a ready one shows it', () => {
    for (const [ready, want] of [
      [false, ['web_fetch']],
      [true, ['web_fetch', 'web_search']],
    ] as const) {
      const { api, tools } = fakeApi()
      extensionFactoryOf(createToolsWebExtension(provider(() => ready)))(api)
      expect(tools()).toEqual(want)
    }
  })

  it('a provider with no readiness check, or one whose check throws, is taken as ready or not ready', () => {
    const plain = fakeApi()
    extensionFactoryOf(createToolsWebExtension({ search: async () => [] }))(plain.api)
    expect(plain.tools()).toEqual(['web_fetch', 'web_search'])
    const broken = fakeApi()
    const throwing = provider(() => {
      throw new Error('config unreadable')
    })
    extensionFactoryOf(createToolsWebExtension(throwing))(broken.api)
    expect(broken.tools()).toEqual(['web_fetch'])
  })

  it('re-checks at session start and turn end, so a backend configured later is offered next turn', async () => {
    let ready = false
    const { api, tools, hooks } = fakeApi()
    const dispose = extensionFactoryOf(createToolsWebExtension(provider(() => ready)))(api)
    expect([...hooks.keys()].sort()).toEqual(['session_start', 'turn_end'])
    ready = true
    await hooks.get('turn_end')?.()
    expect(tools()).toEqual(['web_fetch', 'web_search'])
    ready = false
    await hooks.get('session_start')?.()
    expect(tools()).toEqual(['web_fetch'])
    ready = true
    await hooks.get('turn_end')?.()
    ;(dispose as () => void)()
    expect(tools()).toEqual([])
  })
})
