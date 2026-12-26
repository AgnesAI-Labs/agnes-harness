import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { initializeHome } from '@agnes/host'
import { createClient, memoryJournal } from '@agnes/sdk'
import { expect, it, onTestFinished } from 'vitest'
import { startLoopProvider } from './fixtures/loop-provider.js'
import {
  bounded,
  installProbe,
  PACKAGE,
  packageOperations,
  spawnDaemon,
  stopDaemon,
  writePlugin,
  writeProfile,
} from './fixtures/managed-probe.js'
import { SOURCE_WORKER_STARTUP_MS } from './source-transpile-cache.js'

const sourceDaemon = fileURLToPath(new URL('./fixtures/source-loop-daemon.ts', import.meta.url))

it.skipIf(process.platform === 'win32')(
  'tools and hooks of an installed plugin call a configured model until the owner disables the plugin',
  async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'agnes-tool-models-')))
    onTestFinished(() => rmSync(root, { recursive: true, force: true }))
    const [exchange, plugin, cwd] = ['exchange', 'plugin', 'workspace'].map((name) => join(root, name)) as [
      string,
      string,
      string,
    ]
    const ask = (text: string) => ({ name: 'ask_model', arguments: { text } })
    const provider = await startLoopProvider({
      toolProbes: {
        PROBE_FIRST: ask('What is the refund window?'),
        PROBE_HELD: ask('HOLD_THIS_TURN'),
        PROBE_AFTER: ask('Still allowed?'),
        PROBE_AGAIN: ask('What is the refund window?'),
      },
    })
    onTestFinished(() => provider.close())
    initializeHome(root, 'local-dev')
    mkdirSync(exchange)
    mkdirSync(cwd)
    writeProfile(root, provider.baseUrl)
    writePlugin(plugin, exchange, { model: true, tool: true })
    const daemon = spawnDaemon(sourceDaemon, [root, cwd], root)
    onTestFinished(() => stopDaemon(daemon.child, daemon.exited))
    await bounded(daemon.ready, 'source daemon boot')
    const { socketPath } = JSON.parse(readFileSync(join(root, 'daemon', 'owner.json'), 'utf8'))
    onTestFinished(() => rmSync(dirname(socketPath), { recursive: true, force: true }))
    const client = createClient({
      journal: memoryJournal(),
      auth: { kind: 'local' },
      transport: { kind: 'unix', path: socketPath },
      timeouts: { request: SOURCE_WORKER_STARTUP_MS },
    })
    onTestFinished(() => client.close())
    await client.initialize()
    await installProbe(client, plugin).catch((cause) => {
      throw new Error(`${cause}\n${daemon.output.stderr.slice(-4000)}`, { cause })
    })

    /** What the tool answered in the newest conversation request that carries a tool result. */
    const answered = () => {
      const results = provider.requests
        .flatMap((raw) => JSON.parse(raw) as { role: string; content?: unknown }[])
        .filter((message) => message.role === 'tool')
      const text = JSON.stringify(results.at(-1)?.content).replaceAll('\\"', '"')
      return text.slice(text.indexOf('ASKED ') + 6)
    }
    const session = await client.session.new({ cwd })
    const turn = async (text: string) =>
      expect((await bounded(session.prompt(text), text)).reason, daemon.output.stderr.slice(-2000)).toBe(
        'completed',
      )

    await turn('PROBE_FIRST')
    expect(answered()).toContain('"status":"ok"')
    expect(answered()).toContain('"text":"Refund window is 30 days."')
    expect(answered()).toContain('"finishReason":"stop"')

    const opened = await client.call('_agnes/v1/session.projectUIOpening', {
      sessionId: session.id,
    })
    expect(JSON.stringify(opened), 'the turn usage names the plugin row').toMatch(
      /"caller":"ext:acme\/managed-probe\/main"/,
    )

    // A model needs longer than the second a hook gets by default.
    writeFileSync(join(exchange, 'hook-question'), 'HOLD_THIS_TURN')
    const slow = provider.hold()
    const hooked = turn('What is the refund window?')
    hooked.catch(() => undefined)
    await bounded(Promise.race([slow.entered, hooked]), 'hook side call')
    await new Promise((resolve) => setTimeout(resolve, 2_000))
    slow.release()
    await hooked
    expect(JSON.parse(readFileSync(join(exchange, 'res-hook.json'), 'utf8'))).toMatchObject({
      status: 'ok',
      finishReason: 'stop',
    })

    // The session keeps the plugin it opened with; only its right to call models ends.
    const held = provider.hold()
    const running = turn('PROBE_HELD')
    running.catch(() => undefined)
    await bounded(Promise.race([held.entered, running]), 'held side call')
    const { operation, command } = packageOperations(client)
    await operation(
      await client.packages.disable({ ...(await command()), id: PACKAGE }),
      SOURCE_WORKER_STARTUP_MS,
    )
    await running
    held.release()
    expect(answered()).toContain('"reason":"cancelled"')
    const sent = provider.requests.length
    await turn('PROBE_AFTER')
    expect(answered()).toContain('"thrown":"E_CLOSED","reason":"plugin-inactive"')
    expect(
      provider.requests.slice(sent).some((raw) => raw.includes('"Still allowed?"')),
      'the refused call sent nothing',
    ).toBe(false)

    // Enabling the same version again gives the open conversation its model calls back.
    await operation(
      await client.packages.enable({ ...(await command()), id: PACKAGE }),
      SOURCE_WORKER_STARTUP_MS,
    )
    await turn('PROBE_AGAIN')
    expect(answered()).toContain('"status":"ok"')
  },
  300_000,
)
