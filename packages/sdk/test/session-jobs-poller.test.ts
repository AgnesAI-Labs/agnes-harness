import { META_KEY, rpcError, type SessionJob, type SessionJobsReadResult } from '@agnes/protocol'
import { expect, expectTypeOf, it } from 'vitest'
import { createClient, createSessionJobsPoller, memoryJournal, Session } from '../src/index.node.js'
import { scopedSession } from '../src/scoped-prompt.js'
import { fakeEndpoint, type Handler } from './helpers/fake-endpoint.js'
import { flakyEndpoint } from './helpers/flaky-endpoint.js'

const ordinary = '_agnes/v1/session.jobs.read'
const conditional = '_agnes/v1/session.jobs.readIfChanged'
const firstVersion = '1'.repeat(64)
const secondVersion = '2'.repeat(64)
const full = (job?: SessionJob): SessionJobsReadResult => ({ jobs: [], completions: [], ...(job && { job }) })

function setup(
  flag: () => unknown,
  reply: Handler = () => ({ changed: true, version: firstVersion, snapshot: full() }),
) {
  const endpoint = flakyEndpoint({
    initialize: () => ({
      protocolVersion: 1,
      agentCapabilities: { _meta: { [META_KEY]: { jobsReadIfChanged: flag() } } },
    }),
    [ordinary]: () => full(),
    [conditional]: reply,
  })
  const client = createClient({
    transport: { kind: 'inproc', endpoint: fakeEndpoint({}).endpoint },
    transportFactories: { inproc: () => endpoint.factory },
    journal: memoryJournal(),
    reconnect: { baseMs: 1, maxMs: 5, jitter: 0 },
  })
  const session = new Session(client, 's')
  const reader = createSessionJobsPoller(session)
  const reads = () => endpoint.calls.filter((call) => call.method === ordinary || call.method === conditional)
  return { client, endpoint, reads, reader, session }
}

it.each([undefined, false, 'true', true])('uses only the actual handshake offer %j', async (flag) => {
  const { client, endpoint, reads, reader, session } = setup(() => flag)
  try {
    const info = await client.initialize()
    expect(endpoint.calls[0]?.params).toMatchObject({
      clientCapabilities: { _meta: { [META_KEY]: { jobsReadIfChanged: true } } },
    })
    info.capabilities._meta = { [META_KEY]: { jobsReadIfChanged: flag !== true } }
    if (flag !== true) {
      await expect(client.request(conditional, { sessionId: 's' })).rejects.toMatchObject({
        data: { code: 'CAPABILITY_DENIED' },
      })
      expect(reads()).toEqual([])
    }
    expectTypeOf<ReturnType<Session['jobsRead']>>().toEqualTypeOf<Promise<SessionJobsReadResult>>()
    await expect(reader.read()).resolves.toEqual({ changed: true, snapshot: full() })
    await expect(session.jobsRead('t')).resolves.toEqual(full())
    expect(reads().slice(-2)).toEqual([
      { method: flag === true ? conditional : ordinary, params: { sessionId: 's' } },
      { method: ordinary, params: { sessionId: 's', jobId: 't' } },
    ])
  } finally {
    reader.dispose()
    await client.close()
  }
})

it('validates requests and strict replies and clears the baseline on refusal or failure', async () => {
  let reply: Handler = () => ({ changed: true, version: firstVersion, snapshot: full() })
  const { client, reads, reader } = setup(
    () => true,
    (...args) => reply(...args),
  )
  try {
    await expect(
      client.request(conditional, { sessionId: 's', ifVersion: 'f'.repeat(65) }),
    ).rejects.toMatchObject({ kind: 'protocol-violation' })
    expect(reads()).toEqual([])
    await reader.read('t')
    for (const badReply of [
      { changed: false, version: secondVersion },
      { changed: false, version: firstVersion, snapshot: full() },
      { changed: true, version: 'Z'.repeat(64), snapshot: full() },
      { changed: true, version: firstVersion, snapshot: { jobs: [] } },
      { changed: false, version: firstVersion },
    ]) {
      reply = () => badReply
      await expect(reader.read('t')).rejects.toMatchObject({ kind: 'protocol-violation' })
    }
    expect(reads().map(({ params }) => (params as { ifVersion?: string }).ifVersion)).toEqual([
      undefined,
      firstVersion,
      undefined,
      undefined,
      undefined,
      undefined,
    ])

    reply = () => ({ changed: true, version: firstVersion, snapshot: full() })
    await reader.read('t')
    const diagnosticId = '00000000-0000-4000-8000-000000000040'
    reply = () => {
      throw rpcError('CAPABILITY_DENIED', { diagnosticId })
    }
    await expect(reader.read('t')).rejects.toMatchObject({
      data: { code: 'CAPABILITY_DENIED', diagnosticId },
    })
    reply = () => ({ changed: true, version: secondVersion, snapshot: full() })
    await reader.read('t')
    expect(reads().slice(-2)).toEqual([
      { method: conditional, params: { sessionId: 's', jobId: 't', ifVersion: firstVersion } },
      { method: conditional, params: { sessionId: 's', jobId: 't' } },
    ])
    expect(reads().every(({ method }) => method === conditional)).toBe(true)
  } finally {
    reader.dispose()
    await client.close()
  }
})

it('owns the complete baseline and never shares its revision across target, session or connection', async () => {
  let flag: unknown = true
  const row: SessionJob = {
    id: 't',
    kind: 'pty',
    owner: 'human',
    ownerSessionId: 's',
    command: 'bash',
    cwd: '/synthetic',
    status: 'running',
    code: null,
    truncated: false,
    stdout: '初🙂',
  }
  const { client, endpoint, reads, reader, session } = setup(
    () => flag,
    (params) => {
      const { ifVersion, jobId } = params as { ifVersion?: string; jobId?: string }
      return ifVersion
        ? { changed: false, version: ifVersion }
        : { changed: true, version: firstVersion, snapshot: full(jobId === 't' ? row : undefined) }
    },
  )
  const another = createSessionJobsPoller(new Session(client, 'other'))
  const sameId = createSessionJobsPoller(new Session(client, session.id))
  try {
    const loaded = await reader.read('t')
    const detail = loaded.snapshot.job
    if (!detail) throw new Error('Missing complete detail')
    expect(Reflect.set(detail, 'stdout', 'caller edit')).toBe(false)
    row.stdout = 'server fixture edit'
    const unchanged = await reader.read('t')
    expect(unchanged.changed).toBe(false)
    expect(unchanged.snapshot.job?.stdout).toBe('初🙂')

    await reader.read()
    await reader.read('t')
    await another.read('t')
    await sameId.read('t')
    flag = undefined
    endpoint.drop()
    await reader.read('t')
    flag = true
    endpoint.drop()
    await reader.read('t')
    expect(reads()).toEqual([
      { method: conditional, params: { sessionId: 's', jobId: 't' } },
      { method: conditional, params: { sessionId: 's', jobId: 't', ifVersion: firstVersion } },
      { method: conditional, params: { sessionId: 's' } },
      { method: conditional, params: { sessionId: 's', jobId: 't' } },
      { method: conditional, params: { sessionId: 'other', jobId: 't' } },
      { method: conditional, params: { sessionId: 's', jobId: 't' } },
      { method: ordinary, params: { sessionId: 's', jobId: 't' } },
      { method: conditional, params: { sessionId: 's', jobId: 't' } },
    ])
  } finally {
    reader.dispose()
    another.dispose()
    sameId.dispose()
    await client.close()
  }
})

it('drops a late reply after disposal and uses the embedded read method without negotiation', async () => {
  let finish!: (response: unknown) => void
  const held = new Promise((resolve) => {
    finish = resolve
  })
  const { client, reads, reader } = setup(
    () => true,
    () => held,
  )
  try {
    const pending = reader.read()
    const stopped = expect(pending).rejects.toMatchObject({ kind: 'transport-closed' })
    await expect.poll(() => reads().length).toBe(1)
    reader.dispose()
    finish({ changed: true, version: firstVersion, snapshot: full() })
    await stopped
    await expect(reader.read()).rejects.toMatchObject({ kind: 'transport-closed' })
    const custom = createSessionJobsPoller({
      id: 'embedded',
      async jobsRead(jobId) {
        expect(jobId).toBe('local')
        return full()
      },
    })
    try {
      await expect(custom.read('local')).resolves.toEqual({ changed: true, snapshot: full() })
      expect(reads()).toHaveLength(1)
    } finally {
      custom.dispose()
    }
  } finally {
    reader.dispose()
    await client.close()
  }
})

it('keeps a one-turn permission view on its existing ordinary jobs read', async () => {
  const { client, reader, session, reads } = setup(() => true)
  const view = scopedSession(new Session(client, session.id), session, () => {})
  const scopedReader = createSessionJobsPoller(view)
  try {
    await expect(scopedReader.read('t')).resolves.toEqual({ changed: true, snapshot: full() })
    expect(reads()).toEqual([{ method: ordinary, params: { sessionId: 's', jobId: 't' } }])
  } finally {
    scopedReader.dispose()
    reader.dispose()
    await client.close()
  }
})

it('retires a pending conditional read when the transport drops after dispatch', async () => {
  let finish!: (response: unknown) => void
  const held = new Promise((resolve) => {
    finish = resolve
  })
  let hold = false
  const { client, endpoint, reader, reads } = setup(
    () => true,
    () => (hold ? held : { changed: true, version: firstVersion, snapshot: full() }),
  )
  try {
    await reader.read()
    hold = true
    const pending = reader.read()
    const disconnected = expect(pending).rejects.toMatchObject({ kind: 'transport-closed' })
    await expect.poll(() => reads().length).toBe(2)
    endpoint.drop()
    await disconnected
    hold = false
    await expect(reader.read()).resolves.toMatchObject({ changed: true })
    finish({ changed: false, version: firstVersion })
    expect(reads()).toEqual([
      { method: conditional, params: { sessionId: 's' } },
      { method: conditional, params: { sessionId: 's', ifVersion: firstVersion } },
      { method: conditional, params: { sessionId: 's' } },
    ])
  } finally {
    reader.dispose()
    await client.close()
  }
})
