/** @vitest-environment happy-dom */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { companionClient } from '../src/declarative-ui/companion-client.js'

const target = { profile: 'work', integrity: `sha256-${'a'.repeat(64)}` }
const status = { supported: true, configured: true, running: false }

beforeEach(() => {
  vi.stubGlobal('location', new URL('http://127.0.0.1:4177/'))
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  delete document.body.dataset.aghActiveBackend
})

it('queries typed status only from the local workbench and binds the current entry', async () => {
  const request = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ output: status }))
  const client = companionClient(target)
  vi.stubGlobal('location', new URL('http://localhost:4177/'))
  await expect(client.status()).rejects.toThrow('unavailable')
  vi.stubGlobal('location', new URL('http://127.0.0.1:4177/'))
  document.body.dataset.aghActiveBackend = 'cloud'
  await expect(client.status()).rejects.toThrow('unavailable')
  expect(request).not.toHaveBeenCalled()
  delete document.body.dataset.aghActiveBackend
  await expect(client.status()).resolves.toEqual(status)
  expect(request).toHaveBeenCalledWith(
    '/api/skypilot/companion',
    expect.objectContaining({
      method: 'POST',
      credentials: 'same-origin',
      headers: expect.objectContaining({ 'x-agnes-companion-local': '1' }),
    }),
  )
  expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toEqual({
    ...target,
    service: 'skypilot.companion.status',
  })
  request.mockResolvedValueOnce(Response.json({ output: { ...status, configured: 'yes' } }))
  await expect(client.status()).rejects.toThrow('unavailable')
})

function receipts(...responses: Record<string, unknown>[]) {
  const sent: Record<string, unknown>[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const body = JSON.parse(String(init?.body))
    sent.push(body)
    return Response.json({ operationId: body.operationId, ...responses.shift() })
  })
  return sent
}

it('reuses the original operation only after an allowed read and returns only completed output', async () => {
  const waiting = { state: 'approval-required', decision: { id: 'one', sessionId: null, profileId: 'work' } }
  const sent = receipts(
    waiting,
    { ...waiting, approvalStatus: 'pending' },
    { ...waiting, approvalStatus: 'allowed' },
    { state: 'running', output: { action: 'launched' } },
    { state: 'completed', output: { action: 'focused' } },
    { state: 'completed', output: { action: 'stopped' } },
  )
  const approve = vi.fn()
  const client = companionClient(target, undefined, approve)
  await expect(client.launch()).rejects.toThrow('approval-required')
  const operationId = sent[0]?.operationId
  expect(operationId).toEqual(expect.any(String))
  expect(approve).toHaveBeenCalledWith({ ...waiting, operationId })
  await expect(client.launch()).rejects.toThrow('approval-required')
  await expect(client.launch()).rejects.toThrow('running')
  await expect(client.launch()).resolves.toEqual({ action: 'focused' })
  const submit = { ...target, service: 'skypilot.launch', operationId }
  const read = { ...submit, read: true }
  expect(sent).toEqual([submit, read, read, submit, read])
  await expect(client.stop()).resolves.toEqual({ action: 'stopped' })
  expect(sent.at(-1)).toEqual({
    ...target,
    service: 'skypilot.stop',
    operationId: expect.not.stringMatching(String(operationId)),
  })
})

it('reconciles unconfirmed operations without replay and treats rejection as terminal', async () => {
  const sent = receipts(
    { state: 'unknown', output: { action: 'launched' } },
    { state: 'approval-required', approvalStatus: 'rejected' },
    { state: 'refused', output: { action: 'launched' } },
    { state: 'completed', output: { action: 'configure' } },
  )
  const client = companionClient(target)
  await expect(client.launch()).rejects.toThrow('unknown')
  await expect(client.launch()).rejects.toThrow('refused')
  expect(sent[1]).toEqual({ ...sent[0], read: true })
  await expect(client.launch()).rejects.toThrow('refused')
  expect(sent[2]?.operationId).not.toBe(sent[0]?.operationId)
  await expect(client.launch()).resolves.toEqual({ action: 'configure' })
})

it('rejects mismatched, incomplete and cancelled receipts', async () => {
  receipts(
    { state: 'completed', operationId: 'other', output: { action: 'launched' } },
    { state: 'completed', output: { action: 'stopped' } },
    { state: 'cancelled', output: { action: 'launched' } },
  )
  const client = companionClient(target)
  await expect(client.launch()).rejects.toThrow('unknown')
  await expect(client.launch()).rejects.toThrow('unknown')
  await expect(client.launch()).rejects.toThrow('refused')
})

it('checks live state after a terminal unknown read and only starts a new operation on a later click', async () => {
  const sent = receipts(
    { state: 'unknown' },
    { state: 'unknown' },
    { output: status },
    { state: 'completed', output: { action: 'launched' } },
  )
  const client = companionClient(target)
  await expect(client.launch()).rejects.toThrow('unknown')
  await expect(client.launch()).rejects.toThrow('unknown')
  expect(sent[1]).toEqual({ ...sent[0], read: true })
  expect(sent.slice(2)).toEqual([{ ...target, service: 'skypilot.companion.status' }])
  await expect(client.launch()).resolves.toEqual({ action: 'launched' })
  expect(sent[3]?.operationId).not.toBe(sent[0]?.operationId)
})
