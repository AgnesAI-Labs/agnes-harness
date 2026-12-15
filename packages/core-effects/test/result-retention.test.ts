import { sha256Hex } from '@agnes/core-common/request/hash'
import type { ResultPolicy, ToolResult } from '@agnes/extension-api'
import { expect, it } from 'vitest'
import { evidenceSpans } from '../src/effects/result-evidence.js'
import {
  bindResultRetention,
  boundTyped,
  finalRetention,
  type RetentionAttempt,
  retentionCost,
  retentionDecision,
} from '../src/effects/result-retention.js'

const text = (s: string): ToolResult['content'] => [{ type: 'text', text: s }]
const once = { volatility: 'transient', rereadCost: 'unavailable', evidenceFields: ['ticket'] } as const
const time = '2026-01-01T00:00:00.000Z'
function attempt(policy: ResultPolicy, maxBytes = 32768): RetentionAttempt {
  return {
    policy,
    maxBytes,
    now: () => time,
    cut: false,
    ambiguous: false,
    incompleteEvidence: false,
  }
}

it('uses both registered axes, TTL and archive availability', () => {
  for (const volatility of ['volatile', 'immutable', 'transient'] as const)
    for (const rereadCost of ['cheap', 'expensive', 'unavailable'] as const) {
      const wanted =
        volatility === 'volatile' && rereadCost !== 'unavailable'
          ? 'require-source'
          : rereadCost === 'cheap' && volatility !== 'transient'
            ? 'excerpt-with-ref'
            : 'protected'
      expect(
        retentionDecision({ volatility, rereadCost }, true, true, false, 0, rereadCost !== 'unavailable'),
      ).toBe(wanted)
    }
  expect(
    retentionDecision(
      { volatility: 'immutable', rereadCost: 'cheap', maxAgeMs: 5 },
      false,
      false,
      false,
      5,
      true,
    ),
  ).toBe('require-source')
  expect(retentionDecision(once, true, false, true)).toBe('unavailable')
})

it('keeps affordable serialized receipts at the fixed single-item boundary independently across siblings', async () => {
  const overhead = Buffer.byteLength(JSON.stringify(text('')))
  for (const delta of [-1, 0, 1]) {
    const content = text('x'.repeat(32768 + delta - overhead))
    const a = attempt({ volatility: 'immutable', rereadCost: 'cheap' })
    const view = await boundTyped(content, a)
    expect(a.cut).toBe(delta === 1)
    expect(Buffer.byteLength(JSON.stringify(view))).toBeLessThanOrEqual(32768)
    if (delta <= 0) expect(view).toEqual(content)
  }
  const medium = text('z'.repeat(11000))
  const a = attempt(once, 12000)
  const b = attempt(once, 12000)
  const [first, second] = await Promise.all([boundTyped(medium, a), boundTyped(medium, b)])
  expect(first).toEqual(medium)
  expect(second).toEqual(medium)
  expect(a.allocated).toBe(retentionCost(medium, a))
  expect(b.allocated).toBe(retentionCost(medium, b))
})

it('retains the declared UTF-8 selection without staging the raw result, with an independent undeclared arm', async () => {
  const line = 'ticket=中🙂"Ω\r'
  const raw = '头'.repeat(30000) + '\n' + line + '\n' + '尾'.repeat(30000)
  const declared = attempt(once)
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

it('preserves only source-mapped fields across sanitation, text boundaries and genuine replacements', async () => {
  for (const raw of [
    'ti\u200bcket=a',
    'ticket=a\u200b',
    'not-a-field-ticket=x',
    'ticket=x\nticket=x\u200b',
  ]) {
    const a = attempt(once, 128)
    await boundTyped(text(raw), a)
    expect(a.proof).toEqual([])
    expect(a.incompleteEvidence).toBe(true)
  }
  // A head cut creates a complete-looking substring of an incomplete original line.
  const a = attempt(once, 156)
  const original = 'ticket=' + 'v'.repeat(3000)
  const preview = await boundTyped(text(original), a)
  expect(a.proof).toEqual([])
  expect(a.incompleteEvidence).toBe(true)
  const final = finalRetention(text('{heading}\nticket=real'), a)
  expect(evidenceSpans(final, ['ticket']).map((p) => p.spanSha)).toEqual([sha256Hex('ticket=real')])
  expect(a.proof?.map((p) => p.original.sha)).toEqual([sha256Hex('ticket=real')])
  expect(preview).not.toEqual(final)
})

it('allocates actual space to mandatory lines before reserving an archive or applying the block cap', async () => {
  const source = Array.from({ length: 300 }, () => ({ type: 'text' as const, text: 'ticket=码' }))
  const minimum = text(source.map((b) => b.text).join('\n') + '\n[Partial tool output.]')
  const bytes = Buffer.byteLength(JSON.stringify(minimum))
  for (const delta of [0, -1]) {
    const a = attempt(once, bytes + delta)
    a.archiveDisplay = true
    const result = await boundTyped(source, a)
    expect(a.incompleteEvidence).toBe(delta < 0)
    if (delta === 0) {
      expect(result).toEqual(minimum)
      expect(a.proof).toHaveLength(300)
    } else expect(a.proof).toEqual([])
  }
  const giant = 'x'.repeat(10000)
  const excerpted = (raw: string) =>
    boundTyped(text(raw), attempt({ volatility: 'immutable', rereadCost: 'cheap' }, 256))
  expect(
    await excerpted('{"large":"' + giant + '","exact":9007199254740993,"exponent":1.20e+04}'),
  ).toContainEqual({ type: 'text', text: '{"exact":9007199254740993,"exponent":1.20e+04}' })
  for (const last of ['"a"', '"\\u0061"']) {
    const excerpt = await excerpted('{"a":1,"b":2,' + last + ':"' + giant + '"}')
    expect(excerpt).toContainEqual({ type: 'text', text: '{"b":2}' })
  }
  expect(await excerpted('["' + giant + '",42]')).not.toContainEqual({ type: 'text', text: '[42]' })
  for (const raw of [
    JSON.stringify({ huge: 'x'.repeat(10000), small: 'kept' }),
    JSON.stringify([17, 'x'.repeat(10000)]),
  ]) {
    const result = await boundTyped(text(raw), attempt({ volatility: 'immutable', rereadCost: 'cheap' }, 256))
    expect(result.map((b) => (b.type === 'text' ? b.text : ''))).toContain(
      raw[0] === '{' ? '{"small":"kept"}' : '[17]',
    )
    expect(result).toContainEqual({ type: 'text', text: '[Partial tool output.]' })
  }
})

it('bounds physical media and ledger costs across guarded delivery and hook replacement', async () => {
  const a: RetentionAttempt = attempt(once, 1200)
  const ac = new AbortController()
  const ctx = bindResultRetention({ signal: ac.signal }, a)
  const guard = Reflect.get(ctx, Symbol.for('agnes.context.resultGuard.v1'))
  const media = {
    type: 'image' as const,
    mime: 'image/png',
    ref: { sha256: 'f'.repeat(64), size: 600, mime: 'image/png' },
  }
  const guarded = await guard([media, ...text('x'.repeat(1400) + '\nticket=ABC')])
  const delivered = await boundTyped(guarded.content, a)
  expect(delivered).toContainEqual(media)
  expect(a.allocated).toBe(retentionCost(delivered, a))
  expect(a.allocated).toBeLessThanOrEqual(1200)
  const final = finalRetention(text('small'), a)
  expect(a.allocated).toBe(retentionCost(final, a))
  expect(a.cut).toBe(false)
})

it('starts the [Observed ...] freshness note on a new line when tool output lacks a trailing newline', async () => {
  const volatile: ResultPolicy = { volatility: 'volatile', rereadCost: 'cheap' }
  const join = (blocks: ToolResult['content']) =>
    blocks.map((b) => (b.type === 'text' ? b.text : '')).join('')

  const noTrailing = await boundTyped(text('const answer = 42'), attempt(volatile))
  expect(join(noTrailing)).toBe(`const answer = 42\n[Observed ${time}.]`)

  const withTrailing = await boundTyped(text('const answer = 42\n'), attempt(volatile))
  expect(join(withTrailing)).toBe(`const answer = 42\n[Observed ${time}.]`)

  const empty = await boundTyped(text(''), attempt(volatile))
  expect(join(empty)).toBe(`[Observed ${time}.]`)

  const cut = await boundTyped(text('head\n' + 'x'.repeat(2000) + '\nlastLine'), attempt(volatile, 256))
  expect(join(cut)).toMatch(/\n\[Observed 2026-01-01T00:00:00\.000Z\.\]$/)
})
