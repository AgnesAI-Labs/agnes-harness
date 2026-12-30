import { describe, expect, it } from 'vitest'
import { fallbackImageInputTokens } from '../src/execution/turn/image-input-bound.js'

const messages = [{ role: 'user', content: [{ type: 'image', data: 'AA==', mimeType: 'image/png' }] }]
function bound(record: Record<string, unknown>, thinking?: string) {
  const model = { route: 'gw', id: 'vision', contract_id: null, ...record }
  const wire = {
    route: 'gw',
    model: 'vision',
    contractId: null,
    messages,
    tools: [{ name: 'read' }],
    ...(thinking ? { sampling: { thinking } } : {}),
  }
  const session = {
    ac: new AbortController(),
    d: {
      provider: { models: () => [model] },
      imageInputTokenFallback: ({ imageCount }: { imageCount: number }) => ({ tokens: 500, imageCount }),
    },
  }
  return fallbackImageInputTokens(session as never, wire as never, undefined, 1, 0)
}

describe('host bound of an image request', () => {
  it('is used as it is for a model without settings of its own', async () => {
    expect(await bound({})).toBe(500)
    expect(await bound({ compat: {}, thinkingLevelMap: {} }, 'off')).toBe(500)
  })

  it('adds what thinking levels and compatibility settings can render', async () => {
    const framing = 1024 + 128 * 3
    expect(await bound({}, 'high')).toBe(500 + framing + 2)
    const thinkingLevelMap = { high: 'x'.repeat(40) }
    const levels = Buffer.byteLength(JSON.stringify([thinkingLevelMap]))
    expect(await bound({ thinkingLevelMap }, 'high')).toBe(500 + framing + levels)
    const compat = { openRouterRouting: { only: ['字'.repeat(50)] } }
    const both = Buffer.byteLength(JSON.stringify([compat, thinkingLevelMap]))
    expect(await bound({ compat, thinkingLevelMap })).toBe(500 + framing + both)
  })

  it('still refuses a contract and parameters that can add input of their own', async () => {
    expect(await bound({ contract_id: 'c' })).toBeNull()
    for (const key of ['chatTemplateKwargs', 'chatTemplateArgs'])
      expect(await bound({ compat: { [key]: { instruction: 'long' } } })).toBeNull()
    expect(await bound({ samplingParams: { previous_response_id: 'r' } })).toBeNull()
    expect(await bound({ samplingParams: { temperature: 0.2 } })).toBe(500)
  })
})
