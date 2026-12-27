import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  agnesHome,
  type CompositionPatch,
  compositionPreset,
  compositionSurfaceAllowed,
  HostError,
  initializeHome,
  resolveComposition,
} from '@agnes/host'
import type { SessionActivityResult } from '@agnes/protocol'
import { createClient, memoryJournal } from '@agnes/sdk'
import { createWebServer, DEFAULT_WEB_PORT, type WebServer } from '@agnes/web/server'
import { parseArgs } from '../src/args.js'
import { ensureDesktopLocalBackend } from '../src/boot/backend.js'
import type { DesktopActiveTasksChecker, DesktopActiveTasksResult } from '../src/boot/desktop-ipc.js'
import { resolveDoctorProfile } from '../src/commands/doctor-profile.js'
import { firstRunText, startupFailure } from '../src/commands/first-run-locales.js'
import { type EnsureLocalBackendOptions, ensureLocalBackend, type LocalBackend } from './backend.js'
import { createDaemonLink, type DaemonLink } from './daemon-link.js'
import { startFrontendPublication } from './frontend-publication.js'
import { localOAuthAdmin } from './oauth-admin.js'
import { localPackageAdmin } from './package-admin.js'
import { localResourceAdmin } from './resource-admin.js'
import { type LaunchResources, resolveLaunchResources } from './resources.js'
import { fetchSurfaceMountProxy } from './surface-mounts.js'
import { createNativeWorkspacePicker } from './workspace-picker.js'

export type WebCommandIO = {
  env?: NodeJS.ProcessEnv
  cwd?: string
  write?: (text: string) => void
  resources?: LaunchResources
  developmentReload?: boolean
  onWebServerReady?: (web: WebServer) => void
  desktopShutdown?: AbortSignal
  desktopRuntimeKey?: string
  setDesktopActiveTasksChecker?: (checker: DesktopActiveTasksChecker | undefined) => void
  querySessionActivity?: () => Promise<SessionActivityResult>
  activeTasksTimeoutMs?: number
  createServer?: typeof createWebServer
  ensureBackend?: (options: EnsureLocalBackendOptions & { desktopMcpBoot?: true }) => Promise<LocalBackend>
  signals?: NodeJS.EventEmitter
  /** Embedding/test seam; production resolves the same profile as daemon boot. */
  composition?: CompositionPatch
}

export type WebCommandOptions = {
  home?: string
  profile?: string
  cwd?: string
  dataDir?: string
  port?: number
}

function option(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(name)
  return index < 0 ? undefined : argv[index + 1]
}

function parsePort(value: string | undefined): number {
  const result = Number(value ?? DEFAULT_WEB_PORT)
  if (!Number.isInteger(result) || result < 1 || result > 65_535) throw new Error('invalid Web port')
  return result
}

function portFromOrigin(value: string): number {
  let origin: URL
  try {
    origin = new URL(value)
  } catch {
    throw new Error('AGNES_WEB_ORIGIN must be an exact loopback HTTP origin')
  }
  if (
    origin.protocol !== 'http:' ||
    origin.hostname !== '127.0.0.1' ||
    origin.port === '' ||
    origin.username !== '' ||
    origin.password !== '' ||
    origin.pathname !== '/' ||
    origin.search !== '' ||
    origin.hash !== '' ||
    origin.origin !== value
  )
    throw new Error('AGNES_WEB_ORIGIN must be an exact loopback HTTP origin')
  return parsePort(origin.port)
}

export function parseWebCommand(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): WebCommandOptions {
  const home = option(argv, '--home')
  const profile = option(argv, '--profile') ?? env.AGNES_PROFILE ?? 'local-dev'
  const cwd = option(argv, '--cwd')
  const dataDir = option(argv, '--data-dir')
  const selectedPort = option(argv, '--port')
  return {
    ...(home ? { home } : {}),
    ...(profile ? { profile } : {}),
    ...(cwd ? { cwd } : {}),
    ...(dataDir ? { dataDir } : {}),
    port:
      selectedPort === undefined
        ? env.AGNES_WEB_ORIGIN
          ? portFromOrigin(env.AGNES_WEB_ORIGIN)
          : DEFAULT_WEB_PORT
        : parsePort(selectedPort),
  }
}

function exactOrigin(port: number): string {
  return `http://127.0.0.1:${port}`
}

const ACTIVE_TASKS_QUERY_TIMEOUT_MS = 5_000

export function summarizeSessionActivity(result: unknown): DesktopActiveTasksResult {
  if (!result || typeof result !== 'object' || !Array.isArray((result as { items?: unknown }).items)) {
    return { ok: false, reason: 'invalid-session-activity-response' }
  }
  let runningCount = 0
  let waitingCount = 0
  for (const item of (result as { items: unknown[] }).items) {
    if (!item || typeof item !== 'object') {
      return { ok: false, reason: 'invalid-session-activity-item' }
    }
    const state = (item as { state?: unknown }).state
    if (state === 'running') runningCount += 1
    else if (state === 'waiting') waitingCount += 1
    else if (state !== 'idle') {
      return { ok: false, reason: 'unknown-session-activity-state' }
    }
  }
  return {
    ok: true,
    activeCount: runningCount + waitingCount,
    runningCount,
    waitingCount,
  }
}

async function queryDaemonActiveTasks(
  daemonLink: DaemonLink,
  timeoutMs: number,
  queryOverride?: () => Promise<SessionActivityResult>,
): Promise<DesktopActiveTasksResult> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let client: ReturnType<typeof createClient> | undefined
  try {
    const queryPromise = queryOverride
      ? queryOverride()
      : (async () => {
          const current = daemonLink.backend()
          client = createClient({
            transport: { kind: 'unix', path: current.socketPath },
            transportFactories: daemonLink.transportFactories(),
            auth: { kind: 'local' },
            journal: memoryJournal(`desktop-active-tasks-${current.scope.scopeID}`),
          })
          return await client.call<SessionActivityResult>(
            '_agnes/v1/session.activity',
            {},
            { timeoutMs, signal: controller.signal },
          )
        })()
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort()
        void client?.close().catch(() => undefined)
        reject(new Error('active-tasks-query-timeout'))
      }, timeoutMs)
      timer.unref?.()
    })
    return summarizeSessionActivity(await Promise.race([queryPromise, timeoutPromise]))
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error && error.message ? error.message : 'active-tasks-query-failed',
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    await client?.close().catch(() => undefined)
  }
}

/** Loopback readiness for `agh web` / `agh start`. The listener exists only after the daemon is up. */
export function handleLaunchHealth(request: IncomingMessage, response: ServerResponse): boolean {
  let pathname = ''
  try {
    pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
  } catch {
    return false
  }
  if (pathname !== '/healthz') return false
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.writeHead(405, { Allow: 'GET, HEAD', 'Cache-Control': 'no-store' })
    response.end()
    return true
  }
  const body = JSON.stringify({ status: 'ok' })
  response.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(body)),
    'Cache-Control': 'no-store',
  })
  if (request.method === 'HEAD') response.end()
  else response.end(body)
  return true
}

/**
 * Run the local Web command using the CLI-owned shared daemon bootstrap.
 *
 * This function owns the static HTTP server and the SDK-side client returned by the bootstrap.
 * Closing either resource leaves the shared daemon and its other clients running; an operator can
 * stop that daemon explicitly through the normal daemon control command.
 */
export async function runWebCommand(
  argv: readonly string[] = process.argv.slice(2),
  io: WebCommandIO = {},
): Promise<void> {
  const { desktopShutdown } = io
  if (desktopShutdown?.aborted) return
  const desktopRuntime =
    desktopShutdown && io.desktopRuntimeKey ? { desktopRuntimeKey: io.desktopRuntimeKey } : {}
  const parsed = parseWebCommand(argv, io.env ?? process.env)
  const cwd = parsed.cwd ?? io.cwd ?? process.cwd()
  const port = parsed.port ?? DEFAULT_WEB_PORT
  const origin = exactOrigin(port)
  const resources = io.resources ?? resolveLaunchResources()
  const ensure: NonNullable<WebCommandIO['ensureBackend']> =
    io.ensureBackend ??
    (({ desktopMcpBoot, ...options }) =>
      desktopMcpBoot
        ? ensureDesktopLocalBackend({
            ...options,
            allowPackageRecovery: true,
            readinessTimeoutMs: options.readinessTimeoutMs ?? 120_000,
          })
        : ensureLocalBackend(options))
  const makeServer = io.createServer ?? createWebServer
  const env = io.env ?? process.env
  let publication: Awaited<ReturnType<typeof startFrontendPublication>> | undefined
  const home = parsed.home ?? agnesHome(env)
  try {
    if (!io.ensureBackend) initializeHome(home, parsed.profile ?? 'local-dev')
  } catch (error) {
    const message = startupFailure(error, env)
    if (message)
      throw Object.assign(new Error(message, { cause: error }), { code: (error as { code?: string }).code })
    throw error
  }
  const composition =
    io.composition ??
    (!io.ensureBackend
      ? await (async () => {
          const deps = {
            env,
            home: parsed.home ?? agnesHome(env),
            cwd,
            agnesVersion: '0.0.0',
            log: () => undefined,
          }
          const args = parseArgs(['config', 'dump', ...(parsed.profile ? ['--profile', parsed.profile] : [])])
          let profile: Awaited<ReturnType<typeof resolveDoctorProfile>>
          try {
            profile = await resolveDoctorProfile(deps, args)
          } catch (error) {
            // Match the launcher's existing package-lock recovery path; malformed profiles still refuse.
            if (!(error instanceof HostError && error.code === 'E_LOCK_MISMATCH')) throw error
            profile = await resolveDoctorProfile({ ...deps, lock: { packages: {} } }, args)
          }
          return resolveComposition(profile, { preset: compositionPreset(profile, profile.presets.default) })
            .selection
        })()
      : undefined)
  const exposeWeb = compositionSurfaceAllowed(composition, 'web')
  let backend: LocalBackend | undefined
  let link: DaemonLink | undefined
  let web: WebServer | undefined
  let history: ReturnType<typeof import('@agnes/computer-use').desktopHistoryRoute> | undefined
  let admin: ReturnType<typeof localPackageAdmin> | undefined
  let resourceAdmin: ReturnType<typeof localResourceAdmin> | undefined
  let oauthAdmin: ReturnType<typeof localOAuthAdmin> | undefined
  let mounts: Awaited<ReturnType<typeof fetchSurfaceMountProxy>> | undefined
  const signals = io.signals ?? process
  let stop!: () => void
  const stopping = new Promise<void>((resolve) => {
    stop = resolve
  })
  // A process-group signal can arrive again when the parent launcher forwards it.
  // Keep both handlers installed from bootstrap through resource cleanup.
  signals.on('SIGINT', stop)
  signals.on('SIGTERM', stop)
  desktopShutdown?.addEventListener('abort', stop, { once: true })
  try {
    if (desktopShutdown?.aborted) return
    if (desktopShutdown && !exposeWeb) {
      throw Object.assign(new Error('Web workbench disabled by profile'), { code: 'E_DESKTOP_WEB_DISABLED' })
    }
    backend = await ensure({
      ...(io.env ? { env: io.env } : {}),
      cwd,
      ...(parsed.home ? { home: parsed.home } : {}),
      ...(parsed.profile ? { profile: parsed.profile } : {}),
      ...(parsed.dataDir ? { dataDir: parsed.dataDir } : {}),
      workspace: cwd,
      webOrigin: origin,
      webPort: port,
      resources,
      ...(exposeWeb ? {} : { exposeWeb: false }),
      ...(desktopShutdown ? { signal: desktopShutdown, desktopMcpBoot: true as const } : {}),
      ...desktopRuntime,
    })
    if (desktopShutdown?.aborted) return
    if (!exposeWeb) {
      ;(io.write ?? ((text: string) => process.stdout.write(text)))(
        'Daemon ready; Web UI disabled by composition.\n',
      )
      await stopping
      return
    }
    if (!backend.web)
      throw new Error('local daemon Web credential is unavailable; stop/restart the local daemon')
    // The daemon may be restarted or replaced while this launcher keeps serving. The link re-attaches
    // to the same scope and exact Web origin and replaces the private clients below; it never starts
    // a daemon and refuses any other one.
    const attached = backend
    const daemonLink = createDaemonLink(attached, (signal, readinessTimeoutMs) =>
      ensure({
        ...(io.env ? { env: io.env } : {}),
        cwd,
        ...(parsed.home ? { home: parsed.home } : {}),
        ...(parsed.profile ? { profile: parsed.profile } : {}),
        ...(parsed.dataDir ? { dataDir: parsed.dataDir } : {}),
        workspace: cwd,
        webOrigin: origin,
        webPort: port,
        resources,
        attach: { scope: attached.scope },
        signal,
        readinessTimeoutMs,
        ...desktopRuntime,
      }),
    )
    link = daemonLink
    const linked: LocalBackend = { ...attached, link: daemonLink }
    const adminHandler = localPackageAdmin(linked, origin)
    const resourceAdminHandler = localResourceAdmin(linked, origin)
    // The OAuth callback endpoints need the launcher's OWN externally-reachable origin (they build
    // an absolute `redirect_uri` a real, external authorization server redirects a browser back to,
    // not a same-process relative URL), which is exactly `origin` - the same value already handed
    // to createWebServer below.
    const oauthAdminHandler = localOAuthAdmin(linked, new URL(origin))
    admin = adminHandler
    resourceAdmin = resourceAdminHandler
    oauthAdmin = oauthAdminHandler
    // A persistent private daemon connection receives lifecycle invalidations and re-reads the
    // authoritative mount table; healthy idle launchers do not poll.
    // This creates the feed immediately; the first mount RPC runs in the background.
    mounts = await fetchSurfaceMountProxy(linked)
    if (desktopShutdown?.aborted) return
    if (desktopShutdown && io.desktopRuntimeKey && attached.scope.profile === 'local-dev')
      history = (await import('@agnes/computer-use')).desktopHistoryRoute(attached.scope, origin)
    web = await makeServer({
      root: resources.webRoot,
      cloudGateway: adminHandler.cloudGateway,
      pluginStreams: adminHandler.pluginStreams,
      historySearch: adminHandler.historySearch,
      triggers: adminHandler.triggers,
      fileUpload: adminHandler.fileUpload,
      planCommand: adminHandler.planCommand,
      wsUrl: backend.web.url,
      refreshWsUrl: async () => {
        await daemonLink.refresh()
        return daemonLink.backend().web?.url ?? attached.web?.url ?? ''
      },
      port,
      origin,
      ...(io.developmentReload === undefined ? {} : { developmentReload: io.developmentReload }),
      workspacePicker: createNativeWorkspacePicker({ env: io.env ?? process.env }),
      // `/skins/*` bytes come from the daemon over the launcher's private connection: this process
      // does not own the package store, so it never resolves a skin path itself (design §22).
      skinAsset: (pathname: string) => adminHandler.readSkin(pathname),
      // `/plugins/*` client module bytes follow the same rule: the daemon resolves
      // from its immutable snapshots over the same private connection; the launcher never touches
      // the package store itself.
      clientModuleAsset: (pathname, purpose) => adminHandler.readClientModule(pathname, purpose),
      // The daemon's roster invalidation is bridged to a separate same-origin SSE stream. This only
      // reloads browser modules; it never restarts the daemon/worker runtime.
      subscribePluginEvents: (listener) => adminHandler.subscribeClientModuleEvents(listener),
      // `handleAdmin` is already a fallback chain (package admin, then resource admin); the OAuth
      // callback endpoints join the same chain as a third link rather than server.ts gaining a
      // dedicated `oauthHandler` field, since server.ts's own contract only ever calls one
      // `handleAdmin` hook and nothing about that contract is OAuth-specific here.
      handleAdmin: async (request, response) =>
        // The generic admin router claims unknown `/api/*` requests. Check the fixed browser
        // service BFF first so its POST endpoint cannot be turned into an admin 405.
        (await history?.handle(request, response)) ||
        handleLaunchHealth(request, response) ||
        (await adminHandler.handleClientService(request, response)) ||
        (await adminHandler.handleClientExamples(request, response)) ||
        (await adminHandler.handleClientEffect(request, response)) ||
        (await adminHandler.handle(request, response)) ||
        (await resourceAdminHandler.handle(request, response)) ||
        oauthAdminHandler.handle(request, response),
      mountProxy: mounts.proxy,
      surfaceMountsReady: mounts.ready,
    })
    if (desktopShutdown?.aborted) return
    const activeTasksTimeoutMs = io.activeTasksTimeoutMs ?? ACTIVE_TASKS_QUERY_TIMEOUT_MS
    io.setDesktopActiveTasksChecker?.(() =>
      queryDaemonActiveTasks(daemonLink, activeTasksTimeoutMs, io.querySessionActivity),
    )
    io.onWebServerReady?.(web)
    // Desktop owns only the local workbench. Explicit CLI launches can publish an external frontend.
    if (desktopShutdown) {
      await stopping
      return
    }
    if (!io.ensureBackend)
      publication = await startFrontendPublication(
        linked,
        origin,
        (status) => (io.write ?? ((text: string) => process.stdout.write(text)))(`${status}\n`),
        () => daemonLink.backend().web?.url ?? '',
      )
    const report = io.ensureBackend ? { status: 'ok' as const } : await adminHandler.doctor()
    ;(io.write ?? ((text: string) => process.stdout.write(text)))(
      `${web.url}/\n${firstRunText(env, 'home')}: ${backend.scope.home}\n${firstRunText(env, 'profile')}: ${backend.scope.profile}\n${firstRunText(env, 'doctor')}: ${firstRunText(env, report.status)} — agh doctor\n`,
    )
    await stopping
  } catch (error) {
    if (desktopShutdown?.aborted) return
    const message = startupFailure(error, env)
    if (message) {
      throw Object.assign(new Error(message, { cause: error }), { code: (error as { code: string }).code })
    }
    throw error
  } finally {
    history?.close()
    io.setDesktopActiveTasksChecker?.(undefined)
    await publication?.close().catch(() => undefined)
    // First, so a reconnect in flight is cancelled and cannot hold shutdown open.
    await link?.close().catch(() => undefined)
    await web?.close().catch(() => undefined)
    await admin?.close().catch(() => undefined)
    await resourceAdmin?.close().catch(() => undefined)
    await oauthAdmin?.close().catch(() => undefined)
    await mounts?.close().catch(() => undefined)
    await backend?.closeClient().catch(() => undefined)
    signals.off('SIGINT', stop)
    signals.off('SIGTERM', stop)
    desktopShutdown?.removeEventListener('abort', stop)
  }
}
