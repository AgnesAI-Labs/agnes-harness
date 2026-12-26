import { describe, expect, it } from 'vitest'
import type { Method } from '../src/index.js'
import { assertWireFrame, MAX_FRAME, packet, parseJson, records } from '../src/wire.js'

async function drain(...chunks: Buffer[]) {
  const result = []
  async function* source() {
    yield* chunks
  }
  for await (const entry of records(source())) result.push(parseJson(entry))
  return result
}
describe('native IPC v2', () => {
  it('bounds length before allocation and handles fragmented and coalesced packets', async () => {
    const a = packet(Buffer.from('"🪟"'))
    expect(a.readUInt32BE()).toBe(6)
    expect(await drain(a.subarray(0, 1), a.subarray(1, 6), Buffer.concat([a.subarray(6), a]))).toEqual([
      '🪟',
      '🪟',
    ])
    const oversized = Buffer.alloc(4)
    oversized.writeUInt32BE(MAX_FRAME + 1)
    for (const bad of [oversized, Buffer.alloc(4), a.subarray(0, 3), a.subarray(0, -1)]) {
      await expect(drain(bad)).rejects.toThrow('INVALID_REQUEST')
    }
  })
  it('rejects duplicate escaped members, unsafe numbers, prototype keys and malformed Unicode without echoing data', () => {
    for (const text of [
      '{"secret":{"a":1,"\\u0061":2}}',
      '1e999',
      '9007199254740993',
      '"\\ud800"',
      '{"__proto__":1}',
      '"secret',
    ]) {
      expect(() => parseJson(Buffer.from(text))).toThrow(/^INVALID_REQUEST$/)
    }
    expect(() => parseJson(Buffer.from([34, 255, 34]))).toThrow()
  })
  const header = { v: 2, seq: 1, connection: 'c', requestId: 'r', timeoutMs: 500 } as const
  const request = {
    kind: 'request' as const,
    header: { ...header, method: 'operate' as const, leaseId: 'l' },
    payload: {
      toolUseId: 't',
      request: JSON.stringify({ method: 'listWindows', params: { appHandle: 'app' } }),
      grantRevision: 1,
      cancelEpoch: 0,
      operationId: 'op',
      permit: 'signed',
    },
  }
  it('binds the v2 negotiation to the role and handshake step', () => {
    const hex = 'a'.repeat(64)
    const payload = {
      min: 2,
      max: 2,
      role: 'execution',
      helperBuild: 'build',
      manifestDigest: hex,
      contractSha256: hex,
      challenge: hex,
    }
    const start = { kind: 'request', header: { ...header, method: 'hello' }, payload }
    assertWireFrame(start, 'hello')
    expect(() => assertWireFrame(start, 'hello', 'management')).toThrow()
    assertWireFrame({ ...start, payload: { ...payload, role: 'management' } }, 'hello', 'management')
    for (const patch of [{ min: 1 }, { max: 3 }, { challenge: 'short' }])
      expect(() => assertWireFrame({ ...start, payload: { ...payload, ...patch } }, 'hello')).toThrow()
    const finish = { ...start, header: { ...start.header, seq: 2 }, payload: { proof: hex } }
    assertWireFrame(finish, 'hello')
    expect(() => assertWireFrame({ ...start, payload: finish.payload }, 'hello')).toThrow()
    expect(() => assertWireFrame({ ...finish, payload }, 'hello')).toThrow()
  })
  it('accepts only a signed method envelope on the execution lane', () => {
    assertWireFrame(request, 'operate')
    const page = {
      ...request.payload,
      request: JSON.stringify({ method: 'getState', params: { appHandle: 'app', windowId: 'w' } }),
      stateBytes: 4096,
    }
    assertWireFrame({ ...request, payload: page }, 'operate')
    const reopen = {
      ...request.payload,
      request: JSON.stringify({ method: 'show', params: { appHandle: 'app' } }),
      allowReopen: true,
    }
    assertWireFrame({ ...request, payload: reopen }, 'operate')
    const move = { method: 'mouseMove', params: { appHandle: 'a', snapshotId: 's', elementId: 'e' } }
    const hover = { ...request.payload, request: JSON.stringify(move), semanticHover: true }
    assertWireFrame({ ...request, payload: hover }, 'operate')
    const paste = { method: 'paste', params: { appHandle: 'a', windowId: 'w', text: 'draft' } }
    const menu = { ...request.payload, request: JSON.stringify(paste), menuPaste: true }
    assertWireFrame({ ...request, payload: menu }, 'operate')
    for (const invalid of [
      { ...menu, menuPaste: false },
      { ...menu, destination: 'sample' },
      { ...menu, request: hover.request },
      { ...menu, request: JSON.stringify({ ...paste, params: { ...paste.params, format: 'html' } }) },
      { ...hover, semanticHover: false },
      { ...hover, destination: 'sample' },
      { ...hover, request: reopen.request },
      { ...hover, request: JSON.stringify({ ...move, params: { ...move.params, useSystemInput: true } }) },
    ])
      expect(() => assertWireFrame({ ...request, payload: invalid }, 'operate')).toThrow()
    const action = {
      ...request.payload,
      request: JSON.stringify({
        method: 'performAction',
        params: { appHandle: 'a', windowId: 'w', snapshotId: 's', elementId: 'e', action: 'AXPress' },
      }),
      actionRef: 'a'.repeat(64),
      schemaRevision: 'macos-ax-1',
    }
    assertWireFrame({ ...request, payload: action }, 'operate')
    const { schemaRevision: _revision, ...missingRevision } = action
    const { actionRef: _ref, ...missingRef } = action
    for (const payload of [
      missingRevision,
      missingRef,
      { ...action, actionRef: '0'.repeat(63) },
      { ...action, schemaRevision: '' },
      { ...action, destination: 'sample' },
      { ...action, request: page.request },
      { ...action, request: reopen.request },
      { ...action, stateBytes: 256 },
      { ...reopen, allowReopen: false },
      { ...reopen, destination: 'sample' },
      { ...reopen, request: JSON.stringify({ method: 'show', params: { appHandle: 'app', windowId: 'w' } }) },
      { ...page, allowReopen: true },
      { ...request.payload, stateBytes: 4096 },
      ...[true, 0, 1.5, 1048577].map((stateBytes) => ({ ...page, stateBytes })),
      ...['sample', 'history'].map((destination) => ({ ...page, destination })),
    ]) {
      expect(() => assertWireFrame({ ...request, payload }, 'operate')).toThrow('INVALID_REQUEST')
    }
    expect(() => assertWireFrame(request, 'operate', 'management')).toThrow()
    for (const patch of [{ v: 1 }, { leaseId: '' }, { actionId: 'a' }])
      expect(() =>
        assertWireFrame({ ...request, header: { ...request.header, ...patch } }, 'operate'),
      ).toThrow()
    for (const method of ['probe', 'read', 'discover', 'observe', 'prepare', 'execute', 'constructor']) {
      const frame = { ...request, header: { ...request.header, method } }
      expect(() => assertWireFrame(frame, method as Method)).toThrow()
    }
    for (const patch of [
      { request: '{"action":"list_apps"}' },
      { request: '{"method":"listApps","params":{},"action":"list_apps"}' },
      { request: '{"method":"listApps","method":"listApps","params":{}}' },
      { request: '{"method":"listApps","params":[]}' },
      { request: '{"method":"list_apps","params":{}}' },
      { request: '{"method":"permissionStatus","params":{}}' },
      ...['getCapabilities', 'listApps', 'findApps', 'handoff'].map((method) => ({
        request: JSON.stringify({ method, params: {} }),
      })),
      { request: {} },
      { permit: '' },
      { grantRevision: 0 },
      { cancelEpoch: -1 },
      { planId: 'id' },
    ]) {
      const payload = { ...request.payload, ...patch }
      expect(() => assertWireFrame({ ...request, payload }, 'operate')).toThrow('INVALID_REQUEST')
    }
  })
  it('isolates management, feedback and cancellation envelopes', () => {
    const frame = {
      kind: 'request',
      header: { ...header, method: 'guide.dismiss' },
      payload: { guideId: 'g' },
    }
    assertWireFrame(frame, 'guide.dismiss', 'management')
    expect(() => assertWireFrame(frame, 'guide.dismiss')).toThrow()
    const probe = {
      ...frame,
      header: { ...header, method: 'permission.probe' },
      payload: { kind: 'accessibility' },
    }
    assertWireFrame(probe, 'permission.probe', 'management')
    expect(() => assertWireFrame(probe, 'permission.probe')).toThrow()
    for (const method of ['turn.begin', 'turn.end', 'feedback.keepAlive', 'feedback.preference'] as const) {
      const payload =
        method === 'turn.begin' || method === 'feedback.preference'
          ? { turn: 't', animation: false }
          : { turn: 't' }
      const message = { ...request, header: { ...request.header, method }, payload }
      assertWireFrame(message, method)
      expect(() => assertWireFrame(message, method, 'management')).toThrow()
      for (const patch of [{ animation: 'yes' }, { target: 'w' }, { point: [1, 2] }, { turn: '' }])
        expect(() => assertWireFrame({ ...message, payload: { ...payload, ...patch } }, method)).toThrow()
    }
    for (const method of ['cancel', 'revoke'] as const) {
      const message = {
        kind: 'request' as const,
        header: { ...header, method, leaseId: 'l', actionId: 'a' },
        payload: { leaseId: 'l', actionId: 'a', epoch: 2 },
      }
      assertWireFrame(message, method)
      for (const patch of [{ leaseId: 'other' }, { actionId: 'other' }])
        expect(() =>
          assertWireFrame({ ...message, payload: { ...message.payload, ...patch } }, method),
        ).toThrow()
    }
    const ack = {
      kind: 'cancelAck',
      seq: 1,
      requestId: 'r',
      result: { epoch: 2, inFlight: [], cleanup: 'clear' },
    }
    assertWireFrame(ack, 'cancel')
    expect(() => assertWireFrame(ack, 'operate')).toThrow()
    expect(() => assertWireFrame({ ...ack, secret: 'no' }, 'cancel')).toThrow()
  })
  it('requires one result or a non-retryable failure, including cleanup failures', () => {
    const frame = { kind: 'response', requestId: 'r', seq: 1, ok: true }
    for (const result of [[], { dispatched: true }])
      assertWireFrame({ ...frame, payload: { result } }, 'operate')
    for (const payload of [{ data: {} }, { chunk: {} }, { result: null }, { result: [], receipt: {} }])
      expect(() => assertWireFrame({ ...frame, payload }, 'operate')).toThrow()
    const failed = { ...frame, ok: false, phase: 'operate', retryableRead: false, code: 'CLEANUP_FAILED' }
    assertWireFrame(failed, 'operate')
    const ax = (axCode: unknown, dispatched = true) => ({
      ...frame,
      payload: { result: { dispatched }, axCode },
    })
    for (const axCode of [0, -25205]) assertWireFrame(ax(axCode), 'operate')
    for (const axCode of [0, -25214, -25206, -25204, -25202, -25200]) {
      for (const code of ['UNKNOWN_OUTCOME', 'READBACK_FAILED', 'CLEANUP_FAILED'])
        assertWireFrame({ ...failed, code, axCode }, 'operate')
      expect(() => assertWireFrame(ax(axCode, false), 'operate')).toThrow()
    }
    for (const axCode of [1, -25199, -25215, -25204.5, '0', null, true]) {
      expect(() => assertWireFrame({ ...failed, axCode }, 'operate')).toThrow()
      expect(() => assertWireFrame(ax(axCode), 'operate')).toThrow()
    }
    for (const invalid of [
      ax(-25206),
      { ...failed, axCode: 0, phase: 'open' },
      { ...failed, axCode: 0, code: 'DENIED' },
      { ...failed, axCode: 0, detail: 'TEXT_NOT_FOUND' },
      { ...failed, axCode: 0, payload: {} },
      { ...frame, axCode: 0, payload: { result: { dispatched: true } } },
    ])
      expect(() => assertWireFrame(invalid, 'operate')).toThrow()
    expect(() => assertWireFrame(ax(0), 'open')).toThrow()
    expect(() => assertWireFrame({ ...failed, axCode: 0 }, 'open')).toThrow()
    for (const patch of [{ retryableRead: true }, { code: 'EXPIRED_PLAN' }, { code: 'untrusted' }])
      expect(() => assertWireFrame({ ...failed, ...patch }, 'operate')).toThrow()
    const hover = { ...failed, code: 'UNSUPPORTED', detail: 'HOVER_UNAVAILABLE' }
    const staleShow = { ...failed, code: 'STALE_TARGET', detail: 'SHOW_PREFLIGHT_STALE' }
    assertWireFrame(staleShow, 'operate')
    expect(() => assertWireFrame(staleShow, 'open')).toThrow()
    for (const patch of [{ code: 'DENIED' }, { phase: 'open' }, { retryableRead: true }, { axCode: 0 }])
      expect(() => assertWireFrame({ ...staleShow, ...patch }, 'operate')).toThrow()
    assertWireFrame(hover, 'operate')
    assertWireFrame({ ...failed, code: 'UNSUPPORTED' }, 'operate')
    for (const patch of [
      { code: 'UNKNOWN_OUTCOME' },
      { code: 'DENIED' },
      { phase: 'HOVER_UNAVAILABLE' },
      { detail: 'hover_unavailable' },
      { detail: 'untrusted text' },
      { detail: null },
      { retryableRead: true },
      { payload: { result: {} } },
      { extra: true },
    ])
      expect(() => assertWireFrame({ ...hover, ...patch }, 'operate')).toThrow()
    for (const method of ['open', 'ping', 'cancel', 'close'] as const)
      expect(() => assertWireFrame(hover, method)).toThrow()
    const ambiguous = { ...failed, code: 'AMBIGUOUS' }
    assertWireFrame(ambiguous, 'operate')
    for (const detail of ['TEXT_NOT_FOUND', 'AMBIGUOUS_TEXT']) {
      const selection = { ...ambiguous, detail }
      assertWireFrame(selection, 'operate')
      expect(() => assertWireFrame(selection, 'open')).toThrow()
      for (const patch of [
        { code: 'UNSUPPORTED' },
        { code: 'STALE_TARGET' },
        { code: 'UNKNOWN_OUTCOME' },
        { code: detail },
        { phase: detail },
        { detail: 'HOVER_UNAVAILABLE' },
        { detail: 'untrusted text' },
        { retryableRead: true },
        { text: 'private' },
      ])
        expect(() => assertWireFrame({ ...selection, ...patch }, 'operate')).toThrow()
    }
  })
})

describe('visual feedback events', () => {
  const event = (payload: unknown) => ({
    kind: 'event',
    streamSeq: 1,
    epoch: 0,
    topic: 'visual',
    payload,
  })
  it('accepts light, point, clear and clearAll instructions', () => {
    for (const payload of [
      { kind: 'light', owner: 'turn', window: '42' },
      { kind: 'point', owner: 'turn', window: '42', sequence: 1, x: 10.5, y: -2, gesture: { kind: 'move' } },
      {
        kind: 'point',
        owner: 'turn',
        window: '42',
        sequence: 2,
        x: 1,
        y: 2,
        gesture: { kind: 'click', count: 2, holdMs: 150 },
      },
      {
        kind: 'point',
        owner: 'turn',
        window: '42',
        sequence: 3,
        x: 1,
        y: 2,
        gesture: { kind: 'drag', toX: 30, toY: 40, durationMs: 300 },
      },
      { kind: 'clear', owner: 'turn' },
      { kind: 'clearAll' },
    ])
      assertWireFrame(event(payload), 'ping')
  })
  it('rejects malformed or unbounded visual feedback payloads', () => {
    for (const payload of [
      { kind: 'light', owner: '', window: '42' },
      { kind: 'light', owner: 'turn', window: '' },
      { kind: 'light', owner: 'turn', window: '42', extra: true },
      { kind: 'point', owner: 'turn', window: '42', sequence: 0, x: 1, y: 2, gesture: { kind: 'move' } },
      {
        kind: 'point',
        owner: 'turn',
        window: '42',
        sequence: 1,
        x: 1,
        y: 2,
        gesture: { kind: 'click', count: 3, holdMs: 0 },
      },
      {
        kind: 'point',
        owner: 'turn',
        window: '42',
        sequence: 1,
        x: 1,
        y: 2,
        gesture: { kind: 'click', count: 1, holdMs: -1 },
      },
      {
        kind: 'point',
        owner: 'turn',
        window: '42',
        sequence: 1,
        x: 1,
        y: 2,
        gesture: { kind: 'drag', toX: 3, toY: 4, durationMs: 600_001 },
      },
      { kind: 'point', owner: 'turn', window: '42', sequence: 1, x: 1, y: 2, gesture: { kind: 'scroll' } },
      { kind: 'clear' },
      { kind: 'clearAll', owner: 'turn' },
      { kind: 'other', owner: 'turn' },
    ])
      expect(() => assertWireFrame(event(payload), 'ping')).toThrow()
  })
})
