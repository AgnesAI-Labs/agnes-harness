import { expect, it } from 'vitest'
import { importPublic } from './revision.js'
import { measureTurn } from './turn.js'

it('attaches real public SDK listeners before a synchronous preview and validates its main terminal', async () => {
  const { META_KEY } = await importPublic(process.cwd(), '@agnes/protocol')
  const sdk = await importPublic(process.cwd(), '@agnes/sdk')
  let now = 100
  let previewEnabled = false
  const session = new sdk.Session(
    {
      bufferLimit: 16,
      journal: sdk.memoryJournal(),
      notice(error: unknown) {
        throw new Error(JSON.stringify(error))
      },
      async call(method: string, params: { filter: { preview: boolean } }) {
        if (method === '_agnes/v1/session.attach') {
          previewEnabled = params.filter.preview === true
          return { generation: 1, lastSeq: 0, resolvedProfileHash: null }
        }
        return {}
      },
    },
    's',
  )
  session.prompt = async () => {
    const emit = (seq: number, type: string, data: object) =>
      session.onNotification('_agnes/v1/session.event', {
        sessionId: 's',
        event: {
          seq,
          ts: '2026-11-12T00:00:00.000Z',
          id: '00000000000000000000000001',
          v: 1,
          lane: 'main',
          actor: { id: 'u', org: 'local', role: 'owner', deptPath: [], attrs: {} },
          origin: 'system',
          trust: 'trusted',
          type,
          data,
        },
        _meta: {
          [META_KEY]: { promptTurnId: '1', eventSequence: seq, generation: 1, lane: 'main', phase: 'event' },
        },
      })
    emit(1, 'turn/start', { turn: 1, trigger: 'prompt' })
    now = 101
    session.onNotification('_agnes/v1/session.preview', {
      sessionId: 's',
      lane: 'main',
      effectId: 'e',
      stream: 'thinking',
      offset: 0,
      delta: 'thinking',
    })
    now = 120
    if (previewEnabled)
      session.onNotification('_agnes/v1/session.preview', {
        sessionId: 's',
        lane: 'main',
        effectId: 'e',
        stream: 'text',
        offset: 0,
        delta: 'public',
      })
    emit(2, 'turn/end', { reason: 'completed', lastAssistantSeq: null })
    now = 180
    return { reason: 'completed', lastSeq: 2 }
  }
  expect(await measureTurn(session, () => now)).toMatchObject({
    ttftMs: 20,
    turnMs: 80,
    startedMs: 100,
    finishedMs: 180,
    lastSeq: 2,
    textBytes: 6,
  })
  expect(session.attached).toBe(false)
  session.prompt = async () => {
    session.onNotification('_agnes/v1/session.event', {
      sessionId: 's',
      event: {
        seq: 3,
        ts: '2026-11-12T00:00:00.000Z',
        id: '00000000000000000000000003',
        v: 1,
        lane: 'main',
        actor: { id: 'u', org: 'local', role: 'owner', deptPath: [], attrs: {} },
        origin: 'system',
        trust: 'trusted',
        type: 'x/core/empty-response',
        ignorable: true,
        data: { attempt: 0, exhausted: false },
      },
      _meta: {
        [META_KEY]: { promptTurnId: '2', eventSequence: 3, generation: 1, lane: 'main', phase: 'event' },
      },
    })
    return { reason: 'aborted', lastSeq: 3 }
  }
  await expect(measureTurn(session, () => now)).rejects.toThrow(/empty final.*unsupported/)
  expect(session.attached).toBe(false)
})
