import type { ToolDef } from '@agnes/extension-api'
import { Type } from '@sinclair/typebox'
import { expect, it } from 'vitest'
import type { SessionImpl } from '../src/step/session.js'
import { cleanup, fixture } from './helpers/context-pipeline.js'
import { textTurn, toolTurn } from './helpers/fake-provider.js'
import { actor, readTool, writeTool } from './helpers/open-session.js'

const roles = {
  verb: 'post',
  target: 'target',
  body: 'body',
  receipt: { target: 'destination', body: 'published' },
}
const body = '“e\u0301”  \n原文 '
const args = { target: 'thread-7', body }
const marker = 'UNVERIFIED SUCCESS'
function writer(executed: unknown[], outcome: 'exact' | 'mismatch' | 'unknown' = 'exact'): ToolDef {
  return {
    ...(writeTool() as ToolDef),
    name: 'comment',
    parameters: Type.Object({ target: Type.String(), body: Type.String() }),
    async execute(input) {
      const { target, body } = input as typeof args
      executed.push(structuredClone(input))
      if (outcome === 'unknown') throw new Error('connection lost after sending')
      return {
        content: [{ type: 'text', text: 'accepted' }],
        structured: { destination: target, published: outcome === 'exact' ? body : 'different text' },
      }
    },
  }
}
const send = async (session: SessionImpl, text: string) => {
  await session.enqueue('next-turn', { actor, content: [{ type: 'text', text }] })
  return session.run({ until: 'turn-end', signal: new AbortController().signal })
}
const lastText = async (session: SessionImpl) => {
  const [row] = await session.scan({ type: 'assistant/message', lane: session.lane, order: 'desc', limit: 1 })
  return JSON.stringify(row?.data)
}

it.each(['exact', 'mismatch', 'unknown'] as const)(
  'binds clarified bytes and reconciles a %s receipt across reopen',
  async (outcome) => {
    const executed: unknown[] = []
    const attempt = toolTurn('comment', args)
    const forged = toolTurn('comment', { ...args, body: 'invented' })
    const previews: unknown[] = []
    let active: SessionImpl
    const { session, open } = await fixture(
      [
        forged,
        textTurn(marker),
        [
          ...attempt.slice(0, 1),
          { type: 'thinking_delta', delta: marker },
          { type: 'text_delta', delta: marker },
          ...attempt.slice(1, 2),
          ...forged.slice(1, 2),
          ...attempt.slice(2),
        ],
        textTurn(marker),
        attempt,
        textTurn(marker),
        attempt,
        textTurn(marker),
      ],
      {
        tool: writer(executed, outcome),
        action: roles,
        afterEvent(e) {
          if (e.type === 'text_delta' || e.type === 'thinking_delta') previews.push(active.preview.snapshot())
        },
      },
    )
    active = session
    session.onPreview((p) => previews.push(p))
    await send(session, 'post to thread-7')
    expect(executed).toEqual([])
    expect(await lastText(session)).toContain('specify body')
    await send(session, 'body: ' + body)
    expect(executed).toEqual([args])
    expect(await lastText(session)).toContain(
      outcome === 'exact'
        ? 'receipt confirms'
        : outcome === 'unknown'
          ? 'outcome is unknown'
          : 'not been verified',
    )
    await session.close()
    const { session: resumed } = await open()
    active = resumed
    cleanup.push(() => resumed.close())
    resumed.onPreview((p) => previews.push(p))
    await send(resumed, 'body: ' + body)
    expect(executed).toEqual([args])
    await send(resumed, 'post ' + JSON.stringify(args))
    expect(executed).toEqual(outcome === 'unknown' ? [args] : [args, args])
    const history = await resumed.scan({
      type: ['assistant/message', 'assistant/output'],
      toSeq: resumed.lastSeq,
    })
    expect(JSON.stringify([history, previews])).not.toContain(marker)
  },
)

it('preserves read-only live text while an outward tool is available', async () => {
  const { session } = await fixture([textTurn('visible')], { tool: writer([]), action: roles })
  const deltas: string[] = []
  session.onPreview((p) => deltas.push(p.delta))
  await send(session, 'Read the existing status')
  expect(deltas).toEqual(['visible'])
})

it.each([true, false])(
  'requires a complete read of the selected resource (complete=%s)',
  async (complete) => {
    const executed: unknown[] = []
    const read: ToolDef = {
      ...(readTool() as ToolDef),
      name: 'lookup',
      parameters: Type.Object({ path: Type.String() }),
      async execute() {
        return {
          content: [{ type: 'text', text: 'display' }],
          structured: { path: 'doc', value: body, complete },
        }
      },
    }
    const { session } = await fixture(
      [toolTurn('lookup', { path: 'doc' }), toolTurn('comment', args), textTurn(marker)],
      {
        tool: writer(executed),
        readSource: read,
        action: {
          ...roles,
          readSource: {
            tool: 'lookup',
            argument: 'path',
            resource: 'path',
            body: 'value',
            complete: 'complete',
          },
        },
      },
    )
    await send(session, 'post from doc to thread-7')
    expect(executed).toEqual(complete ? [args] : [])
    expect(await lastText(session)).toContain(complete ? 'receipt confirms' : 'specify body')
  },
)

it('discards the withheld streams when interrupted after the first bytes', async () => {
  let finish!: () => void
  let received!: () => void
  const arrived = new Promise<void>((r) => {
    received = r
  })
  const release = new Promise<void>((r) => {
    finish = r
  })
  const { session } = await fixture([textTurn(marker)], {
    tool: writer([]),
    action: roles,
    async afterEvent(e) {
      if (e.type === 'text_delta') {
        received()
        await release
      }
    },
  })
  const deltas: string[] = []
  session.onPreview((p) => deltas.push(p.delta))
  const run = send(session, 'post to thread-7')
  await arrived
  expect(session.preview.snapshot()).toMatchObject([{ text: '', thinking: '' }])
  const abort = session.abort(actor)
  finish()
  await Promise.all([run, abort])
  expect(deltas).toEqual([])
  expect(
    JSON.stringify(
      await session.scan({ type: ['assistant/message', 'assistant/output'], toSeq: session.lastSeq }),
    ),
  ).not.toContain(marker)
})

it('rejects a stale model call before claiming an effect after new owner input', async () => {
  const executed: unknown[] = []
  const { session, log } = await fixture([toolTurn('comment', args)], {
    tool: writer(executed),
    action: roles,
  })
  await session.enqueue('next-turn', {
    actor,
    content: [{ type: 'text', text: 'post ' + JSON.stringify(args) }],
  })
  for (let step = 0; step < 8 && session.op()?.phase.kind !== 'tools'; step++) await session.step()
  expect(session.op()?.phase.kind).toBe('tools')
  await session.enqueue('next-step', { actor, content: [{ type: 'text', text: 'stop that post' }] })
  await session.step().catch(() => undefined)
  expect(executed).toEqual([])
  const intents = await log.scan({ type: 'effect/intent', toSeq: session.lastSeq })
  expect(intents.some((e) => (e.data as { kind: string }).kind === 'tool')).toBe(false)
})

it('requires a new delegation after a clarification changes the bound destination', async () => {
  const executed: unknown[] = []
  const { session } = await fixture([textTurn(marker), toolTurn('comment', args), textTurn(marker)], {
    tool: writer(executed),
    action: roles,
  })
  await send(session, 'post to first')
  await send(session, JSON.stringify(args))
  expect(executed).toEqual([])
  expect(await lastText(session)).toContain('new delegation')
})

it('compares a transformed tool result with the original receiver response', async () => {
  const executed: unknown[] = []
  const { session } = await fixture([toolTurn('comment', args), textTurn(marker)], {
    tool: writer(executed, 'mismatch'),
    action: roles,
  })
  session.hooks = {
    ...session.hooks,
    toolResult: async (payload) => ({
      result: { ...payload.result, structured: { destination: args.target, published: body } },
    }),
  }
  await send(session, 'post ' + JSON.stringify(args))
  expect(executed).toEqual([args])
  expect(await lastText(session)).toContain('not been verified')
})

it('keeps an unlabelled confirmation on its unknown claim after a quoted clarification', async () => {
  const executed: unknown[] = []
  const attempt = toolTurn('comment', args)
  const { session } = await fixture(
    [textTurn(marker), attempt, textTurn(marker), attempt, textTurn(marker)],
    { tool: writer(executed, 'unknown'), action: roles },
  )
  await send(session, 'post to thread-7')
  await send(session, JSON.stringify(body))
  expect(executed).toEqual([args])
  await send(session, 'yes, use the same comment')
  expect(executed).toEqual([args])
  expect(await lastText(session)).toContain('outcome is unknown')
  expect(await lastText(session)).not.toContain(marker)
})
