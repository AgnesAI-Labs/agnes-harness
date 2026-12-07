import { sha256Hex } from '@agnes/core-common/request/hash'
import type { ResultPolicy, ToolResult } from '@agnes/extension-api'
import { expect, it } from 'vitest'
import { evidenceSpans } from '../src/effects/result-evidence.js'
import { boundTyped, type RetentionAttempt, retentionDecision } from '../src/effects/result-retention.js'

const text = (s: string): ToolResult['content'] => [{ type: 'text', text: s }]
const once = { volatility: 'transient', rereadCost: 'unavailable', evidenceFields: ['ticket'] } as const
const time = '2026-01-01T00:00:00.000Z'
function attempt(policy: ResultPolicy, limit = 32768): RetentionAttempt {
  return {
    policy,
    limit: () => limit,
    now: () => time,
    charge() {},
    cut: false,
    ambiguous: false,
    incompleteEvidence: false,
    isolationFailed: false,
  }
}

it('uses both registered axes, TTL and archive availability', () => {
  for (const volatility of ['volatile', 'immutable', 'transient'] as const)
    for (const rereadCost of ['cheap', 'expensive', 'unavailable'] as const) {
      const wanted =
        volatility === 'volatile'
          ? 'require-source'
          : volatility === 'immutable' && rereadCost === 'cheap'
            ? 'excerpt-with-ref'
            : 'protected'
      expect(retentionDecision({ volatility, rereadCost }, true, true, false)).toBe(wanted)
    }
  expect(
    retentionDecision({ volatility: 'immutable', rereadCost: 'cheap', maxAgeMs: 5 }, false, false, false, 5),
  ).toBe('require-source')
  expect(retentionDecision(once, true, false, true)).toBe('unavailable')
})

it('keeps affordable serialized receipts at the single-item boundary and charges sibling receipts', async () => {
  const overhead = Buffer.byteLength(JSON.stringify(text('')))
  for (const delta of [-1, 0, 1]) {
    const content = text('x'.repeat(32768 + delta - overhead))
    const a = attempt({ volatility: 'immutable', rereadCost: 'cheap' })
    const view = await boundTyped(content, a)
    expect(a.cut).toBe(delta === 1)
    expect(Buffer.byteLength(JSON.stringify(view))).toBeLessThanOrEqual(32768)
    if (delta <= 0) expect(view).toEqual(content)
  }
  let remaining = 20000
  const medium = text('z'.repeat(11000))
  const a = {
    ...attempt(once),
    limit: () => remaining,
    charge: (n: number) => {
      remaining -= n
    },
  }
  const [first, second] = await Promise.all([boundTyped(medium, a), boundTyped(medium, { ...a })])
  expect(first).toEqual(medium)
  expect(second).not.toEqual(medium)
  expect(remaining).toBeGreaterThanOrEqual(0)
})

it('retains the declared UTF-8 selection after private storage fails, with an independent undeclared arm', async () => {
  const line = 'ticket=中🙂"Ω\r'
  const raw = '头'.repeat(30000) + '\n' + line + '\n' + '尾'.repeat(30000)
  const declared = attempt(once)
  declared.isolate = async () => {
    throw new Error('offline')
  }
  const view = await boundTyped(text(raw), declared)
  const spans = evidenceSpans(view, ['ticket'])
  expect(spans).toHaveLength(1)
  const [span] = spans
  const block = view[span!.block]!
  expect(block.type).toBe('text')
  if (block.type !== 'text') throw new Error('missing selected text')
  const bytes = Buffer.from(block.text).subarray(...span!.bytes)
  expect(bytes.toString()).toBe(line)
  expect(sha256Hex(bytes)).toBe(span!.spanSha)
  expect(block.text).not.toMatch(/artifact:\/\/|\uFFFD/)
  expect(declared.isolationFailed).toBe(true)
  const repeated = attempt(once)
  const repeatedView = await boundTyped(text(line + '\n' + raw), repeated)
  const repeatedSpans = evidenceSpans(repeatedView, ['ticket'])
  expect(repeated.ambiguous).toBe(false)
  expect(repeatedSpans.map((s) => s.spanSha)).toEqual([sha256Hex(line), sha256Hex(line)])
  expect(repeatedSpans[0]!.bytes).not.toEqual(repeatedSpans[1]!.bytes)
  const control = await boundTyped(text(raw), attempt({ volatility: 'transient', rereadCost: 'unavailable' }))
  expect(JSON.stringify(control)).not.toContain(line.trim())
})

it('preserves JSON spelling and rejects duplicate keys and multivalued observations', async () => {
  const raw = '{"nested":{"ticket":99},"padding":"' + 'a'.repeat(40000) + '","t\\u0069cket":"A\\n🙂"}'
  const view = await boundTyped(text(raw), attempt(once))
  expect(view).toContainEqual({ type: 'text', text: '{"t\\u0069cket":"A\\n🙂"}' })
  const [span] = evidenceSpans(view, ['ticket'])
  expect(span?.spanSha).toBe(sha256Hex('"t\\u0069cket":"A\\n🙂"'))
  for (const source of ['ticket=a\nticket=b', '{"ticket":[1,2]}', '{"ticket":1,"t\\u0069cket":2}']) {
    const a = attempt(once)
    await boundTyped(text(source), a)
    expect(a.ambiguous).toBe(true)
    expect(evidenceSpans(text(source), ['ticket'])).toEqual([])
  }
  const blocks = Array.from({ length: 256 }, () => ({ type: 'text' as const, text: 'x' }))
  expect(await boundTyped(blocks, attempt(once))).toEqual(blocks)
  const cut = await boundTyped([...blocks, ...text('ticket=end')], attempt(once))
  expect(cut.length).toBeLessThanOrEqual(256)
  expect(evidenceSpans(cut, ['ticket'])).toHaveLength(1)
})
