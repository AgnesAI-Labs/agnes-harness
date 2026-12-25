import { appendFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { presets as basePresets } from '@agnes/base'
import { operations } from '@agnes/code'
import { LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import { SHELL_SENTINEL } from '@agnes/extension-api'
import { baseSeamFactories, createTestHost } from '@agnes/host/testkit'
import type { Actor, InferenceEvent } from '@agnes/protocol'
import { createClient, memoryJournal } from '@agnes/sdk'
import { describe, expect, it, vi } from 'vitest'
import { createLocalEndpoint } from '../src/local/index.js'
import { notifyApprovalConnectionAttached, PrompterRouter } from '../src/local/prompter.js'
import { testWorkspaceCatalog } from './host.js'

const REQUESTER: Actor = { id: 'requester', org: 'local', role: 'owner', deptPath: [], attrs: {} }
const APPROVER: Actor = { id: 'approver', org: 'local', role: 'admin', deptPath: [], attrs: {} }

const toolCall = (command = 'echo restart-safe'): InferenceEvent[] => [
  {
    type: 'toolcall_end',
    via: 'native',
    call: { toolUseId: '', name: 'shell', args: { command }, ordinal: 0 },
  },
  { type: 'done', reason: 'toolUse' },
]

describe('durable approval restart', () => {
  const modes = ['allowed', 'activation failure', 'run receipt loss', 'rejected'] as const
  it.each(modes)('reopens the original SDK decision without a ticket index (%s)', async (mode) => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'agnes-decision-restart-')))
    const marker = join(root, 'restart-effect.txt')
    const shellCommand = 'echo restart-safe >> restart-effect.txt'
    const { host } = await createTestHost({
      dataDir: root,
      packageDirs: { '@agnes/base': fileURLToPath(new URL('../../base', import.meta.url)) },
      packages: { '@agnes/code': { operations } },
      seams: {
        approval: { ask: async () => ({ verdict: 'unavailable', reason: 'no-handler' }) },
        // The test Host has no Windows process port, so shell uses the sandbox exec seam there.
        // Give that seam a real append for the exact approved command in this workspace.
        sandbox: {
          exec: async (argv, { cwd, signal }) => {
            signal?.throwIfAborted()
            expect(argv).toEqual([SHELL_SENTINEL, shellCommand])
            expect(realpathSync.native(cwd)).toBe(root)
            appendFileSync(marker, 'restart-safe\n')
            return { code: 0, stdout: '', stderr: '', truncated: false }
          },
        },
        principals: {
          resolve: async (_credential, surface) => (surface === 'approval' ? APPROVER : REQUESTER),
        },
      },
      script: [
        toolCall(shellCommand),
        [
          { type: 'text_delta', delta: 'done' },
          { type: 'done', reason: 'stop' },
        ],
        [
          { type: 'text_delta', delta: 'ordinary follow-up completed' },
          { type: 'done', reason: 'stop' },
        ],
      ],
    })
    const workspaces = await testWorkspaceCatalog(root)
    const opened = vi.spyOn(host, 'createSession')
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => {})
    let client = createClient({
      transport: { kind: 'inproc', endpoint: createLocalEndpoint(host, { workspaces }) },
      journal: memoryJournal(),
    })
    try {
      await client.initialize()
      const session = await client.session.new({ cwd: root })
      expect(await session.prompt('run')).toMatchObject({ reason: 'parked' })
      const [original] = (await client.approval.list(session.id)).decisions
      if (!original) throw new Error('missing parked approval')
      expect(original.result).toBeNull()
      expect(original.handle.sessionId).toBe(session.id)
      expect(original.request.spec.subject).toMatchObject({
        call: { name: 'shell', args: { command: shellCommand } },
      })
      expect(existsSync(marker)).toBe(false)
      await client.close()
      client = createClient({
        transport: { kind: 'inproc', endpoint: createLocalEndpoint(host, { workspaces }) },
        journal: memoryJournal(),
      })
      await client.initialize()
      expect((await client.approval.list(session.id)).decisions).toEqual([original])
      const reopenedHost = opened.mock.results.at(-1)
      if (reopenedHost?.type !== 'return') throw new Error('missing reopened Host session')
      const backend = await reopenedHost.value
      if (mode === 'run receipt loss') {
        const run = backend.run.bind(backend)
        vi.spyOn(backend, 'run').mockImplementationOnce(async (options) => {
          await run(options)
          throw new Error('synthetic lost run receipt with private details')
        })
      }
      const option = mode === 'rejected' ? 'rejected' : 'allowed-once'
      const command = {
        id: original.handle.id,
        sessionId: session.id,
        revision: original.revision,
        commandId: 'review',
        response: { option, value: null },
      }
      const submitDecision = async () => {
        const [receipt, duplicate] = await Promise.all([
          client.approval.decide(command),
          client.approval.decide(command),
        ])
        expect(duplicate).toEqual(receipt)
        return receipt
      }
      const failure = (stage: string) => ['Queued follow-up could not continue.', { stage, attempt: 1 }]
      const receipt =
        mode === 'activation failure'
          ? await host.activationBarrier.quiesce('synthetic activation', async () => {
              const saved = await submitDecision()
              for (const failures of [1, 2]) {
                await vi.waitFor(() => expect(diagnostic).toHaveBeenCalledTimes(failures))
                expect(await backend.decisions.get(original.handle)).toMatchObject({
                  result: { reason: 'answered', response: { option } },
                  consumption: null,
                })
                expect(existsSync(marker)).toBe(false)
                if (failures === 1) await expect(client.approval.decide(command)).resolves.toEqual(saved)
              }
              return saved
            })
          : await submitDecision()
      if (mode === 'activation failure') {
        expect(existsSync(marker)).toBe(false)
        await expect(client.approval.decide(command)).resolves.toEqual(receipt)
      }
      if (mode === 'run receipt loss') {
        await vi.waitFor(() => expect(diagnostic).toHaveBeenCalledTimes(1))
        expect(readFileSync(marker, 'utf8')).toBe('restart-safe\n')
        await expect(client.approval.decide(command)).resolves.toEqual(receipt)
      }
      await expect(
        client.approval.decide({
          ...command,
          response: { option: option === 'rejected' ? 'allowed-once' : 'rejected', value: null },
        }),
      ).rejects.toMatchObject({ data: { code: 'APPROVAL_REJECTED' } })
      const reopened = await client.session.load(session.id, { cwd: root })
      expect((await reopened.projectUI(undefined, { surface: 'tui' })).nodes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'approval',
            state: 'decided',
            decisionRef: { ...original.handle, revision: expect.any(Number) },
            decision: expect.objectContaining({ verdict: option, byLabel: APPROVER.id }),
          }),
        ]),
      )
      await vi.waitFor(async () => {
        const [end] = await backend.scan({ type: 'turn/end', order: 'desc', limit: 1 })
        expect(end?.data).toMatchObject({ reason: 'completed' })
      })
      const results = await backend.scan({ type: 'tool/result', toSeq: backend.lastSeq })
      if (option === 'allowed-once') {
        expect((await backend.decisions.get(original.handle)).consumption?.effectId).toEqual(
          expect.any(String),
        )
        expect(await backend.scan({ type: 'tool/call', toSeq: backend.lastSeq })).toHaveLength(1)
        expect(results).toMatchObject([{ data: { isError: false, providerExecuted: true, exitCode: 0 } }])
        expect(readFileSync(marker, 'utf8')).toBe('restart-safe\n')
      } else {
        expect(results).toMatchObject([{ data: { isError: true, code: 'APPROVAL_REJECTED' } }])
        expect(existsSync(marker)).toBe(false)
      }
      const queued = await reopened.followUp('continue normally')
      await vi.waitFor(async () => {
        const [end] = await backend.scan({ type: 'turn/end', fromSeq: queued + 1, limit: 1 })
        const messages = await backend.scan({ type: 'user/message', fromSeq: queued + 1, limit: 10 })
        expect(messages).toContainEqual(
          expect.objectContaining({
            data: expect.objectContaining({ content: [{ type: 'text', text: 'continue normally' }] }),
          }),
        )
        expect(end?.data).toMatchObject({ reason: 'completed' })
      })
      if (option === 'rejected') expect(existsSync(marker)).toBe(false)
      else expect(readFileSync(marker, 'utf8')).toBe('restart-safe\n')
      expect(diagnostic.mock.calls).toEqual(
        mode === 'activation failure'
          ? [failure('activation'), failure('activation')]
          : mode === 'run receipt loss'
            ? [failure('run-outcome-unknown')]
            : [],
      )
    } finally {
      diagnostic.mockRestore()
      opened.mockRestore()
      await client.close()
      await host.close()
      rmSync(root, { recursive: true, force: true })
    }
  })
})

// Production uses a shared router and keeps the Host session alive across socket closures.
// Embedded endpoints have a different lifetime and deliberately abort their own sessions.
it('re-offers a real Host tool approval after its client disconnects without recording a refusal', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agnes-approval-reconnect-'))
  const first = new LocalEndpoint({ clock: Date.now, principalId: 'local' })
  const second = new LocalEndpoint({ clock: Date.now, principalId: 'local' })
  first.conn.capabilities.permission = true
  let live = [first]
  const router = new PrompterRouter({
    clock: Date.now,
    connections: () => live.map((endpoint) => endpoint.conn),
    originOf: () => first.conn,
    endpointFor: (connection) => {
      const endpoint = live.find((candidate) => candidate.conn === connection)
      if (!endpoint) throw new Error('connection is gone')
      return endpoint
    },
  })
  const { host } = await createTestHost({
    dataDir: root,
    packageDirs: { '@agnes/base': fileURLToPath(new URL('../../base', import.meta.url)) },
    packages: {
      '@agnes/base': { seams: { approval: baseSeamFactories.approval }, presets: basePresets },
      '@agnes/code': { operations },
    },
    prompter: (request, options) => router.ask(request, options),
    script: [
      toolCall(),
      [
        { type: 'text_delta', delta: 'done' },
        { type: 'done', reason: 'stop' },
      ],
    ],
  })
  try {
    const session = await host.createSession({ cwd: root })
    await session.enqueue('next-turn', { actor: session.d.actor, content: [{ type: 'text', text: 'run' }] })
    const running = session.run({ until: 'turn-end', signal: new AbortController().signal })
    const original = (await first.notifications[Symbol.asyncIterator]().next()).value as {
      params: { _meta: { 'ai.agnes.harness': { requestId: string } } }
    }
    const [pending] = await session.decisions.list()
    expect(pending?.handle.id).toBe(original.params._meta['ai.agnes.harness'].requestId)
    expect(pending?.result).toBeNull()
    await first.close()
    live = [second]
    second.conn.capabilities.permission = true
    second.conn.attached.set(session.key, {
      cursor: { fromSeq: 0, generation: 1 },
      filter: { preview: false, acpUpdates: true },
    })
    notifyApprovalConnectionAttached(second.conn)
    const offered = (await second.notifications[Symbol.asyncIterator]().next()).value as {
      id: string
      params: typeof original.params
    }
    expect(offered.params._meta['ai.agnes.harness'].requestId).toBe(
      original.params._meta['ai.agnes.harness'].requestId,
    )
    expect(await session.scan({ type: 'approval/decided', toSeq: session.lastSeq })).toEqual([])
    await second.handle({
      jsonrpc: '2.0',
      id: offered.id,
      result: { outcome: { outcome: 'selected', optionId: 'allow_once' } },
    })
    await expect(running).resolves.toMatchObject({ reason: 'completed' })
    const decisions = await session.decisions.list()
    expect(decisions).toHaveLength(1)
    expect(decisions[0]).toMatchObject({
      result: { reason: 'answered', response: { option: 'allowed-once' } },
      consumption: { effectId: expect.any(String) },
    })
    const results = await session.scan({ type: 'tool/result', toSeq: session.lastSeq })
    expect(results).toHaveLength(1)
    expect(results[0]?.data).not.toMatchObject({ isError: true })
  } finally {
    await first.close()
    await second.close()
    await host.close()
    rmSync(root, { recursive: true, force: true })
  }
})

it('recovers verifier failures without creating manual approval decisions or accepting an old ticket', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agnes-domain-review-'))
  let checks = 0
  const { host } = await createTestHost({
    dataDir: root,
    seams: {
      verifier: {
        verify: async () =>
          ++checks === 1
            ? { verdict: 'needs_revision', reasons: ['review draft'] }
            : { verdict: 'pass', reasons: [] },
      },
      repair: { decide: async () => 'park' },
      approval: {
        ask: async (request) => {
          return { ticket: 'domain-review', expiresAt: request.deadline }
        },
      },
      principals: { resolve: async () => REQUESTER },
    },
    script: [
      [
        { type: 'text_delta', delta: 'draft' },
        { type: 'done', reason: 'stop' },
      ],
      [
        { type: 'text_delta', delta: 'reviewed' },
        { type: 'done', reason: 'stop' },
      ],
    ],
  })
  const workspaces = await testWorkspaceCatalog(root)
  const client = createClient({
    transport: { kind: 'inproc', endpoint: createLocalEndpoint(host, { workspaces }) },
    journal: memoryJournal(),
  })
  try {
    await client.initialize()
    const session = await client.session.new({ cwd: root })
    expect(await session.prompt('review')).toMatchObject({ reason: 'completed' })
    expect(checks).toBe(2)
    const projection = await session.projectUI()
    expect(projection.nodes.filter((node) => node.kind === 'approval')).toEqual([])
    expect(JSON.stringify(projection.nodes)).toContain('reviewed')
    expect((await client.approval.list(session.id)).decisions).toEqual([])
    const backend = host.kernel.get(session.id)!
    expect(backend.state.registers.decisionStates.size).toBe(0)
    const signals = await backend.scan({ type: 'verifier/signal', toSeq: backend.lastSeq })
    expect(signals).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ data: expect.objectContaining({ verdict: 'needs_revision' }) }),
        expect.objectContaining({ data: expect.objectContaining({ scope: 'turn', verdict: 'pass' }) }),
      ]),
    )
    expect(signals.map((row) => (row.data as { verdict: string }).verdict)).toEqual([
      'needs_revision',
      'pass',
    ])
    const before = backend.lastSeq
    await expect(
      client.approval.decide({
        sessionId: session.id,
        id: 'domain-review',
        revision: 1,
        commandId: 'retired-domain-review',
        response: { option: 'allowed-once', value: null },
      }),
    ).rejects.toMatchObject({ data: { code: 'APPROVAL_REJECTED' } })
    expect(backend.lastSeq).toBe(before)
    expect(backend.state.registers.decisionStates.size).toBe(0)
  } finally {
    await client.close()
    await host.close()
    rmSync(root, { recursive: true, force: true })
  }
})
