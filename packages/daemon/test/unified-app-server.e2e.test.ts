import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createConfigurationService, createPlatform, resolveProfile } from '@agnes/host'
import { createClient, memoryJournal, wsTransport } from '@agnes/sdk'
import { createPrivateDirectorySync, windowsEnsurePrivateDirectorySync } from '@agnes/system-node'
import { afterEach, assert, expect, it, onTestFailed, vi } from 'vitest'
import { buildConfig } from '../src/supervisor/config.js'
import { startProductionSupervisor } from '../src/supervisor/supervisor.js'
import { localSdkTransport } from './local-socket-path.js'
import { SOURCE_WORKER_STARTUP_MS, sourceTranspileCache } from './source-transpile-cache.js'

const processIdentity = async (pid: number) =>
  pid === process.pid
    ? ({ state: 'alive', startId: 'unified-app-server' } as const)
    : ({ state: 'dead' } as const)

const { workerExits, workerProgress } = vi.hoisted(() => ({
  workerExits: [] as Array<Promise<{ pid: number | undefined; code: number | null; signal: string | null }>>,
  workerProgress: [] as Array<{ pid: number | undefined; exited: boolean }>,
}))
vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof import('node:child_process')>()
  const spawn = new Proxy(actual.spawn, {
    apply(target, receiver, args) {
      const child: import('node:child_process').ChildProcess = Reflect.apply(target, receiver, args)
      const options = (Array.isArray(args[1]) ? args[2] : args[1]) as
        | import('node:child_process').SpawnOptions
        | undefined
      if (options?.env?.AGNES_WORKER_TOKEN) {
        const progress = { pid: child.pid, exited: false }
        workerProgress.push(progress)
        child.once('exit', () => {
          progress.exited = true
        })
        workerExits.push(
          new Promise((resolve) =>
            child.once('exit', (code, signal) => resolve({ pid: child.pid, code, signal })),
          ),
        )
      }
      return child
    },
  })
  return { ...actual, spawn }
})
afterEach(async () => {
  const exits = await Promise.all(workerExits.splice(0))
  // Skill scans now run as commands inside the shared session worker (single-resident-worker
  // design §3.5), not their own short-lived workers, so every worker exit here is a session worker.
  expect(exits).toHaveLength(2)
  for (const exit of exits)
    expect(exit, `Worker ${exit.pid} must exit cleanly`).toMatchObject({ code: 0, signal: null })
}, 30_000)

// One shared Worker serves every live session; daemon restart starts its replacement. Each one
// assembles the production package graph from TypeScript source before it says hello, which takes
// about 30-70 s on a loaded hosted runner. History load uses the SDK's default preparation and
// verification budgets. Allow both generations plus hot replacement and fixture/RPC cleanup.
const integrationTimeoutMs = SOURCE_WORKER_STARTUP_MS * 7
it(
  'Web saves one profile, CLI executes it, both retain history after daemon restart',
  async () => {
    const started = performance.now()
    const phases: Array<{ name: string; elapsedMs: number }> = []
    const stage = (name: string) => phases.push({ name, elapsedMs: Math.round(performance.now() - started) })
    workerProgress.length = 0
    onTestFailed(() => {
      process.stderr.write(
        `unified fixture progress ${JSON.stringify({ phases, workers: workerProgress })}\n`,
      )
    })
    stage('fixture')
    const fixtureRoot = await mkdtemp(join(tmpdir(), 'au-'))
    const home = join(fixtureRoot, 'home')
    createPrivateDirectorySync(home)
    const work = join(home, 'work'),
      data = join(home, 'data')
    await mkdir(work)
    const requests: Array<{ model: string; authorization: string | undefined; path: string | undefined }> = []
    let availableModels = ['deepseek-flash']
    let held = false
    let markHeld!: () => void
    const requestHeld = new Promise<void>((resolve) => {
      markHeld = resolve
    })
    let releaseRequest!: () => void
    const requestBarrier = new Promise<void>((resolve) => {
      releaseRequest = resolve
    })
    const upstream = createServer(async (req, res) => {
      if (!['Bearer fixture-key', 'Bearer replacement-key'].includes(req.headers.authorization ?? '')) {
        res.writeHead(401)
        res.end('invalid fixture credential')
        return
      }
      if (new URL(req.url ?? '/', 'http://fixture').pathname.endsWith('/models')) {
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ data: availableModels.map((id) => ({ id })) }))
        return
      }
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      const body = JSON.parse(Buffer.concat(chunks).toString()) as { model: string }
      requests.push({ model: body.model, authorization: req.headers.authorization, path: req.url })
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const event = { id: 'fixture', object: 'chat.completion.chunk', created: 0, model: body.model }
      res.write(
        `data: ${JSON.stringify({ ...event, choices: [{ index: 0, delta: { role: 'assistant', content: 'Shared daemon works.' }, finish_reason: null }] })}\n\n`,
      )
      if (!held && JSON.stringify(body).includes('HOT_UPDATE_GATE')) {
        held = true
        markHeld()
        await requestBarrier
      }
      res.end(
        `data: ${JSON.stringify({ ...event, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } })}\n\ndata: [DONE]\n\n`,
      )
    })
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
    const address = upstream.address()
    if (!address || typeof address === 'string') throw new Error('missing provider address')
    const baseUrl = `http://127.0.0.1:${address.port}/v1`
    const configuration = createConfigurationService({ home, profile: 'local-dev' })
    const userBase = { name: 'local-dev', dataDir: data, cacheDir: sourceTranspileCache() }
    // The built-in payload-only adapter's route, declared before the saved accounts' routes.
    const jevRoute = {
      route: 'jev',
      api: 'typesafe-systemone',
      baseUrl: 'http://127.0.0.1:1/v1',
      models: [
        {
          id: 'jev-fixture',
          name: 'Jev fixture',
          api: 'typesafe-systemone',
          route: 'jev',
          baseUrl: 'http://127.0.0.1:1/v1',
          reasoning: false,
          input: ['text' as const],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 65_536,
          maxTokens: 1_024,
          toolCallFormats: [],
          thinkingReplay: 'drop' as const,
          contract_id: null,
        },
      ],
    }
    const start = async () => {
      const reloadProfile = async () => {
        const saved = await configuration.profileInput()
        const input = saved.provider
          ? {
              ...saved,
              provider: { ...saved.provider, routes: [jevRoute, ...(saved.provider.routes ?? [])] },
            }
          : saved
        return resolveProfile(
          { builtin: 'local-dev', user: { ...userBase, ...input } },
          { platform: createPlatform().snapshot(), agnesVersion: '0.0.0', now: new Date().toISOString() },
        )
      }
      const profile = await reloadProfile()
      const windows = createPlatform().snapshot().os === 'win32'
      const config = buildConfig({
        args: { profile: 'local-dev', dataDir: data },
        profile,
        home,
        ipc: windows ? 'pipe' : 'unix',
      })
      config.localWeb = { addr: '127.0.0.1:0', origin: 'http://127.0.0.1:4180' }
      config.limits = { ...config.limits, workerStartupMs: SOURCE_WORKER_STARTUP_MS }
      if (windows) windowsEnsurePrivateDirectorySync(join(data, 'daemon'))
      else await mkdir(join(data, 'daemon'), { recursive: true, mode: 0o700 })
      const profileFile = join(data, 'daemon/profile.json')
      await writeFile(profileFile, JSON.stringify(profile), { mode: 0o600 })
      return startProductionSupervisor({
        config,
        profile,
        profileDir: join(home, 'profiles', 'local-dev'),
        profileFile,
        workspaceRoot: work,
        processIdentity,
        configuration,
        reloadProfile,
        workerExecArgv: ['--import', 'tsx'],
        workerEntry: fileURLToPath(new URL('../src/worker/main.ts', import.meta.url)),
      })
    }
    let daemon: Awaited<ReturnType<typeof start>> | undefined
    const clients: ReturnType<typeof createClient>[] = []
    try {
      stage('daemon.start')
      daemon = await start()
      stage('daemon.started')
      const ws = daemon.ws
      if (!ws) throw new Error('no Web listener')
      const web = createClient({
        journal: memoryJournal('web-setup'),
        auth: { kind: 'local' },
        timeouts: { request: SOURCE_WORKER_STARTUP_MS },
        transportFactories: {
          ws: (option) =>
            wsTransport({ ...option, url: ws.url, headers: { Origin: 'http://127.0.0.1:4180' } }),
        },
        transport: { kind: 'ws', url: ws.url, protocols: ['agnes-v1', `agnes-bearer.${ws.token}`] },
      })
      const cli = createClient({
        journal: memoryJournal('cli-shared'),
        auth: { kind: 'local' },
        timeouts: { request: SOURCE_WORKER_STARTUP_MS },
        transport: localSdkTransport(daemon.socketPath),
      })
      clients.push(web, cli)
      stage('config')
      expect(await web.config.get()).toMatchObject({ configured: false, revision: 0 })
      await expect(
        web.config.test({ providerId: 'deepseek', baseUrl, apiKey: 'wrong-key' }),
      ).rejects.toMatchObject({
        code: -32011,
        data: { code: 'SEMANTIC_REJECTED', reason: 'CONFIG_CREDENTIAL_REJECTED' },
      })
      expect(await cli.config.get()).toMatchObject({ configured: false, revision: 0 })
      expect(await web.config.test({ providerId: 'deepseek', baseUrl, apiKey: 'fixture-key' })).toMatchObject(
        {
          verified: true,
          models: [{ id: 'deepseek-flash' }],
        },
      )
      const saved = await web.config.save({
        providerId: 'deepseek',
        baseUrl,
        apiKey: 'fixture-key',
        model: 'deepseek-flash',
        expectedRevision: 0,
      })
      expect(saved).toMatchObject({ configured: true, effect: 'new-sessions' })
      expect(await cli.config.get()).toEqual(saved)
      expect(JSON.stringify(saved)).not.toContain('fixture-key')
      stage('first-session.new')
      const session = await cli.session.new({ cwd: work })
      stage('first-session.prompt')
      expect((await session.prompt('Say hello.')).reason).toBe('completed')
      expect(requests).toContainEqual({
        model: 'deepseek-flash',
        authorization: 'Bearer fixture-key',
        path: '/v1/chat/completions',
      })
      // The Web session list shows the platform's default recipe and permission for a session the CLI created.
      expect((await web.session.list({})).items.find((item) => item.sessionId === session.id)).toMatchObject({
        preset: 'standard',
        permission: 'workspace-write',
      })
      stage('same-session.load')
      const same = await web.session.load(session.id, { cwd: work })
      expect(JSON.stringify(await same.projectUI(undefined, { surface: 'web' }))).toContain(
        'Shared daemon works.',
      )
      stage('hot-update.gate')
      const inflight = session.prompt('HOT_UPDATE_GATE')
      // Wait for the gated request itself rather than polling for it under a fixed deadline: on a
      // loaded runner the prompt can take longer than a poll allows to reach the provider. A prompt
      // that settles without ever reaching it fails here with its own outcome.
      await Promise.race([
        requestHeld,
        inflight.then((result) => {
          throw new Error(`the gated prompt settled before its request was held: ${result.reason}`)
        }),
      ])
      stage('hot-update.save')
      const replacement = await web.config.save({
        providerId: 'deepseek',
        baseUrl,
        apiKey: 'replacement-key',
        model: 'deepseek-flash',
        expectedRevision: saved.revision,
      })
      // Existing shared Host adopts the verified model configuration without restarting.
      expect(replacement.effect).toBe('new-sessions')
      releaseRequest()
      expect((await inflight).reason).toBe('completed')
      expect(await cli.config.get()).toEqual(replacement)
      await expect(
        web.config.save({
          providerId: 'deepseek',
          baseUrl,
          apiKey: 'wrong-key',
          model: 'deepseek-flash',
          expectedRevision: replacement.revision,
        }),
      ).rejects.toBeDefined()
      expect(await cli.config.get()).toEqual(replacement)
      availableModels = ['deepseek-flash', 'deepseek-v4-pro']
      stage('hot-account.save')
      const added = await web.config.save({
        accountId: 'hot-added',
        providerId: 'deepseek',
        baseUrl: baseUrl.replace('/v1', '/v2'),
        apiKey: 'replacement-key',
        model: 'deepseek-v4-pro',
        expectedRevision: replacement.revision,
      })
      expect(added.effect).toBe('new-sessions')
      const listedModels = (await cli.apis()).profile.models
      expect(listedModels).toContainEqual(
        expect.objectContaining({ route: 'account-hot-added', id: 'deepseek-v4-pro' }),
      )
      // The profile declares the built-in payload-only route first; no model list offers it, and the
      // slots a preset leaves at `default` still land on the saved account (the prompts above ran).
      expect(listedModels?.some((model) => model.route === 'jev')).toBe(false)
      stage('hot-model.set')
      const hot = { slot: 'primary', route: 'account-hot-added', model: 'deepseek-v4-pro' } as const
      const first = await same.setModel({ ...hot, ifModelSwitch: null })
      const ifModelSwitch = first.modelSwitch
      assert.isDefined(ifModelSwitch)
      expect(ifModelSwitch).toEqual({ seq: first.effectiveFromSeq, id: expect.any(String) })
      const contenders = await Promise.allSettled(
        [session, same].map((handle) => handle.setModel({ ...hot, ifModelSwitch })),
      )
      expect(contenders.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
      expect(contenders.find((r) => r.status === 'rejected')?.reason).toMatchObject({
        code: -32011,
        data: { code: 'MODEL_SWITCH_CONFLICT' },
      })
      expect((await same.prompt('Use the hot-added model.')).reason).toBe('completed')
      expect(requests.at(-1)).toMatchObject({
        model: 'deepseek-v4-pro',
        path: '/v2/chat/completions',
        authorization: 'Bearer replacement-key',
      })
      stage('default-account.change')
      const changedDefault = await web.config.account({
        accountId: 'hot-added',
        action: 'default',
        expectedRevision: added.revision,
      })
      expect(changedDefault.effect).toBe('new-sessions')
      stage('default-session.new')
      const newDefault = await cli.session.new({
        cwd: work,
        sessionKey: 'agnes:local:local-dev:cli:dm:hot-default',
      })
      expect((await newDefault.prompt('Use the new default.')).reason).toBe('completed')
      expect(requests.at(-1)?.model).toBe('deepseek-v4-pro')
      if (!saved.defaultAccountId || !saved.provider?.route)
        throw new Error('default fixture account missing')
      const resetDefault = await web.config.account({
        accountId: saved.defaultAccountId,
        action: 'default',
        expectedRevision: changedDefault.revision,
      })
      await newDefault.setModel({ slot: 'primary', route: 'account-hot-added', model: 'deepseek-v4-pro' })
      const disabled = await web.config.account({
        accountId: 'hot-added',
        action: 'disable',
        expectedRevision: resetDefault.revision,
      })
      expect(disabled.effect).toBe('new-sessions')
      expect((await cli.apis()).profile.models?.some((model) => model.route === 'account-hot-added')).toBe(
        false,
      )
      await expect(same.setModel({ ...hot, ifModelSwitch })).rejects.toMatchObject({ code: -32008 })
      await same.setModel({ slot: 'primary', route: saved.provider.route, model: 'deepseek-flash' })
      stage('replacement-session.new')
      const fresh = await cli.session.new({
        cwd: work,
        sessionKey: 'agnes:local:local-dev:cli:dm:replacement-profile',
      })
      expect((await fresh.prompt('Use new defaults.')).reason).toBe('completed')
      expect(requests.at(-1)?.authorization).toBe('Bearer replacement-key')
      await web.close()
      expect((await session.prompt('Once more.')).reason).toBe('completed')
      expect(requests.at(-1)?.authorization).toBe('Bearer replacement-key')
      await cli.close()
      stage('daemon.stop')
      await daemon.close()
      stage('daemon.stopped')
      daemon = undefined
      stage('daemon.restart')
      daemon = await start()
      stage('daemon.restarted')
      // The saved configuration restarts the daemon on its file-backed secret store; the prompt after
      // the restart below authenticates with the replacement key read back from that store.
      const restored = createClient({
        journal: memoryJournal(),
        auth: { kind: 'local' },
        timeouts: { request: SOURCE_WORKER_STARTUP_MS },
        transport: localSdkTransport(daemon.socketPath),
      })
      clients.push(restored)
      expect((await restored.initialize()).capabilities._meta).toMatchObject({
        'ai.agnes.harness': { sessionLoadPreparation: true },
      })
      expect((await restored.session.list({})).items.some((item) => item.sessionId === session.id)).toBe(true)
      // A Web history reader knows only the durable session id after restart. The daemon must recover
      // its immutable workspace binding instead of treating the required ACP empty cwd as a new root.
      stage('history.default.load')
      const unavailable = await restored.session.load(newDefault.id)
      stage('history.default.reject-removed-model')
      await expect(
        unavailable.setModel({ slot: 'primary', route: 'account-hot-added', model: 'deepseek-v4-pro' }),
      ).rejects.toBeDefined()
      stage('history.default.set-available-model')
      await unavailable.setModel({ slot: 'primary', route: saved.provider.route, model: 'deepseek-flash' })
      stage('history.default.prompt')
      expect((await unavailable.prompt('Continue after replacing removed model.')).reason).toBe('completed')
      stage('history.original.load')
      const loaded = await restored.session.load(session.id)
      expect(JSON.stringify(await loaded.projectUI(undefined, { surface: 'web' }))).toContain(
        'Shared daemon works.',
      )
      stage('history.original.prompt')
      expect((await loaded.prompt('After restart.')).reason).toBe('completed')
      expect(requests.at(-1)?.authorization).toBe('Bearer replacement-key')
    } finally {
      stage('cleanup.clients')
      releaseRequest()
      await Promise.all(clients.map((client) => client.close()))
      stage('cleanup.daemon')
      await daemon?.close()
      stage('cleanup.upstream')
      await new Promise<void>((resolve, reject) =>
        upstream.close((error) => (error ? reject(error) : resolve())),
      )
      stage('cleanup.files')
      await rm(fixtureRoot, { recursive: true, force: true })
      stage('cleanup.done')
    }
  },
  integrationTimeoutMs,
)
