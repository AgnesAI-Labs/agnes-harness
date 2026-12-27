import { presetDefaults } from '@agnes/core-common/step/preset'
import { MemoryStorage } from '@agnes/core-ledger/log/memory-storage'
import { expect, it, vi } from 'vitest'
import { Kernel } from '../src/kernel.js'
import { ToolRegistry } from '../src/registry/tools.js'
import { continueParked } from '../src/step/parked.js'
import type { SessionImpl } from '../src/step/session.js'
import { defaultLoops } from '../testkit/loops.js'
import { fixture as layeredSession, pins } from './helpers/context-pipeline.js'
import { answerToolDecision } from './helpers/decision.js'
import { fakeProvider, textTurn, toolTurn } from './helpers/fake-provider.js'
import { fakeSeams } from './helpers/fake-seams.js'
import {
  actor,
  noTimers,
  openSession,
  shellTool,
  testFsOps,
  testWorkspaceInvocation,
} from './helpers/open-session.js'

const clock = () => 1_757_203_200_000
const approver = { ...actor, id: 'approver' }
const run = (session: SessionImpl) => session.run({ until: 'turn-end', signal: new AbortController().signal })

function makeKernel(options: Pick<Parameters<typeof Kernel.create>[0], 'storage' | 'seams' | 'provider'>) {
  return Kernel.create({
    loops: defaultLoops(),
    contract: { contract_id: null, parser_version: '1' },
    preset: presetDefaults(),
    fsOps: testFsOps(),
    netFetch: async () => new Response(''),
    timers: noTimers,
    clock,
    ...options,
  })
}

it.each(['approved', 'rejected', 'settled', 'two sources', 'no sources', 'unrelated inbox'] as const)(
  'opens the ordinary history with %s lineage only when safe',
  async (mode) => {
    const execute = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'ran' }] }))
    const tool = shellTool(execute)
    const source = { source: 'test', trust: 'builtin' } as const
    const registry = new ToolRegistry()
    registry.add(tool, source)
    const seams = fakeSeams({
      approval: {
        ask: async () => ({ ticket: 'synthetic', expiresAt: new Date(clock() + 1000).toISOString() }),
      },
    })
    const h = await openSession({
      registry,
      seams,
      clock,
      provider: fakeProvider([toolTurn('shell', {}), textTurn('finished')]),
    })
    const { rows, opCells } = await (async () => {
      try {
        await h.session.enqueue('next-turn', {
          actor: { ...actor, attrs: { unattendedApproval: 'notify' } },
          origin: 'system',
          content: [{ type: 'text', text: 'park' }],
        })
        expect((await run(h.session)).reason).toBe('parked')
        const answer = await answerToolDecision(
          h.session,
          1,
          mode === 'rejected' || mode === 'settled' ? 'rejected' : 'allowed-once',
          approver,
        )
        if (mode === 'unrelated inbox')
          await h.session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'unrelated' }] })
        expect(await continueParked(h.session)).toBe('opened')
        const startSeq = h.session.op()?.meta.triggerSeq
        const [decision] = await h.session.decisions.list()
        if (mode === 'rejected' || mode === 'settled')
          expect(decision?.consumption).toMatchObject({ effectId: null })
        if (mode === 'settled') expect((await run(h.session)).reason).toBe('completed')
        const rows = await h.log.scan({ toSeq: h.log.lastSeq })
        const start = rows.find((row) => row.seq === startSeq)
        if (start?.type !== 'turn/start' || !start.sourceEventSeqs) throw new Error('missing continuation')
        expect(start.sourceEventSeqs).toHaveLength(2)
        // Only the continuation lineage is synthetic. Requests, answers, results and the op are ordinary.
        if (mode === 'approved' || mode === 'rejected' || mode === 'settled') {
          start.sourceEventSeqs = [...start.sourceEventSeqs, answer.seq]
        } else if (mode === 'no sources') {
          delete start.sourceEventSeqs
        } else if (mode === 'unrelated inbox') {
          const inbox = rows.find((row) => row.type === 'inbox' && row.seq > answer.seq)
          if (!inbox) throw new Error('missing unrelated inbox row')
          start.sourceEventSeqs = [...start.sourceEventSeqs, inbox.seq]
        }
        return { rows, opCells: h.log.allRegisters().filter((row) => row.register === 'op.state') }
      } finally {
        await h.session.close()
      }
    })()

    const storage = MemoryStorage.fromEvents(h.session.key, rows, { opCells })
    const provider = fakeProvider([textTurn('resumed')])
    const kernel = makeKernel({ storage, seams, provider })
    kernel.tools.add(tool, source)
    const open = (writerRunId: string) =>
      kernel.session(h.session.key, {
        actor,
        resolvedProfileHash: null,
        cwd: '/w',
        writerRunId,
        workspaceInvocation: testWorkspaceInvocation(testFsOps(), seams),
      })
    try {
      if (mode === 'approved' || mode === 'rejected') {
        for (const writer of ['first-reopen', 'second-reopen']) {
          await expect(open(writer).then(() => 'opened')).rejects.toMatchObject({
            code: 'E_UNSUPPORTED',
            detail: { reason: 'retired-approval-continuation' },
          })
          expect(await storage.scan(h.session.key, { limit: 1000 })).toEqual(rows)
        }
        expect(provider.calls).toBe(0)
        expect(execute).not.toHaveBeenCalled()
      } else {
        const reopened = await open('ordinary-reopen')
        await reopened.resume()
        expect((await run(reopened)).reason).toBe('completed')
        if (mode === 'settled') {
          expect(await storage.scan(h.session.key, { limit: 1000 })).toEqual(rows)
          expect(provider.calls).toBe(0)
          await reopened.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'new work' }] })
          expect((await run(reopened)).reason).toBe('completed')
          expect(provider.calls).toBe(1)
          expect(execute).not.toHaveBeenCalled()
        } else {
          expect(provider.calls).toBe(1)
          expect(execute).toHaveBeenCalledTimes(1)
        }
      }
    } finally {
      await kernel.close()
    }
  },
)

it('refuses before scheduling pending receipts on the layered SQLite ledger', async () => {
  const seams = fakeSeams({
    approval: {
      ask: async () => ({ ticket: 'synthetic', expiresAt: new Date(clock() + 1000).toISOString() }),
    },
  })
  const { session, log, provider } = await layeredSession([toolTurn('shell', {})], {
    tool: shellTool(),
    deps: { seams, clock },
  })
  await session.enqueue('next-turn', {
    actor: { ...actor, attrs: { unattendedApproval: 'notify' } },
    origin: 'system',
    content: [{ type: 'text', text: 'park' }],
  })
  expect((await run(session)).reason).toBe('parked')
  const answer = await answerToolDecision(session, 1, 'rejected', approver)
  const append = log.append.bind(log)
  const write = vi.spyOn(log, 'append').mockImplementationOnce((rows, options) => {
    const start = rows.find((row) => row.type === 'turn/start')
    if (!start?.sourceEventSeqs) throw new Error('missing ordinary continuation sources')
    start.sourceEventSeqs = [...start.sourceEventSeqs, answer.seq]
    return append(rows, options)
  })
  try {
    expect(await continueParked(session)).toBe('opened')
  } finally {
    write.mockRestore()
  }
  expect((await session.decisions.list())[0]?.consumption).toMatchObject({ effectId: null })
  const rows = await log.scan({ toSeq: log.lastSeq })
  await session.close()

  const receiptWatermark = vi.fn(() => 1)
  const sideCallQuota = Object.assign(async () => undefined, {
    receiptWatermark,
    pendingReceiptEffects: () => ['pending-receipt'],
    readReceipts: () => [],
  })
  const storage = log.storage
  const kernel = makeKernel({ storage, seams, provider })
  try {
    for (const writerRunId of ['first-sqlite-reopen', 'second-sqlite-reopen']) {
      const open = kernel.session(session.key, {
        actor,
        resolvedProfileHash: null,
        cwd: '/w',
        writerRunId,
        context: { pins, ports: () => ({ sideCallQuota }) },
      })
      await expect(open.then(() => 'opened')).rejects.toMatchObject({
        code: 'E_UNSUPPORTED',
        detail: { reason: 'retired-approval-continuation' },
      })
      expect(await storage.scan(session.key, { limit: 1000 })).toEqual(rows)
    }
    expect(receiptWatermark).not.toHaveBeenCalled()
  } finally {
    await kernel.close()
  }
})
