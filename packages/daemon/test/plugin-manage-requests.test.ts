import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { authoringSandbox } from '@agnes/daemon-admin/packages/index'
import { type AutomaticPermissionEvidence, withPermissionContext } from '@agnes/daemon-rpc/local/prompter'
import type { PluginManageInvocation } from '@agnes/host'
import { createPackageManager, emptyLock, withLock, writeLock } from '@agnes/package-manager'
import type { AuthoringCandidate, AuthoringTests } from '@agnes/protocol'
import { createPrivateDirectorySync } from '@agnes/system-node'
import { afterEach, expect, it, vi } from 'vitest'
import { LocalEndpoint } from '../src/local/endpoint.js'
import { createPackageAdminService, FilePackageOperationStore } from '../src/packages/index.js'
import { pluginProposalSourceAdapter } from '../src/packages/plugin-source.js'
import { packageManageReplyError } from '../src/supervisor/package-manage-error.js'
import { checkedPluginFiles } from '../src/supervisor/plugin-files.js'
import { createPluginManageRequests } from '../src/supervisor/plugin-manage-requests.js'

vi.mock('@agnes/daemon-admin/packages/index', async (original) => ({
  ...(await original<typeof import('@agnes/daemon-admin/packages/index')>()),
  authoringSandbox: vi.fn(async () => ({ isolated: true })),
}))
const roots: string[] = []
const endpoints: LocalEndpoint[] = []
afterEach(async () => {
  vi.mocked(authoringSandbox).mockResolvedValue({ isolated: true } as never)
  for (const ep of endpoints.splice(0)) await ep.close()
  for (const dir of roots.splice(0))
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})
const source = `export const main = { inject: ['tools'], apply(ctx) {} }`
const files = [
  {
    path: 'package.json',
    content: JSON.stringify({
      name: 'test-plugin',
      version: '0.1.0',
      type: 'module',
      exports: './index.mjs',
      license: 'Apache-2.0',
      agnes: {
        plugins: [
          {
            apiRange: '^5.0.0',
            id: 'ext:test-plugin/main',
            export: 'main',
            inject: ['tools'],
          },
        ],
      },
    }),
  },
  { path: 'index.mjs', content: source },
] as const

it('review: full-access publication cannot publish a different session candidate', async () => {
  const s = await setup('allow')
  const candidate = await s.request({ action: 'prepare', files })
  await s.request({ action: 'test', proposalId: candidate.candidateId })
  const invocation = {
    sessionKey: 'different-session',
    turn: 1,
    toolUseId: 'other-call',
    leaseId: 'lease',
    packageId: '@agnes/plugin-helper',
    snapshotId: 'snap',
    rowId: 'ext:plugin-helper/main',
    input: {
      action: 'candidate.submit',
      candidateId: candidate.candidateId,
      expectedHash: candidate.candidateHash,
    },
  }
  await expect(
    withPermissionContext(
      {
        sessionKey: 'different-session',
        sessionId: 'other-backend',
        epoch: 0,
        policy: 'full-access',
        actor: { id: 'local', org: 'local', role: 'owner', deptPath: [], attrs: {} },
      },
      () => undefined,
      () => s.dispatch(invocation as PluginManageInvocation, new AbortController().signal, undefined),

      async () => ({
        sessionKey: 'different-session',
        sessionId: 'other-backend',
        epoch: 0,
        policy: 'full-access',
        actor: { id: 'local', org: 'local', role: 'owner', deptPath: [], attrs: {} },
      }),
      () => ({
        sessionKey: 'different-session',
        sessionId: 'other-backend',
        epoch: 0,
        policy: 'full-access',
        actor: { id: 'local', org: 'local', role: 'owner', deptPath: [], attrs: {} },
      }),
    ),
  ).rejects.toBeDefined()
  expect((await s.manager.inventory(s.profileDir)).packages).toHaveLength(0)
})

it('review: failed automatic publication is never reported as published', async () => {
  const s = await setup('allow')
  const candidate = await s.request({ action: 'prepare', files })
  await s.request({ action: 'test', proposalId: candidate.candidateId })
  vi.spyOn(s.manager, 'trust').mockRejectedValueOnce(new Error('synthetic trust failure'))
  await expect(s.request({ action: 'commit', proposalId: candidate.candidateId })).rejects.toBeDefined()
  expect((await s.request({ action: 'status', proposalId: candidate.candidateId })).state).toBe('failed')
  expect((await s.manager.inventory(s.profileDir)).packages[0]).toMatchObject({
    trusted: false,
    enabled: false,
  })
})

it('review: an expired automatic publication decision cannot produce a published receipt', async () => {
  const s = await setup('allow')
  const candidate = await s.request({ action: 'prepare', files })
  await s.request({ action: 'test', proposalId: candidate.candidateId })
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  const push = s.automaticEvidence.push.bind(s.automaticEvidence)
  const record = vi.spyOn(s.automaticEvidence, 'push').mockImplementation((...rows) => {
    if (rows.some((row) => row.scope === 'plugin.publish')) clock.mockReturnValue(now + 110_001)
    return push(...rows)
  })
  try {
    await expect(s.request({ action: 'commit', proposalId: candidate.candidateId })).rejects.toBeDefined()
    expect((await s.manager.inventory(s.profileDir)).packages).toHaveLength(0)
  } finally {
    record.mockRestore()
    clock.mockRestore()
  }
})

async function setup(candidateTestPolicy?: 'allow' | 'ask') {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'agh-plugin-helper-'))
  roots.push(fixtureRoot)
  const root = join(fixtureRoot, 'home')
  createPrivateDirectorySync(root)
  const profileDir = join(root, 'profiles', 'local-dev')
  mkdirSync(profileDir, { recursive: true })
  writeLock(profileDir, {
    ...emptyLock('local-dev', '0.1.0'),
    resolvedProfileHash: `sha256-${'0'.repeat(64)}`,
    seams: Object.fromEntries(
      ['approval', 'checkpoint', 'billing', 'verifier', 'repair', 'artifacts', 'principals'].map((s) => [
        s,
        { provider: 'local' },
      ]),
    ),
    policySnapshot: { capabilityCeiling: ['tools', 'ui'], workspacePackages: 'require-project-trust' },
  })
  const exec = vi.fn(async () => {
    throw new Error('No network')
  })
  const manager = createPackageManager({
    dataDir: root,
    cwd: root,
    agnesVersion: '0.1.0',
    sourceAdapters: [pluginProposalSourceAdapter(root)],
    exec,
    references: async () => [],
  })
  const installedIntegrity = async () => {
    const pkg = (await manager.inventory(profileDir)).packages[0]
    if (!pkg) throw new Error('Missing fixture package')
    return pkg.entry.integrity
  }
  let running = false
  const testRunner = vi.fn(
    async (): Promise<Omit<AuthoringTests, 'hash' | 'completedAt'>> => ({
      state: 'passed' as const,
      count: 1,
      runner: 'node-test' as const,
      output: 'synthetic unit runner',
    }),
  )
  const admin = createPackageAdminService({
    manager,
    profileDirectory: async () => profileDir,
    operations: new FilePackageOperationStore(join(root, 'ops')),
    clock: () => new Date().toISOString(),
    authoringTestRunner: testRunner,
    activation: {
      actual: async () =>
        running
          ? {
              actual: 'running',
              actualIntegrity: await installedIntegrity(),
            }
          : { actual: 'not-running' },
      reconcile: async () => {
        running = true
        return {
          actual: 'running',
          actualIntegrity: await installedIntegrity(),
        }
      },
    },
  })
  const ep = new LocalEndpoint({ clock: Date.now, principalId: 'local' })
  endpoints.push(ep)
  Object.assign(ep.conn, { authKind: 'local', credentialKind: 'local', clientId: 'client' })
  ep.conn.capabilities.permission = true
  ep.conn.attached.set('session', {} as never)
  let currentEp = ep
  const liveEndpoints = [ep]
  const refresh = async () => {
    const next = new LocalEndpoint({ clock: Date.now, principalId: 'local' })
    Object.assign(next.conn, { authKind: 'local', credentialKind: 'local', clientId: 'refreshed' })
    next.conn.capabilities.permission = true
    next.conn.attached.set('session', {} as never)
    vi.spyOn(next, 'request').mockResolvedValue({ outcome: { outcome: 'selected', optionId: 'allow_once' } })
    endpoints.push(next)
    liveEndpoints.push(next)
    currentEp = next
    await ep.close()
    return next
  }
  const ask = vi
    .spyOn(ep, 'request')
    .mockResolvedValue({ outcome: { outcome: 'selected', optionId: 'allow_once' } })
  let ownerId = 'local'
  const options = {
    directory: root,
    home: join(root, 'private-home'),
    profile: 'local-dev',
    service: () => admin,
    current: () => currentEp.conn,
    connections: () => liveEndpoints.map((e) => e.conn),
    endpoint: (conn: typeof ep.conn) => liveEndpoints.find((e) => e.conn === conn),
    owner: () => ({ principalId: ownerId, active: true }),
  }
  let handler = createPluginManageRequests(options)
  const automaticEvidence: AutomaticPermissionEvidence[] = []
  const request = (input: unknown, overrides = {}, requestId: string = randomUUID()) => {
    const run = () =>
      handler('session', requestId, 'plugin-manage', {
        input,
        candidateTestSandbox: {
          policy: { workspaceRoot: root, rules: [], networkAllow: [], digest: 'a'.repeat(64) },
          network: 'deny',
          local: true,
        },
        turn: 2,
        packageId: '@agnes/plugin-helper',
        snapshotId: 'snap',
        rowId: 'ext:plugin-helper/main',
        sessionKey: 'session',
        toolUseId: 'tool',
        leaseId: 'lease',
        ...overrides,
      }) as Promise<AuthoringCandidate & { proposalId: string }>
    return candidateTestPolicy === 'allow'
      ? withPermissionContext(
          {
            sessionKey: 'session',
            sessionId: 'fixture-backend',
            epoch: 0,
            policy: 'full-access',
            actor: { id: ownerId, org: 'local', role: 'owner', deptPath: [], attrs: {} },
          },
          (value) => (value.consumption === 'authorized' ? automaticEvidence.push(value) : undefined),
          run,

          async () => ({
            sessionKey: 'session',
            sessionId: 'fixture-backend',
            epoch: 0,
            policy: 'full-access',
            actor: { id: ownerId, org: 'local', role: 'owner', deptPath: [], attrs: {} },
          }),
          () => ({
            sessionKey: 'session',
            sessionId: 'fixture-backend',
            epoch: 0,
            policy: 'full-access',
            actor: { id: ownerId, org: 'local', role: 'owner', deptPath: [], attrs: {} },
          }),
        )
      : run()
  }
  return {
    automaticEvidence,
    root,
    setOwner: (id: string) => {
      ownerId = id
    },
    dispatch: (invocation: PluginManageInvocation, signal: AbortSignal, sandbox: unknown) =>
      handler(
        invocation.sessionKey,
        randomUUID(),
        'plugin-manage',
        {
          ...invocation,
          candidateTestSandbox: sandbox,
        },
        signal,
      ).catch((error) => {
        throw Object.assign(new Error('Authoring refused'), packageManageReplyError(error))
      }),
    testRunner,
    refresh,
    profileDir,
    manager,
    admin,
    ep,
    ask,
    exec,
    request,
    restart: () => {
      handler = createPluginManageRequests(options)
    },
    abort: (id: string) => handler('session', 'abort', 'plugin-manage-abort', { requestId: id }),
  }
}
it('drafts and submits a tested review without installing, trusting or enabling; only a human admin can publish', async () => {
  const s = await setup(),
    p = await s.request({ action: 'prepare', files })
  expect(p.state).toBe('draft')
  expect(p.origin).toMatchObject({ sessionKey: 'session', turn: 2, toolUseId: 'tool' })
  await expect(s.request({ action: 'commit', proposalId: p.proposalId })).rejects.toMatchObject({
    data: { reason: 'E_PACKAGE_STATE' },
  })
  s.ask.mockRestore()
  const pending = s.request({
    action: 'candidate.test',
    candidateId: p.candidateId,
    expectedHash: p.candidateHash,
  })
  expect((await s.ep.notifications[Symbol.asyncIterator]().next()).value).toMatchObject({
    method: 'session/request_permission',
  })
  const refreshed = await s.refresh()
  await pending
  const r = await s.request({ action: 'commit', proposalId: p.proposalId })
  expect(r.state).toBe('review')
  expect(r.tests).toMatchObject({ state: 'passed', hash: r.candidateHash })
  expect((await s.manager.inventory(s.profileDir)).packages).toHaveLength(0)
  expect(refreshed.request).toHaveBeenCalledOnce()
  expect(JSON.stringify(vi.mocked(refreshed.request).mock.calls)).toContain(r.candidateHash)
  s.restart()
  expect((await s.request({ action: 'status', proposalId: p.proposalId })).state).toBe('review')
  await expect(
    s.request({
      action: 'candidate.approve',
      candidateId: p.candidateId,
      expectedHash: p.candidateHash,
      reviewHash: r.reviewHash,
    }),
  ).rejects.toMatchObject({ code: -32602 })
  expect(s.exec).not.toHaveBeenCalled()
})
it.each(['@agnes/plugin-helper', '@agnes/skill-helper'])(
  'full-access tests %s candidates without prompting and audits the exact hash',
  async (packageId) => {
    const s = await setup('allow')
    const p = await s.request({ action: 'prepare', files }, { packageId })
    s.testRunner.mockImplementationOnce(async () => {
      const beforeRun = JSON.parse(readFileSync(join(s.root, 'candidate-test-audit.jsonl'), 'utf8').trim())
      expect(beforeRun.detail).toMatchObject({ bindingHash: p.candidateHash, verdict: 'allowed-once' })
      return { state: 'passed', count: 1, runner: 'node-test', output: 'synthetic unit runner' }
    })
    const tested = await s.request(
      { action: 'candidate.test', candidateId: p.candidateId, expectedHash: p.candidateHash },
      { packageId },
    )
    expect(tested.tests).toMatchObject({ state: 'passed', hash: p.candidateHash })
    expect(s.ask).not.toHaveBeenCalled()
    expect(vi.mocked(authoringSandbox).mock.calls.at(-1)?.[0].home).toBe(join(s.root, 'private-home'))
    const audit = JSON.parse(readFileSync(join(s.root, 'candidate-test-audit.jsonl'), 'utf8').trim())
    expect(audit.detail).toMatchObject({
      action: 'candidate.test',
      bindingHash: p.candidateHash,
      verdict: 'allowed-once',
      via: 'full-access',
      reason: 'full-access',
    })
    await expect(
      s.request({ action: 'test', proposalId: p.candidateId, candidateTestPolicy: 'allow' }),
    ).rejects.toMatchObject({ code: -32602 })
    for (const action of ['candidate.approve', 'install', 'trust', 'enable'])
      await expect(
        s.request({ action, candidateId: p.candidateId, expectedHash: p.candidateHash }),
      ).rejects.toMatchObject({ code: -32602 })
    expect((await s.manager.inventory(s.profileDir)).packages).toHaveLength(0)
    const next = await s.request({ action: 'prepare', files })
    rmSync(join(s.root, 'candidate-test-audit.jsonl'))
    mkdirSync(join(s.root, 'candidate-test-audit.jsonl'))
    await expect(s.request({ action: 'test', proposalId: next.candidateId })).rejects.toThrow()
    expect((await s.request({ action: 'status', proposalId: next.candidateId })).tests).toBeNull()
    expect(s.testRunner).toHaveBeenCalledOnce()
  },
)
it.each([undefined, 'ask'] as const)('keeps the exact-hash prompt with policy %s', async (policy) => {
  const s = await setup(policy)
  const p = await s.request({ action: 'prepare', files })
  await s.request({ action: 'test', proposalId: p.candidateId })
  expect(s.ask).toHaveBeenCalledOnce()
  expect(s.ask.mock.calls[0]?.[1]).toMatchObject({
    toolCall: {
      rawInput: { packageId: p.packageId, candidateHash: p.candidateHash },
      _meta: { 'ai.agnes.harness': { tool: 'plugin_candidate_test' } },
    },
  })
})
it('denied test execution and cancelled native prompts leave the candidate inactive, with no passing result', async () => {
  const s = await setup(),
    p = await s.request({ action: 'prepare', files })
  s.ask.mockResolvedValueOnce({ outcome: { outcome: 'selected', optionId: 'reject_once' } })
  await expect(
    s.request({ action: 'candidate.test', candidateId: p.candidateId, expectedHash: p.candidateHash }),
  ).rejects.toMatchObject({ data: { code: 'PLUGIN_TEST_REJECTED' } })
  expect((await s.request({ action: 'status', proposalId: p.proposalId })).tests).toBeNull()
  s.ask.mockImplementationOnce(
    (_m, _p, opts) =>
      new Promise((_resolve, reject) =>
        opts?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }),
      ),
  )
  const job = s
    .request(
      { action: 'candidate.test', candidateId: p.candidateId, expectedHash: p.candidateHash },
      {},
      'cancel-me',
    )
    .catch((e) => e)
  await vi.waitFor(() => expect(s.ask).toHaveBeenCalledTimes(2))
  await s.abort('cancel-me')
  await job
  expect((await s.manager.inventory(s.profileDir)).packages).toHaveLength(0)
  expect((await s.request({ action: 'status', proposalId: p.proposalId })).tests).toBeNull()
  vi.useFakeTimers()
  try {
    s.ask.mockImplementationOnce(async () => {
      vi.advanceTimersByTime(110_001)
      return { outcome: { outcome: 'selected', optionId: 'allow_once' } }
    })
    await expect(s.request({ action: 'test', proposalId: p.proposalId })).rejects.toMatchObject({
      data: { code: 'PLUGIN_TEST_UNANSWERED', reason: 'deadline' },
    })
  } finally {
    vi.useRealTimers()
  }
  expect((await s.request({ action: 'status', proposalId: p.proposalId })).tests).toBeNull()
  const fresh = await s.request({ action: 'prepare', files })
  s.testRunner.mockClear()
  s.ask.mockImplementationOnce(async () => {
    const record = JSON.parse(
      readFileSync(join(s.profileDir, '.authoring-candidates', fresh.candidateId, 'record.json'), 'utf8'),
    )
    writeFileSync(join(record.tree, 'index.mjs'), 'changed while confirmation was open')
    return { outcome: { outcome: 'selected', optionId: 'allow_once' } }
  })
  await expect(
    s.request({
      action: 'candidate.test',
      candidateId: fresh.candidateId,
      expectedHash: fresh.candidateHash,
    }),
  ).rejects.toThrow()
  expect(s.testRunner).not.toHaveBeenCalled()
})
it('binds authority to the local owner, session and live connection', async () => {
  const s = await setup()
  await expect(s.request({ action: 'prepare', files }, { sessionKey: 'other' })).rejects.toMatchObject({
    code: -32602,
  })
  s.ep.conn.capabilities.permission = false
  await expect(s.request({ action: 'prepare', files })).rejects.toMatchObject({
    data: { code: 'PLUGIN_PERMISSION_REQUIRED' },
  })
  expect(s.ask).not.toHaveBeenCalled()
})
it.each([undefined, 'allow'] as const)(
  'rejects changed bytes before tests or approval under policy %s; no request can publish',
  async (policy) => {
    const s = await setup(policy),
      p = await s.request({ action: 'prepare', files })
    const record = JSON.parse(
      readFileSync(join(s.profileDir, '.authoring-candidates', p.candidateId, 'record.json'), 'utf8'),
    )
    writeFileSync(join(record.tree, 'index.mjs'), source + '// changed')
    await expect(
      s.request({ action: 'candidate.test', candidateId: p.candidateId, expectedHash: p.candidateHash }),
    ).rejects.toMatchObject({ data: { code: 'PLUGIN_CANDIDATE_STALE' } })
    await expect(s.request({ action: 'commit', proposalId: randomUUID() })).rejects.toMatchObject({
      data: { code: 'PLUGIN_LEGACY_PROPOSAL_REVIEW_REQUIRED' },
    })
    await expect(s.request({ action: 'cancel', proposalId: p.proposalId })).rejects.toMatchObject({
      data: { code: 'PLUGIN_REJECT_IN_REVIEW_UI' },
    })
    expect(s.ask).not.toHaveBeenCalled()
    expect(s.testRunner).not.toHaveBeenCalled()
    expect((await s.manager.inventory(s.profileDir)).packages).toHaveLength(0)
  },
)
it.each([
  '../escape.mjs',
  '/tmp/escape.mjs',
  'src/../escape.mjs',
  'node_modules/x.mjs',
  'CON.mjs',
  'a\\b.mjs',
])('rejects unsafe file path %s before staging', (path) => {
  expect(() => checkedPluginFiles([...files, { path, content: '' }])).toThrow('PLUGIN_FILES_INVALID')
})
it('rejects aliases, file-directory conflicts, bounds and lifecycle/dependency declarations', () => {
  for (const extra of [
    [{ path: 'INDEX.mjs', content: '' }],
    [{ path: 'index.mjs/a.mjs', content: '' }],
    [{ path: 'large.mjs', content: 'a'.repeat(256 * 1024 + 1) }],
  ])
    expect(() => checkedPluginFiles([...files, ...extra])).toThrow()
  for (const key of ['scripts', 'dependencies', 'optionalDependencies', 'bin']) {
    const pkg = JSON.parse(files[0].content)
    pkg[key] = {}
    expect(() =>
      checkedPluginFiles([{ path: 'package.json', content: JSON.stringify(pkg) }, files[1]]),
    ).toThrow()
  }
  for (const apiRange of [undefined, '', '^99.0.0']) {
    const pkg = JSON.parse(files[0].content)
    pkg.agnes.plugins[0].apiRange = apiRange
    expect(() =>
      checkedPluginFiles([{ path: 'package.json', content: JSON.stringify(pkg) }, files[1]]),
    ).toThrow('PLUGIN_FILES_INVALID')
  }
  for (const service of ['providers', 'fs', 'net', 'shell']) {
    const pkg = JSON.parse(files[0].content)
    pkg.agnes.plugins[0].inject = ['tools', service]
    expect(() =>
      checkedPluginFiles([{ path: 'package.json', content: JSON.stringify(pkg) }, files[1]]),
    ).toThrow('PLUGIN_FILES_INVALID')
  }
  expect(() =>
    checkedPluginFiles([
      ...files,
      ...Array.from({ length: 31 }, (_, i) => ({ path: `f${i}.md`, content: '' })),
    ]),
  ).toThrow()
})

it.each(['allow', 'ask'] as const)(
  'binds unisolated Windows candidate tests to exact-hash %s authorization without publishing',
  async (policy) => {
    vi.mocked(authoringSandbox).mockResolvedValue({ isolated: false } as never)
    const s = await setup(policy)
    const p = await s.request({ action: 'prepare', files })
    const test = (expectedHash = p.candidateHash) =>
      s.request({ action: 'candidate.test', candidateId: p.candidateId, expectedHash })
    await expect(test(`sha256-${'0'.repeat(64)}`)).rejects.toMatchObject({
      data: { code: 'PLUGIN_CANDIDATE_STALE' },
    })
    expect(s.ask).not.toHaveBeenCalled()
    expect(s.testRunner).not.toHaveBeenCalled()
    if (policy === 'ask') {
      s.ask.mockResolvedValueOnce({ outcome: { outcome: 'selected', optionId: 'reject_once' } })
      await expect(test()).rejects.toMatchObject({ data: { code: 'PLUGIN_TEST_REJECTED' } })
      expect(s.ask).toHaveBeenCalledOnce()
      expect(s.ask.mock.calls[0]?.[1]).toMatchObject({
        toolCall: {
          title: expect.stringContaining('code can access files and network with local user privileges'),
          rawInput: {
            packageId: p.packageId,
            candidateHash: p.candidateHash,
            execution: 'unisolated',
            runs: 'Node author tests',
            scope: 'local-user',
            network: 'unrestricted',
          },
        },
      })
      expect((await s.request({ action: 'status', proposalId: p.candidateId })).tests).toBeNull()
      expect(s.testRunner).not.toHaveBeenCalled()
      s.ask.mockClear()
    }
    const tested = await test()
    expect(tested.tests).toMatchObject({ state: 'passed', hash: p.candidateHash })
    expect(s.testRunner).toHaveBeenCalledOnce()
    if (policy === 'allow') {
      expect(s.ask).not.toHaveBeenCalled()
      expect(s.automaticEvidence).toContainEqual(
        expect.objectContaining({
          reason: 'full-access',
          verdict: 'allowed-once',
          bindingHash: p.candidateHash,
          answeredBy: expect.objectContaining({ role: 'system' }),
        }),
      )
    } else expect(s.ask).toHaveBeenCalledOnce()
    const audit = readFileSync(join(s.root, 'candidate-test-audit.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    expect(audit.at(-1).detail).toMatchObject({
      bindingHash: p.candidateHash,
      isolation: 'unisolated',
      verdict: 'allowed-once',
      ...(policy === 'allow' ? { reason: 'full-access' } : {}),
    })
    const record = JSON.parse(
      readFileSync(join(s.profileDir, '.authoring-candidates', p.candidateId, 'record.json'), 'utf8'),
    )
    writeFileSync(join(record.tree, 'index.mjs'), `${source}// changed after test`)
    await expect(test()).rejects.toMatchObject({ data: { code: 'PLUGIN_CANDIDATE_STALE' } })
    expect(s.testRunner).toHaveBeenCalledOnce()
    expect((await s.manager.inventory(s.profileDir)).packages).toHaveLength(0)
  },
)
it.each(['allow', 'ask'] as const)(
  'submits a tested candidate with %s policy and retains publication authority',
  async (policy) => {
    const s = await setup(policy)
    const p = await s.request({ action: 'prepare', files })
    await s.request({ action: 'test', proposalId: p.candidateId })
    const submitted = await s.request({ action: 'commit', proposalId: p.candidateId })
    expect(submitted.state).toBe(policy === 'allow' ? 'published' : 'review')
    const packages = (await s.manager.inventory(s.profileDir)).packages
    if (policy === 'allow') {
      expect(packages).toHaveLength(1)
      expect(packages[0]).toMatchObject({ enabled: true, trusted: true })
      expect(s.ask).not.toHaveBeenCalled()
      expect(s.automaticEvidence).toContainEqual(
        expect.objectContaining({ scope: 'plugin.publish', reason: 'full-access' }),
      )
    } else {
      expect(packages).toHaveLength(0)
      expect(s.ask).toHaveBeenCalledOnce()
      expect(s.automaticEvidence).toEqual([])
    }
  },
)
it('fails closed when the sandbox probe fails under full-access', async () => {
  vi.mocked(authoringSandbox).mockRejectedValue(new Error('SANDBOX_UNAVAILABLE'))
  const s = await setup('allow')
  const p = await s.request({ action: 'prepare', files })
  await expect(s.request({ action: 'test', proposalId: p.candidateId })).rejects.toThrow(
    'SANDBOX_UNAVAILABLE',
  )
  expect(s.testRunner).not.toHaveBeenCalled()
  expect(s.ask).not.toHaveBeenCalled()
})

it('round4: plugin trust waiting for its profile lock cannot commit after publication approval expires', async () => {
  const s = await setup('allow')
  const candidate = await s.request({ action: 'prepare', files })
  await s.request({ action: 'test', proposalId: candidate.candidateId })
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  const trust = s.manager.trust.bind(s.manager)
  let queued = false
  const spy = vi.spyOn(s.manager, 'trust').mockImplementation(async (...args) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const blocker = withLock(s.profileDir, () => held)
    try {
      const pending = trust(...args)
      void pending.catch(() => undefined)
      queued = true
      clock.mockReturnValue(now + 110_001)
      release()
      await blocker
      await vi.advanceTimersByTimeAsync(25)
      return await pending
    } finally {
      release()
      await blocker
      vi.useRealTimers()
    }
  })
  try {
    await s.request({ action: 'commit', proposalId: candidate.candidateId }).catch(() => undefined)
    expect(queued).toBe(true)
    expect((await s.manager.inventory(s.profileDir)).packages[0]).toMatchObject({
      trusted: false,
      enabled: false,
    })
  } finally {
    spy.mockRestore()
    clock.mockRestore()
    vi.useRealTimers()
  }
})
