import { type JsonValue, META_KEY } from '@agnes/protocol'
import { expect, it } from 'vitest'
import { localAuth } from '../src/auth.js'
import { createClient } from '../src/client.js'
import { type HeadlessRecord, runHeadless } from '../src/headless.js'
import { memoryJournal } from '../src/journal.js'
import { fakeEndpoint, type Handler } from './helpers/fake-endpoint.js'

const event = (seq: number, type: string, data: JsonValue) => ({
  jsonrpc: '2.0' as const,
  method: '_agnes/v1/session.event',
  params: {
    sessionId: 's',
    event: {
      seq,
      ts: `2026-10-07T00:00:0${seq}.000Z`,
      id: '01J6ZM2Q3R4S5T6V7W8X9Y0ZAB',
      type,
      data,
      actor: { id: 'u', org: 'local', role: 'owner', deptPath: [], attrs: {} },
      origin: 'system',
      trust: 'trusted',
      lane: 'main',
    },
    _meta: {
      [META_KEY]: { promptTurnId: '1', eventSequence: seq, generation: 1, lane: 'main', phase: 'event' },
    },
  },
})
function setup(prompt: Handler, decide?: Handler) {
  const f = fakeEndpoint({
    initialize: () => ({
      protocolVersion: 1,
      agentCapabilities: { _meta: { [META_KEY]: { unattendedRefusal: true } } },
    }),
    'session/new': () => ({ sessionId: 's' }),
    '_agnes/v1/session.attach': () => ({ generation: 1, lastSeq: 0, resolvedProfileHash: null }),
    '_agnes/v1/session.detach': () => ({}),
    'session/prompt': prompt,
    ...(decide ? { '_agnes/v1/approval.decide': decide } : {}),
    'session/cancel': () => ({}),
  })
  const client = createClient({
    transport: { kind: 'inproc', endpoint: f.endpoint },
    journal: memoryJournal(),
    authProviders: { local: () => localAuth() },
  })
  return { client, f }
}
it.each(['accepted', 'delayed', 'cancelled'] as const)(
  'answers only the live bundled clarification and releases the reply (%s)',
  async (mode) => {
    const controller = new AbortController()
    let releaseReceipt!: () => void
    const receipt = new Promise<void>((resolve) => {
      releaseReceipt = resolve
    })
    const questions = [{ id: 'scope', question: 'Which release?', options: ['A', 'B'] }]
    const actor = { id: 'u', org: 'local', role: 'owner', deptPath: [], attrs: {} }
    const request = {
      owner: 'agnes/interaction',
      sourcePackage: '@agnes/base',
      spec: {
        key: 'q',
        purpose: 'interaction.clarify',
        subject: { questions, context: 'Pick a release' },
        prompt: 'Which release?',
        options: ['answer'],
      },
      subjectDigest: '0'.repeat(64),
      operationId: 'q',
      packageVersion: '1',
      requestedBy: actor,
      lane: 'main',
      createdAt: new Date().toISOString(),
      expiresAt: null,
    }
    const state = {
      handle: { sessionId: 'session-key', id: 'd1' },
      revision: 1,
      request,
      result: null,
      answerCommand: null,
      consumption: null,
      invalidation: null,
    }
    let finish!: () => void
    const completed = new Promise<void>((resolve) => {
      finish = resolve
    })
    const { client, f } = setup(
      async (params, ctx) => {
        expect(params).toMatchObject({
          _meta: { [META_KEY]: { clarificationCallback: true, unattended: true } },
        })
        ctx.push(
          event(1, 'decision/state', {
            ...state,
            handle: { ...state.handle, id: 'expired' },
            request: { ...request, createdAt: '2020-01-01T00:00:00.000Z' },
          }),
        )
        ctx.push(event(2, 'decision/state', { ...state, request: { ...request, sourcePackage: 'other' } }))
        ctx.push(event(3, 'decision/state', state))
        await completed
        ctx.push(event(4, 'turn/end', { reason: 'completed', lastAssistantSeq: null }))
        return { stopReason: 'end_turn' }
      },
      async (params) => {
        expect(params).toMatchObject({
          sessionId: 's',
          id: 'd1',
          revision: 1,
          response: { option: 'answer', value: { scope: 'A' } },
        })
        finish()
        if (mode === 'cancelled') controller.abort()
        if (mode !== 'accepted') await receipt
        return { commandId: 'answer-d1', digest: '1'.repeat(64), revision: 2, seq: 3 }
      },
    )
    const received: unknown[] = []
    try {
      const result = runHeadless(client, {
        signal: controller.signal,
        cwd: '/work',
        input: 'Review',
        onClarification: (input) => {
          received.push(input)
          return { scope: 'A' }
        },
        write() {},
      })
      if (mode === 'cancelled') await expect(result).rejects.toThrow()
      else expect((await result).reason).toBe('completed')
      expect(received).toEqual([{ questions, context: 'Pick a release' }])
      expect(f.calls.filter((c) => c.method === '_agnes/v1/approval.decide')).toHaveLength(1)
      expect(f.calls.some((c) => c.method === '_agnes/v1/session.detach')).toBe(true)
    } finally {
      releaseReceipt()
      await client.close()
    }
  },
)

it.each([undefined, 'refuse'] as const)(
  'streams durable JSONL records and per-turn usage (approval=%s)',
  async (approval) => {
    const { client, f } = setup((_params, ctx) => {
      ctx.push(event(1, 'turn/start', { turn: 1, trigger: 'prompt' }))
      ctx.push(
        event(2, 'cost/ledger', {
          purpose: 'inference',
          effectId: 'i',
          tokens: { input: 5, output: 2, cacheRead: 1, cacheWrite: 0 },
          creditSource: 'estimated',
          model: 'demo',
        }),
      )
      ctx.push(event(3, 'turn/end', { reason: 'completed', lastAssistantSeq: null }))
      return { stopReason: 'end_turn' }
    })
    const records: HeadlessRecord[] = []
    try {
      expect(
        await runHeadless(client, {
          cwd: '/workspace',
          input: 'Hello',
          runId: 'run-1',
          ...(approval ? { unattendedApproval: approval } : {}),
          preset: 'standard',
          permission: 'read-only',
          write: (record) => {
            records.push(record)
          },
        }),
      ).toMatchObject({ reason: 'completed', lastSeq: 3, eventsComplete: true })
      expect(records.map((row) => row.type)).toEqual([
        'start',
        'event',
        'event',
        'event',
        'turn-metrics',
        'result',
      ])
      expect(records.find((row) => row.type === 'turn-metrics')).toMatchObject({
        schemaVersion: 1,
        runId: 'run-1',
        metrics: {
          turn: 1,
          durationMs: 2000,
          toolCalls: 0,
          tokens: { input: 5, output: 2, cacheRead: 1, cacheWrite: 0, reasoning: 0 },
          usageRecords: 1,
        },
      })
      expect(f.calls.find((row) => row.method === 'session/new')?.params).toMatchObject({
        _meta: {
          [META_KEY]: {
            sessionKey: expect.stringMatching(/^agnes:headless:/),
            preset: 'standard',
            permission: 'read-only',
          },
        },
      })
      // Nobody attends a headless run, so its prompt asks for a turn without human-waiting tools.
      expect(
        (f.calls.find((row) => row.method === 'session/prompt')?.params as { _meta: unknown } | undefined)
          ?._meta,
      ).toEqual({
        [META_KEY]: { unattended: true, ...(approval ? { unattendedApproval: approval } : {}) },
      })
      expect(f.calls.at(-1)?.method).toBe('_agnes/v1/session.detach')
    } finally {
      await client.close()
    }
  },
)
it('reports missing usage as null and preserves a backend error outcome', async () => {
  const { client } = setup((_params, ctx) => {
    ctx.push(event(1, 'turn/start', { turn: 1, trigger: 'prompt' }))
    ctx.push(
      event(2, 'turn/end', {
        reason: 'error',
        lastAssistantSeq: null,
        error: { code: 'TRANSCRIPT_EXHAUSTED', message: 'No reply' },
      }),
    )
    throw new Error('No reply')
  })
  const records: HeadlessRecord[] = []
  try {
    expect(
      await runHeadless(client, {
        cwd: '/workspace',
        input: 'Hello',
        write: (row) => {
          records.push(row)
        },
      }),
    ).toMatchObject({ reason: 'error', eventsComplete: true })
    expect(records.find((row) => row.type === 'turn-metrics')).toMatchObject({
      metrics: { tokens: null, usageRecords: 0 },
    })
  } finally {
    await client.close()
  }
})
it('rejects an output failure and detaches rather than reporting success', async () => {
  const { client } = setup((_params, ctx) => {
    ctx.push(event(1, 'turn/start', { turn: 1, trigger: 'prompt' }))
    ctx.push(event(2, 'turn/end', { reason: 'completed', lastAssistantSeq: null }))
    return { stopReason: 'end_turn' }
  })
  try {
    await expect(
      runHeadless(client, {
        cwd: '/workspace',
        input: 'Hello',
        write: (row) => {
          if (row.type === 'event') throw new Error('sink failed')
        },
      }),
    ).rejects.toThrow('sink failed')
  } finally {
    await client.close()
  }
})
