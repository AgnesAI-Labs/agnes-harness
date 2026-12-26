import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as daemon from '@agnes/daemon'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DesktopActiveTasksChecker, DesktopActiveTasksResult } from '../src/boot/desktop-ipc.js'
import { startupFailure } from '../src/commands/first-run-locales.js'
import { BootError } from '../src/errors.js'
import type { EnsureLocalBackendOptions, LocalBackend } from './backend.js'
import { parseWebCommand, runWebCommand, summarizeSessionActivity, type WebCommandIO } from './web-command.js'

// M5: proves the Surface mount poller's `close()` is on runWebCommand's shutdown ladder, not just
// constructed and forgotten -- a leaked `setInterval` would otherwise keep polling (and, in a real
// process, keep the event loop alive if it were ever not `.unref()`'d) after the command returns.
// `fetchSurfaceMountProxy` is replaced with an in-memory fake so this is a pure shutdown-ordering
// assertion, not a second real-poller test (surface-mounts.test.ts already owns that). `vi.mock` is
// hoisted above the static import above regardless of source order, so `runWebCommand` resolves this
// mocked module.
let mountCloseCalls = 0
vi.mock('./surface-mounts.js', async (importActual) => {
  const actual = await importActual<typeof import('./surface-mounts.js')>()
  return {
    ...actual,
    fetchSurfaceMountProxy: vi.fn(async () => ({
      proxy: () => false,
      ready: () => true,
      close: async () => {
        mountCloseCalls++
      },
    })),
  }
})

// A local daemon listens on a named pipe on Windows and a Unix socket elsewhere; the SDK refuses to
// open a non-pipe path on Windows, so an unreachable backend has to use the platform's own form.
const unreachableSocket =
  process.platform === 'win32' ? '\\\\.\\pipe\\agnes-does-not-exist' : '/tmp/agnes-does-not-exist.sock'

const resources = {
  mode: 'package' as const,
  root: '/tmp/local-runtime',
  daemonEntry: '/tmp/local-runtime/daemon.mjs',
  workerEntry: '/tmp/local-runtime/worker.mjs',
  webRoot: '/tmp/local-runtime/web',
}

let daemonDir: string
beforeEach(() => {
  daemonDir = mkdtempSync(join(tmpdir(), 'agh-web-command-'))
})
afterEach(() => rmSync(daemonDir, { recursive: true, force: true }))

describe('Web command launch contract', () => {
  it.each(['en', 'zh-CN'])(
    'refuses an occupied --home before a backend or server starts in %s',
    async (locale) => {
      const home = mkdtempSync(join(tmpdir(), 'agh-old-web-home-'))
      const file = join(home, 'old.txt')
      writeFileSync(file, 'synthetic old state')
      const createServer = vi.fn()
      try {
        const failure = await runWebCommand(['--home', home], {
          env: { AGH_HOME: join(home, 'ignored'), AGNES_LOCALE: locale },
          resources,
          createServer,
        }).catch((error) => error)
        expect(failure).toMatchObject({ code: 'E_HOME_VERSION' })
        expect(failure.message).toContain(home)
        expect(failure.message).toContain('#new-product-clean-home')
        expect(createServer).not.toHaveBeenCalled()
        expect(readFileSync(file, 'utf8')).toBe('synthetic old state')
      } finally {
        rmSync(home, { recursive: true, force: true })
      }
    },
  )

  it.each(['en', 'zh-CN'])('keeps startup refusal codes for localized CLI output in %s', async (locale) => {
    for (const code of ['EADDRINUSE', 'EACCES', 'CONFIG_CREDENTIAL_STORE']) {
      const failure = await runWebCommand([], {
        resources,
        env: { AGNES_LOCALE: locale },
        ensureBackend: async () => {
          throw Object.assign(new Error('PRIVATE UPSTREAM BODY'), { code })
        },
      }).catch((error: Error & { code: string }) => error)
      expect(failure).toMatchObject({ code })
      expect(failure).toBeInstanceOf(Error)
      if (!(failure instanceof Error)) throw new Error('Expected a launch refusal')
      expect(failure.message).not.toContain('PRIVATE UPSTREAM BODY')
      expect(failure.message).toMatch(locale === 'zh-CN' ? /[\u4e00-\u9fff]/ : /[a-z]/)
    }
  })
  it('handles shutdown during headless startup without requesting or creating a Web listener', async () => {
    const signals = new EventEmitter()
    const createServer = vi.fn()
    const closeClient = vi.fn(async () => undefined)
    const ensureBackend = vi.fn(async (options: EnsureLocalBackendOptions) => {
      expect(options.exposeWeb).toBe(false)
      signals.emit('SIGTERM')
      return {
        scope: { daemonDir } as LocalBackend['scope'],
        discovery: {} as LocalBackend['discovery'],
        socketPath: unreachableSocket,
        closeClient,
        close: async () => undefined,
      } as LocalBackend
    })
    await runWebCommand([], {
      resources,
      signals,
      composition: { surfaces: [] },
      ensureBackend,
      createServer,
      write: () => undefined,
    })
    expect(createServer).not.toHaveBeenCalled()
    expect(closeClient).toHaveBeenCalled()
  })

  it('cancels desktop backend startup when the parent disconnects', async () => {
    const parent = new AbortController()
    const createServer = vi.fn()
    const onWebServerReady = vi.fn()
    const ensureBackend = vi.fn(async ({ signal }: EnsureLocalBackendOptions): Promise<LocalBackend> => {
      parent.abort()
      signal?.throwIfAborted()
      throw new Error('Expected the desktop shutdown signal')
    })
    await runWebCommand([], {
      resources,
      desktopShutdown: parent.signal,
      ensureBackend,
      createServer,
      onWebServerReady,
    })
    expect(ensureBackend).toHaveBeenCalledWith(
      expect.objectContaining({ signal: parent.signal, desktopMcpBoot: true }),
    )
    expect(createServer).not.toHaveBeenCalled()
    expect(onWebServerReady).not.toHaveBeenCalled()
  })

  it('refuses to start the desktop runtime for a profile with no Web workbench', async () => {
    const ensureBackend = vi.fn()
    await expect(
      runWebCommand([], {
        resources,
        desktopShutdown: new AbortController().signal,
        composition: { surfaces: [] },
        ensureBackend,
      }),
    ).rejects.toMatchObject({ code: 'E_DESKTOP_WEB_DISABLED' })
    expect(ensureBackend).not.toHaveBeenCalled()
  })

  it('reattaches Desktop to the same scope and runtime without repeating the startup hint', async () => {
    const shutdown = new AbortController()
    const origin = 'http://127.0.0.1:4181'
    const scope = {
      daemonDir,
      home: daemonDir,
      profile: 'local-dev',
      scopeID: 'scope',
    } as LocalBackend['scope']
    const discovery = {
      owner: { generation: 'first' },
      profile: 'local-dev',
      dataDir: daemonDir,
    } as LocalBackend['discovery']
    const replacement = { ...discovery, owner: { ...discovery.owner, generation: 'second' } }
    const read = vi.spyOn(daemon, 'readDaemonDiscovery').mockResolvedValue(replacement)
    const ensureBackend = vi.fn(
      async (options: EnsureLocalBackendOptions): Promise<LocalBackend> => ({
        scope,
        discovery: options.attach ? replacement : discovery,
        socketPath: unreachableSocket,
        web: {
          url: options.attach ? 'ws://127.0.0.1:52001' : 'ws://127.0.0.1:52000',
          origin,
          token: 'test-token-with-enough-entropy',
        },
        closeClient: async () => undefined,
        close: async () => undefined,
      }),
    )
    try {
      await runWebCommand(['--port', '4181'], {
        resources,
        desktopShutdown: shutdown.signal,
        desktopRuntimeKey: 'fixture-runtime',
        ensureBackend,
        createServer: async ({ refreshWsUrl }) => {
          expect(await refreshWsUrl?.()).toBe('ws://127.0.0.1:52001')
          return { url: origin, close: async () => undefined }
        },
        onWebServerReady: () => shutdown.abort(),
      })
      expect(ensureBackend).toHaveBeenCalledTimes(2)
      expect(ensureBackend.mock.calls[0]?.[0]).toHaveProperty('desktopMcpBoot', true)
      const attach = ensureBackend.mock.calls[1]?.[0]
      expect(attach).toMatchObject({
        attach: { scope },
        desktopRuntimeKey: 'fixture-runtime',
        webOrigin: origin,
      })
      expect(attach).not.toHaveProperty('desktopMcpBoot')
    } finally {
      read.mockRestore()
    }
  })

  it('preserves the desktop port remediation across the Web startup boundary', async () => {
    const env = { AGH_DESKTOP_CHILD: '1' }
    const failure = await runWebCommand([], {
      env,
      resources,
      desktopShutdown: new AbortController().signal,
      ensureBackend: async () => {
        throw new BootError('origin mismatch', { code: 'E_DAEMON_WEB_ORIGIN_MISMATCH' })
      },
    }).catch((error) => error)
    expect(startupFailure(failure, env)).toContain('AGH_DESKTOP_PORT')
  })
  beforeEach(() => {
    mountCloseCalls = 0
  })

  it('uses the exact environment origin when no port override is supplied', () => {
    expect(parseWebCommand([], { AGNES_WEB_ORIGIN: 'http://127.0.0.1:4180' }).port).toBe(4180)
    expect(parseWebCommand(['--port', '4181'], { AGNES_WEB_ORIGIN: 'http://127.0.0.1:4180' }).port).toBe(4181)
  })

  // Only `--home` is an explicit home. A home variable stays in the environment handed to the
  // backend, whose agnesHome(env) refuses AGNES_HOME; lifting
  // one out here would hide that backend refusal.
  it('takes an explicit home only from --home, never from a home variable', () => {
    expect(Object.hasOwn(parseWebCommand([], { AGNES_HOME: '/tmp/legacy-home' }), 'home')).toBe(false)
    expect(Object.hasOwn(parseWebCommand([], { AGH_HOME: '/tmp/agh-home' }), 'home')).toBe(false)
    expect(
      parseWebCommand(['--home', '/tmp/flag-home'], {
        AGH_HOME: '/tmp/agh-home',
        AGNES_HOME: '/tmp/legacy-home',
      }).home,
    ).toBe('/tmp/flag-home')
  })

  it('accepts an isolated daemon data directory', () => {
    expect(parseWebCommand(['--data-dir', '/tmp/agnes-data'])).toMatchObject({
      dataDir: '/tmp/agnes-data',
    })
  })

  it.each(['CLI', 'desktop'] as const)('closes only Web resources on %s shutdown', async (launch) => {
    const signals = new EventEmitter()
    const parent = new AbortController()
    const daemonClose = vi.fn(async () => undefined)
    let received: Record<string, unknown> | undefined
    let readyUrl: string | undefined
    let webClosed = false
    let clientClosed = false
    let output = ''
    const ensureBackend = async (options: EnsureLocalBackendOptions): Promise<LocalBackend> => {
      received = options
      return {
        scope: {
          daemonDir,
          home: '/tmp/agnes-launch-fixture',
          profile: 'local-dev',
          scopeID: 'test-scope',
        } as LocalBackend['scope'],
        discovery: {} as LocalBackend['discovery'],
        socketPath: '\\\\.\\pipe\\agnes-web-command-fixture',
        web: {
          url: 'ws://127.0.0.1:52000',
          origin: 'http://127.0.0.1:4181',
          token: 'test-token-with-enough-entropy',
        },
        closeClient: async () => {
          clientClosed = true
        },
        close: daemonClose,
      }
    }
    const createServer: NonNullable<WebCommandIO['createServer']> = async (options) => {
      expect(options).toMatchObject({
        root: resources.webRoot,
        wsUrl: 'ws://127.0.0.1:52000',
        port: 4181,
        origin: 'http://127.0.0.1:4181',
      })
      expect(options.handleAdmin).toBeTypeOf('function')
      // The asset route is wired in production, and its answer is bytes-or-null: this launcher must
      // pass a resolver, not leave the server without one (design §22.4).
      expect(options.skinAsset).toBeTypeOf('function')
      // Same for the `/plugins/*` client module asset route (design WC3).
      expect(options.clientModuleAsset).toBeTypeOf('function')
      // Cross-process Surface reachability (task-15): the launcher must hand createWebServer a real
      // mount proxy built from the daemon's own `_agnes/v1/surfaces.mounts` answer, not omit the
      // option and silently fall back to "no Surface is ever reachable".
      expect(options.mountProxy).toBeTypeOf('function')
      expect(options.surfaceMountsReady).toBeTypeOf('function')
      return {
        url: 'http://127.0.0.1:4181',
        close: async () => {
          webClosed = true
        },
      }
    }

    await runWebCommand(['--port', '4181', '--data-dir', '/tmp/agnes-data'], {
      env: {
        AGH_HOME: join(daemonDir, 'home'),
        AGNES_WEB_ORIGIN: 'http://127.0.0.1:4180',
        AGH_DESKTOP_CHILD: '1',
      },
      cwd: '/tmp/foreign-workspace',
      resources,
      signals,
      ensureBackend,
      createServer,
      ...(launch === 'desktop' ? { desktopShutdown: parent.signal } : {}),
      onWebServerReady: (web) => {
        readyUrl = web.url
        if (launch === 'desktop') parent.abort()
        else setTimeout(() => signals.emit('SIGTERM'), 0)
      },
      write: (text) => {
        output += text
      },
    })
    expect(received).toMatchObject({
      env: expect.objectContaining({ AGNES_WEB_ORIGIN: 'http://127.0.0.1:4180' }),
      cwd: '/tmp/foreign-workspace',
      dataDir: '/tmp/agnes-data',
      workspace: '/tmp/foreign-workspace',
      webOrigin: 'http://127.0.0.1:4181',
      webPort: 4181,
      resources,
    })
    // The home rides in env; the backend resolves it, so no separate `home` is lifted out of it.
    expect(received).not.toHaveProperty('home')
    if (launch === 'desktop') expect(received).toHaveProperty('desktopMcpBoot', true)
    else expect(received).not.toHaveProperty('desktopMcpBoot')
    expect(readyUrl).toBe('http://127.0.0.1:4181')
    expect(output).toBe(
      launch === 'desktop'
        ? ''
        : 'http://127.0.0.1:4181/\nHome: /tmp/agnes-launch-fixture\nProfile: local-dev\nDoctor: ready — agh doctor\n',
    )
    expect(output).not.toContain('#')
    expect(output).not.toContain('test-token-with-enough-entropy')
    expect(webClosed).toBe(true)
    expect(clientClosed).toBe(true)
    expect(daemonClose).not.toHaveBeenCalled()
  })

  it('treats an unreachable daemon as an unavailable skin asset, not a launcher failure', async () => {
    const signals = new EventEmitter()
    let resolveAsset: ((pathname: string) => Promise<Uint8Array | null>) | undefined
    const ensureBackend = async (): Promise<LocalBackend> =>
      ({
        scope: { daemonDir, home: '/tmp/agnes-launch-fixture', profile: 'local-dev', scopeID: 'test-scope' },
        discovery: {},
        // No listener here: the launcher's private connection cannot be established.
        socketPath: unreachableSocket,
        web: {
          url: 'ws://127.0.0.1:52000',
          origin: 'http://127.0.0.1:4181',
          token: 'test-token-with-enough-entropy',
        },
        closeClient: async () => undefined,
        close: async () => undefined,
      }) as unknown as LocalBackend
    const createServer: NonNullable<WebCommandIO['createServer']> = async (options) => {
      resolveAsset = options.skinAsset as (pathname: string) => Promise<Uint8Array | null>
      setTimeout(() => signals.emit('SIGTERM'), 0)
      return { url: 'http://127.0.0.1:4181', close: async () => undefined }
    }
    await runWebCommand(['--port', '4181'], {
      resources,
      signals,
      ensureBackend,
      createServer,
      write: () => undefined,
    })
    if (!resolveAsset) throw new Error('the launcher did not pass a skin resolver')
    // A miss and a refusal are the same answer, and so is an unreachable backend: the browser sees
    // one 404 rather than a launcher crash.
    await expect(resolveAsset('/skins/aurora/assets/aurora.png')).resolves.toBeNull()
  })

  it('treats an unreachable daemon as an unavailable client module asset, not a launcher failure', async () => {
    const signals = new EventEmitter()
    let resolveAsset: Parameters<NonNullable<WebCommandIO['createServer']>>[0]['clientModuleAsset']
    const ensureBackend = async (): Promise<LocalBackend> =>
      ({
        scope: { daemonDir, home: '/tmp/agnes-launch-fixture', profile: 'local-dev', scopeID: 'test-scope' },
        discovery: {},
        // No listener here: the launcher's private connection cannot be established.
        socketPath: unreachableSocket,
        web: {
          url: 'ws://127.0.0.1:52000',
          origin: 'http://127.0.0.1:4181',
          token: 'test-token-with-enough-entropy',
        },
        closeClient: async () => undefined,
        close: async () => undefined,
      }) as unknown as LocalBackend
    const createServer: NonNullable<WebCommandIO['createServer']> = async (options) => {
      resolveAsset = options.clientModuleAsset
      setTimeout(() => signals.emit('SIGTERM'), 0)
      return { url: 'http://127.0.0.1:4181', close: async () => undefined }
    }
    await runWebCommand(['--port', '4181'], {
      resources,
      signals,
      ensureBackend,
      createServer,
      write: () => undefined,
    })
    if (!resolveAsset) throw new Error('the launcher did not pass a client module resolver')
    // Same contract as the skin resolver (design WC3): a miss, a refusal and an unreachable backend
    // are the one same null, which the Web server turns into a single 404 semantics.
    await expect(resolveAsset('/plugins/demo/panel.js', 'document')).resolves.toBeNull()
    await expect(resolveAsset('/plugins/demo/panel.js', 'isolated-component')).resolves.toBeNull()
  })

  it('M5: closes the Surface mount poller on shutdown (no leaked refresh interval)', async () => {
    const signals = new EventEmitter()
    const ensureBackend = async (): Promise<LocalBackend> =>
      ({
        scope: { daemonDir, home: '/tmp/agnes-launch-fixture', profile: 'local-dev', scopeID: 'test-scope' },
        discovery: {},
        socketPath: unreachableSocket,
        web: {
          url: 'ws://127.0.0.1:52000',
          origin: 'http://127.0.0.1:4181',
          token: 'test-token-with-enough-entropy',
        },
        closeClient: async () => undefined,
        close: async () => undefined,
      }) as unknown as LocalBackend
    const createServer: NonNullable<WebCommandIO['createServer']> = async () => {
      setTimeout(() => signals.emit('SIGTERM'), 0)
      return { url: 'http://127.0.0.1:4181', close: async () => undefined }
    }
    await runWebCommand(['--port', '4181'], {
      resources,
      signals,
      ensureBackend,
      createServer,
      write: () => undefined,
    })
    expect(mountCloseCalls).toBe(1)
  })

  it('answers /healthz from the launch handler before any admin route', async () => {
    const signals = new EventEmitter()
    let handleAdmin: ((request: IncomingMessage, response: ServerResponse) => Promise<boolean>) | undefined
    const ensureBackend = async (): Promise<LocalBackend> =>
      ({
        scope: { daemonDir, home: '/tmp/agnes-launch-fixture', profile: 'local-dev', scopeID: 'test-scope' },
        discovery: {},
        socketPath: unreachableSocket,
        web: {
          url: 'ws://127.0.0.1:52000',
          origin: 'http://127.0.0.1:4181',
          token: 'test-token-with-enough-entropy',
        },
        closeClient: async () => undefined,
        close: async () => undefined,
      }) as unknown as LocalBackend
    const createServer: NonNullable<WebCommandIO['createServer']> = async (options) => {
      handleAdmin = options.handleAdmin
      setTimeout(() => signals.emit('SIGTERM'), 0)
      return { url: 'http://127.0.0.1:4181', close: async () => undefined }
    }
    await runWebCommand(['--port', '4181'], {
      resources,
      signals,
      ensureBackend,
      createServer,
      write: () => undefined,
    })
    if (!handleAdmin) throw new Error('the launcher did not pass handleAdmin')
    const get = await callHealth(handleAdmin, 'GET', '/healthz')
    expect(get.handled).toBe(true)
    expect(get.status).toBe(200)
    expect(JSON.parse(get.body)).toEqual({ status: 'ok' })
    const post = await callHealth(handleAdmin, 'POST', '/healthz')
    expect(post.handled).toBe(true)
    expect(post.status).toBe(405)
    expect(post.body).toBe('')
  })

  it('wires the desktop active-tasks checker for running, waiting, idle and fail-closed states', async () => {
    const scenarios: Array<{
      name: string
      query: WebCommandIO['querySessionActivity']
      expected: DesktopActiveTasksResult
    }> = [
      {
        name: 'running and waiting',
        query: async () => ({
          items: [
            { sessionId: 's1', state: 'running' },
            { sessionId: 's2', state: 'waiting', waiting: 'approval' },
            { sessionId: 's3', state: 'running' },
            { sessionId: 's4', state: 'idle' },
          ],
        }),
        expected: { ok: true, activeCount: 3, runningCount: 2, waitingCount: 1 },
      },
      {
        name: 'idle only',
        query: async () => ({
          items: [{ sessionId: 's1', state: 'idle', reason: 'completed' }],
        }),
        expected: { ok: true, activeCount: 0, runningCount: 0, waitingCount: 0 },
      },
      {
        name: 'daemon query failure',
        query: async () => {
          throw new Error('daemon socket closed')
        },
        expected: { ok: false, reason: 'daemon socket closed' },
      },
      {
        name: 'daemon query timeout',
        query: () => new Promise(() => undefined),
        expected: { ok: false, reason: 'active-tasks-query-timeout' },
      },
    ]

    for (const scenario of scenarios) {
      const parent = new AbortController()
      let registered: DesktopActiveTasksChecker | undefined
      let observed: DesktopActiveTasksResult | undefined
      const ensureBackend = async (): Promise<LocalBackend> =>
        ({
          scope: {
            daemonDir,
            home: '/tmp/agnes-launch-fixture',
            profile: 'local-dev',
            scopeID: 'test-scope',
          },
          discovery: {},
          socketPath: unreachableSocket,
          web: {
            url: 'ws://127.0.0.1:52000',
            origin: 'http://127.0.0.1:4181',
            token: 'test-token-with-enough-entropy',
          },
          closeClient: async () => undefined,
          close: async () => undefined,
        }) as unknown as LocalBackend
      const createServer: NonNullable<WebCommandIO['createServer']> = async () => ({
        url: 'http://127.0.0.1:4181',
        close: async () => undefined,
      })

      await runWebCommand(['--port', '4181'], {
        resources,
        desktopShutdown: parent.signal,
        ensureBackend,
        createServer,
        activeTasksTimeoutMs: 40,
        ...(scenario.query ? { querySessionActivity: scenario.query } : {}),
        setDesktopActiveTasksChecker: (checker) => {
          registered = checker
        },
        onWebServerReady: () => {
          void (async () => {
            observed = registered ? await registered() : undefined
            parent.abort()
          })()
        },
      })
      expect(observed, scenario.name).toEqual(scenario.expected)
      expect(registered, `${scenario.name} clears checker on shutdown`).toBeUndefined()
    }

    expect(summarizeSessionActivity(null)).toEqual({
      ok: false,
      reason: 'invalid-session-activity-response',
    })
    expect(summarizeSessionActivity({ items: [{ sessionId: 's1', state: 'mystery' }] })).toEqual({
      ok: false,
      reason: 'unknown-session-activity-state',
    })
  })
})

async function callHealth(
  handleAdmin: (request: IncomingMessage, response: ServerResponse) => Promise<boolean>,
  method: string,
  url: string,
): Promise<{ handled: boolean; status: number; body: string }> {
  let status = 0
  let body = ''
  const response = {
    writeHead(code: number) {
      status = code
    },
    end(chunk?: string) {
      body = chunk ?? ''
    },
  }
  const handled = await handleAdmin({ method, url } as IncomingMessage, response as unknown as ServerResponse)
  return { handled, status, body }
}
