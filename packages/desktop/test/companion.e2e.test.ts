import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createConnection, createServer, Server, Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { serveCompanionAttestations } from '../src/companion.mjs'
import { startWorkbench } from '../src/runtime.mjs'

const digest = () => randomBytes(32).toString('hex')
const socketPath = (id: string) => `/tmp/agh-sp-${id}.sock`
const reply = (digest: unknown, ok: boolean) => ({ type: 'companion-attested', digest, ok })

// Relay requests and replies through the real private child IPC channel.
function launch() {
  const child = spawn(process.execPath, ['-e', 'process.on("message", m => process.send(m))'], {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  })
  serveCompanionAttestations(child)
  const replies: ((value: unknown) => void)[] = []
  child.on('message', (message: { type: string }) => {
    if (message.type === 'companion-attested') replies.shift()?.(message)
  })
  const exited = once(child, 'exit')
  const stop = async () => {
    if (child.connected) child.disconnect()
    await exited
  }
  onTestFinished(stop)
  return {
    stop,
    request: (digest: unknown) =>
      new Promise((resolve) => {
        replies.push(resolve)
        child.send({ type: 'companion-attest', digest })
      }),
  }
}

async function connect(id: string) {
  const socket = createConnection(socketPath(id))
  const [payload] = await once(socket, 'data')
  expect(payload.toString()).toBe(`${id}\n`)
  return socket
}

describe.runIf(process.platform === 'darwin')('Desktop companion attestation', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('accepts only valid digests from the CLI and keeps the old listener on a failed switch', async () => {
    const first = digest()
    const taken = digest()
    const invalid = `A${first.slice(1)}`
    const other = createServer((socket) => socket.end('occupied'))
    await once(other.listen(socketPath(taken)), 'listening')
    onTestFinished(() => {
      other.close()
    })
    const { request, stop } = launch()
    expect(await Promise.all([first, first, taken, invalid, [first]].map(request))).toEqual([
      reply(first, true),
      reply(first, true),
      reply(taken, false),
      reply(invalid, false),
      reply([first], false),
    ])
    expect(statSync(socketPath(first)).mode & 0o777).toBe(0o600)
    const peer = await connect(first)
    const closed = once(peer, 'close')
    await stop()
    await closed
    expect(existsSync(socketPath(first))).toBe(false)
    expect(await text(createConnection(socketPath(taken)))).toBe('occupied')
  })

  it('holds live peers across permission prompts and gives the last disconnect a minute to restart', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { request } = launch()
    const first = digest()
    expect(await request(first)).toEqual(reply(first, true))
    const peer = await connect(first)
    expect(await request(first)).toEqual(reply(first, true))
    const probe = await connect(first)
    probe.write('unexpected data')
    await once(probe, 'close')
    vi.advanceTimersByTime(20 * 60_000)
    expect(peer.destroyed).toBe(false)
    peer.end()
    await once(peer, 'close')
    vi.advanceTimersByTime(59_000)
    const restarted = await connect(first)
    restarted.end()
    await once(restarted, 'close')
    vi.advanceTimersByTime(60_000)
    expect(existsSync(socketPath(first))).toBe(false)
  })

  it('closes all old peers on replacement and expires a listener with no connections', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const listen = vi.spyOn(Server.prototype, 'listen')
    const { request } = launch()
    const first = digest()
    const next = digest()
    expect(await request(first)).toEqual(reply(first, true))
    const previous = listen.mock.contexts.at(-1) as Server
    const peers = await Promise.all([connect(first), connect(first)])
    const closed = Promise.all(peers.map((peer) => once(peer, 'close')))
    expect(await request(next)).toEqual(reply(next, true))
    await closed
    expect(existsSync(socketPath(first))).toBe(false)
    const late = new Socket()
    previous.emit('connection', late)
    expect(late.destroyed).toBe(true)
    previous.emit('error', new Error('late accept error'))
    expect(existsSync(socketPath(next))).toBe(true)
    vi.advanceTimersByTime(60_000)
    expect(existsSync(socketPath(next))).toBe(false)
    const expired = new Socket()
    const current = listen.mock.contexts.at(-1) as Server
    current.emit('connection', expired)
    expect(expired.destroyed).toBe(true)
  })

  it('retires a failed listener and accepts a new attestation for the same digest', async () => {
    const listen = vi.spyOn(Server.prototype, 'listen')
    const { request } = launch()
    const id = digest()
    expect(await request(id)).toEqual(reply(id, true))
    const server = listen.mock.contexts.at(-1) as Server
    server.emit('error', new Error('accept failed'))
    expect(existsSync(socketPath(id))).toBe(false)
    expect(await request(id)).toEqual(reply(id, true))
    const peer = await connect(id)
    peer.end()
    await once(peer, 'close')
  })

  it('continues processing queued attestations after synchronous and asynchronous IPC failures', async () => {
    const send = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error('send failed')
      })
      .mockImplementationOnce((_, done) => queueMicrotask(() => done(new Error('write failed'))))
      .mockImplementation((_, done) => done(null))
    const child = Object.assign(new EventEmitter(), { connected: true, send })
    serveCompanionAttestations(child)
    onTestFinished(() => {
      child.emit('disconnect')
    })
    const last = digest()
    for (const id of [digest(), digest(), last])
      child.emit('message', { type: 'companion-attest', digest: id })
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(reply(last, true), expect.any(Function)))
    const peer = await connect(last)
    peer.end()
    await once(peer, 'close')
  })

  it('hooks the workbench child and cleans up on independent CLI exit', async () => {
    const first = digest()
    const workspace = mkdtempSync(join(tmpdir(), 'agh-desktop-'))
    const entry = join(workspace, 'agnes.mjs')
    writeFileSync(join(workspace, 'desktop-runtime.json'), JSON.stringify({ runtimeId: digest() }))
    writeFileSync(
      entry,
      `
      process.once('message', (reply) => {
        if (reply.type !== 'companion-attested' || !reply.ok || reply.digest !== '${first}') process.exit(1)
        process.send({ type: 'workbench-ready', url: 'http://127.0.0.1:4182/' }, () => process.exit(0))
      })
      process.send({ type: 'companion-attest', digest: '${first}' })
      setTimeout(() => process.exit(1), 2000).unref()
      `,
    )
    const child = startWorkbench({ entry, workspace, home: workspace, node: process.execPath }, 4182, 'en')
    try {
      await child.ready
      expect(await child.ended).toEqual({ code: 0, signal: null })
      expect(existsSync(socketPath(first))).toBe(false)
    } finally {
      await child.stop()
      rmSync(workspace, { recursive: true, force: true })
    }
  })
})
