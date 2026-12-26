import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { type DaemonScope, readDaemonDiscovery, resolveDaemonScope } from '@agnes/daemon'
import { rpcError } from '@agnes/protocol'
import { type CreateClientOptions, createClient, JsonRpcError } from '@agnes/sdk'
import { connectWindowsPipe } from '@agnes/system-node/windows-pipe'
import { afterEach, expect, it, vi } from 'vitest'
import type { LocalBackend } from '../launch/backend.js'
import { localPackageAdmin } from '../launch/package-admin.js'
import { localResourceAdmin } from '../launch/resource-admin.js'
import { parseArgs } from '../src/args.js'
import { bootConnect, bootLocalConnect } from '../src/boot/connect.js'

vi.mock('@agnes/daemon', () => ({
  readDaemonDiscovery: vi.fn(),
  resolveDaemonScope: vi.fn(),
  createResourceAdminSurface: () => ({ handle() {}, close() {} }),
  // The resource admin builds its skill feed eagerly; an empty catalog base keeps it offline.
  remoteCatalogBase: () => '',
  marketplaceSkillDocument: () => undefined,
}))
vi.mock('@agnes/daemon/packages', async (original) => ({
  ...(await original<typeof import('@agnes/daemon/packages')>()),
  createAdminSurface: () => ({ handle() {}, close() {} }),
}))
vi.mock('@agnes/system-node/windows-pipe', () => ({ connectWindowsPipe: vi.fn() }))
vi.mock('@agnes/sdk', async (original) => ({
  ...(await original<typeof import('@agnes/sdk')>()),
  createClient: vi.fn(() => ({
    initialize: async () => {},
    close: async () => {},
    on: () => () => {},
  })),
}))
const roots: string[] = []
afterEach(() => {
  vi.resetAllMocks()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

it.each(['automatic CLI', 'manual CLI', 'package Web', 'resource Web'])(
  '%s refreshes only its captured scope and fails closed when discovery changes path',
  async (caller) => {
    const path = '\\\\.\\pipe\\verified-caller'
    const daemonDir = mkdtempSync(join(tmpdir(), 'agh-verified-launch-'))
    roots.push(daemonDir)
    const scope = {
      daemonDir,
      home: '/custom-home',
      workspace: join(daemonDir, 'workspace'),
      scopeID: 'chosen',
      profile: 'chosen',
      dataDir: '/custom-data',
    } as DaemonScope
    const owner = { pid: 123, processStartId: 'win32:123:456' }
    const discovery = { socketPath: path, owner } as NonNullable<
      Awaited<ReturnType<typeof readDaemonDiscovery>>
    >
    vi.mocked(readDaemonDiscovery).mockResolvedValue(discovery)
    vi.mocked(resolveDaemonScope).mockResolvedValue(scope)
    vi.mocked(connectWindowsPipe).mockImplementation(
      async () => new PassThrough() as unknown as Awaited<ReturnType<typeof connectWindowsPipe>>,
    )
    const backend = {
      scope,
      socketPath: path,
      discovery,
      web: { token: 'synthetic-local-test' },
    } as LocalBackend
    const deps = { cwd: '/workspace', home: '/home', agnesVersion: '0.0.0-test', env: {}, log() {} }
    const origin = 'http://127.0.0.1:4177'
    const opened =
      caller === 'automatic CLI'
        ? await bootLocalConnect(parseArgs([]), deps, path, owner, scope)
        : caller === 'manual CLI'
          ? await bootConnect(parseArgs(['--connect', 'pipe:///verified-caller']), deps)
          : caller === 'package Web'
            ? localPackageAdmin(backend, origin)
            : localResourceAdmin(backend, origin)
    const options = vi.mocked(createClient).mock.calls[0]?.[0] as CreateClientOptions
    const factory = options.transportFactories?.unix?.(options.transport)
    expect(factory).toBeTypeOf('function')
    if (!factory) throw new Error('Missing verified factory')
    const handlers = { onMessage() {}, onClose() {} }
    await (await factory(handlers)).close()
    vi.mocked(readDaemonDiscovery).mockResolvedValue({
      ...discovery,
      owner: { ...discovery.owner, pid: 789, processStartId: 'win32:789:999' },
    })
    Object.assign(scope, { dataDir: '/mutated-untrusted-scope' })
    await (await factory(handlers)).close()
    expect(vi.mocked(connectWindowsPipe).mock.calls.map(([value]) => value.pid)).toEqual([123, 789])
    expect(readDaemonDiscovery).toHaveBeenLastCalledWith(expect.objectContaining({ dataDir: '/custom-data' }))
    vi.mocked(readDaemonDiscovery).mockResolvedValue({ ...discovery, socketPath: '\\\\.\\pipe\\other' })
    await expect(factory(handlers)).rejects.toThrow('transport closed')
    expect(connectWindowsPipe).toHaveBeenCalledTimes(2)
    vi.mocked(readDaemonDiscovery).mockResolvedValue(null)
    await expect(factory(handlers)).rejects.toThrow()
    expect(connectWindowsPipe).toHaveBeenCalledTimes(2)
    await opened.close()
  },
)

const input = { query: 'alpha', title: '', workspace: '/work' }
const page = { items: [], truncated: false }
const legacy = '_agnes/v1/admin.history.search'
const searchable = '_agnes/v1/admin.history.searchCancelable'
const cancel = '_agnes/v1/admin.history.cancel'

function historyAdmin() {
  const request =
    vi.fn<
      (
        method: string,
        params: Record<string, unknown>,
        options?: { signal?: AbortSignal },
      ) => Promise<unknown>
    >()
  const daemonDir = mkdtempSync(join(tmpdir(), 'agh-verified-launch-'))
  roots.push(daemonDir)
  const backend = {
    scope: { scopeID: 'chosen', profile: 'chosen', daemonDir },
    socketPath: join(daemonDir, 'admin.sock'),
    web: { token: 'synthetic-local-test' },
  } as LocalBackend
  backend.link = {
    client: (open) => Object.assign(open(), { request }),
    transportFactories: () => ({}),
    ensure: async () => true,
  }
  const admin = localPackageAdmin(backend, 'http://127.0.0.1:4177')
  return { admin, request }
}

it('cancels only the disconnected history search on the shared admin client', async () => {
  const { admin, request } = historyAdmin()
  const first = new AbortController()
  const second = new AbortController()
  try {
    request.mockResolvedValue(page)
    const stopped = AbortSignal.abort()
    await expect(admin.historySearch(input, stopped)).rejects.toBe(stopped.reason)
    expect(request.mock.calls).toEqual([])
    request
      .mockImplementationOnce(
        async (_method, _params, options) =>
          new Promise((_, reject) => {
            const signal = options?.signal
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
          }),
      )
      .mockResolvedValueOnce(page)
      .mockRejectedValueOnce(new Error('cancel unavailable'))
    const pending = admin.historySearch(input, first.signal)
    const other = admin.historySearch(input, second.signal)
    first.abort()
    await expect(pending).rejects.toBe(first.signal.reason)
    await expect(other).resolves.toEqual(page)
    second.abort()
    const ids = request.mock.calls.slice(0, 2).map(([, params]) => params.requestId)
    for (const id of ids) expect(id).toMatch(/^[0-9a-f-]{36}$/)
    expect(ids[0]).not.toBe(ids[1])
    expect(request.mock.calls).toEqual([
      [searchable, { input, requestId: ids[0] }, { signal: first.signal }],
      [searchable, { input, requestId: ids[1] }, { signal: second.signal }],
      [cancel, { requestId: ids[0] }],
    ])
  } finally {
    await admin.close()
  }
})

it.each(['success', 'abort', 'failure'])(
  'uses legacy history directly without a signal and detaches cancellation before fallback (%s)',
  async (outcome) => {
    const { admin, request } = historyAdmin()
    const controller = new AbortController()
    const missing = new JsonRpcError(rpcError('METHOD_NOT_FOUND'))
    try {
      request
        .mockResolvedValueOnce(page)
        .mockRejectedValueOnce(missing)
        .mockImplementationOnce(async () => {
          if (outcome === 'failure') throw missing
          if (outcome === 'abort') controller.abort()
          controller.signal.throwIfAborted()
          return page
        })
      await expect(admin.historySearch(input)).resolves.toEqual(page)
      const fallback = admin.historySearch(input, controller.signal)
      if (outcome === 'success') await expect(fallback).resolves.toEqual(page)
      else if (outcome === 'failure') await expect(fallback).rejects.toBe(missing)
      else await expect(fallback).rejects.toMatchObject({ name: 'AbortError' })
      expect(request.mock.calls).toEqual([
        [legacy, input],
        [searchable, { input, requestId: expect.any(String) }, { signal: controller.signal }],
        [legacy, input, { signal: controller.signal }],
      ])
    } finally {
      await admin.close()
    }
  },
)

it.each([
  new JsonRpcError(rpcError('CAPABILITY_DENIED')),
  new JsonRpcError(rpcError('INVALID_PARAMS')),
  Object.assign(new Error('not an SDK error'), { code: -32601 }),
  new JsonRpcError(rpcError('METHOD_NOT_FOUND')),
])('does not replay a refused, failed or canceled history search (%s)', async (error) => {
  const { admin, request } = historyAdmin()
  const controller = new AbortController()
  const interrupted = error instanceof JsonRpcError && error.code === -32601
  try {
    request.mockRejectedValueOnce(error).mockResolvedValue({})
    const pending = admin.historySearch(input, controller.signal)
    if (interrupted) controller.abort()
    await expect(pending).rejects.toBe(error)
    controller.abort()
    expect(request.mock.calls.map(([method]) => method)).toEqual(
      interrupted ? [searchable, cancel] : [searchable],
    )
  } finally {
    await admin.close()
  }
})
