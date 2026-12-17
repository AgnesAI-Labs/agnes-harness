import { readFileSync } from 'node:fs'
import { TypeCompiler } from '@sinclair/typebox/compiler'
import { Value } from '@sinclair/typebox/value'
import { describe, expect, it } from 'vitest'
import * as M from '../gen/ts/model.js'
import * as S from '../gen/ts/session-v1.js'
import { AI_ERROR_CODES, SLOT_NAMES, validateAgainst, validateEvent } from '../src/index.js'

const doc = JSON.parse(readFileSync(new URL('../schema/model.json', import.meta.url), 'utf8')) as {
  $defs: Record<string, unknown>
}

describe('model.json', () => {
  it('freezes 11 error codes and 7 slots', () => {
    expect(AI_ERROR_CODES).toEqual([
      'AUTH',
      'RATE_LIMIT',
      'QUOTA',
      'OVERFLOW',
      'TIMEOUT',
      'NO_MODEL',
      'NO_ADAPTER',
      'FORMAT',
      'TRANSPORT',
      'CONTRACT_MISMATCH',
      'ABORTED',
    ])
    expect(SLOT_NAMES).toEqual(['primary', 'escalation', 'fast', 'compaction', 'verifier', 'image', 'video'])
  })

  // The two constants are hand-written `as const` tuples while the enums they mirror live in the
  // schema. Nothing in the type system forces the two to agree on membership: `satisfies readonly
  // AiErrorCode[]` rejects an element that is not a member, but says nothing about a member the tuple
  // forgot. Dropping an entry from either tuple would therefore stay green everywhere except here,
  // and every caller iterating the tuple would silently skip that code or slot. Compared against the
  // schema itself, in order, so a reordering is caught too.
  it('the two constants are exactly the schema enums, in schema order', () => {
    const enumOf = (name: string): unknown[] => (doc.$defs[name] as { enum: unknown[] }).enum
    expect(AI_ERROR_CODES).toEqual(enumOf('AiErrorCode'))
    expect(SLOT_NAMES).toEqual(enumOf('SlotName'))
    for (const code of AI_ERROR_CODES) expect(Value.Check(M.AiErrorCode, code), code).toBe(true)
    for (const slot of SLOT_NAMES) expect(Value.Check(M.SlotName, slot), slot).toBe(true)
  })

  it('accepts a minimal RequestBody and rejects an extra key', () => {
    const body = {
      kind: 'inference',
      sessionKey: 'agnes:t:a:cli:dm:x',
      slot: 'primary',
      route: 'agnes-gateway',
      model: 'agnes-flash',
      contractId: null,
      derivedHash: 'a'.repeat(64),
      system: 'You are helpful.',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      tools: [],
    }
    for (const schema of Object.values(M)) {
      if ('$ref' in schema) expect(() => TypeCompiler.Compile(schema)).not.toThrow()
    }
    for (const extra of [
      {},
      { resultPolicy: { volatility: 'immutable', rereadCost: 'cheap' } },
      { resultPolicy: { volatility: 'invalid', rereadCost: 'cheap' } },
    ]) {
      const call = { toolUseId: 'id', name: 'read', args: {}, ordinal: 0, ...extra }
      const ok = extra.resultPolicy?.volatility !== 'invalid'
      expect(validateAgainst(M.ToolCall, call).ok).toBe(ok)
      expect(validateAgainst(M.InferenceEvent, { type: 'toolcall_end', call, via: 'native' }).ok).toBe(ok)
      expect(
        validateAgainst(M.RequestBody, {
          ...body,
          messages: [{ role: 'assistant', content: [], toolCalls: [call] }],
        }).ok,
      ).toBe(ok)
    }
    expect(Value.Check(M.RequestBody, body)).toBe(true)
    const r = validateAgainst(M.RequestBody, { ...body, seams: {} })
    expect(r.ok).toBe(false)
    if (r.ok) throw new Error('unreachable')
    expect(r.errors[0]?.code).toBe('UNKNOWN_KEY')
  })

  it('carries an optional payload of any JSON value', () => {
    const body = {
      kind: 'inference',
      sessionKey: 'k',
      slot: 'primary',
      route: 'r',
      model: 'm',
      contractId: null,
      derivedHash: 'a'.repeat(64),
      system: '',
      messages: [],
      tools: [],
    }
    for (const payload of [{ a: 1 }, [1, 'a', null], 'text', 3, null, undefined])
      expect(Value.Check(M.RequestBody, { ...body, payload }), JSON.stringify(payload)).toBe(true)
    // A value that is not JSON (a function, a symbol, a bigint) is not a payload.
    expect(Value.Check(M.RequestBody, { ...body, payload: () => 1 })).toBe(false)
    expect(Value.Check(M.RequestBody, { ...body, payload: Symbol('p') })).toBe(false)
    expect(Value.Check(M.RequestBody, { ...body, payload: { nested: [() => 1] } })).toBe(false)
  })

  it('accepts request timeouts down to 100 ms and no lower', () => {
    const body = {
      kind: 'inference',
      sessionKey: 'k',
      slot: 'primary',
      route: 'r',
      model: 'm',
      contractId: null,
      derivedHash: 'a'.repeat(64),
      system: '',
      messages: [],
      tools: [],
    }
    expect(Value.Check(M.RequestBody, { ...body, timeoutMs: { firstToken: 100, total: 100 } })).toBe(true)
    expect(Value.Check(M.RequestBody, { ...body, timeoutMs: { firstToken: 99, total: 100 } })).toBe(false)
    expect(Value.Check(M.RequestBody, { ...body, timeoutMs: { firstToken: 100, total: 99 } })).toBe(false)
  })

  it('rejects a derivedHash that is not 64 lowercase hex digits', () => {
    const body = {
      kind: 'inference',
      sessionKey: 'k',
      slot: 'primary',
      route: 'r',
      model: 'm',
      contractId: null,
      derivedHash: 'A'.repeat(64),
      system: '',
      messages: [],
      tools: [],
    }
    expect(Value.Check(M.RequestBody, body)).toBe(false)
    expect(Value.Check(M.RequestBody, { ...body, derivedHash: 'a'.repeat(63) })).toBe(false)
    expect(Value.Check(M.RequestBody, { ...body, derivedHash: 'a'.repeat(64) })).toBe(true)
  })

  it('InferenceEvent union covers the seven variants', () => {
    const stamp = {
      prompt_prefix_hash: null,
      tool_schema_hash: 'b'.repeat(64),
      parser_version: '1',
      contract_id: null,
      model: { route: 'r', id: 'm' },
      derived_hash: 'a'.repeat(64),
      sent_hash: 'a'.repeat(64),
      transforms: [],
    }
    for (const ev of [
      { type: 'sent', stamp },
      { type: 'text_delta', delta: 'x' },
      { type: 'thinking_delta', delta: 'x' },
      { type: 'toolcall_delta', delta: '{' },
      {
        type: 'toolcall_end',
        call: { toolUseId: 't1', name: 'read', args: { path: 'a' }, ordinal: 0 },
        via: 'native',
      },
      { type: 'deviation', rule: 'unparsed', sampleHash: 'c'.repeat(64) },
      {
        type: 'usage',
        tokens: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
        creditSource: 'estimated',
      },
      { type: 'done', reason: 'stop' },
      {
        type: 'error',
        reason: 'error',
        code: 'TRANSPORT',
        message: 'boom',
        retryable: true,
        retryAfterMs: 500,
      },
    ])
      expect(Value.Check(M.InferenceEvent, ev), JSON.stringify(ev)).toBe(true)
    expect(
      Value.Check(M.InferenceEvent, {
        type: 'error',
        reason: 'error',
        code: 'NOPE',
        message: '',
        retryable: false,
      }),
    ).toBe(false)
  })

  it('accepts a thinking signature on request and stored messages', () => {
    const body = (thinking: Record<string, unknown>) => ({
      kind: 'inference',
      sessionKey: 'agnes:t:a:cli:dm:x',
      slot: 'primary',
      route: 'agnes-gateway',
      model: 'agnes-flash',
      contractId: null,
      derivedHash: 'a'.repeat(64),
      system: 'You are helpful.',
      messages: [{ role: 'assistant', content: [thinking, { type: 'text', text: 'ok' }] }],
      tools: [],
    })
    const stored = (thinking: Record<string, unknown>) => ({
      content: [thinking, { type: 'text', text: 'ok' }],
      stopReason: 'end_turn',
    })
    const plain = { type: 'thinking', text: 'hmm' }
    const signed = { ...plain, signature: 'reasoning_content' }
    const empty = { ...plain, signature: '' }
    expect(Value.Check(M.RequestBody, body(signed))).toBe(true)
    expect(Value.Check(S.AssistantMessage, stored(signed))).toBe(true)
    expect(
      Value.Check(M.InferenceEvent, { type: 'done', reason: 'stop', thinkingSignature: 'reasoning_content' }),
    ).toBe(true)
    // Older samples without the new fields still validate.
    expect(Value.Check(M.RequestBody, body(plain))).toBe(true)
    expect(Value.Check(S.AssistantMessage, stored(plain))).toBe(true)
    expect(Value.Check(M.InferenceEvent, { type: 'done', reason: 'stop' })).toBe(true)
    // An empty signature is meaningless and rejected everywhere.
    expect(Value.Check(M.RequestBody, body(empty))).toBe(false)
    expect(Value.Check(S.AssistantMessage, stored(empty))).toBe(false)
    expect(Value.Check(M.InferenceEvent, { type: 'done', reason: 'stop', thinkingSignature: '' })).toBe(false)
  })

  // The SDK session validates every row it receives with validateEvent, and session import validates
  // every imported row the same way. validateEvent checks `data` against the row type's schema. Pins
  // that a signed assistant/message passes on the new schema; an older build, whose thinking item is
  // closed, rejects it there (SDK drops the row, import skips it).
  it('validateEvent accepts an assistant/message envelope carrying a signed thinking block', () => {
    const envelope = (thinking: Record<string, unknown>) => ({
      seq: 1,
      ts: '2026-09-07T00:00:00Z',
      id: '01J6ZM2Q3R4S5T6V7W8X9Y0ZAB',
      actor: { id: 'u', org: 'local', role: 'owner', deptPath: [], attrs: {} },
      origin: 'model',
      trust: 'trusted',
      type: 'assistant/message',
      data: { content: [thinking, { type: 'text', text: 'ok' }], stopReason: 'end_turn', requestSeq: 1 },
    })
    expect(
      validateEvent(envelope({ type: 'thinking', text: 'hmm', signature: 'reasoning_content' })).ok,
    ).toBe(true)
    expect(validateEvent(envelope({ type: 'thinking', text: 'hmm' })).ok).toBe(true)
    expect(validateEvent(envelope({ type: 'thinking', text: 'hmm', signature: '' })).ok).toBe(false)
  })

  // `via` distinguishes a call the wire protocol carried natively from one recovered by a decode
  // rule, so it is required and closed to the decode-rule set plus 'native'.
  it('toolcall_end requires a via drawn from native plus the decode rules', () => {
    const call = { toolUseId: 't1', name: 'read', args: {}, ordinal: 0 }
    expect(Value.Check(M.InferenceEvent, { type: 'toolcall_end', call })).toBe(false)
    expect(Value.Check(M.InferenceEvent, { type: 'toolcall_end', call, via: 'think_tag' })).toBe(true)
    expect(Value.Check(M.InferenceEvent, { type: 'toolcall_end', call, via: 'made_up' })).toBe(false)
  })

  it('CountResult is either a counted result or the unsupported marker, never both', () => {
    expect(Value.Check(M.CountResult, { source: 'unsupported' })).toBe(true)
    expect(Value.Check(M.CountResult, { tokens: 10, source: 'provider', boundHash: 'a'.repeat(64) })).toBe(
      true,
    )
    // 'unsupported' carries no counts, and a counted result may not claim that source
    expect(Value.Check(M.CountResult, { tokens: 10, source: 'unsupported', boundHash: 'a'.repeat(64) })).toBe(
      false,
    )
    expect(Value.Check(M.CountResult, { tokens: 10, source: 'provider' })).toBe(false)
  })

  it('RouteTable requires primary and validates fallbacks', () => {
    expect(
      Value.Check(M.RouteTable, {
        primary: { route: 'r', model: 'm', fallbacks: [{ route: 'r2', model: 'm2' }] },
      }),
    ).toBe(true)
    expect(Value.Check(M.RouteTable, { escalation: { route: 'r', model: 'm' } })).toBe(false)
    expect(
      Value.Check(M.RouteTable, { primary: { route: 'r', model: 'm', fallbacks: [{ route: 'r2' }] } }),
    ).toBe(false)
  })

  // RouteDecl.route names a route in Profile configuration and appears in RequestBody.route; the
  // pattern keeps it to a lowercase slug so the two sides cannot disagree over case.
  it('RouteDecl constrains the route slug and the credential reference scheme', () => {
    const base = { route: 'agnes-gateway', api: 'openai-completions', baseUrl: 'https://gw.invalid' }
    expect(Value.Check(M.RouteDecl, base)).toBe(true)
    expect(Value.Check(M.RouteDecl, { ...base, route: 'Agnes-Gateway' })).toBe(false)
    expect(Value.Check(M.RouteDecl, { ...base, route: '-leading-dash' })).toBe(false)
    expect(Value.Check(M.RouteDecl, { ...base, credentialRef: 'secret://agnes/gateway' })).toBe(true)
    expect(Value.Check(M.RouteDecl, { ...base, credentialRef: 'env://AGNES_KEY' })).toBe(false)
  })
})
