#!/usr/bin/env node
// Opt-in real-process smoke. Uses only a fresh AGH_HOME, repository fixtures and a loopback provider.
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { initializeHomeLocked } from '@agnes/host'
import { createClient, memoryJournal, wsTransport } from '../../packages/sdk/src/index.node.ts'
import { startProviderFixture } from '../acceptance/provider-fixture.ts'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const args = process.argv.slice(2)
if (args.length && (args.length !== 2 || args[0] !== '--entry'))
  throw new Error('Usage: smoke.mjs [--entry PATH_TO_BUILT_AGNES]')
const entry = args[1] ? resolve(args[1]) : resolve(repo, 'packages/cli/dist/local/agnes.mjs')
const root = await mkdtemp(join(tmpdir(), 'agh-pdocs-'))
const home = join(root, 'h')
const cwd = join(root, 'w')
await initializeHomeLocked(home, 'local-dev')
await mkdir(cwd)
await writeFile(
  join(home, 'profiles/local-dev/profile.yaml'),
  [
    'name: local-dev',
    'computerUse:',
    '  enabled: false',
    'policy:',
    '  capabilityCeiling: [tools, hooks, slots, events, resources, ui, services, network, network.publicRead, tools.invoke, artifacts, subagent]',
    '',
  ].join('\n'),
)
for (const [source, name] of [
  ['hot-tool-plugin', 'tool'],
  ['client-panel/v1', 'panel'],
  ['client-service-panel/v1', 'service-v1'],
  ['client-service-panel/v2', 'service-v2'],
])
  await cp(join(repo, 'examples/packages', source), join(cwd, name), { recursive: true })

const listener = createServer()
await new Promise((done, reject) => {
  listener.once('error', reject)
  listener.listen(0, '127.0.0.1', done)
})
const port = listener.address().port
await new Promise((done) => listener.close(done))
const origin = `http://127.0.0.1:${port}`
// Allow-list child environment so no account credentials or connection overrides are inherited.
const env = {
  PATH: process.env.PATH,
  SystemRoot: process.env.SystemRoot,
  HOME: root,
  USERPROFILE: root,
  TMPDIR: tmpdir(),
  TEMP: tmpdir(),
  TMP: tmpdir(),
  AGH_TELEMETRY_DISABLED: '1',
  AGH_HOME: home,
  AGNES_PROFILE: 'local-dev',
  AGNES_WEB_ORIGIN: origin,
}
const run = (args) =>
  new Promise((done, reject) => {
    const child = execFile(
      process.execPath,
      [entry, ...args],
      { cwd, env, timeout: 45000, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) =>
        error
          ? reject(Object.assign(new Error(`CLI ${args[0]} failed: ${stderr.trim()}`), { cause: error }))
          : done({ stdout, stderr }),
    )
    child.stdin?.end()
  })
const waitUntil = async (fn) => {
  const deadline = Date.now() + 30000
  while (Date.now() < deadline) {
    const result = await fn()
    if (result) return result
    await new Promise((done) => setTimeout(done, 100))
  }
  throw new Error('smoke readiness timeout')
}
let stage = 'help'
let client
let web
let provider
let websocketClient
const passed = []
const pass = (name) => {
  passed.push(name)
  console.log(`PASS ${name}`)
}
const queueDiscoveredTool = (name, args) => {
  provider.queueTool({ name: 'tool_describe', args: { name } })
  provider.queueTool({ name, args })
}
try {
  assert.match((await run(['--help'])).stdout, /agh/)
  pass('built CLI help')
  stage = 'sessions startup'
  assert.deepEqual(JSON.parse((await run(['sessions', '--json'])).stdout).items, [])
  assert.match((await run(['daemon', 'status'])).stdout, /running/)
  pass('daemon cold start and sessions list')
  const owner = JSON.parse(await readFile(join(home, 'daemon/owner.json'), 'utf8'))
  client = createClient({
    transport: {
      kind: 'unix',
      path: owner.socketPath,
      ...(owner.socketPath.startsWith('\\\\.\\pipe\\')
        ? { serverIdentity: { pid: owner.pid, processStartId: owner.processStartId } }
        : {}),
    },
    auth: { kind: 'local' },
    journal: memoryJournal(),
  })
  await client.initialize()
  stage = 'provider configuration'
  provider = await startProviderFixture('Public documentation smoke reply.')
  const catalogue = await client.config.test({
    providerId: 'deepseek',
    baseUrl: provider.baseUrl,
    apiKey: provider.apiKey,
  })
  assert.equal(catalogue.verified, true, 'loopback fixture credential must be verified')
  const model = catalogue.models[0]?.id
  assert.ok(model, 'loopback fixture catalogue must contain a model')
  assert.equal((await client.config.get()).configured, false)
  await client.config.save({
    providerId: 'deepseek',
    baseUrl: provider.baseUrl,
    apiKey: provider.apiKey,
    model,
    expectedRevision: 0,
  })
  pass('save loopback fixture provider (no real account)')
  stage = 'CLI prompt'
  assert.match((await run(['-p', 'Documentation smoke'])).stdout, /Public documentation smoke reply/)
  pass('CLI model loop against deterministic local fixture')
  const page = await client.session.list({})
  const sessionId = page.items[0].sessionId
  assert.ok(sessionId)
  stage = 'default helper tool'
  queueDiscoveredTool('mcp_manage', { action: 'list' })
  await run(['-p', '--resume', sessionId, 'List MCP servers connected to AGH'])
  assert.ok(
    provider.requests.some((request) =>
      request.messages.some(
        (message) =>
          message.role === 'tool' &&
          typeof message.content === 'string' &&
          message.content.includes('"host":"Agnes Harness"') &&
          message.content.includes('"items":[]'),
      ),
    ),
    'default MCP plugin must execute through the real daemon and return the AGH inventory',
  )
  const helperStatus = (await run(['package', 'status'])).stdout
  for (const name of ['mcp-helper', 'skill-helper', 'plugin-helper'])
    assert.match(
      helperStatus,
      new RegExp(`@agnes/${name}@[^\\n]+desired=enabled actual=running trusted=true`),
    )
  pass('default MCP helper invoked through CLI/daemon/worker without manual installation')
  stage = 'conversation plugin authoring'
  const approvals = []
  const author = await client.session.new({
    cwd,
    preset: 'standard',
    permission: 'workspace-write',
    bundles: [],
  })
  const authorSession = await client.session.load(author.id, {
    cwd,
    onPermissionRequest: async (request) => {
      approvals.push(request)
      return { optionId: request.options.find((option) => option.kind === 'allow_once').optionId }
    },
  })
  await authorSession.attach()
  const toolResult = async (session, name) => {
    const timeline = await session.projectUI(undefined, { surface: 'web' })
    const node = timeline.nodes.findLast((node) => node.kind === 'tool' && node.name === name)
    assert.ok(node?.resultSeq !== undefined, `Missing durable tool result for ${name}`)
    const { result } = await session.readToolDetail(node.seq, node.resultSeq)
    assert.equal(result?.isError, false, `Tool ${name} must succeed`)
    assert.ok(result.structured, `Tool ${name} must return structured data`)
    return result.structured
  }
  queueDiscoveredTool('plugin_helper_guide', { kind: 'tool' })
  await authorSession.prompt('Read the AGH plugin guide', { signal: AbortSignal.timeout(30000) })
  const guide = await toolResult(authorSession, 'plugin_helper_guide')
  assert.equal(guide.host, 'Agnes Harness')
  assert.ok(Array.isArray(guide.files))
  const toolManifest = JSON.parse(guide.files.find((file) => file.path === 'package.json').content)
  assert.equal(toolManifest.agnes.plugins[0].apiRange, `^${guide.apiVersion}`)
  stage = 'conversation plugin create'
  queueDiscoveredTool('plugin_helper_create', { files: guide.files })
  await authorSession.prompt('Create the sample AGH text statistics plugin', {
    signal: AbortSignal.timeout(30000),
  })
  const prepared = await toolResult(authorSession, 'plugin_helper_create')
  assert.equal(prepared.state, 'draft')
  assert.ok(prepared.candidateId)
  const candidate = await client.call('_agnes/v1/plugins.candidates.show', {
    profile: 'local-dev',
    candidateId: prepared.candidateId,
  })
  assert.equal(candidate.candidateHash, prepared.candidateHash)
  assert.equal(
    candidate.sourceFiles.find((file) => file.path === 'index.mjs').content,
    guide.files.find((file) => file.path === 'index.mjs').content,
  )
  assert.ok(
    !(await client.packages.list({ profile: 'local-dev' })).packages.some((p) => p.id === 'my-agh-plugin'),
  )
  stage = 'conversation plugin tests'
  queueDiscoveredTool('plugin_helper_install', { action: 'test', proposalId: prepared.candidateId })
  await authorSession.prompt('Test the exact plugin candidate', { signal: AbortSignal.timeout(30000) })
  assert.equal((await toolResult(authorSession, 'plugin_helper_install')).tests.state, 'passed')
  stage = 'conversation plugin review'
  provider.queueTool({
    name: 'plugin_helper_install',
    args: { action: 'commit', proposalId: prepared.candidateId },
  })
  await authorSession.prompt('Submit the tested plugin for human review', {
    signal: AbortSignal.timeout(30000),
  })
  const reviewed = await client.call('_agnes/v1/plugins.candidates.show', {
    profile: 'local-dev',
    candidateId: prepared.candidateId,
  })
  assert.equal(reviewed.state, 'review')
  assert.equal(reviewed.tests.state, 'passed')
  assert.equal(reviewed.tests.hash, prepared.candidateHash)
  assert.ok(
    approvals.some((request) => JSON.stringify(request).includes(prepared.candidateHash)),
    'native test approval must bind exact package contents',
  )
  stage = 'conversation plugin publication'
  await client.call('_agnes/v1/plugins.candidates.approve', {
    profile: 'local-dev',
    clientId: await client.clientId(),
    commandId: `docs-${randomUUID()}`,
    candidateId: prepared.candidateId,
    expectedHash: prepared.candidateHash,
    reviewHash: reviewed.reviewHash,
  })
  await waitUntil(async () =>
    (await client.packages.list({ profile: 'local-dev' })).packages.some(
      (p) => p.id === 'my-agh-plugin' && p.actual === 'running' && p.trusted,
    ),
  )
  // Existing sessions retain their code pin; a new session admits the published tool.
  const installedAuthor = await client.session.new({ cwd, permission: 'full-access', bundles: [] })
  provider.queueTool({ name: 'my_text_stats', args: { text: 'created in AGH' } })
  await installedAuthor.prompt('Use the newly created text statistics tool', {
    signal: AbortSignal.timeout(30000),
  })
  const statistics = await toolResult(installedAuthor, 'my_text_stats')
  assert.equal(statistics.characters, 14)
  assert.equal(statistics.words, 3)
  pass('default Plugin Helper: guide/create/exact-hash tests/human publication/new-session tool')
  stage = 'Web launch'
  web = spawn(process.execPath, [entry, 'serve', '--port', String(port)], {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let webErrors = ''
  web.stderr.on('data', (data) => {
    webErrors += data.toString()
  })
  await waitUntil(async () => {
    if (web.exitCode !== null) throw new Error(`Web exited: ${webErrors}`)
    try {
      const r = await fetch(origin)
      return r.ok && (await r.text()).includes('<html')
    } catch {
      return false
    }
  })
  pass('serve loopback HTML over HTTP')
  stage = 'WebSocket session path'
  const html = await (await fetch(origin)).text()
  const ws = html.match(/data-ws="([^"]+)"/)?.[1]
  assert.ok(ws, 'served page must contain its daemon WebSocket URL')
  websocketClient = createClient({
    transport: { kind: 'ws', url: ws, protocols: ['agnes-v1'] },
    transportFactories: {
      ws: (options) => wsTransport({ ...options, url: ws, headers: { Origin: origin } }),
    },
    auth: { kind: 'local' },
    journal: memoryJournal(),
  })
  await websocketClient.initialize()
  const webSession = await websocketClient.session.load(sessionId, { cwd })
  assert.ok(
    JSON.stringify(await webSession.projectUI(undefined, { surface: 'web' })).includes(
      'Public documentation smoke reply.',
    ),
  )
  pass('page-advertised WebSocket connects directly to daemon and reads session projection')
  const common = { profile: 'local-dev', clientId: await client.clientId() }
  const op = async (kind, params) => {
    const receipt = await client.packages[kind]({ ...common, commandId: `docs-${randomUUID()}`, ...params })
    return waitUntil(async () => {
      const result = await client.packages.operation.get({
        profile: common.profile,
        operationId: receipt.operationId,
      })
      if (result.state === 'failed' || result.state === 'cancelled') {
        await writeFile(
          join(root, 'package-failure.json'),
          JSON.stringify(
            {
              result,
              inventory: await client.packages.list({ profile: common.profile }),
            },
            null,
            2,
          ),
        )
        throw new Error(`${kind}: ${result.error?.code ?? result.state}`)
      }
      return ['completed', 'rolled-back'].includes(result.state) ? result : undefined
    })
  }
  const packages = [
    ['tool', '@agnes-examples/hot-tool-plugin'],
    ['panel', '@agnes-examples/client-panel'],
    ['service-v1', '@agnes-examples/client-service-panel'],
  ]
  for (const [name, id] of packages) {
    stage = `install ${name}`
    const source = { type: 'file', ref: `file:./${name}` }
    const { preview } = await op('inspect', { source })
    assert.ok(preview)
    assert.deepEqual(preview.blockers, [])
    await op('install', { source, expectedIntegrity: preview.integrity })
    await op('trust', { id, expectedIntegrity: preview.integrity, capabilityHash: preview.capabilityHash })
    await op('enable', { id })
    pass(`${name}: inspect/install/trust/enable`)
  }
  stage = 'backend tool'
  const toolSession = await client.session.new({ cwd, permission: 'full-access', bundles: [] })
  assert.ok((await toolSession.tools()).tools.some((tool) => tool.name === 'demo_text_stats'))
  provider.queueTool({ name: 'demo_text_stats', args: { text: 'hello world' } })
  await run(['-p', '--resume', toolSession.id, 'Count hello world with demo_text_stats'])
  assert.ok(
    provider.requests.some((request) =>
      request.messages.some(
        (message) =>
          message.role === 'tool' &&
          typeof message.content === 'string' &&
          message.content.includes('"characters":11') &&
          message.content.includes('"words":2'),
      ),
    ),
    'provider must receive the actual tool result',
  )
  pass('installed backend tool invoked through CLI/daemon/worker')
  stage = 'client roster'
  const serviceId = '@agnes-examples/client-service-panel'
  const panelIds = new Set(['@agnes-examples/client-panel', serviceId])
  const roster = await client.clientModules.list('local-dev')
  assert.equal(
    roster.modules.some((row) => panelIds.has(row.packageId)),
    false,
  )
  for (const packageId of panelIds)
    assert.ok(
      roster.statuses.some(
        (row) =>
          row.packageId === packageId && row.state === 'blocked' && row.reason === 'native-ui-not-admitted',
      ),
    )
  pass('enabled legacy panels remain outside the native client roster')
  stage = 'client service'
  const serviceQuery = {
    rowId: 'web:builtin:agnes/heads-up',
    sessionId: toolSession.id,
    service: 'headsup.read',
    input: {},
  }
  const legacyQuery = {
    profile: 'local-dev',
    rowId: `web:${serviceId}`,
    sessionId: toolSession.id,
    service: 'panel.version',
    input: {},
  }
  const queryResult = await client.clientModules.callService({ profile: 'local-dev', ...serviceQuery })
  assert.equal(queryResult.output.enabled, false)
  await assert.rejects(() => client.clientModules.callService(legacyQuery), /CAPABILITY_DENIED/)
  pass('built-in client query succeeds and the unadmitted panel query is refused')
  const bff = (requestOrigin) =>
    fetch(`${origin}/api/client-modules/service`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: requestOrigin },
      body: JSON.stringify(serviceQuery),
    })
  assert.equal((await bff('http://untrusted.invalid')).status, 403)
  const response = await bff(origin)
  assert.equal(response.status, 200)
  assert.deepEqual((await response.json()).output, queryResult.output)
  pass('real HTTP BFF query and wrong-Origin refusal')
  stage = 'package update'
  const installedService = async () =>
    (await client.packages.list({ profile: 'local-dev' })).packages.find((row) => row.id === serviceId)
  const assertActiveVersion = async (version) => {
    const installed = await installedService()
    assert.equal(installed?.version, version)
    assert.equal(installed.actual, 'running')
    assert.equal(installed.actualIntegrity, installed.integrity)
  }
  await assertActiveVersion('1.0.0')
  const source = { type: 'file', ref: 'file:./service-v2' }
  const { preview } = await op('inspect', { source })
  assert.ok(preview)
  await op('update', { id: serviceId, source, expectedIntegrity: preview.integrity })
  await op('trust', {
    id: serviceId,
    expectedIntegrity: preview.integrity,
    capabilityHash: preview.capabilityHash,
  })
  await op('enable', { id: serviceId })
  await assertActiveVersion('2.0.0')
  pass('service package update v1 → v2')
  stage = 'package rollback'
  await op('rollback', { id: serviceId })
  assert.equal((await installedService())?.desired, 'installed-disabled')
  const { preview: previous } = await op('inspect', { source: { type: 'file', ref: 'file:./service-v1' } })
  await op('trust', {
    id: serviceId,
    expectedIntegrity: previous.integrity,
    capabilityHash: previous.capabilityHash,
  })
  await op('enable', { id: serviceId })
  await assertActiveVersion('1.0.0')
  pass('rollback restores v1 through explicit trust and enable')
  stage = 'disable/remove'
  for (const [, id] of packages) {
    await op('disable', { id })
    await op('remove', { id })
  }
  const removed = new Set(packages.map(([, id]) => id))
  const inventory = await client.packages.list({ profile: 'local-dev' })
  assert.equal(
    inventory.packages.some((row) => removed.has(row.id)),
    false,
  )
  assert.equal(
    (await client.clientModules.list('local-dev')).modules.some((row) => panelIds.has(row.packageId)),
    false,
  )
  await assert.rejects(() => client.clientModules.callService(legacyQuery), /CAPABILITY_DENIED/)
  pass('disable/remove clears roster and denies stale service calls')
} catch (error) {
  if (provider)
    await writeFile(
      join(root, 'provider-tools.json'),
      JSON.stringify(
        provider.requests.map((request) => ({
          tools: request.tools,
          results: request.messages
            .filter((message) => message.role === 'tool')
            .map((message) => message.content),
        })),
        null,
        2,
      ),
    )
  // This harness owns every request and secret; still print only bounded code/message, not data/headers.
  console.error(`FAIL ${stage}: ${error.name}: ${error.message}`)
  if (/^CONFIG_[A-Z_]+$/.test(error.data?.reason ?? '')) console.error(`safe reason: ${error.data.reason}`)
  process.exitCode = 1
} finally {
  if (web && web.exitCode === null) {
    const exit = new Promise((done) => web.once('exit', done))
    web.kill('SIGTERM')
    const timer = setTimeout(() => web.kill('SIGKILL'), 5000)
    await exit
    clearTimeout(timer)
  }
  await websocketClient?.close()
  await client?.close()
  try {
    await run(['daemon', 'stop'])
    pass('isolated daemon stopped')
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
  await provider?.close()
  await writeFile(
    join(root, 'result.json'),
    JSON.stringify({ stage, passed, ok: !process.exitCode }, null, 2),
  )
  console.log(
    `Evidence retained at ${root}; no files removed. No browser or paid model verification claimed.`,
  )
}
