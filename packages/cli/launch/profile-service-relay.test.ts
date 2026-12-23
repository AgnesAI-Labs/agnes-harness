import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Client } from '@agnes/sdk'
import { expect, it, vi } from 'vitest'
import { attestDesktopLaunch } from './companion-attestation.js'
import { profileServiceRelay } from './profile-service-relay.js'

const profile = 'work'
const integrity = `sha256-${'f'.repeat(64)}`
const rowId = 'ext:yuzigewmy.skypilot/main'
const extension = `plugin/${createHash('sha256').update(rowId).digest('hex').slice(0, 16)}`
const entry = {
  packageId: '@yuzigewmy/skypilot',
  rowId,
  integrity,
  id: 'desktop-companion',
  placement: 'sidebar',
  companion: 'skypilot',
  title: { en: 'SkyPilot' },
  markdown: { en: 'SkyPilot' },
}
const status = { profile, integrity, service: 'skypilot.companion.status' }
const launch = { profile, integrity, service: 'skypilot.launch', operationId: 'one' }

const digest = 'a'.repeat(64)
function fixture() {
  const attest = vi.fn(async (_digest: string) => {})
  const origin = 'http://127.0.0.1:7000'
  const call = vi.fn(async (method: string, params: unknown) => {
    if (method === '_agnes/v1/clientModules.uiEntries') {
      expect(params).toEqual({ profile })
      return { entries: [entry] }
    }
    if ((params as { service?: string }).service === 'skypilot.companion.attest')
      return { output: { digest } }
    return { state: 'running', operationId: 'one' }
  })
  const post = async (body: Record<string, unknown>, headers = {}, remoteAddress = '127.0.0.1') => {
    const reply = vi.fn()
    const relay = profileServiceRelay({
      profile,
      origin,
      attest,
      client: { call } as unknown as Client,
      initialize: async () => ({}),
      body: async () => body,
      reply,
    })
    const request = {
      url: '/api/skypilot/companion',
      method: 'POST',
      headers: { host: new URL(origin).host, origin, 'x-agnes-companion-local': '1', ...headers },
      socket: { remoteAddress },
      resume: vi.fn(),
    } as unknown as IncomingMessage
    expect(await relay(request, {} as ServerResponse)).toBe(true)
    return reply.mock.calls[0]?.[1]
  }
  return { call, post, attest }
}

it('binds the companion to a fresh approved entry for every query, effect and operation read', async () => {
  const { call, post } = fixture()
  expect(await post(status)).toBe(200)
  expect(call).toHaveBeenLastCalledWith('_agnes/v1/extension.callScoped', {
    extension,
    service: status.service,
    input: {},
  })
  for (const service of ['skypilot.launch', 'skypilot.stop']) {
    const params = { extension, service, operationId: 'one' }
    expect(await post({ ...launch, service })).toBe(200)
    expect(call).toHaveBeenLastCalledWith('_agnes/v1/extension.callScoped', { ...params, input: {} })
    expect(await post({ ...launch, service, read: true })).toBe(200)
    expect(call).toHaveBeenLastCalledWith('_agnes/v1/extension.readOperation', {
      ...params,
      includeApprovalStatus: true,
    })
  }
  for (const entries of [
    [],
    [{ ...entry, companion: undefined }],
    [{ ...entry, integrity: `sha256-${'a'.repeat(64)}` }],
    [{ ...entry, rowId: 'ext:other/main' }],
    [{ ...entry, packageId: '@other/skypilot' }],
  ]) {
    call.mockResolvedValueOnce({ entries } as never)
    expect(await post({ ...launch, read: true })).toBe(403)
    expect(call).toHaveBeenLastCalledWith('_agnes/v1/clientModules.uiEntries', { profile })
  }
})

it('rejects remote, forwarded, cross-profile and page-selected capabilities before dispatch', async () => {
  const { call, post } = fixture()
  for (const headers of [
    { origin: 'https://other.invalid' },
    { 'x-agnes-companion-local': undefined },
    { 'x-forwarded-for': '127.0.0.1' },
    { forwarded: 'for=10.0.0.1' },
  ])
    expect(await post(launch, headers)).toBe(403)
  expect(await post(launch, {}, '10.0.0.1')).toBe(403)
  expect(await post({ ...launch, profile: 'other' })).toBe(403)
  for (const body of [
    { ...launch, service: 'skypilot.configure' },
    { ...launch, operationId: '' },
    { ...launch, operationId: undefined },
    { ...launch, extension },
    { ...launch, input: { approved: true } },
    { ...launch, read: false },
    { ...status, operationId: 'one' },
    { ...status, read: true },
  ])
    expect(await post(body)).toBe(400)
  expect(call).not.toHaveBeenCalled()
})

it('attests a pinned launch before dispatch, never letting the browser choose a digest or a grant', async () => {
  const { call, post, attest } = fixture()
  expect(await post({ ...status, service: 'skypilot.companion.attest' })).toBe(400)
  expect(await post({ ...launch, digest })).toBe(400)
  expect(await post({ ...launch, read: true })).toBe(200)
  expect(attest).not.toHaveBeenCalled()
  attest.mockRejectedValueOnce(new Error('No desktop'))
  expect(await post(launch)).toBe(503)
  expect(attest).toHaveBeenCalledWith(digest)
  expect(call).toHaveBeenLastCalledWith('_agnes/v1/extension.callScoped', {
    extension,
    service: 'skypilot.companion.attest',
    input: {},
  })
  expect(await post(launch)).toBe(200)
  expect(call).toHaveBeenLastCalledWith('_agnes/v1/extension.callScoped', {
    extension,
    service: launch.service,
    operationId: 'one',
    input: {},
  })
})

it('requires a matching desktop response and releases IPC listeners on disconnect or refusal', async () => {
  const ipc = Object.assign(new EventEmitter(), { connected: true, send: vi.fn() })
  await expect(attestDesktopLaunch('../invalid', ipc)).rejects.toThrow()
  expect(ipc.send).not.toHaveBeenCalled()
  const granted = attestDesktopLaunch(digest, ipc)
  expect(ipc.send).toHaveBeenCalledWith({ type: 'companion-attest', digest }, expect.any(Function))
  ipc.emit('message', { type: 'companion-attested', digest: 'bad', ok: false })
  ipc.emit('message', { type: 'companion-attested', digest, ok: true })
  await granted
  const denied = attestDesktopLaunch(digest, ipc)
  ipc.emit('message', { type: 'companion-attested', digest, ok: false })
  await expect(denied).rejects.toThrow()
  const closed = attestDesktopLaunch(digest, ipc)
  ipc.emit('disconnect')
  await expect(closed).rejects.toThrow()
  expect(ipc.listenerCount('message')).toBe(0)
  expect(ipc.listenerCount('disconnect')).toBe(0)
})
