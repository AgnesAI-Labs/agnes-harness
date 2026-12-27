import { hostPortRequest } from '@agnes/core'
import { presetDefaults } from '@agnes/core-common/step/preset'
import { MemoryStorage } from '@agnes/core-ledger/log/memory-storage'
import type { ToolContext } from '@agnes/extension-api'
import { Type } from '@sinclair/typebox'
import { describe, expect, it } from 'vitest'
import { ToolRegistry } from '../src/registry/tools.js'
import { fakeProvider, type Script, sent, textTurn, usage } from './helpers/fake-provider.js'
import { fakeSeams } from './helpers/fake-seams.js'
import { actor, openSession, testFsOps } from './helpers/open-session.js'

type Run = (
  args: { action: string },
  ctx: ToolContext,
) => Promise<{ content: Array<{ type: 'text'; text: string }> }>

// A never-replay tool that asks nobody before it runs: what mcp_manage is.
const remoteTool = (run: Run) =>
  ({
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
    execute: run,
  }) as never

const calls = (...actions: string[]): Script => [
  sent(),
  ...actions.map((action, ordinal) => ({
    type: 'toolcall_end' as const,
    call: { toolUseId: '', name: 'remote_action', args: { action } as never, ordinal },
    via: 'native' as const,
  })),
  usage(),
  { type: 'done', reason: 'toolUse' },
]

const daemonRefusal = (error: unknown) =>
  (error as { code?: unknown })?.code === 'INVALID_PARAMS'
    ? { code: 'INVALID_PARAMS', message: 'remote_action refused the request before changing anything' }
    : undefined

/** The default preset refuses an approval nobody answers in an unattended turn; `park` is a preset that parks it. */
const presetFor = (unattended?: 'refuse' | 'park') => {
  const preset = presetDefaults()
  if (unattended === 'park') preset.approval.onUnavailable = 'park'
  return preset
}

async function open(
  run: Run,
  script: Script,
  ask?: Parameters<typeof fakeSeams>[0],
  options: Pick<Parameters<typeof openSession>[0], 'fsOps'> & {
    unattended?: 'refuse' | 'park'
    kind?: 'follow_up'
  } = {},
) {
  const registry = new ToolRegistry()
  registry.add(remoteTool(run), { source: 's', trust: 'builtin' })
  const deps = {
    provider: fakeProvider([script, textTurn('done')]),
    registry,
    seams: fakeSeams(ask),
    preset: presetFor(options.unattended),
    ...(options.fsOps ? { fsOps: options.fsOps } : {}),
  }
  const s = await openSession(deps)
  await s.session.enqueue('next-turn', {
    content: [{ type: 'text', text: 'go' }],
    actor: options.unattended ? { ...actor, attrs: { interaction: 'unattended' } } : actor,
    ...(options.kind ? { kind: options.kind } : {}),
  })
  await s.session.acceptInput()
  const fromSeq = s.log.lastSeq + 1
  await s.session.runInference()
  return { ...s, fromSeq }
}
const results = async (s: Awaited<ReturnType<typeof open>>) =>
  (await s.log.scan({ type: 'tool/result', fromSeq: s.fromSeq, limit: 20 })).map(
    (row) => row.data as { code?: string; isError?: boolean; content: Array<{ text: string }> },
  )
const reconciliations = async (s: Awaited<ReturnType<typeof open>>) =>
  (await s.session.decisions.list()).filter((value) => value.request.spec.purpose === 'unknown-outcome')

describe('a refusal proved before any effect is a definite failure', () => {
  it.each(['clean', 'forged', 'prior-write'] as const)(
    'settles a %s refusal using only owned proof',
    async (mode) => {
      const writes: Array<[string, string]> = []
      const s = await open(
        async (_args, ctx) => {
          if (mode === 'forged')
            throw Object.assign(new Error('bad'), { code: 'INVALID_PARAMS', effect: 'none' })
          if (mode === 'prior-write') await ctx.fs.write('note.txt', 'x')
          return hostPortRequest(ctx, () => Promise.reject({ code: 'INVALID_PARAMS' }), daemonRefusal)
        },
        calls('status'),
        // Even a pending delivery channel must never be called after an effect.
        { approval: { ask: async () => ({ ticket: 'T1', expiresAt: '2099-01-01T00:00:00Z' }) } },
        {
          fsOps: {
            ...testFsOps(),
            write: async (path, content) => {
              writes.push([path, String(content)])
            },
          },
        },
      )
      const safe = mode === 'clean'
      try {
        const outcome = await s.session.runToolsPhase()
        const [result] = await results(s)
        expect(result).toMatchObject({
          isError: true,
          code: safe ? 'TOOL_REJECTED_BEFORE_EFFECT' : 'TOOL_OUTCOME_UNKNOWN',
        })
        if (safe) {
          expect(result).toMatchObject({ structured: { code: 'INVALID_PARAMS', effect: 'none' } })
          expect(result?.content[0]?.text).toContain('refused the request before changing anything')
          expect(
            await s.session.run({ until: 'turn-end', signal: new AbortController().signal }),
          ).toMatchObject({ reason: 'completed' })
        } else {
          expect(result).not.toHaveProperty('structured.effect', 'none')
          expect(outcome.phase).toBe('checkpoint')
          expect(
            (await s.session.run({ until: 'turn-end', signal: new AbortController().signal })).reason,
          ).toBe('completed')
        }
        expect(await reconciliations(s)).toHaveLength(0)
        const intent = (await s.log.scan({ type: 'effect/intent', fromSeq: s.fromSeq, limit: 10 })).find(
          (row) => (row.data as { tool?: { name: string } }).tool?.name === 'remote_action',
        )
        if (!intent) throw new Error('remote_action effect intent was not committed')
        const effectId = (intent.data as { effectId: string }).effectId
        const settlement = (await s.log.scan({ type: 'effect/settled', fromSeq: s.fromSeq, limit: 10 })).find(
          (row) => (row.data as { effectId: string }).effectId === effectId,
        )
        expect(settlement?.data).toMatchObject({ outcome: safe ? 'error' : 'unknown' })
        expect(writes).toEqual(mode === 'prior-write' ? [['note.txt', 'x']] : [])
        expect(s.session.pendingEffects()).toEqual([])
        expect(s.session.state.openStep.size).toBe(0)
      } finally {
        await s.session.close()
      }
    },
  )
})

describe('unconfirmed effects do not request a verdict', () => {
  it.each(['attended', 'refuse', 'park'] as const)(
    'returns control to the model without asking (%s)',
    async (mode) => {
      const attempts: string[] = []
      let asked = 0
      const s = await open(
        async ({ action }) => {
          attempts.push(action)
          if (action === 'status') throw Error('lost after send')
          return { content: [{ type: 'text', text: 'listed' }] }
        },
        calls('status', 'list'),
        {
          approval: {
            ask: async () => {
              asked++
              return 'unavailable' as const
            },
          },
        },
        mode === 'attended' ? {} : { unattended: mode },
      )
      try {
        expect((await s.session.runToolsPhase()).phase).toBe('checkpoint')
        const [status, list] = await results(s)
        expect(status).toMatchObject({ code: 'TOOL_OUTCOME_UNKNOWN', isError: true })
        expect(status?.content[0]?.text).toContain('the outcome of remote_action is unknown')
        expect(status?.content[0]?.text).not.toMatch(/user confirmed|ask the user/i)
        expect(list?.content[0]?.text).toBe('listed')
        expect(attempts).toEqual(['status', 'list'])
        expect(asked).toBe(0)
        expect(await reconciliations(s)).toEqual([])
        expect(await s.log.scan({ type: 'x/core/unknown-outcome', limit: 1 })).toEqual([])
      } finally {
        await s.session.close()
      }
    },
  )

  it.each(['refuse', 'park'] as const)(
    'recovers an unattended follow-up without replay or a decision (%s)',
    async (unattended) => {
      let ran = 0
      let entered!: () => void
      const inFlight = new Promise<void>((resolve) => {
        entered = resolve
      })
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      const first = await open(
        async () => {
          ran++
          entered()
          await gate
          return { content: [{ type: 'text', text: 'pushed' }] }
        },
        calls('push'),
        undefined,
        { unattended, kind: 'follow_up' },
      )
      const stuck = first.session.runToolsPhase().catch(() => undefined)
      await inFlight
      expect(first.session.op()?.phase).toMatchObject({
        batch: { calls: [expect.objectContaining({ dispatchPhase: 'may_have_sent' })] },
      })
      await first.log.close()
      release()
      await stuck
      const registry = new ToolRegistry()
      registry.add(
        remoteTool(async () => {
          ran++
          return { content: [{ type: 'text', text: 'must not run' }] }
        }),
        { source: 's', trust: 'builtin' },
      )
      const reopened = await openSession({
        provider: fakeProvider([textTurn('checked the remote before going on')]),
        registry,
        storage: first.storage,
        preset: presetFor(unattended),
        seams: fakeSeams({ approval: { ask: async () => 'unavailable' as const } }),
      })
      const s = { ...reopened, fromSeq: first.fromSeq }
      try {
        expect((await s.session.resume()).actions).toEqual([
          { effectId: expect.any(String), action: 'unknown' },
        ])
        expect(ran).toBe(1)
        const [status] = await results(s)
        expect(status).toMatchObject({ code: 'TOOL_OUTCOME_UNKNOWN', isError: true })
        expect(status?.content[0]?.text).toBe(
          'the outcome of remote_action is unknown: the process stopped before settlement',
        )
        const ends = async () =>
          (await s.log.scan({ type: 'turn/end', fromSeq: s.fromSeq, limit: 5 })).map(
            (row) => (row.data as { reason: string }).reason,
          )
        expect(await reconciliations(s)).toEqual([])
        expect(await ends()).toEqual([])
        expect(
          (await s.session.run({ until: 'turn-end', signal: new AbortController().signal })).reason,
        ).toBe('completed')
        expect(await ends()).toEqual(['completed'])
        expect(ran).toBe(1)
      } finally {
        await s.session.close()
      }
    },
  )

  it.each([false, true])(
    'persists automatic settlement and respects historical format checks (retired review=%s)',
    async (legacyReview) => {
      let ran = 0
      const s = await open(
        async (args) => {
          if (args.action === 'status') throw new Error('lost after send')
          ran++
          return { content: [{ type: 'text', text: 'listed' }] }
        },
        calls('status', 'list'),
        { approval: { ask: async () => ({ ticket: 'T1', expiresAt: '2099-01-01T00:00:00Z' }) } },
      )
      if (legacyReview)
        await s.session.append([
          s.session.ev(
            'x/core/completion-gate',
            {
              diagnostic: 'completion_gate_contract_review',
              status: 'ran',
            },
            { ignorable: true },
          ),
        ])
      const checkRestore = async (refused: boolean) => {
        const rows = await s.log.scan({ limit: 1000 })
        const storage = MemoryStorage.fromEvents('k', rows, {
          opCells: s.log.allRegisters().filter((row) => row.register === 'op.state'),
        })
        const provider = fakeProvider([textTurn('never called by open')])
        if (refused) {
          await expect(openSession({ storage, provider })).rejects.toMatchObject({ code: 'E_UNSUPPORTED' })
          expect(await storage.scan('k', { limit: 1000 })).toEqual(rows)
        } else {
          const restored = await openSession({ storage, provider })
          await restored.session.close()
        }
        expect(provider.calls).toBe(0)
      }
      expect((await s.session.runToolsPhase()).phase).toBe('checkpoint')
      const [status, list] = await results(s)
      expect(status).toMatchObject({ code: 'TOOL_OUTCOME_UNKNOWN' })
      expect(list?.content[0]?.text).toBe('listed')
      expect(ran).toBe(1)
      expect(await reconciliations(s)).toEqual([])
      await checkRestore(legacyReview)
      expect((await s.session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
        'completed',
      )
      await checkRestore(false)
      await s.session.close()
    },
  )
})
