import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFERRED_INVOCATION_EVENT,
  DEFERRED_NOTIFICATION_EVENT,
} from '@agnes/host-providers/assemble/deferred-invocations'
import type { Actor, InferenceEvent, TurnStart } from '@agnes/protocol'
import { afterEach, expect } from 'vitest'
import type { Host, HostSession } from '../../src/runtime/lifecycle/host.js'
import { deferredQueueFor } from '../../src/runtime/sessions/deferred-invocations.js'
import { createTestHost } from '../../testkit/index.js'

export const actor: Actor = { id: 'fixture-human', org: 'local', role: 'owner', deptPath: [], attrs: {} }
export const signal = new AbortController().signal
export const dispatch = { async ready() {}, admitted() {} }
const source = 'fixture/deferred'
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

export const run = (session: HostSession, runSignal = signal) =>
  session.run({ until: 'idle', signal: runSignal })
export const rows = (session: HostSession, ...type: string[]) =>
  session.scan({ type, toSeq: session.lastSeq })
export const continuation = async (session: HostSession) =>
  (await rows(session, 'turn/start')).findLast((row) => (row.data as TurnStart).trigger === 'approval-resume')
export const queueFacts = (session: HostSession) =>
  rows(session, DEFERRED_INVOCATION_EVENT, DEFERRED_NOTIFICATION_EVENT)
export const enqueue = (session: HostSession, target: 'next-turn' | 'next-step', text: string) =>
  session.enqueue(target, {
    actor,
    kind: target === 'next-step' ? 'steer' : 'prompt',
    content: [{ type: 'text', text }],
  })

export function latch() {
  let release!: () => void
  const wait = new Promise<void>((resolve) => {
    release = resolve
  })
  return { wait, release }
}

const fixtures: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of fixtures.splice(0).reverse()) await close()
})

export async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'agnes-host-answered-deferred-'))
  const changed: string[] = []
  fixtures.push(() => rm(root, { recursive: true, force: true }))
  async function start(park = false) {
    const { host } = await createTestHost({
      dataDir: root,
      disableSessionTitle: true,
      packageDirs: { '@agnes/base': fileURLToPath(new URL('../../../base', import.meta.url)) },
      presets: {
        standard: { name: 'standard', extends: 'base', tools: { core: ['shell', 'tool_describe'] } },
      },
      approval: async () => ({ verdict: 'unavailable', reason: 'no-handler' }),
      script: park ? [shellReply, textReply] : [textReply],
    })
    fixtures.push(() => host.close())
    return host
  }
  async function open(host: Host, key = 'parked-deferred') {
    return host.createSession({ cwd: root, key, skipBackgroundWriters: true })
  }
  async function answer(session: HostSession, option: 'allowed-once' | 'rejected' = 'allowed-once') {
    const [decision] = await session.decisions.list()
    if (!decision) throw new Error('missing original decision')
    const receipt = await session.decisions.answer(
      {
        handle: decision.handle,
        revision: decision.revision,
        commandId: 'answer-shell',
        response: { option, value: null },
      },
      { actor, category: 'human', authorize() {} },
    )
    const ref = (await session.projectUI()).opState?.parked?.decisionRef
    if (!ref) throw new Error('missing selected decision')
    return { ref, receipt, actor, signal }
  }
  async function park(session: HostSession, option?: 'allowed-once' | 'rejected') {
    await enqueue(session, 'next-turn', 'park a synthetic command')
    expect(await run(session)).toMatchObject({ reason: 'parked' })
    return answer(session, option)
  }
  function producer(session: HostSession) {
    const service = deferredQueueFor(session)
    if (!service) throw new Error('missing bound Host queue')
    service.register({
      source,
      validate: async () => {},
      changed: async (receipt) => {
        changed.push(`${receipt.invocation.id}:${receipt.state}`)
      },
    })
    return (bound: HostSession) => {
      const queue = service.ownerFacade(bound.key, bound.lane, {
        owner: source,
        actor,
        async confirmSource(seq) {
          const [row] = await bound.scan({ fromSeq: seq, toSeq: seq, lane: bound.lane })
          if (row?.type !== 'x/fixture/deferred-source') throw new Error('missing fixture source')
        },
      })
      if (!queue) throw new Error('missing producer queue')
      return {
        async push(id: string, tool = 'tool_describe', args: Record<string, string> = { name: 'shell' }) {
          const { firstSeq } = await bound.append([
            bound.ev('x/fixture/deferred-source', { id }, { ignorable: true }),
          ])
          return queue.enqueue(
            { id, sessionKey: bound.key, lane: bound.lane, source, sourceSeq: firstSeq, actor, tool, args },
            signal,
          )
        },
        read: (id: string) => queue.read(id, signal),
      }
    }
  }
  return { root, start, open, park, answer, producer, changed }
}
