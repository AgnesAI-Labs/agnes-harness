import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveProfile } from '@agnes/host'
import { windowsProcessStartTimeSync } from '@agnes/system-node'
import { expect, it, vi } from 'vitest'
import { sourceTranspileCache } from '../../../tools/test-fixtures/source-transpile-cache.mjs'
import {
  MCP_OBSERVATION_ARG,
  parseWorkerHello,
  type WorkerReplyFrame,
  type WorkerToSupervisor,
} from '../src/frames.js'
import { encodeFrame, JsonlDecoder } from '../src/framing.js'
import type { McpBootConfirmReply } from '../src/mcp-boot-registration.js'

async function profileFor(root: string) {
  const hostRequire = createRequire(createRequire(import.meta.url).resolve('@agnes/host'))
  const { demoProvider } = await import(hostRequire.resolve('@agnes/host-common/profile/demo'))
  const os = process.platform
  if (os !== 'darwin' && os !== 'linux' && os !== 'win32') throw new Error(`unsupported platform ${os}`)
  return resolveProfile(
    {
      builtin: 'local-dev',
      user: {
        name: 'local-dev',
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
              source: { type: 'builtin' as const, ref: 'builtin' },
              integrity: 'builtin:0.0.0',
              trust: 'builtin',
              enabled: true,
            },
          ]),
        ),
      },
    },
    {
      platform: { os, arch: process.arch, capabilities: {} },
      agnesVersion: '0.0.0',
      now: '2026-10-11T00:00:00Z',
      homeDir: root,
    },
  )
}

it('confirms the published boot rows over a real shared Worker process link', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agh-mcp-confirm-'))
  const listener = createServer()
  let socket: Socket | undefined
  // The fixture drops the transport before a server can publish a tool catalog.
  const endpoint = createServer((connection) => connection.destroy())
  const decoder = new JsonlDecoder()
  const received: WorkerToSupervisor[] = []
  const invite = 'b'.repeat(32)
  const revision = 'a'.repeat(64)
  const startId = process.platform === 'win32' ? windowsProcessStartTimeSync(process.pid) : undefined
  if (startId === null) throw new Error('missing Windows supervisor identity')
  const address = startId ? `\\\\.\\pipe\\${root.split(/[\\/]/).at(-1)}` : join(root, 'worker.sock')
  const startup = { timeout: 180_000, interval: 25 }
  try {
    listener.listen(address)
    await once(listener, 'listening')
    endpoint.listen(0, '127.0.0.1')
    await once(endpoint, 'listening')
    const endpointAddress = endpoint.address()
    if (!endpointAddress || typeof endpointAddress === 'string') throw new Error('missing fixture address')
    const snapshot = JSON.stringify({
      version: 1,
      mcpAuthority: 'resource-control',
      skills: { control: { desired: [], trust: [] } },
      mcp: [
        {
          definition: {
            serverId: 'offline',
            displayName: 'Offline fixture',
            transport: { kind: 'http', url: `http://127.0.0.1:${endpointAddress.port}/mcp` },
            secretBinding: { kind: 'none' },
          },
          revision,
          desired: 'enabled',
          trust: 'trusted',
        },
      ],
    })
    const profile = await profileFor(root)
    const profileFile = join(root, 'profile.json')
    const snapshotFile = join(root, 'resources.json')
    await writeFile(profileFile, JSON.stringify(profile))
    await writeFile(snapshotFile, snapshot)
    const accepted = once(listener, 'connection', { signal: AbortSignal.timeout(startup.timeout) }).then(
      ([connection]) => connection as Socket,
    )
    const child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        fileURLToPath(new URL('../src/main.ts', import.meta.url)),
        `${MCP_OBSERVATION_ARG}${invite}`,
      ],
      {
        env: {
          ...process.env,
          AGH_HOME: root,
          AGNES_PROFILE: 'local-dev',
          AGNES_WORKER_KIND: 'session',
          AGNES_WORKER_KEY: '@shared',
          AGNES_WORKER_GENERATION: '1',
          AGNES_WORKER_TOKEN: 'synthetic-worker-token',
          AGNES_SUPERVISOR_SOCKET: address,
          ...(startId
            ? { AGNES_SUPERVISOR_PID: String(process.pid), AGNES_SUPERVISOR_START_ID: startId }
            : {}),
          AGNES_GATE_FD: '-1',
          AGNES_PROFILE_FILE: profileFile,
          AGNES_RESOURCE_SNAPSHOT: snapshotFile,
          AGNES_RESOURCE_MCP_POLICY: JSON.stringify({
            allowedExecutables: [],
            allowLoopbackHttp: true,
            localDaemon: true,
          }),
        },
        stdio: ['ignore', 'ignore', 'pipe'],
      },
    )
    const closed = once(child, 'close')
    let stderr = ''
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + String(chunk)).slice(-8_192)
    })
    try {
      socket = await Promise.race([
        accepted,
        closed.then(() => {
          throw new Error(`Worker exited before connecting: ${stderr}`)
        }),
      ])
      socket.on('data', (chunk: Buffer) => received.push(...(decoder.feed(chunk) as WorkerToSupervisor[])))
      const hello = await vi.waitFor(() => {
        if (child.exitCode !== null) throw new Error(`Worker exited before hello: ${stderr}`)
        const seen = received.find(({ kind }) => kind === 'hello')
        expect(seen).toBeDefined()
        return parseWorkerHello(seen)
      }, startup)
      expect(hello).toMatchObject({
        workerKey: '@shared',
        mcpObservation: invite,
        mcpBootConfirm: true,
        mcpBootRegistration: {
          snapshotRevision: createHash('sha256').update(snapshot).digest('hex'),
          rows: [{ serverId: 'offline', revision, installation: expect.any(Number) }],
        },
      })
      await vi.waitFor(() =>
        expect(received).toContainEqual(
          expect.objectContaining({
            kind: 'resourceStatus',
            serverId: 'offline',
            status: expect.objectContaining({ connectionState: 'unavailable' }),
          }),
        ),
      )
      socket.write(
        encodeFrame({
          kind: 'command',
          requestId: 'confirm',
          method: 'resourceMcpConfirmBoot',
          params: { mcpObservation: hello.mcpObservation, mcpBootRegistration: hello.mcpBootRegistration },
        }),
      )
      const reply = await vi.waitFor(() => {
        const seen = received.find(
          (frame): frame is WorkerReplyFrame => frame.kind === 'reply' && frame.requestId === 'confirm',
        )
        if (!seen) throw new Error('waiting for the private confirmation reply')
        return seen
      })
      expect(reply.result).toMatchObject({
        rows: [{ serverId: 'offline', remainingMs: null, sequence: expect.any(Number) }],
      })
      const sequence = (reply.result as McpBootConfirmReply).rows[0]?.sequence
      expect(received.slice(0, received.indexOf(reply))).toContainEqual(
        expect.objectContaining({
          kind: 'resourceStatus',
          serverId: 'offline',
          status: expect.objectContaining({ connectionState: 'unavailable' }),
          observation: { id: invite, revision, sequence },
        }),
      )
      socket.write(encodeFrame({ kind: 'close', reason: 'fixture complete' }))
      await expect(closed).resolves.toEqual([0, null])
    } finally {
      socket?.destroy()
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await closed
    }
  } finally {
    if (listener.listening) await new Promise<void>((resolve) => listener.close(() => resolve()))
    if (endpoint.listening) await new Promise<void>((resolve) => endpoint.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
}, 300_000)
