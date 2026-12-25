import { MemoryStorage } from '@agnes/core-ledger/log/memory-storage'
import { Type } from '@sinclair/typebox'
import { expect, it } from 'vitest'
import { ToolRegistry } from '../src/registry/tools.js'
import { fakeProvider, type Script, sent, textTurn, usage } from './helpers/fake-provider.js'
import { fakeSeams } from './helpers/fake-seams.js'
import { actor, openSession } from './helpers/open-session.js'

// A later user message is neither a receipt nor authority to replay this call.
const call: Script = [
  sent(),
  {
    type: 'toolcall_end',
    call: { toolUseId: '', name: 'remote_action', args: { action: 'install' } as never, ordinal: 0 },
    via: 'native',
  },
  usage(),
  { type: 'done', reason: 'toolUse' },
]

function tools(counter: { runs: number }) {
  const registry = new ToolRegistry()
  registry.add(
    {
      name: 'remote_action',
      description: 'remote action',
      parameters: Type.Object({ action: Type.String() }),
      meta: {
        isReadOnly: false,
        isDestructive: false,
        isConcurrencySafe: false,
        isOpenWorld: false,
        replay: 'never' as const,
        costHint: {},
        deferLoading: false,
        requiresApproval: 'never' as const,
      },
      execute: async () => {
        counter.runs++
        throw new Error('connection lost after send')
      },
    } as never,
    { source: 's', trust: 'builtin' },
  )
  return registry
}
const open = { approval: { ask: async () => ({ ticket: 'T1', expiresAt: '2099-01-01T00:00:00Z' }) } }
const run = (session: Awaited<ReturnType<typeof openSession>>['session']) =>
  session.run({ until: 'turn-end', signal: new AbortController().signal })

it.each(['it ran', 'it did not run', 'unrelated message'])(
  'ignores a late message as dispatch evidence after restart (%s)',
  async (text) => {
    const counter = { runs: 0 }
    const first = await openSession({
      registry: tools(counter),
      provider: fakeProvider([call, textTurn('done')]),
      seams: fakeSeams(open),
    })
    await first.session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'install it' }] })
    expect((await run(first.session)).reason).toBe('completed')
    expect(await first.session.decisions.list()).toEqual([])
    const rows = structuredClone(await first.log.scan({ fromSeq: 1, toSeq: first.log.lastSeq, limit: 10000 }))
    await first.session.close()
    const provider = fakeProvider([call, textTurn('done')])
    const reopened = await openSession({
      storage: MemoryStorage.fromEvents('k', rows),
      provider,
      registry: tools(counter),
      seams: fakeSeams(open),
      writerRunId: 'after-restart',
    })
    try {
      await reopened.session.resume()
      await reopened.session.enqueue('next-turn', { actor, content: [{ type: 'text', text }] })
      expect((await run(reopened.session)).reason).toBe('completed')
      expect(counter.runs).toBe(1)
      expect(provider.calls).toBe(2)
      expect(
        (await reopened.log.scan({ type: 'tool/result', limit: 10 })).map(
          (row) => (row.data as { code: string }).code,
        ),
      ).toEqual(['TOOL_OUTCOME_UNKNOWN', 'E_VERIFICATION_REQUIRED'])
      expect(
        (await reopened.log.scan({ type: 'turn/start', limit: 10 })).filter(
          (row) => (row.data as { trigger?: string }).trigger === 'approval-resume',
        ),
      ).toHaveLength(0)
      expect(await reopened.session.decisions.list()).toEqual([])
    } finally {
      await reopened.session.close()
    }
  },
)
