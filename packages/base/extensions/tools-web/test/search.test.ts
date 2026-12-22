import { checkToolDef, type ToolResult } from '@agnes/extension-api'
import { assert, describe, expect, it } from 'vitest'
import { fakeToolContext } from '../../../testkit/tool-context.js'
import { createWebSearchTool } from '../src/search.js'

function expectSearchFallback(text: string) {
  expect(text).toMatch(/stop keyword searching/i)
  expect(text).toMatch(/real links on pages already read for the task/i)
  expect(text).toMatch(/do not guess.*search-engine or site-search URLs/i)
  expect(text).toMatch(/or use web_fetch, curl or shell for keyword search/i)
  expect(text).toMatch(/supplied by the user.*search result URL/i)
  expect(text).toMatch(/exact redirect target.*reported by web_fetch/i)
  expect(text).toMatch(/available context.*answer directly.*requested output format/i)
  expect(text).toMatch(/limitation only when live verification is required/i)
}

function expectSearchError(result: ToolResult, diagnostic: RegExp) {
  expect(result.isError).toBe(true)
  expect(result.content).toHaveLength(1)
  const [block] = result.content
  assert(block?.type === 'text')
  expect(block.text).toMatch(diagnostic)
  expectSearchFallback(block.text)
}

describe('web_search', () => {
  it('discloses a valid vendor-neutral tool and refuses clearly without a configured provider', async () => {
    const tool = createWebSearchTool()
    expect(checkToolDef(tool)).toEqual({ ok: true })
    expect(tool.description).toContain('host-configured search service')
    expect(tool.description).toContain('Search service header')
    expect(tool.description).toContain('If search is unavailable or fails')
    expectSearchFallback(tool.description)
    expect(tool.description).not.toContain('Tavily')
    const configured = createWebSearchTool({ search: async () => [] })
    expect(configured.description).toBe(tool.description)
    expect(configured.parameters).toEqual(tool.parameters)
    const empty = await configured.execute({ queries: ['a'] }, fakeToolContext())
    expect(empty.isError).toBeFalsy()
    expect(empty.content).toEqual([{ type: 'text', text: 'no search results' }])
    const result = await tool.execute({ queries: ['a'] }, fakeToolContext())
    expect(result.details).toEqual({ code: 'WEB_SEARCH_UNAVAILABLE' })
    expectSearchError(result, /^WEB_SEARCH_UNAVAILABLE: no search provider\/key/)
  })
  it('passes one to four queries and cancellation to the host provider and spills long results', async () => {
    const ctx = fakeToolContext({ outputMaxBytes: 4096 })
    const tool = createWebSearchTool({
      async search(queries, options) {
        expect(queries).toEqual(['a', 'b', 'c', 'd'])
        expect(options.signal.aborted).toBe(false)
        return queries.map((query) => ({
          query,
          title: 'Title',
          url: 'https://example.com',
          snippet: 'result'.repeat(2000),
        }))
      },
    })
    expect(
      (await tool.execute({ queries: ['a', 'b', 'c', 'd'] }, ctx)).content.some((c) => c.type === 'ref'),
    ).toBe(true)
    expect((await tool.execute({ queries: ['a', 'b', 'c', 'd', 'e'] }, ctx)).isError).toBe(true)
  })
  it('does not expose provider credentials in error output', async () => {
    const tool = createWebSearchTool({
      search: async () => {
        throw new Error('key=private-token')
      },
    })
    const result = await tool.execute({ queries: ['a'] }, fakeToolContext())
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result)).not.toContain('private-token')
    const controller = new AbortController()
    const cancelled = createWebSearchTool({ search: async () => new Promise(() => {}) }).execute(
      { queries: ['a'] },
      { ...fakeToolContext(), signal: controller.signal },
    )
    controller.abort()
    expect((await cancelled).content).toEqual([{ type: 'text', text: 'web_search cancelled' }])
  })
  it('directs the model away from guessed search URLs after a generic provider failure', async () => {
    const tool = createWebSearchTool({
      async search() {
        throw Object.assign(new Error('upstream error'), { code: 'SEARCH_FAILED' })
      },
    })
    const result = await tool.execute({ queries: ['a'] }, fakeToolContext())
    expect(result.details).toEqual({ code: 'SEARCH_FAILED' })
    expectSearchError(result, /^WEB_SEARCH_FAILED: host search failed/)
  })
  it('renders normalized citations and a stable unavailable code when the registry has no provider', async () => {
    const cited = await createWebSearchTool({
      async search() {
        return [
          {
            query: 'a',
            provider: 'exa',
            title: 'Answer',
            url: 'https://example.com/a',
            snippet: 'A fact.\n\nCitations:\n- https://example.com/a',
          },
        ]
      },
    }).execute({ queries: ['a'] }, fakeToolContext())
    expect(cited.content).toEqual([
      expect.objectContaining({
        type: 'text',
        text: expect.stringContaining('Citations:\n- https://example.com/a'),
      }),
    ])
    expect(cited.details).toEqual({ provider: 'exa' })
    expect(cited.content[0]).toMatchObject({ text: expect.stringMatching(/^Search service: exa\n/) })
    expect(JSON.stringify(cited)).not.toContain('tavily')
    const unavailable = await createWebSearchTool({
      async search() {
        throw Object.assign(new Error('missing'), { code: 'SEARCH_NOT_CONFIGURED' })
      },
    }).execute({ queries: ['a'] }, fakeToolContext())
    expect(unavailable.details).toEqual({ code: 'WEB_SEARCH_UNAVAILABLE' })
    expectSearchError(unavailable, /^WEB_SEARCH_UNAVAILABLE: no search provider\/key/)
    expect(JSON.stringify(unavailable)).not.toContain('missing')
  })
})
