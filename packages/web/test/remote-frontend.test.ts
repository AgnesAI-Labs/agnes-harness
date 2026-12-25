// @vitest-environment happy-dom

import {
  CLOUD_AUTHORIZATION_PATH,
  frontendPublication,
  REMOTE_FRONTEND_INFO,
  REMOTE_FRONTEND_KEY_VERSION,
  REMOTE_FRONTEND_WS,
  remoteFrontendOrigin,
  remoteFrontendSessionPath,
  withRemoteFrontend,
} from '@agnes/protocol'
import { expect, it, vi } from 'vitest'
import { createBackendConnection } from '../src/app/backend-connection.js'
import {
  bindCloudCredential,
  bumpCloudCredentialGeneration,
  CLOUD_CREDENTIAL_GENERATION_PREFIX,
  forgetCloudCredential,
  readCloudCredentialGeneration,
  readCloudCredentialRef,
  subscribeCloudCredentialReplacement,
} from '../src/backends/cloud-key.js'
import { setLocalWorkbenchHost } from '../src/backends/local-workbench-bus.js'
import {
  authorizeRemoteFrontend,
  discoverCloudOrigin,
  forgetRemoteAccess,
  remoteTransportOrigin,
} from '../src/remote-authorization.js'
import * as remoteFrontend from '../src/remote-frontend.js'
import {
  backendResourceUrl,
  needsRemoteFrontendReload,
  prepareRemoteFrontend,
  readRemoteFrontendInfo,
  remoteFrontendFetch,
  selectedRemoteOrigin,
} from '../src/remote-frontend.js'

it.each([
  { remote: false, denied: false },
  { remote: true, denied: false },
  { remote: false, denied: true },
])(
  'scopes client identity to the tab and bounds the handshake (remote=$remote, storage denied=$denied)',
  async ({ remote, denied }) => {
    vi.useFakeTimers()
    const sockets: Socket[] = []
    class Socket {
      readyState = 0
      bufferedAmount = 0
      sent: string[] = []
      listeners = new Map<string, Set<(event: object) => void>>()
      constructor() {
        sockets.push(this)
      }
      addEventListener(type: string, listener: (event: object) => void) {
        const listeners = this.listeners.get(type) ?? new Set()
        listeners.add(listener)
        this.listeners.set(type, listeners)
      }
      removeEventListener(type: string, listener: (event: object) => void) {
        this.listeners.get(type)?.delete(listener)
      }
      emit(type: string) {
        for (const listener of this.listeners.get(type) ?? []) listener({})
      }
      send(value: string) {
        this.sent.push(value)
      }
      close() {
        this.readyState = 3
        this.emit('close')
      }
    }
    vi.stubGlobal('WebSocket', Socket)
    vi.spyOn(remoteFrontend, 'selectedRemoteOrigin').mockReturnValue(
      remote ? 'https://cloud.fixture' : undefined,
    )
    vi.spyOn(remoteFrontend, 'frontendBackendIdentity').mockReturnValue('cloud-fixture')
    const descriptor = Object.getOwnPropertyDescriptor(window, 'sessionStorage')
    const before = JSON.stringify(localStorage)
    const url = 'ws://127.0.0.1:4321/'
    const clients: ReturnType<typeof createBackendConnection>['client'][] = []
    const open = (wsUrl: string) => {
      const { client } = createBackendConnection(wsUrl)
      clients.push(client)
      return client
    }
    let pending: Promise<unknown> | undefined
    try {
      if (denied) {
        Object.defineProperty(window, 'sessionStorage', {
          configurable: true,
          get() {
            throw new DOMException('Storage denied', 'SecurityError')
          },
        })
      } else {
        Object.defineProperty(window, 'sessionStorage', { configurable: true, value: new Storage() })
      }
      const client = open(url)
      const id = await client.clientId()
      expect(await client.clientId()).toBe(id)
      const other = open(url)
      const otherId = await other.clientId()
      if (denied) {
        expect(otherId).not.toBe(id)
        expect(await other.clientId()).toBe(otherId)
      } else {
        expect(otherId).toBe(id)
        expect(sessionStorage.getItem(`agnes-web-commands:${remote ? 'cloud-fixture' : url}`)).toContain(id)
        const changedUrlId = await open('ws://127.0.0.1:4322/').clientId()
        if (remote) expect(changedUrlId).toBe(id)
        else expect(changedUrlId).not.toBe(id)
      }
      expect(JSON.stringify(localStorage)).toBe(before)
      pending = client.initialize().catch(() => undefined)
      await vi.advanceTimersByTimeAsync(4000)
      expect(sockets).toHaveLength(1)
      const socket = sockets[0]
      if (!socket) throw new Error('WebSocket was not created')
      if (remote) {
        expect(socket.readyState).toBe(0)
        socket.readyState = 1
        socket.emit('open')
        await vi.advanceTimersByTimeAsync(0)
        expect(socket.sent.map((value) => JSON.parse(value).method)).toContain('initialize')
      } else {
        expect(socket.readyState).toBe(3)
        expect(socket.sent).toEqual([])
      }
    } finally {
      if (descriptor) Object.defineProperty(window, 'sessionStorage', descriptor)
      else Reflect.deleteProperty(window, 'sessionStorage')
      await Promise.all(clients.map((client) => client.close()))
      await pending
      vi.unstubAllGlobals()
      vi.restoreAllMocks()
      vi.useRealTimers()
    }
  },
)

it('discovers a managed sandbox with only a credential reference and rejects unsafe or old discovery replies', async () => {
  const credentialRef = 'secret://generic/11111111-1111-1111-1111-111111111111'
  const origin = 'https://8443-fixture.ap-shanghai.tencentags.com'
  const token = `zzzzzzzz.${'A'.repeat(22)}.${'B'.repeat(43)}`
  const reply = { origin, token, expiresAt: Date.now() + 60000, proxied: true }
  const before = JSON.stringify(localStorage)
  try {
    expect(
      await discoverCloudOrigin(credentialRef, new AbortController().signal, async (url, init) => {
        expect(String(url)).toBe(new URL(CLOUD_AUTHORIZATION_PATH, location.origin).href)
        expect(JSON.parse(String(init?.body))).toEqual({ credentialRef })
        return Response.json(reply)
      }),
    ).toBe(origin)
    expect(JSON.stringify(localStorage)).toBe(before)
    const neverCalled = vi.fn() as unknown as typeof fetch
    await expect(authorizeRemoteFrontend(origin, new AbortController().signal, neverCalled)).rejects.toThrow(
      'CLOUD_CREDENTIAL_REQUIRED',
    )
    bindCloudCredential(origin, credentialRef, [{ id: credentialRef }])
    expect(await authorizeRemoteFrontend(origin, new AbortController().signal, neverCalled)).toBe(
      remoteFrontendSessionPath(token),
    )
    expect(neverCalled).not.toHaveBeenCalled()
    forgetRemoteAccess(origin)
    expect(
      await discoverCloudOrigin(
        credentialRef,
        new AbortController().signal,
        async () => Response.json(reply),
        () => false,
      ),
    ).toBe(origin)
    await expect(authorizeRemoteFrontend(origin, new AbortController().signal, neverCalled)).rejects.toThrow()
    expect(neverCalled).toHaveBeenCalledOnce()
    for (const invalid of [
      { ...reply, origin: 'http://127.0.0.1:80' },
      { ...reply, origin: 'https://foreign.example' },
      { ...reply, origin: undefined },
      { ...reply, proxied: false },
    ])
      await expect(
        discoverCloudOrigin(credentialRef, new AbortController().signal, async () => Response.json(invalid)),
      ).rejects.toThrow('CLOUD_INVALID_AUTHORIZATION')
  } finally {
    forgetCloudCredential(origin)
    forgetRemoteAccess(origin)
  }
})

it('binds only A’s listed credential references without creating or replacing secret values', () => {
  const origin = 'http://managed-cloud.test'
  const id = 'secret://generic/11111111-1111-1111-1111-111111111111'
  const requests = vi.fn()
  vi.stubGlobal('fetch', requests)
  try {
    bindCloudCredential(origin, id, [{ id }])
    expect(readCloudCredentialRef(origin)).toBe(id)
    expect(() => bindCloudCredential(origin, id, [])).toThrow('unavailable')
    expect(() => bindCloudCredential(origin, 'raw-fixture-key', [{ id }])).toThrow('unavailable')
    expect(readCloudCredentialRef(origin)).toBe(id)
    expect(requests).not.toHaveBeenCalled()
    expect(localStorage.getItem(`agnes.cloud.credential.v1:${origin}`)).toBe(id)
    expect(JSON.stringify(localStorage)).not.toContain('fixture-key')
    expect(JSON.stringify(sessionStorage)).not.toContain('fixture-key')
  } finally {
    localStorage.removeItem(`agnes.cloud.credential.v1:${origin}`)
    vi.unstubAllGlobals()
  }
})

it('requires the saved Key, exchanges it once and routes backend resources through an authenticated capability', async () => {
  const remote = 'http://key-cloud.test:8443'
  const key = 'fixture-third-party-key'
  const credentialRef = 'secret://generic/11111111-1111-1111-1111-111111111111'
  const token = `zzzzzzzz.${'A'.repeat(22)}.${'B'.repeat(43)}`
  const prefix = remoteFrontendSessionPath(token)
  const calls: { url: string; body: unknown }[] = []
  const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, body: init?.body })
    return url.endsWith(CLOUD_AUTHORIZATION_PATH)
      ? Response.json({ token, expiresAt: Date.now() + 3_600_000 })
      : Response.json({
          version: REMOTE_FRONTEND_KEY_VERSION,
          access: 'key-owner',
          wsPath: REMOTE_FRONTEND_WS,
          instanceId: 'fixture-B',
        })
  }) as typeof fetch
  try {
    await expect(readRemoteFrontendInfo(remote, new AbortController().signal, fetcher)).rejects.toThrow(
      'CLOUD_CREDENTIAL_REQUIRED',
    )
    expect(calls).toEqual([])
    localStorage.setItem(`agnes.cloud.credential.v1:${remote}`, credentialRef)
    expect(await readRemoteFrontendInfo(remote, new AbortController().signal, fetcher)).toEqual({
      instanceId: 'fixture-B',
    })
    expect(calls[0]).toEqual({
      url: new URL(CLOUD_AUTHORIZATION_PATH, location.origin).href,
      body: JSON.stringify({ origin: remote, credentialRef }),
    })
    expect(calls[1]?.url).toBe(`${remote}${prefix}${REMOTE_FRONTEND_INFO}`)
    expect(backendResourceUrl('/api/accounts', remote, 'http://local.test')).toBe(
      `${remote}${prefix}/api/accounts`,
    )
    expect(backendResourceUrl('/plugins/pkg/client.js', remote, 'http://local.test')).toBe(
      `${remote}${prefix}/plugins/pkg/client.js`,
    )
    expect(backendResourceUrl(`${remote}/plugins/pkg/client.js`, remote, 'http://local.test')).toBe(
      `${remote}${prefix}/plugins/pkg/client.js`,
    )
    expect(backendResourceUrl('/app.js', remote, 'http://local.test')).toBe('/app.js')
    expect(backendResourceUrl(CLOUD_AUTHORIZATION_PATH, remote, 'http://local.test')).toBe(
      CLOUD_AUTHORIZATION_PATH,
    )
    expect(calls.every((call) => !call.url.includes(key))).toBe(true)
    const replacementToken = `zzzzzzzz.${'C'.repeat(22)}.${'D'.repeat(43)}`
    bumpCloudCredentialGeneration(credentialRef)
    expect(
      await authorizeRemoteFrontend(remote, new AbortController().signal, async () =>
        Response.json({ token: replacementToken, expiresAt: Date.now() + 3_600_000 }),
      ),
    ).toBe(remoteFrontendSessionPath(replacementToken))

    // A durable peer rotation persisted before queued StorageEvent/BroadcastChannel arrival invalidates the cached capability immediately without suppressing the later listener delivery.
    const preEventToken = `zzzzzzzz.${'E'.repeat(22)}.${'F'.repeat(43)}`
    const preEventGen = `${Date.now().toString(36)}.persisted-before-events`
    const notified: string[] = []
    const offSub = subscribeCloudCredentialReplacement((_ref, gen) => notified.push(gen))
    try {
      localStorage.setItem(`${CLOUD_CREDENTIAL_GENERATION_PREFIX}${credentialRef}`, preEventGen)
      expect(
        await authorizeRemoteFrontend(remote, new AbortController().signal, async () =>
          Response.json({ token: preEventToken, expiresAt: Date.now() + 3_600_000 }),
        ),
      ).toBe(remoteFrontendSessionPath(preEventToken))
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: `${CLOUD_CREDENTIAL_GENERATION_PREFIX}${credentialRef}`,
          newValue: preEventGen,
        }),
      )
      expect(notified).toEqual([preEventGen])

      // A delayed older BroadcastChannel message after a newer durable generation is observed (even when the newer ID sorts lexicographically below the older ID, e.g. clock skew) must neither ignore the durable replacement nor regress memory.
      const candidateRef = 'secret://generic/22222222-2222-2222-2222-222222222222'
      const candidateOrigin = 'https://8443-candidate.ap-shanghai.tencentags.com'
      const oldDiscoveryToken = `zzzzzzzz.${'G'.repeat(22)}.${'H'.repeat(43)}`
      const freshDiscoveryToken = `zzzzzzzz.${'I'.repeat(22)}.${'J'.repeat(43)}`
      const skewedNewerToken = `zzzzzzzz.${'K'.repeat(22)}.${'L'.repeat(43)}`
      const olderGen = 'v1:9999999999999999:00000009:older'
      const newerGen = 'v1:0001700000000002:00000002:newer'
      const skewedThirdGen = 'v1:0001700000000001:00000001:skewed'
      localStorage.setItem(`${CLOUD_CREDENTIAL_GENERATION_PREFIX}${candidateRef}`, olderGen)
      let finishDiscovery: ((response: Response) => void) | undefined
      const pendingDiscovery = discoverCloudOrigin(
        candidateRef,
        new AbortController().signal,
        async () =>
          new Promise<Response>((resolve) => {
            finishDiscovery = resolve
          }),
      )
      const rejection = expect(pendingDiscovery).rejects.toThrow('Authorization invalidated')
      localStorage.setItem(`${CLOUD_CREDENTIAL_GENERATION_PREFIX}${candidateRef}`, newerGen)
      expect(readCloudCredentialGeneration(candidateRef)).toBe(newerGen)
      const peerChannel = new BroadcastChannel('agnes.cloud.credentials.v1')
      const ackChannel = new BroadcastChannel('agnes.cloud.credentials.v1')
      try {
        await new Promise<void>((resolve) => {
          ackChannel.addEventListener('message', () => resolve(), { once: true })
          peerChannel.postMessage({
            kind: 'credential-replaced',
            credentialRef: candidateRef,
            generation: olderGen,
            persisted: true,
          })
        })
        expect(readCloudCredentialGeneration(candidateRef)).toBe(newerGen)
        finishDiscovery?.(
          Response.json({
            origin: candidateOrigin,
            token: oldDiscoveryToken,
            expiresAt: Date.now() + 3_600_000,
            proxied: true,
          }),
        )
        await rejection
        bindCloudCredential(candidateOrigin, candidateRef, [{ id: candidateRef }])
        const freshFetch = vi.fn(async () =>
          Response.json({ token: freshDiscoveryToken, expiresAt: Date.now() + 3_600_000 }),
        )
        expect(await authorizeRemoteFrontend(candidateOrigin, new AbortController().signal, freshFetch)).toBe(
          remoteFrontendSessionPath(freshDiscoveryToken),
        )
        expect(freshFetch).toHaveBeenCalledOnce()

        // A subsequent durable replacement with an even lower-sorting ID still invalidates the cached capability.
        localStorage.setItem(`${CLOUD_CREDENTIAL_GENERATION_PREFIX}${candidateRef}`, skewedThirdGen)
        expect(
          await authorizeRemoteFrontend(candidateOrigin, new AbortController().signal, async () =>
            Response.json({ token: skewedNewerToken, expiresAt: Date.now() + 3_600_000 }),
          ),
        ).toBe(remoteFrontendSessionPath(skewedNewerToken))
      } finally {
        ackChannel.close()
        peerChannel.close()
        forgetCloudCredential(candidateOrigin)
        forgetRemoteAccess(candidateOrigin)
        localStorage.removeItem(`${CLOUD_CREDENTIAL_GENERATION_PREFIX}${candidateRef}`)
      }
    } finally {
      offSub()
      localStorage.removeItem(`${CLOUD_CREDENTIAL_GENERATION_PREFIX}${credentialRef}`)
    }
  } finally {
    localStorage.removeItem(`agnes.cloud.credential.v1:${remote}`)
    forgetRemoteAccess(remote)
  }
})

it('keeps sandbox tokens out of browser storage and routes all capability resources through the isolated transport', async () => {
  const remote = 'https://8443-fixture.ap-shanghai.tencentags.com'
  const token = `zzzzzzzz.${'A'.repeat(22)}.${'B'.repeat(43)}`
  const prefix = remoteFrontendSessionPath(token)
  const frameOrigin = `http://${location.hostname}:49998`
  const meta = document.createElement('meta')
  meta.id = 'agnes-config'
  meta.dataset.cloudOrigin = frameOrigin
  document.head.append(meta)
  localStorage.setItem(
    `agnes.cloud.credential.v1:${remote}`,
    'secret://generic/11111111-1111-1111-1111-111111111111',
  )
  const calls: string[] = []
  try {
    await readRemoteFrontendInfo(remote, new AbortController().signal, async (input) => {
      const url = String(input)
      calls.push(url)
      return url.endsWith(CLOUD_AUTHORIZATION_PATH)
        ? Response.json({ token, expiresAt: Date.now() + 60_000, proxied: true })
        : Response.json({
            version: REMOTE_FRONTEND_KEY_VERSION,
            access: 'key-owner',
            wsPath: REMOTE_FRONTEND_WS,
            instanceId: 'fixture',
          })
    })
    expect(remoteTransportOrigin(remote)).toBe(frameOrigin)
    expect(calls.at(-1)).toBe(`${frameOrigin}${prefix}${REMOTE_FRONTEND_INFO}`)
    expect(backendResourceUrl(`${remote}${prefix}/plugins/p/client.js`, remote)).toBe(
      `${frameOrigin}${prefix}/plugins/p/client.js`,
    )
    expect(
      backendResourceUrl(`${remote.replace('https:', 'wss:')}${prefix}${REMOTE_FRONTEND_WS}`, remote),
    ).toBe(`${frameOrigin.replace('http:', 'ws:')}${prefix}${REMOTE_FRONTEND_WS}`)
    expect(JSON.stringify(localStorage)).not.toContain(token)
  } finally {
    forgetRemoteAccess(remote)
    localStorage.removeItem(`agnes.cloud.credential.v1:${remote}`)
    meta.remove()
  }
})

it('reports a rejected credential and refuses an old public publication instead of downgrading authentication', async () => {
  const remote = 'http://rejected-cloud.test'
  localStorage.setItem(
    `agnes.cloud.credential.v1:${remote}`,
    'secret://generic/11111111-1111-1111-1111-111111111111',
  )
  try {
    await expect(
      readRemoteFrontendInfo(remote, new AbortController().signal, async () =>
        Response.json({ error: 'CONFIG_CREDENTIAL_REJECTED' }, { status: 400 }),
      ),
    ).rejects.toThrow('CLOUD_CREDENTIAL_REJECTED')
    for (const error of [
      'CLOUD_BROKER_REQUIRED',
      'CLOUD_CONNECTION_INVALID',
      'CLOUD_SANDBOX_NOT_READY',
      'CLOUD_RATE_LIMITED',
    ]) {
      await expect(
        readRemoteFrontendInfo(remote, new AbortController().signal, async () =>
          Response.json({ error }, { status: 400 }),
        ),
      ).rejects.toThrow(error)
    }
    await expect(
      readRemoteFrontendInfo(remote, new AbortController().signal, async (input) =>
        String(input).endsWith(CLOUD_AUTHORIZATION_PATH)
          ? Response.json({
              token: `zzzzzzzz.${'A'.repeat(22)}.${'B'.repeat(43)}`,
              expiresAt: Date.now() + 60_000,
            })
          : Response.json({
              version: 'agh-public-frontend/v1',
              access: 'public-owner',
              instanceId: 'old-B',
              wsPath: REMOTE_FRONTEND_WS,
            }),
      ),
    ).rejects.toThrow('CLOUD_SERVICE_UNAVAILABLE')
  } finally {
    localStorage.removeItem(`agnes.cloud.credential.v1:${remote}`)
    forgetRemoteAccess(remote)
  }
})

it('selects an explicit backend origin and refuses credential-bearing or CSP-injecting addresses', () => {
  expect(selectedRemoteOrigin('')).toBeUndefined()
  expect(selectedRemoteOrigin('?remote=http%3A%2F%2Fcomputer-b%3A8443')).toBe('http://computer-b:8443')
  const savedHref = location.href
  try {
    history.replaceState({}, '', '/?remote=http%3A%2F%2Fcomputer-b%3A8443&session=cloud-a')
    expect(selectedRemoteOrigin()).toBe('http://computer-b:8443')
    setLocalWorkbenchHost(true)
    expect(selectedRemoteOrigin()).toBeUndefined()
  } finally {
    setLocalWorkbenchHost(false)
    history.replaceState({}, '', savedHref)
  }
  for (const value of [
    'https://user:secret@host/',
    'file:///tmp/x',
    'https://host/path',
    'https://host/?key=x',
    'https://host/#x',
    'https://host;evil',
  ])
    expect(() => remoteFrontendOrigin(value)).toThrow()
  expect(() =>
    frontendPublication({ enabled: true, access: 'public-owner', host: '0.0.0.0', port: 8443 }),
  ).toThrow()
  expect(() =>
    frontendPublication({
      enabled: true,
      access: 'key-owner',
      auth: { keySha256: 'a'.repeat(64) },
      host: '0.0.0.0',
      port: -1,
    }),
  ).toThrow()
  expect(() => frontendPublication({ enabled: true, access: 'local', host: '0.0.0.0', port: 8443 })).toThrow()
  const keyed = { enabled: true, access: 'key-owner', host: '0.0.0.0', port: 8443 }
  for (const auth of [undefined, {}, { keySha256: 'bad' }])
    expect(() => frontendPublication({ ...keyed, auth })).toThrow()
  expect(frontendPublication({ ...keyed, auth: { keySha256: 'a'.repeat(64) } }).access).toBe('key-owner')
  const base = 'http://localhost:4177/?remote=http%3A%2F%2Fcomputer-b%3A8443'
  expect(new URL(withRemoteFrontend('/?session=remote-session', base), base).searchParams.get('remote')).toBe(
    'http://computer-b:8443',
  )
  expect(withRemoteFrontend('https://other.example/?session=x', base)).toBe(
    'https://other.example/?session=x',
  )
  expect(withRemoteFrontend('/?session=x', 'http://localhost:4177/')).toBe('/?session=x')
})

it('routes backend HTTP, plugin assets and sockets to B while keeping A code and unrelated services intact', () => {
  const local = 'http://127.0.0.1:4177',
    remote = 'http://computer-b:8443'
  expect(backendResourceUrl('/api/accounts', remote, local)).toBe(`${remote}/api/accounts`)
  expect(backendResourceUrl('/plugins/p/client.js?v=1', remote, local)).toBe(
    `${remote}/plugins/p/client.js?v=1`,
  )
  expect(backendResourceUrl('ws://127.0.0.1:4177/_agnes/plugin-stream', remote, local)).toBe(
    'ws://computer-b:8443/_agnes/plugin-stream',
  )
  expect(backendResourceUrl('/app.js', remote, local)).toBe('/app.js')
  expect(backendResourceUrl('https://other.example/api/x', remote, local)).toBe('https://other.example/api/x')
  const frame = document.createElement('iframe')
  frame.setAttribute('data-agh-backend-frame', '1')
  frame.setAttribute('data-backend-origin', remote)
  vi.stubGlobal('window', { parent: {}, frameElement: frame })
  try {
    expect(selectedRemoteOrigin()).toBe(remote)
    // A child URL may change during navigation; the parent-owned environment remains fixed.
    expect(backendResourceUrl('/api/accounts')).toBe(`${remote}/api/accounts`)
    frame.setAttribute('data-backend-origin', '')
    expect(selectedRemoteOrigin()).toBeUndefined()
    expect(backendResourceUrl('/api/accounts')).toBe('/api/accounts')
  } finally {
    vi.unstubAllGlobals()
  }
})

it('preserves POST bodies, methods and cancellation and omits A cookies on a direct cross-origin request', async () => {
  const calls: Request[] = []
  const original = vi.fn(async (input: RequestInfo | URL) => {
    calls.push(input as Request)
    return new Response('{}')
  }) as typeof fetch
  const forwarded = remoteFrontendFetch(original, 'http://computer-b:8443', 'http://127.0.0.1:4177')
  const abort = new AbortController()
  await forwarded('/api/upload', {
    method: 'POST',
    body: 'from A',
    signal: abort.signal,
    headers: { 'content-type': 'text/plain' },
  })
  expect(calls[0]?.url).toBe('http://computer-b:8443/api/upload')
  expect(calls[0]?.method).toBe('POST')
  expect(await calls[0]?.text()).toBe('from A')
  expect(calls[0]?.credentials).toBe('omit')
  expect(calls[0]?.redirect).toBe('error')
  abort.abort()
  expect(calls[0]?.signal.aborted).toBe(true)
  await forwarded(new Request('http://127.0.0.1:4177/api/query', { method: 'POST', body: 'request body' }))
  expect(await calls[1]?.text()).toBe('request body')
})

it('keeps a late canceled cloud instance recovery ticket out of the authorization cache', async () => {
  const remote = 'https://8443-rotation.ap-shanghai.tencentags.com'
  const ref = 'secret://generic/11111111-1111-1111-1111-111111111111'
  const oldToken = `zzzzzzzz.${'A'.repeat(22)}.${'B'.repeat(43)}`
  const newToken = `zzzzzzzz.${'C'.repeat(22)}.${'D'.repeat(43)}`
  bindCloudCredential(remote, ref, [{ id: ref }])
  const abort = new AbortController()
  let complete: ((response: Response) => void) | undefined
  const pending = authorizeRemoteFrontend(
    remote,
    abort.signal,
    async () =>
      new Promise<Response>((done) => {
        complete = done
      }),
  )
  const rejection = expect(pending).rejects.toThrow()
  try {
    abort.abort()
    complete?.(Response.json({ token: oldToken, expiresAt: Date.now() + 60000 }))
    await rejection
    const fetcher = vi.fn(async () => Response.json({ token: newToken, expiresAt: Date.now() + 60000 }))
    expect(await authorizeRemoteFrontend(remote, new AbortController().signal, fetcher)).toBe(
      remoteFrontendSessionPath(newToken),
    )
    expect(fetcher).toHaveBeenCalledOnce()
  } finally {
    forgetRemoteAccess(remote)
    localStorage.removeItem(`agnes.cloud.credential.v1:${remote}`)
  }
})

it('reloads a standalone remote frontend only when its capability or instance changes', async () => {
  const remote = 'https://8443-standalone.ap-shanghai.tencentags.com'
  const ref = 'secret://generic/11111111-1111-1111-1111-111111111111'
  const frameOrigin = `http://${location.hostname}:49996`
  const savedHref = location.href
  const originalFetch = window.fetch
  const OriginalSocket = window.WebSocket
  const meta = document.createElement('meta')
  meta.id = 'agnes-config'
  meta.dataset.cloudOrigin = frameOrigin
  document.head.append(meta)
  bindCloudCredential(remote, ref, [{ id: ref }])
  history.replaceState({}, '', `/?remote=${encodeURIComponent(remote)}`)
  const makeToken = (expiresAt: number, tag: string) =>
    `${expiresAt.toString(36)}.${tag.repeat(22).slice(0, 22)}.${'B'.repeat(43)}`
  let activeToken = makeToken(Date.now() + 8 * 60 * 60 * 1000, 'A')
  let instanceId = 'standalone-1'
  window.fetch = vi.fn(async (input) => {
    const url = String(input)
    if (url.endsWith(CLOUD_AUTHORIZATION_PATH))
      return Response.json({
        token: activeToken,
        expiresAt: Date.now() + 8 * 60 * 60 * 1000,
        proxied: true,
      })
    if (!url.includes(remoteFrontendSessionPath(activeToken))) return new Response('', { status: 401 })
    return Response.json({
      version: REMOTE_FRONTEND_KEY_VERSION,
      access: 'key-owner',
      wsPath: REMOTE_FRONTEND_WS,
      instanceId,
    })
  }) as unknown as typeof fetch
  try {
    await prepareRemoteFrontend()
    expect(await needsRemoteFrontendReload(remote, new AbortController().signal)).toBe(false)
    expect(await needsRemoteFrontendReload(remote, new AbortController().signal, true)).toBe(true)
    activeToken = makeToken(Date.now() + 8 * 60 * 60 * 1000, 'C')
    instanceId = 'standalone-2'
    expect(await needsRemoteFrontendReload(remote, new AbortController().signal)).toBe(true)
  } finally {
    window.fetch = originalFetch
    window.WebSocket = OriginalSocket
    meta.remove()
    history.replaceState({}, '', savedHref)
    forgetRemoteAccess(remote)
    localStorage.removeItem(`agnes.cloud.credential.v1:${remote}`)
  }
})
