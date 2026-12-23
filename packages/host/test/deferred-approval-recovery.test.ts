import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { DeferredInvocationState } from '@agnes/plugin-runtime/deferred-contract'
import { type Actor, type InferenceEvent, type TurnStart, validateAgainst } from '@agnes/protocol'
import { EventEnvelope } from '@agnes/protocol/gen/session-v1'
import { expect, it } from 'vitest'
import type { Host, HostSession } from '../src/runtime/lifecycle/host.js'
import { deferredQueueFor } from '../src/runtime/sessions/deferred-invocations.js'
import { createTestHost } from '../testkit/index.js'

it('reopens a two-source ordinary approval continuation and takes the queue at its next step', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agnes-host-deferred-approval-'))
  const actor: Actor = { id: 'fixture-human', org: 'local', role: 'owner', deptPath: [], attrs: {} }
  const signal = new AbortController().signal
  const source = 'fixture/deferred'
  const notifications: DeferredInvocationState[] = []
  const textReply: InferenceEvent[] = [
    { type: 'text_delta', delta: 'done' },
    { type: 'done', reason: 'stop' },
  ]
  const shellReply: InferenceEvent[] = [
    {
      type: 'toolcall_end',
      via: 'native',
      call: { toolUseId: '', name: 'shell', args: { command: 'echo synthetic' }, ordinal: 0 },
    },
    { type: 'done', reason: 'toolUse' },
  ]
  const startHost = (script: InferenceEvent[][]) =>
    createTestHost({
      dataDir: root,
      disableSessionTitle: true,
      packageDirs: { '@agnes/base': fileURLToPath(new URL('../../base', import.meta.url)) },
      presets: {
        standard: { name: 'standard', extends: 'base', tools: { core: ['shell', 'tool_describe'] } },
      },
      approval: async () => ({ verdict: 'unavailable', reason: 'no-handler' }),
      script,
    })
  const openSession = (host: Host) =>
    host.createSession({ cwd: root, key: 'ordinary-deferred', skipBackgroundWriters: true })
  const continuation = async (session: HostSession) =>
    (await session.scan({ type: 'turn/start', toSeq: session.lastSeq })).findLast(
      (row) => (row.data as TurnStart).trigger === 'approval-resume',
    )
  const registerQueue = (session: HostSession) => {
    const service = deferredQueueFor(session)
    if (!service) throw new Error('missing bound Host queue')
    service.register({
      source,
      validate: async () => {},
      changed: async (receipt) => {
        notifications.push(receipt.state)
      },
    })
    const queue = service.ownerFacade(session.key, session.lane, {
      owner: source,
      actor,
      async confirmSource(seq) {
        const [row] = await session.scan({ fromSeq: seq, toSeq: seq, lane: session.lane })
        if (row?.type !== 'x/fixture/deferred-source') throw new Error('missing fixture source')
      },
    })
    if (!queue) throw new Error('missing producer queue')
    return queue
  }
  const prompt = (session: HostSession, text: string) =>
    session.enqueue('next-turn', { actor, content: [{ type: 'text', text }] })

  let host: Host | undefined
  try {
    host = (await startHost([shellReply, textReply])).host
    const session = await openSession(host)
    await prompt(session, 'park a synthetic command')
    expect(await session.run({ until: 'idle', signal })).toMatchObject({ reason: 'parked' })
    const [decision] = await session.decisions.list()
    if (!decision) throw new Error('missing shell approval')
    await session.decisions.answer(
      {
        handle: decision.handle,
        revision: decision.revision,
        commandId: 'answer-shell',
        response: { option: 'allowed-once', value: null },
      },
      { actor, category: 'human', authorize() {} },
    )
    const [turn] = await session.scan({ type: 'turn/start', toSeq: session.lastSeq })
    const [call] = await session.scan({ type: 'tool/call', toSeq: session.lastSeq })
    await session.step()
    const start = await continuation(session)
    expect(start?.sourceEventSeqs).toEqual([turn?.seq, call?.seq])
    expect(validateAgainst(EventEnvelope, start).ok).toBe(true)

    const queue = registerQueue(session)
    const id = 'ordinary'
    const { firstSeq: sourceSeq } = await session.append([
      session.ev('x/fixture/deferred-source', { id }, { ignorable: true }),
    ])
    await queue.enqueue(
      {
        id,
        sessionKey: session.key,
        lane: session.lane,
        source,
        sourceSeq,
        actor,
        tool: 'tool_describe',
        args: { name: 'shell' },
      },
      signal,
    )
    await prompt(session, 'later prompt')
    await host.close()

    host = (await startHost([textReply])).host
    const recovered = await openSession(host)
    const recoveredQueue = registerQueue(recovered)
    expect(await continuation(recovered)).toEqual(start)
    await recovered.step()
    expect(notifications).toContain('queued')
    expect(await recovered.run({ until: 'idle', signal })).toMatchObject({ reason: 'completed' })
    expect(await recoveredQueue.read(id, signal)).toMatchObject({ state: 'succeeded' })
    expect(await recovered.scan({ type: 'tool/result', toSeq: recovered.lastSeq })).toHaveLength(2)
  } finally {
    try {
      await host?.close()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
})
