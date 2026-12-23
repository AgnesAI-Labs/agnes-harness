import { resolve } from 'node:path'
import { createJobsServiceFixture, fakeToolContext } from '@agnes/base/testkit'
import { LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import { MemoryJournal } from '@agnes/daemon-foundation/local/ports'
import { bindPermissionScope, reservePermissionTurn } from '@agnes/daemon-foundation/registry'
import { MemorySessionPrincipalOwnership } from '@agnes/daemon-foundation/storage/session-ownership'
import type { ProcessExit, ServiceContext } from '@agnes/extension-api'
import { createExtensionActivationBarrier, type Host } from '@agnes/host'
import { META_KEY, rpcError, type SessionJob, type SessionJobsReadIfChangedResult } from '@agnes/protocol'
import { expect, it, vi } from 'vitest'
import { CommandQueue } from '../src/local/command-queue.js'
import { registerAcp } from '../src/local/methods/acp.js'
import { type AgnesContext, registerAgnes } from '../src/local/methods/agnes.js'
import { registerSessionJobs } from '../src/local/session-jobs.js'

const ordinaryRead = '_agnes/v1/session.jobs.read'
const conditionalRead = '_agnes/v1/session.jobs.readIfChanged'
const jobsReadCapability = ['result', 'agentCapabilities', '_meta', META_KEY, 'jobsReadIfChanged']
const denied = { error: { message: 'CAPABILITY_DENIED' } }

function jobReadFixture() {
  const endpoints: LocalEndpoint[] = []
  const queue = new CommandQueue()
  const clock = Date.now
  const snapshot = { jobs: [], completions: [] }
  const callService = vi.fn<Host['callService']>(async () => ({ output: snapshot }))
  const resolveService = vi.fn<Host['resolveService']>(async () => ({
    extension: 'community/jobs',
    packageId: '@community/jobs',
    workspaceRoot: '/workspace',
  }))
  const sessionServices = {
    callService,
    resolveService,
    activationBarrier: createExtensionActivationBarrier(),
    journal: new MemoryJournal(clock),
    commandQueue: queue,
    inspectService: async () => ({ kind: 'query' }),
  }
  const owners = new MemorySessionPrincipalOwnership()
  for (const key of ['s1', 's2']) {
    owners.bindNew(key, 'owner')
    owners.activateNew(key, 'owner')
  }
  const registry = { get: () => undefined }
  const connect = (services = true, principalId = 'owner') => {
    const ep = new LocalEndpoint({ clock, principalId })
    endpoints.push(ep)
    const cx = {
      auth: { clock, config: { transport: 'unix' }, nonces: { consume: () => true } },
      host: {
        profile: {
          name: 'test',
          hash: null,
          presets: { default: 'standard', allowed: ['standard'] },
          provider: {},
        },
      },
      registry,
      workspaces: { sessionPath: (key: string) => (key === 's1' ? '/workspace' : undefined) },
      sessionOwnership: owners,
      sessionServices: services ? sessionServices : undefined,
      agnesVersion: '0.0.0',
    } as unknown as AgnesContext
    registerAcp(ep, cx, new Map(), new Map())
    registerAgnes(ep, cx, new Map(), new Map())
    bindPermissionScope(ep.conn, registry)
    return ep
  }
  let id = 0
  const request = (method: string, params: object = {}) => ({
    jsonrpc: '2.0' as const,
    id: ++id,
    method,
    params,
  })
  const initialize = (ep: LocalEndpoint, offer?: unknown) =>
    ep.handle(
      request('initialize', {
        protocolVersion: 1,
        clientCapabilities: { _meta: { [META_KEY]: { jobsReadIfChanged: offer } } },
      }),
    )
  return {
    connect,
    initialize,
    request,
    owners,
    snapshot,
    callService,
    resolveService,
    close: async () => {
      await Promise.all(endpoints.map((ep) => ep.close()))
      await queue.close()
    },
  }
}

it('negotiates a separate session jobs read while preserving ordinary reads and the API directory', async () => {
  const f = jobReadFixture()
  try {
    const params = { sessionId: 's1' }
    const legacy = f.connect()
    expect(await legacy.handle(f.request(conditionalRead, params))).toMatchObject({
      error: { data: { code: 'NOT_INITIALIZED' } },
    })
    for (const [ep, offer] of [
      [legacy, undefined],
      [f.connect(), 'true'],
      [f.connect(false), true],
    ] as const) {
      expect(await f.initialize(ep, offer)).not.toHaveProperty(jobsReadCapability)
      const apis = await ep.handle(f.request('_agnes/v1/apis.list'))
      expect(JSON.stringify(apis)).not.toContain(conditionalRead)
      expect(
        await ep.handle({
          ...f.request(conditionalRead, params),
          _meta: { [META_KEY]: { jobsReadIfChanged: true } },
        }),
      ).toMatchObject(denied)
    }
    expect(await legacy.handle(f.request(ordinaryRead, params))).toHaveProperty('result', f.snapshot)
    const current = f.connect()
    expect(await f.initialize(current, true)).toHaveProperty(jobsReadCapability, true)
    expect(await current.handle(f.request('_agnes/v1/apis.list'))).toHaveProperty(
      'result.families',
      expect.arrayContaining([
        expect.objectContaining({
          name: 'session',
          methods: expect.arrayContaining([ordinaryRead, conditionalRead]),
        }),
      ]),
    )
    const full = await current.handle(f.request(conditionalRead, params))
    expect(full).toHaveProperty('result', {
      changed: true,
      version: expect.stringMatching(/^[0-9a-f]{64}$/),
      snapshot: f.snapshot,
    })
    const { version } = (full as { result: { version: string } }).result
    const unchanged = await current.handle(f.request(conditionalRead, { ...params, ifVersion: version }))
    expect(unchanged).toHaveProperty('result', { changed: false, version })
    expect(f.callService).toHaveBeenLastCalledWith(
      { sessionId: 's1', extension: 'community/jobs', service: 'jobs.read', input: {} },
      {
        kind: 'surface-service',
        source: 'session-workbench',
        subjectCredential: current.conn.credential,
        grants: [{ extension: 'community/jobs', name: 'jobs.read', range: '*' }],
      },
      expect.any(AbortSignal),
    )
    for (const ifVersion of ['', 'a'.repeat(63), 'A'.repeat(64), 'a'.repeat(65)])
      expect(await current.handle(f.request(conditionalRead, { ...params, ifVersion }))).toMatchObject({
        error: { message: 'INVALID_PARAMS' },
      })
    for (const scope of [{ sessionId: 's2' }, { ...params, jobId: 'another-job' }]) {
      const reply = await current.handle(f.request(conditionalRead, { ...scope, ifVersion: version }))
      expect(reply).toHaveProperty('result', {
        changed: true,
        version: expect.any(String),
        snapshot: f.snapshot,
      })
      expect(reply).not.toHaveProperty('result.version', version)
    }
  } finally {
    await f.close()
  }
})

it('versions the complete public JSON including job and completion order', async () => {
  const f = jobReadFixture()
  const a = {
    id: 'a',
    owner: 'agent',
    ownerSessionId: 's1',
    kind: 'shell',
    command: 'test',
    cwd: '/workspace',
    status: 'completed',
    code: 0,
    truncated: true,
  } as const
  const b = { ...a, id: 'b' }
  const details = { ...a, stdout: 'x'.repeat(65536), stderr: 'error' }
  const jobs = [a, b]
  const completions = [a, b]
  try {
    const ep = f.connect()
    await f.initialize(ep, true)
    const params = { sessionId: 's1', jobId: 'a' }
    let ifVersion: string | undefined
    for (const snapshot of [
      { jobs, completions, job: details },
      { jobs: [b, a], completions, job: details },
      { jobs: [b, a], completions: [b, a], job: details },
      { jobs: [b, a], completions: [b, a], job: { ...details, stdout: `y${details.stdout.slice(1)}` } },
      // Restore the first snapshot's values in a different serialization order in the final pair.
      { jobs, completions, job: details },
      { completions, job: details, jobs },
    ]) {
      f.callService.mockResolvedValue({ output: snapshot })
      const input = { ...params, ...(ifVersion === undefined ? {} : { ifVersion }) }
      const full = await ep.handle(f.request(conditionalRead, input))
      expect(full).toHaveProperty('result.changed', true)
      expect(full).not.toHaveProperty('result.version', ifVersion)
      if (!full || !('result' in full)) throw new Error('missing conditional response')
      const result = full.result as SessionJobsReadIfChangedResult
      if (!result.changed) throw new Error('missing snapshot')
      ifVersion = result.version
      const ordinary = await ep.handle(f.request(ordinaryRead, params))
      if (!ordinary || !('result' in ordinary)) throw new Error('missing ordinary response')
      expect(JSON.stringify(result.snapshot)).toBe(JSON.stringify(ordinary.result))
      expect(await ep.handle(f.request(conditionalRead, { ...params, ifVersion }))).toHaveProperty('result', {
        changed: false,
        version: ifVersion,
      })
    }
  } finally {
    await f.close()
  }
})

it('reads the actual jobs service subtree and hashes the truncated public child output', async () => {
  const f = jobReadFixture()
  const { jobs, services } = createJobsServiceFixture()
  const read = services.find((service) => service.name === 'jobs.read')
  if (!read) throw new Error('missing jobs.read service')
  const row = { id: 'child', providerId: 'fixture', status: 'running' as const, continuable: true }
  let childText = 'x'.repeat(65537)
  const list = vi.fn(async () => [row])
  const readDetail = vi.fn(async () => ({ ...row, text: childText }))
  const childJobs = { list, readDetail }
  const tool = fakeToolContext({ sessionKey: 's1', cwd: resolve('/work/proj') })
  f.callService.mockImplementation(async ({ input }) => ({
    output: await read.handler(input, { ...tool, source: 'test', requestId: 'read', childJobs }),
  }))
  try {
    const ep = f.connect()
    await f.initialize(ep, true)
    const params = { sessionId: 's1', jobId: 'child:child' }
    const full = await ep.handle(f.request(conditionalRead, params))
    expect(full).toHaveProperty(
      'result.snapshot.job',
      expect.objectContaining({
        id: 'child:child',
        stdout: 'x'.repeat(65536),
        truncated: true,
      }),
    )
    if (!full || !('result' in full)) throw new Error('missing child snapshot')
    const { version } = full.result as SessionJobsReadIfChangedResult
    const matching = { ...params, ifVersion: version }
    expect(await ep.handle(f.request(conditionalRead, matching))).toHaveProperty('result', {
      changed: false,
      version,
    })
    expect(list).toHaveBeenCalledTimes(2)
    expect(readDetail.mock.calls).toHaveLength(2)
    f.callService.mockClear()
    childText += 'y'
    const moved = await ep.handle(f.request(conditionalRead, matching))
    expect(moved).toHaveProperty('result.changed', true)
    expect(moved).not.toHaveProperty('result.version', version)
    expect(moved).toHaveProperty('result.snapshot.job.stdout', `${'x'.repeat(65535)}y`)
    expect(f.callService).toHaveBeenCalledExactlyOnceWith(
      { sessionId: 's1', extension: 'community/jobs', service: 'jobs.read', input: { jobId: 'child:child' } },
      expect.any(Object),
      expect.any(AbortSignal),
    )
    expect(list).toHaveBeenCalledTimes(3)
    expect(readDetail.mock.calls).toHaveLength(3)
  } finally {
    await jobs.dispose()
    await f.close()
  }
})

it('refuses conditional data after loss of ownership, permission scope or the authenticated credential', async () => {
  const f = jobReadFixture()
  try {
    const ep = f.connect()
    const foreign = f.connect(true, 'other-principal')
    const params = { sessionId: 's1' }
    await f.initialize(ep, true)
    await f.initialize(foreign, true)
    expect(await foreign.handle(f.request(conditionalRead, params))).toMatchObject(denied)
    expect(f.resolveService).not.toHaveBeenCalled()

    let bindingStarted!: () => void
    const resolving = new Promise<void>((resolve) => {
      bindingStarted = resolve
    })
    let returnBinding!: (binding: Awaited<ReturnType<Host['resolveService']>>) => void
    f.resolveService.mockImplementationOnce(
      async () =>
        new Promise((resolve) => {
          returnBinding = resolve
          bindingStarted()
        }),
    )
    const pending = ep.handle(f.request(conditionalRead, params))
    await resolving
    expect(f.owners.withdraw('s1', 'owner')).toBe(true)
    returnBinding({ extension: 'community/jobs', packageId: '@community/jobs', workspaceRoot: '/workspace' })
    expect(await pending).toMatchObject(denied)
    expect(f.callService).not.toHaveBeenCalled()
    expect(f.owners.activateNew('s1', 'owner')).toBe(true)

    const full = await ep.handleForSend(f.request(conditionalRead, params))
    if (!full || !('result' in full)) throw new Error('missing full response')
    const release = reservePermissionTurn('s1', foreign.conn)
    expect(ep.beforeSend(full)).toMatchObject(denied)
    expect(await ep.handle(f.request(conditionalRead, params))).toMatchObject(denied)
    release()

    const { version } = full.result as SessionJobsReadIfChangedResult
    const matching = { ...params, ifVersion: version }
    const hit = await ep.handleForSend(f.request(conditionalRead, matching))
    if (!hit) throw new Error('missing conditional response')
    expect(hit).toHaveProperty('result', { changed: false, version })
    expect(f.owners.withdraw('s1', 'owner')).toBe(true)
    expect(ep.beforeSend(hit)).toMatchObject(denied)
    expect(f.owners.activateNew('s1', 'owner')).toBe(true)
    expect(await ep.handle(f.request(conditionalRead, matching))).toHaveProperty('result', {
      changed: false,
      version,
    })

    const awaitingCredential = await ep.handleForSend(f.request(conditionalRead, matching))
    if (!awaitingCredential) throw new Error('missing conditional response')
    // Even another credential of the same kind does not inherit the handshake.
    ep.conn.credential = { kind: 'local' }
    expect(ep.beforeSend(awaitingCredential)).toMatchObject(denied)
    expect(await ep.handle(f.request(conditionalRead, matching))).toMatchObject(denied)
    expect(JSON.stringify(await ep.handle(f.request('_agnes/v1/apis.list')))).not.toContain(conditionalRead)
    expect(await ep.handle(f.request(ordinaryRead, params))).toHaveProperty('result', f.snapshot)
  } finally {
    await f.close()
  }
})

it('preserves read service refusals, validates full output and keeps cancellation scoped to the connection', async () => {
  const f = jobReadFixture()
  try {
    const ep = f.connect()
    await f.initialize(ep, true)
    const request = (method = conditionalRead) => f.request(method, { sessionId: 's1' })
    const full = await ep.handle(request())
    if (!full || !('result' in full)) throw new Error('missing conditional baseline')
    const { version } = full.result as SessionJobsReadIfChangedResult
    for (const method of [ordinaryRead, conditionalRead]) {
      const read =
        method === ordinaryRead ? request(method) : f.request(method, { sessionId: 's1', ifVersion: version })
      f.resolveService.mockResolvedValueOnce(undefined)
      expect(await ep.handle(read)).toMatchObject(denied)
      const refusal = rpcError('CAPABILITY_DENIED', { reason: 'synthetic refusal' })
      f.callService.mockRejectedValueOnce(refusal)
      expect(await ep.handle(read)).toMatchObject({
        error: { ...refusal, data: { ...refusal.data, diagnosticId: expect.any(String) } },
      })
      f.callService.mockResolvedValueOnce({ output: { jobs: [] } })
      expect(await ep.handle(read)).toMatchObject({
        error: { message: 'INTERNAL_ERROR', data: { code: 'RESULT_INVALID', method } },
      })
    }

    let entered!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    f.callService.mockImplementationOnce(async (_input, _credential, signal) => {
      await new Promise<void>((resolve) => {
        signal?.addEventListener('abort', () => resolve(), { once: true })
        entered()
      })
      return { output: f.snapshot }
    })
    const pending = ep.handle(request())
    await started
    await ep.close()
    expect(await pending).toMatchObject({ error: { message: 'REQUEST_TIMEOUT' } })

    const reconnect = f.connect()
    await f.initialize(reconnect, true)
    expect(await reconnect.handle(request())).toHaveProperty('result.snapshot', f.snapshot)
  } finally {
    await f.close()
  }
})

it('uses narrow authenticated service grants, replays open receipts and refuses cross-session or agent controls', async () => {
  const ep = new LocalEndpoint({ clock: Date.now, principalId: 'owner' }),
    queue = new CommandQueue()
  ep.conn.initialized = true
  ep.conn.authKind = 'local'
  ep.conn.clientId = 'workbench-test'
  ep.conn.credential = { kind: 'local' }
  const jobs: SessionJob[] = [],
    effects: string[] = []
  const callService: Host['callService'] = async (params, credential) => {
    expect(credential).toMatchObject({
      source: 'session-workbench',
      subjectCredential: { kind: 'local' },
      grants: [{ extension: 'community/jobs', name: params.service, range: '*' }],
    })
    expect(params.extension).toBe('community/jobs')
    const own = jobs.filter((job) => job.ownerSessionId === params.sessionId)
    if (params.service === 'jobs.read')
      return { output: { jobs: own.map((job) => ({ ...job })), completions: [] } }
    effects.push(params.commandId ?? '')
    const job: SessionJob = {
      id: 'human-1',
      owner: 'human',
      ownerSessionId: params.sessionId,
      kind: 'pty',
      command: 'bash',
      cwd: '/workspace',
      status: 'running',
      code: null,
      truncated: false,
    }
    jobs.push(job)
    return { output: { ...job } }
  }
  registerSessionJobs(
    ep,
    {
      activationBarrier: createExtensionActivationBarrier(),
      journal: new MemoryJournal(Date.now),
      commandQueue: queue,
      resolveService: async (key, names) => {
        expect(names).toEqual(['jobs.read', 'jobs.control'])
        return key === 'disabled'
          ? undefined
          : { extension: 'community/jobs', packageId: '@community/jobs', workspaceRoot: '/workspace' }
      },
      callService,
      inspectService: async (p) => {
        if (p.sessionId === 'read-only' && p.service === 'jobs.control') throw rpcError('CAPABILITY_DENIED')
        return { kind: p.service === 'jobs.read' ? 'query' : 'effect' }
      },
    },
    (_method, sessionId) => {
      if (sessionId === 'foreign') throw rpcError('CAPABILITY_DENIED')
    },
  )
  let id = 0
  const call = (operation: 'read' | 'control', params: Record<string, unknown>) =>
    ep.handle({ jsonrpc: '2.0', id: ++id, method: `_agnes/v1/session.jobs.${operation}`, params })
  try {
    const open = { sessionId: 's1', commandId: 'open-once', operation: 'open' }
    expect(await call('control', open)).toMatchObject({
      result: { output: { owner: 'human', status: 'running' } },
    })
    expect(await call('control', open)).toMatchObject({ result: { output: { id: 'human-1' } } })
    expect(effects).toEqual(['open-once'])
    jobs.push({ ...jobs[0]!, id: 'agent-1', owner: 'agent' })
    for (const params of [
      { sessionId: 's2', jobId: 'human-1', operation: 'kill' },
      // The owner may stop an agent job (session-jobs-owner.test.ts) but not otherwise drive it.
      { sessionId: 's1', jobId: 'agent-1', operation: 'signal', signal: 'SIGINT' },
      { sessionId: 'foreign', jobId: 'human-1', operation: 'kill' },
    ])
      expect(
        await call('control', {
          ...params,
          commandId: `${params.operation}-${params.sessionId}-${params.jobId}`,
        }),
      ).toMatchObject({ error: { data: { code: 'CAPABILITY_DENIED' } } })
    for (const [sessionId, operation, extra] of [
      ['read-only', 'open', {}],
      ['read-only', 'run', { command: 'ls' }],
      ['foreign', 'run', { command: 'ls' }],
    ] as const)
      expect(
        await call('control', {
          sessionId,
          operation,
          commandId: `deny-${sessionId}-${operation}`,
          ...extra,
        }),
      ).toMatchObject({ error: { data: { code: 'CAPABILITY_DENIED' } } })
    expect(await call('read', { sessionId: 'disabled' })).toMatchObject({
      error: { data: { code: 'CAPABILITY_DENIED' } },
    })
    expect(await call('read', { sessionId: 'foreign' })).toMatchObject({
      error: { data: { code: 'CAPABILITY_DENIED' } },
    })
    expect(await call('read', { sessionId: 's1' })).toMatchObject({
      result: { jobs: [{ owner: 'human' }, { owner: 'agent' }] },
    })
    expect(jobs.every((job) => job.status === 'running')).toBe(true)
    expect(effects).toEqual(['open-once'])
  } finally {
    await ep.close()
    await queue.close()
  }
})

it.each([undefined, 0, 3])(
  'validates real jobs service results through RPC with stoppedProcesses=%s',
  async (stoppedProcesses) => {
    const { jobs, services } = createJobsServiceFixture()
    const tool = fakeToolContext({ sessionKey: 's1', cwd: resolve('/work/proj') })
    const receipt = { code: 0, ...(stoppedProcesses === undefined ? {} : { stoppedProcesses }) }
    let finish!: (exit: ProcessExit) => void
    tool.sandbox.openProcess = async () => ({
      enforcement: { level: 'none', scope: [] },
      exited: new Promise((resolve) => {
        finish = resolve
      }),
      onOutput(listener) {
        listener({ stream: 'stdout', text: `out${'x'.repeat(65536)}` })
        listener({ stream: 'stderr', text: `err${'y'.repeat(65536)}` })
        return () => {}
      },
      write: async () => {},
      resize: async () => {},
      signal: async () => {},
      close: async () => finish(receipt),
    })
    const ctx: ServiceContext = { ...tool, source: 'test', requestId: 'r' }
    const ep = new LocalEndpoint({ clock: Date.now, principalId: 'owner' })
    const queue = new CommandQueue()
    Object.assign(ep.conn, {
      initialized: true,
      authKind: 'local',
      clientId: 'real-jobs-test',
      credential: { kind: 'local' },
    })
    registerSessionJobs(
      ep,
      {
        activationBarrier: createExtensionActivationBarrier(),
        journal: new MemoryJournal(Date.now),
        commandQueue: queue,
        resolveService: async () => ({
          extension: 'base/jobs-web',
          packageId: '@agnes/base',
          workspaceRoot: tool.cwd,
        }),
        callService: async (params) => {
          const service = services.find((entry) => entry.name === params.service)!
          return { output: await service.handler(params.input, ctx) }
        },
        inspectService: async () => ({ kind: 'effect' }),
      },
      () => {},
    )
    let id = 0
    const call = (operation: 'read' | 'control', params = {}) =>
      ep.handle({
        jsonrpc: '2.0',
        id: ++id,
        method: `_agnes/v1/session.jobs.${operation}`,
        params: { sessionId: tool.session.key, ...params },
      })
    try {
      const job = await jobs.start('synthetic command', tool.cwd, tool)
      finish(receipt)
      await Promise.resolve()
      expect(jobs.list(tool)[0]).toMatchObject({
        status: 'completed',
        ...(stoppedProcesses === undefined ? {} : { stoppedProcesses }),
      })
      const metadata = {
        id: job.id,
        owner: 'agent',
        ownerSessionId: 's1',
        kind: 'shell',
        command: 'synthetic command',
        cwd: tool.cwd,
        status: 'completed',
        code: 0,
        truncated: true,
      }
      // LocalEndpoint checks the real protocol result schema, including all nested job records.
      expect(await call('read')).toMatchObject({
        result: { jobs: [metadata], completions: [{ ...metadata, truncated: false }] },
      })
      expect(await call('read', { jobId: job.id })).toMatchObject({
        result: { job: { ...metadata, stdout: 'x'.repeat(65536), stderr: 'y'.repeat(65536) } },
      })
      const opened = await call('control', { operation: 'open', commandId: 'open' })
      expect(opened).toMatchObject({ result: { output: { owner: 'human', kind: 'pty', shell: 'bash' } } })
      const terminal = jobs.list(tool).find((entry) => entry.owner === 'human')!
      for (const input of [
        { operation: 'send', text: 'hello' },
        { operation: 'resize', columns: 80, rows: 24 },
        { operation: 'signal', signal: 'SIGINT' },
      ])
        expect(
          await call('control', { ...input, jobId: terminal.id, commandId: input.operation }),
        ).toMatchObject({ result: { output: { ok: true } } })
      expect(
        await call('control', { operation: 'kill', jobId: terminal.id, commandId: 'kill' }),
      ).toMatchObject({ result: { output: { id: terminal.id, status: 'killed', truncated: true } } })
      expect(await call('read', { jobId: terminal.id })).toMatchObject({
        result: { job: { id: terminal.id, status: 'killed' } },
      })
      // `run` returns a human-owned, non-PTY shell job that passes the result schema.
      expect(await call('control', { operation: 'run', command: 'ls', commandId: 'run' })).toMatchObject({
        result: { output: { owner: 'human', kind: 'shell', command: 'ls', status: 'running' } },
      })
      for (const params of [
        { command: '' },
        { command: 'x'.repeat(8193) },
        { command: 'a\0b' },
        { command: 'ls', timeoutMs: 999 },
        { command: 'ls', timeoutMs: 600001 },
        { command: 'ls', timeoutMs: 1.5 },
        {},
      ])
        expect(await call('control', { operation: 'run', commandId: 'bad', ...params })).toMatchObject({
          error: { code: -32602 },
        })
    } finally {
      await jobs.dispose()
      await ep.close()
      await queue.close()
    }
  },
)
