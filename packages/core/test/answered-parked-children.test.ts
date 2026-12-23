import { presetDefaults } from '@agnes/core-common/step/preset'
import { MemoryStorage } from '@agnes/core-ledger/log/memory-storage'
import type { Inbox } from '@agnes/core-ledger/reduce/shapes'
import type { ToolContext } from '@agnes/extension-api'
import type { SystemInput } from '@agnes/protocol'
import { expect, it, vi } from 'vitest'
import type { ChildRolePort } from '../src/child/roles.js'
import { Kernel } from '../src/kernel.js'
import { runAnsweredParkedCall } from '../src/step/answered-parked-run.js'
import { defaultLoops } from '../testkit/loops.js'
import { model } from './helpers/child-traces.js'
import { answerToolDecision } from './helpers/decision.js'
import { fakeProvider, textTurn, toolTurn } from './helpers/fake-provider.js'
import { fakeSeams } from './helpers/fake-seams.js'
import { actor, noTimers, shellTool, testFsOps, testWorkspaceInvocation } from './helpers/open-session.js'

const clock = () => 1_757_203_200_000
const options = { actor, resolvedProfileHash: 'synthetic-child-recovery', cwd: '/w' }
const role = { ref: '@fixture/roles#reader', title: { en: 'Reader' } }
const approver = { ...actor, id: 'approver' }
const signal = () => new AbortController().signal

it.each(['first dispatch', 'cold recovery', 'pause recovery'] as const)(
  'isolates unrelated role work during explicit %s and recovers it on a later turn',
  async (mode) => {
    const storage = new MemoryStorage()
    const seams = fakeSeams({
      approval: {
        ask: async () => ({ ticket: 'synthetic', expiresAt: new Date(clock() + 1000).toISOString() }),
      },
    })
    const common = {
      loops: defaultLoops(),
      storage,
      seams,
      contract: { contract_id: null, parser_version: '1' },
      preset: { ...presetDefaults(), treeBudgetCredits: 100, generationLimit: 2, maxFanOut: 4 },
      fsOps: testFsOps(),
      netFetch: async () => new Response(''),
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      timers: noTimers,
      clock,
    }
    let requiredKey = ''
    const execute = vi.fn(async (_args: unknown, ctx: ToolContext) => {
      const resumed = await ctx.subagent.resume(requiredKey)
      return { content: [{ type: 'text' as const, text: resumed.childKey }] }
    })
    const kernels: Kernel[] = []
    async function open(writerRunId: string, initial = false) {
      const childKernel = Kernel.create({
        ...common,
        provider: Object.assign(fakeProvider([textTurn('role finished')]), { models: () => [model()] }),
      })
      const openChild: NonNullable<ChildRolePort['reopen']> = (key, opts) =>
        childKernel.session(key, { ...options, ...opts })
      const parentKernel = Kernel.create({
        ...common,
        provider: Object.assign(
          fakeProvider(initial ? [toolTurn('shell', {})] : [textTurn('parent finished')]),
          { models: () => [model()] },
        ),
        childRoles: {
          list: async () => [role],
          resolve: async (parent) => ({
            role,
            open: (key, opts) =>
              openChild(key, {
                ...opts,
                roleDelegation: {
                  role,
                  parentKey: parent.key,
                  actor,
                  tools: [],
                  generationLimit: 2,
                  maxFanOut: 4,
                  permission: 'read-only',
                  approvalPolicy: 'never',
                  parentPolicy: 'default',
                  parentTainted: false,
                  sandboxRequired: true,
                  filesystem: seams.sandbox.fsPolicy(),
                },
              }),
          }),
          reopen: openChild,
        },
      })
      kernels.push(childKernel, parentKernel)
      parentKernel.tools.add(shellTool(execute), { source: 'fixture', trust: 'builtin' })
      const parent = await parentKernel.session('parent', {
        ...options,
        writerRunId,
        workspaceInvocation: testWorkspaceInvocation(common.fsOps, seams),
      })
      return { parent, childKernel }
    }
    const run = (parent: Awaited<ReturnType<typeof open>>['parent']) =>
      parent.run({ until: 'idle', signal: signal() })
    try {
      const first = await open('initial', true)
      await first.parent.enqueue('next-turn', {
        actor: { ...actor, attrs: { unattendedApproval: 'notify' } },
        origin: 'system',
        content: [{ type: 'text', text: 'park the synthetic tool' }],
      })
      expect((await run(first.parent)).reason).toBe('parked')
      const receipt = await answerToolDecision(first.parent, 1, 'allowed-once', approver)
      const ref = (await first.parent.projectUI()).opState?.parked?.decisionRef
      if (!ref) throw new Error('missing synthetic tool decision')
      const claim = { ref, receipt, actor: approver, signal: signal() }
      const dispatch = { async ready() {}, admitted() {} }
      const children = first.parent.d.children
      const create = children.createWithKind
      if (!create) throw new Error('missing kernel child factory')
      const spawn = (input: string) =>
        create.call(children, 'spawn', {
          parent: first.parent.key,
          cwd: '/w',
          input,
          parentEffectId: 'earlier-role-work',
          role: role.ref,
          resident: true,
        })
      const required = await spawn('required role work')
      requiredKey = required.key
      const unrelated = await spawn('unrelated role work')
      // Release the crashed writers. Session close would explicitly stop the admitted children.
      for (const key of [requiredKey, unrelated.key]) {
        const child = first.childKernel.get(key)
        if (!child) throw new Error('missing admitted role session')
        await child.d.log.close()
      }
      await first.parent.d.log.close()

      let { parent } = await open('dispatch')
      function fromUnrelated(input?: SystemInput) {
        if (input?.source !== 'agnes/child') return false
        const data = input.data as { childKey?: string; children?: Array<{ childKey: string }> }
        return (
          data.childKey === unrelated.key || data.children?.some(({ childKey }) => childKey === unrelated.key)
        )
      }
      const notices = () =>
        ((parent.latest('inbox') as Inbox | undefined)?.items ?? []).filter((item) =>
          fromUnrelated(item.system),
        )
      const delivered = async () =>
        (await parent.scan({ type: 'user/message', limit: 100 })).filter((row) =>
          fromUnrelated((row.data as { system?: SystemInput }).system),
        )
      const childRows = () => storage.scan(unrelated.key, { limit: 100 })
      const before = await storage.lookupByKey(unrelated.key)
      const beforeRows = await childRows()
      expect(before).toMatchObject({ state: 'ready', creationPhase: 'committed' })
      const expectUnrelatedUntouched = async () => {
        expect(await storage.lookupByKey(unrelated.key)).toEqual(before)
        expect(await childRows()).toEqual(beforeRows)
        expect(notices()).toEqual([])
        expect(await delivered()).toEqual([])
      }
      async function expectCompleted(outcome: Awaited<ReturnType<typeof run>>) {
        await expectUnrelatedUntouched()
        expect(outcome.reason).toBe('completed')
      }
      if (mode === 'first dispatch') {
        await expectCompleted(await runAnsweredParkedCall(parent, claim, dispatch))
      } else {
        const commit = storage.commit.bind(storage)
        const write = vi.spyOn(storage, 'commit').mockImplementationOnce(async (key, tx) => {
          await commit(key, tx)
          throw new Error('synthetic lost admission receipt')
        })
        try {
          await expect(runAnsweredParkedCall(parent, claim, dispatch)).rejects.toThrow(
            'synthetic lost admission receipt',
          )
        } finally {
          write.mockRestore()
        }
        await parent.d.log.close()
        parent = (await open('recovery')).parent
        if (mode === 'pause recovery') {
          await parent.controls.apply('pause', actor, 'synthetic-pause')
          await parent.d.log.close()
          parent = (await open('paused-recovery')).parent
        }
        await parent.resume()
        if (mode === 'pause recovery') {
          expect((await run(parent)).reason).toBe('parked')
          await expectUnrelatedUntouched()
          await parent.controls.apply('resume', actor, 'synthetic-resume')
        }
        await expectCompleted(await run(parent))
      }
      expect(execute).toHaveBeenCalledTimes(1)
      const results = await parent.scan({ type: 'tool/result', limit: 10 })
      expect(results).toMatchObject([{ data: { content: [{ type: 'text', text: requiredKey }] } }])
      await vi.waitFor(async () =>
        expect(await storage.scan(requiredKey, { type: 'turn/end', limit: 10 })).toMatchObject([
          { data: { reason: 'completed' } },
        ]),
      )

      await parent.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'ordinary work' }] })
      expect((await run(parent)).reason).toBe('completed')
      await vi.waitFor(async () => expect(notices().length + (await delivered()).length).toBe(1))
      expect((await run(parent)).reason).toBe('completed')
      expect(notices()).toEqual([])
      expect(await delivered()).toHaveLength(1)
      expect(await storage.scan(unrelated.key, { type: 'turn/end', limit: 10 })).toMatchObject([
        { data: { reason: 'completed' } },
      ])
    } finally {
      for (const kernel of kernels.reverse()) await kernel.close()
    }
  },
)
