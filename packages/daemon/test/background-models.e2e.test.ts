import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { SideCallResult, SideModelEntry } from '@agnes/extension-api'
import { initializeHome } from '@agnes/host'
import { createClient, memoryJournal } from '@agnes/sdk'
import { expect, it } from 'vitest'
import { startLoopProvider } from './fixtures/loop-provider.js'
import {
  bounded,
  installProbe,
  PACKAGE,
  pluginCaller,
  STEP_MS,
  spawnDaemon,
  stopDaemon,
  writePlugin,
  writeProfile,
} from './fixtures/managed-probe.js'
import { SOURCE_WORKER_STARTUP_MS } from './source-transpile-cache.js'

const sourceDaemon = fileURLToPath(new URL('./fixtures/source-loop-daemon.ts', import.meta.url))
const FIXTURE = { route: 'loop-fixture', model: 'loop-script' }

/** A second vendor, for the account the owner adds while the plugin runs. A HOLD request gets no answer. */
async function startAddedVendor() {
  let reached!: () => void
  const held = new Promise<void>((resolve) => {
    reached = resolve
  })
  const server = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += String(chunk)
    if (body.includes('HOLD')) return reached()
    if (request.url?.endsWith('/models')) {
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ data: [{ id: 'deepseek-flash' }] }))
      return
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    const event = { id: 'added', object: 'chat.completion.chunk', created: 0, model: 'deepseek-flash' }
    const delta = { role: 'assistant', content: 'From the added account.' }
    response.write(
      `data: ${JSON.stringify({ ...event, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`,
    )
    response.end(
      `data: ${JSON.stringify({ ...event, choices: [{ index: 0, delta: {}, finish_reason: 'length' }], usage: { prompt_tokens: 20, completion_tokens: 6, total_tokens: 26 } })}\n\ndata: [DONE]\n\n`,
    )
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('added vendor has no address')
  return {
    held,
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}

it.skipIf(process.platform === 'win32')(
  'a background service calls configured models with no session, and each call is counted once',
  async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'agnes-background-models-')))
    const exchange = join(root, 'exchange')
    const plugin = join(root, 'plugin')
    const provider = await startLoopProvider()
    const added = await startAddedVendor()
    initializeHome(root, 'local-dev')
    mkdirSync(exchange)
    writeProfile(root, provider.baseUrl)
    writePlugin(plugin, exchange, { model: true })
    const call = pluginCaller(exchange)
    const asPlugin = async <T>(op: string, ...args: unknown[]) => {
      const reply = await call(op, ...args)
      if (!reply.ok) throw new Error(`${op}: ${JSON.stringify(reply.error)}`)
      return reply.value as T
    }
    const ask = (target: { route: string; model: string }, text: string) =>
      asPlugin<SideCallResult>('invoke', {
        label: 'probe.ask',
        target,
        messages: [{ role: 'user', content: [{ type: 'text', text }] }],
      })
    const sockets = new Set<string>()
    let daemon: ReturnType<typeof spawnDaemon> | undefined
    let client: ReturnType<typeof createClient> | undefined
    const boot = async () => {
      daemon = spawnDaemon(sourceDaemon, [root, root], root)
      await bounded(daemon.ready, 'source daemon boot')
      const { socketPath } = JSON.parse(readFileSync(join(root, 'daemon', 'owner.json'), 'utf8'))
      sockets.add(socketPath)
      client = createClient({
        journal: memoryJournal(),
        auth: { kind: 'local' },
        transport: { kind: 'unix', path: socketPath },
        timeouts: { request: SOURCE_WORKER_STARTUP_MS },
      })
      await client.initialize()
      return client
    }
    const halt = async () => {
      client?.close()
      client = undefined
      if (daemon) await stopDaemon(daemon.child, daemon.exited)
    }
    const usage = async () => {
      if (!client) throw new Error('no client')
      const { days, models } = await client.packages.modelUsage({ profile: 'local-dev', id: PACKAGE })
      expect(days).toBe(30)
      return new Map(models.map((row) => [row.route, row]))
    }
    const failures: unknown[] = []
    try {
      let owner = await boot()
      await installProbe(owner, plugin)

      const listed = await asPlugin<SideModelEntry[]>('models')
      expect(listed).toEqual([
        expect.objectContaining({ ...FIXTURE, default: true, contextWindow: 128_000, maxOutputTokens: 8192 }),
      ])
      expect(JSON.stringify(listed), 'no endpoint or key reaches the plugin').not.toMatch(
        /127\.0\.0\.1|secret/,
      )
      expect(await ask(FIXTURE, 'What is the refund window?')).toMatchObject({
        status: 'ok',
        text: 'Refund window is 30 days.',
        finishReason: 'stop',
        usage: { tokens: { input: 8, output: 5 } },
      })
      expect((await owner.session.list({})).items, 'no session was opened').toEqual([])
      expect((await usage()).get(FIXTURE.route)).toMatchObject({ ...FIXTURE, calls: 1, input: 8, output: 5 })

      // The owner adds an account; the running service sees it and can call it.
      const before = await asPlugin<number>('pid')
      const { revision } = await owner.config.get()
      const saved = await owner.config.save({
        accountId: 'hot-added',
        providerId: 'deepseek',
        baseUrl: added.baseUrl,
        apiKey: 'fixture-key',
        model: 'deepseek-flash',
        expectedRevision: revision,
      })
      expect(saved.effect).toBe('new-sessions')
      const target = { route: 'account-hot-added', model: 'deepseek-flash' }
      expect(await asPlugin<SideModelEntry[]>('models')).toContainEqual(expect.objectContaining(target))
      expect(await ask(target, 'Use the added account.')).toMatchObject({
        status: 'ok',
        text: 'From the added account.',
        finishReason: 'length',
      })
      // Saved accounts replace the route written in the profile file; a call to it is refused unsent.
      await expect(ask(FIXTURE, 'Still there?')).rejects.toThrow('E_MODEL_UNKNOWN')
      expect(await asPlugin<number>('pid'), 'the service was not restarted').toBe(before)

      // The worker dies while a call waits for its answer.
      const lost = ask(target, 'HOLD').then(
        (result) => Promise.reject(new Error(`the held call ended: ${JSON.stringify(result)}`)),
        () => undefined,
      )
      lost.catch(() => undefined)
      await bounded(Promise.race([added.held, lost]), 'held model call')
      const counted = (await usage()).get(target.route)
      expect(counted, 'a running call is not counted yet').toMatchObject({ calls: 1, input: 20, output: 6 })
      process.kill(before, 'SIGKILL')
      const deadline = Date.now() + STEP_MS
      let row = counted
      while (row?.calls !== 2 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 200))
        row = (await usage()).get(target.route)
      }
      expect(row, 'the lost call counts once, with an unknown cost').toMatchObject({
        calls: 2,
        usdMicros: counted?.usdMicros,
        unpricedCalls: (counted?.unpricedCalls ?? 0) + 1,
      })
      expect(await asPlugin<number>('pid'), 'the service runs again in a new process').not.toBe(before)

      await halt()
      owner = await boot()
      expect(await ask(target, 'After the restart?')).toMatchObject({ status: 'ok' })
      const after = await usage()
      expect(after.get(target.route)?.calls, 'the restart neither loses nor repeats a call').toBe(3)
      expect(after.get(FIXTURE.route)?.calls).toBe(1)
      expect((await owner.session.list({})).items).toEqual([])
    } catch (error) {
      failures.push(
        new Error(`${String(error)}\nSource daemon stderr:\n${daemon?.output.stderr.slice(-6000)}`, {
          cause: error,
        }),
      )
    } finally {
      for (const close of [
        halt,
        () => provider.close(),
        () => added.close(),
        () => {
          rmSync(root, { recursive: true, force: true })
          for (const path of sockets) rmSync(dirname(path), { recursive: true, force: true })
        },
      ]) {
        try {
          await close()
        } catch (error) {
          failures.push(error)
        }
      }
    }
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) throw new AggregateError(failures, 'background models e2e and cleanup failed')
  },
  300_000,
)
