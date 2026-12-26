import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer as httpServer } from 'node:http'
import { createRequire } from 'node:module'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { createResourceControlStore } from '@agnes/resource-control-store'
import { windowsProcessStartTimeSync } from '@agnes/system-node'
import { expect, it, vi } from 'vitest'
import { sourceTranspileCache } from '../../../tools/test-fixtures/source-transpile-cache.mjs'
import { installResourceServiceAdapters, type ResourceAdapterOptions } from '../src/service-adapters.js'

type Link = Awaited<ReturnType<ResourceAdapterOptions['pool']['acquireSharedWorker']>>
type Status = Parameters<ReturnType<typeof installResourceServiceAdapters>['observeMcpStatus']>[0]
type Frame = Awaited<Link['hello']> & {
  kind: string
  requestId?: string
  result?: unknown
  error?: { message: string }
  serverId: Status['serverId']
  status: Status['status']
  observation: NonNullable<Status['source']>['observation']
}
const name = 'local-dev'
const invite = 'b'.repeat(32)
// A source worker needs about 62 s on a fast hosted Windows runner before it says hello, and over 90 s
// on a slow one. A wait ends as soon as its condition holds.
const polling = { timeout: 180_000, interval: 10 }
const rootRequire = createRequire(import.meta.url)
const baseRequire = createRequire(new URL('../../base/package.json', import.meta.url))
const workerEntry = fileURLToPath(new URL('../../worker-runtime/src/main.ts', import.meta.url))

async function createProfile(root: string) {
  const hostPath = rootRequire.resolve('@agnes/host')
  const { resolveProfile } = await import(hostPath)
  const { demoProvider } = await import(createRequire(hostPath).resolve('@agnes/host-common/profile/demo'))
  return resolveProfile(
    {
      builtin: name,
      user: {
        name,
        dataDir: join(root, 'data'),
        // A private cache makes every worker transpile the official plugins again before it can start.
        cacheDir: sourceTranspileCache(),
        computerUse: { enabled: false },
        provider: demoProvider(),
      },
      lock: {
        packages: Object.fromEntries(
          ['@agnes/base', '@agnes/code', '@agnes/ai'].map((id) => [
            id,
            {
              version: '0.0.0',
              source: { type: 'builtin', ref: 'builtin' },
              integrity: 'builtin:0.0.0',
              trust: 'builtin',
              enabled: true,
            },
          ]),
        ),
      },
    },
    {
      platform: { os: process.platform, arch: process.arch, capabilities: {} },
      agnesVersion: '0.0.0',
      now: '2026-10-11T00:00:00Z',
      homeDir: root,
    },
  )
}

function peer(socket: Socket, bootIsCurrent: (serverId: string) => boolean, status: (frame: Frame) => void) {
  const frames: Frame[] = []
  const mcpObservation = { invitation: invite, bootIsCurrent }
  let next = 0
  const text = createInterface({ input: socket })
  text.on('line', (line) => {
    const frame = JSON.parse(line) as Frame
    frames.push(frame)
    if (frame.kind === 'resourceStatus') status(frame)
  })
  const hello = vi.waitFor(() => {
    const result = frames.find((frame) => frame.kind === 'hello')
    if (!result) throw new Error('waiting for Worker hello')
    return result
  }, polling)
  const send = (frame: unknown) => {
    if (socket.destroyed || socket.writableEnded) throw new Error('fixture Worker link closed')
    socket.write(`${JSON.stringify(frame)}\n`)
  }
  const request = async (frame: Record<string, unknown>, signal?: AbortSignal) => {
    const requestId = `fixture-${++next}`
    send({ ...frame, requestId })
    const reply = await vi.waitFor(() => {
      const result = frames.find((item) => item.kind === 'reply' && item.requestId === requestId)
      if (!result) throw new Error(`waiting for Worker reply ${requestId}`)
      return result
    }, polling)
    signal?.throwIfAborted()
    if (reply.error) throw new Error(reply.error.message)
    return reply.result
  }
  return {
    hello,
    mcpObservation,
    get alive() {
      return !socket.destroyed && !socket.writableEnded
    },
    onExit: (exit: () => void) => {
      socket.once('close', exit)
    },
    close: (reason: string) => {
      send({ kind: 'close', reason })
      socket.end()
    },
    command: (method: string, params: unknown, options: { signal?: AbortSignal }) =>
      request({ kind: 'command', method, params }, options.signal),
    request,
  }
}

async function endpoints() {
  const { Server } = baseRequire('@modelcontextprotocol/sdk/server/index.js')
  const { StreamableHTTPServerTransport } = baseRequire('@modelcontextprotocol/sdk/server/streamableHttp.js')
  const { ListToolsRequestSchema } = baseRequire('@modelcontextprotocol/sdk/types.js')
  let release = () => {}
  const catalog = new Promise<void>((resolve) => {
    release = resolve
  })
  let listed = 0
  const requests: string[] = []
  const server = httpServer(async (req, res) => {
    requests.push(`${req.method} ${req.url}`)
    if (req.url !== '/slow') {
      req.socket.destroy()
      return
    }
    try {
      const mcp = new Server({ name: 'slow', version: '1' }, { capabilities: { tools: {} } })
      mcp.setRequestHandler(ListToolsRequestSchema, async () => {
        listed++
        await catalog
        return { tools: [{ name: 'ping', description: 'Synthetic ping', inputSchema: { type: 'object' } }] }
      })
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      })
      await mcp.connect(transport)
      try {
        await transport.handleRequest(req, res)
      } finally {
        await mcp.close()
      }
    } catch {
      res.destroy()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing loopback address')
  return {
    origin: `http://127.0.0.1:${address.port}`,
    count: () => listed,
    requests,
    release,
    close: async () => {
      release()
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

it.each(['slow', 'slow with two offline endpoints'])(
  'compares ordinary and private startup with %s',
  async (scenario) => {
    const measurements = []
    for (const selected of [false, true]) {
      const root = await realpath(await mkdtemp(join(tmpdir(), 'agh-mcp-peer-')))
      const mcp = await endpoints()
      const listener = createServer()
      const rows = scenario === 'slow' ? ['slow'] : ['slow', 'offline-one', 'offline-two']
      const store = createResourceControlStore({
        directory: join(root, 'resource'),
        scope: { allowedProfiles: [name] },
      })
      let finishWorker: (() => Promise<void>) | undefined
      let stopRecovery: (() => Promise<void>) | undefined
      let releaseTimer: ReturnType<typeof setTimeout> | undefined
      let stderr = ''
      let startup: Promise<void> | undefined
      let helloAt = 0
      try {
        const profile = await createProfile(root)
        const profileFile = join(root, 'profile.json')
        await writeFile(profileFile, JSON.stringify(profile))
        await store.seedLegacyPreset(
          name,
          rows.map((serverId) => ({
            serverId,
            displayName: serverId,
            transport: { kind: 'http', url: `${mcp.origin}/${serverId}` },
            secretBinding: { kind: 'none' },
          })),
        )
        const startId = process.platform === 'win32' ? windowsProcessStartTimeSync(process.pid) : undefined
        if (startId === null) throw new Error('missing Windows supervisor identity')
        const address = startId ? `\\\\.\\pipe\\${root.split(/[\\/]/).at(-1)}` : join(root, 'worker.sock')
        listener.listen(address)
        await once(listener, 'listening')
        let processLink: ReturnType<typeof peer> | undefined
        let started: Promise<ReturnType<typeof peer>> | undefined
        const acquire = () => {
          started ??= launch()
          return started
        }
        const adapter = installResourceServiceAdapters({
          store,
          profile,
          pool: {
            acquire: vi.fn(),
            acquireSharedWorker: acquire,
            isCurrentSharedWorker: (link) => processLink === link && link.alive === true,
          },
          refreshPackageSkills: async () => undefined,
        })
        stopRecovery = async () => {
          adapter.stopMcpBootRecovery()
          await adapter.drainMcpBootRecovery()
        }
        async function launch() {
          const accepted = once(listener, 'connection', { signal: AbortSignal.timeout(polling.timeout) })
          const child = spawn(
            process.execPath,
            ['--import', 'tsx', workerEntry, `--mcp-observation-v1=${invite}`],
            {
              env: {
                ...process.env,
                AGH_HOME: root,
                AGNES_PROFILE: name,
                AGNES_WORKER_KIND: 'session',
                AGNES_WORKER_KEY: '@shared',
                AGNES_WORKER_GENERATION: '1',
                AGNES_WORKER_TOKEN: 'fixture',
                AGNES_SUPERVISOR_SOCKET: address,
                AGNES_GATE_FD: '-1',
                AGNES_PROFILE_FILE: profileFile,
                ...(startId
                  ? { AGNES_SUPERVISOR_PID: String(process.pid), AGNES_SUPERVISOR_START_ID: startId }
                  : {}),
                AGNES_RESOURCE_SNAPSHOT: store.snapshotPath(name),
                AGNES_RESOURCE_MCP_POLICY: JSON.stringify({
                  allowedExecutables: [],
                  allowLoopbackHttp: true,
                  localDaemon: true,
                }),
              },
              stdio: ['ignore', 'ignore', 'pipe'],
            },
          )
          child.stderr.on('data', (chunk) => {
            stderr = (stderr + String(chunk)).slice(-8_192)
          })
          const closed = once(child, 'close')
          finishWorker = async () => {
            if (processLink?.alive) processLink.close('fixture complete')
            else if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
            const force = setTimeout(() => child.kill('SIGKILL'), 4_000)
            try {
              await closed
            } finally {
              clearTimeout(force)
            }
          }
          const [socket] = await Promise.race([
            accepted,
            closed.then(() => {
              throw new Error(`Worker closed before connect: ${stderr}`)
            }),
          ])
          const bootIsCurrent = store.mcp.workerObservations.boot(name)
          const link = peer(socket as Socket, bootIsCurrent, ({ serverId, status, observation }) => {
            adapter.observeMcpStatus({
              sessionKey: '@shared',
              serverId,
              status,
              isCurrent: () => link.alive && processLink === link,
              source: { invitation: invite, bootIsCurrent, observation },
            })
          })
          processLink = link
          await Promise.race([
            link.hello,
            closed.then(() => {
              throw new Error(`Worker closed before hello: ${stderr}`)
            }),
          ])
          helloAt = performance.now()
          return link
        }
        const began = performance.now()
        startup = selected ? adapter.startMcpBootRecovery(acquire) : store.recover()
        const release = vi
          .waitFor(() => expect(mcp.count()).toBeGreaterThan(0), polling)
          .then(() => {
            releaseTimer = setTimeout(mcp.release, 1_000)
          })
          .catch(async (error: unknown) => {
            const observed = await Promise.all(
              rows.map((serverId) => store.mcp.observedStatus(name, serverId)),
            )
            throw new Error(
              `catalog fixture got no list request: ${JSON.stringify({ selected, requests: mcp.requests, observed, stderr })}`,
              { cause: error },
            )
          })
        await Promise.all([startup, release])
        if (!processLink) throw new Error('missing shared Worker link')
        const sessionKey = 'fixture-session'
        await processLink.request({
          kind: 'session.open',
          sessionKey,
          params: {
            binding: {
              version: 1,
              sessionKey,
              workspaceId: createHash('sha256').update(root).digest('hex'),
              revision: 1,
              canonicalRoot: root,
            },
          },
        })
        const usable = performance.now() - began
        if (selected)
          expect((await store.mcp.observedStatus(name, 'slow'))?.connectionState).toBe('connecting')
        const beganTurn = performance.now()
        await processLink.request({
          kind: 'command',
          method: 'run',
          sessionKey,
          params: { runId: 'first-run' },
        })
        const firstRun = performance.now() - beganTurn
        await vi.waitFor(async () => {
          const states = await Promise.all(rows.map((serverId) => store.mcp.observedStatus(name, serverId)))
          expect(states.map((status) => status?.connectionState)).toEqual([
            'ready',
            ...rows.slice(1).map(() => 'unavailable'),
          ])
        }, polling)
        expect(mcp.count()).toBe(1)
        const convergedAt = performance.now()
        measurements.push({
          selected,
          usable,
          firstRun,
          converged: convergedAt - began,
          helloToUsable: began + usable - helloAt,
          helloToConverged: convergedAt - helloAt,
        })
      } finally {
        clearTimeout(releaseTimer)
        mcp.release()
        await finishWorker?.()
        await stopRecovery?.()
        await startup?.catch(() => undefined)
        if (listener.listening) await new Promise<void>((resolve) => listener.close(() => resolve()))
        await mcp.close()
        await rm(root, { recursive: true, force: true })
      }
    }
    console.info(`MCP private recovery timings (ms), ${scenario}`, measurements)
  },
  // Two worker starts, one after the other.
  600_000,
)
