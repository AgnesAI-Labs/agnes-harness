import { describe, expect, it } from 'vitest'
import { PhysicalPrefixObserver } from '../src/adapters/pi/cache-breakpoint.js'
import { PiTerminalEvidence } from '../src/adapters/pi/translate.js'
import { sha256Hex } from '../src/hash.js'

describe('physical prefix observation', () => {
  it('compares serialized bytes including cap-only changes, cache marks and reasoning replay', () => {
    const observer = new PhysicalPrefixObserver()
    const observed = (message: unknown, cap: number) => {
      const bytes = new TextEncoder().encode(JSON.stringify({ messages: [message], max_tokens: cap }))
      return observer.observe('session', 'route', 'model', 'attempt', bytes, sha256Hex(bytes))
    }
    const m = { role: 'assistant', content: '你好', reasoning_content: 'private text' }
    const first = observed(m, 100)
    expect(first.commonPrefixBytes).toBeNull()
    expect(observed(m, 200)).toMatchObject({
      firstDifference: 'output-cap',
      outputCapOnly: true,
      commonPrefixBytes: new TextEncoder().encode(
        JSON.stringify({ messages: [m], max_tokens: 100 }).split('100}')[0],
      ).length,
    })
    expect(observed(m, 200).firstDifference).toBe('identical')
    const replay = observed({ ...m, reasoning_content: 'changed' }, 200)
    expect(replay.firstDifference).toBe('thinking-replay')
    expect(JSON.stringify(replay)).not.toContain('changed')
    const marked = (ttl: string) =>
      observed({ role: 'user', content: [{ text: 'hello', cache_control: { ttl } }] }, 200)
    marked('5m')
    expect(marked('1h').firstDifference).toBe('cache-breakpoint')
    expect(observed({ role: 'user', content: [{ text: 'hello' }] }, 200).firstDifference).toBe(
      'cache-breakpoint',
    )
    const schema = (value: string) => {
      const bytes = new TextEncoder().encode(
        JSON.stringify({
          tools: [
            {
              parameters: {
                properties: {
                  role: { const: 'system' },
                  type: { const: 'image' },
                  signature: { description: value },
                },
              },
            },
          ],
        }),
      )
      return observer.observe('schema', 'route', 'model', 's', bytes, sha256Hex(bytes))
    }
    const top = (data: object) => {
      const bytes = new TextEncoder().encode(JSON.stringify(data))
      return observer.observe('deletion', 'route', 'model', 'd', bytes, sha256Hex(bytes)).firstDifference
    }
    top({ tools: [1], messages: ['same'] })
    expect(top({ messages: ['same'] })).toBe('tools')
    expect(top({ tools: [1], messages: ['different'] })).toBe('unknown')
    schema('one')
    expect(schema('two').firstDifference).toBe('tools')
  })
  it.each([undefined, 0, 72])('keeps the provider cache-read counter %s distinct from missing', (hit) => {
    const raw = new PiTerminalEvidence('openai-completions')
    const late: ReturnType<PiTerminalEvidence['finish']>[] = []
    const stream = raw.streamObserver(
      { observeLateUsage: (e: ReturnType<PiTerminalEvidence['finish']>) => late.push(e) },
      new AbortController().signal,
      () => 'attempt',
      'pi',
      'route',
    )
    stream({ choices: [{ finish_reason: 'stop' }] })
    // An SDK failure can stop delivery before its signal aborts or the usage frame arrives.
    stream.flush()
    stream({
      choices: [],
      usage: { prompt_tokens: 100, prompt_cache_hit_tokens: hit, completion_tokens: 4 },
    })
    expect(late.at(-1)).toEqual(raw.finish('attempt', 'pi', 'route'))
    expect(late.at(-1)).toMatchObject({ finishReasons: ['stop'], inputTotal: 100, cachedRead: hit ?? null })
  })
})
