import { fileURLToPath } from 'node:url'
import type { Host, HostSession } from '@agnes/host'
import type { Actor } from '@agnes/protocol'
import { describe, expect, it, vi } from 'vitest'
import { openTestHost, say } from '../../daemon-rpc/test/host.js'
import type { WorkerHello } from '../src/supervisor/frames.js'
import { encodeFrame, FrameTooLarge, InvalidFrame, JsonlDecoder } from '../src/supervisor/framing.js'
import { RemoteSession } from '../src/supervisor/remote-session.js'
import { handleCommand } from '../src/worker/commands.js'

const actor: Actor = { id: 'u', org: 'local', role: 'owner', deptPath: [], attrs: {} }
type CommandFrame = Parameters<typeof handleCommand>[1]

describe('worker command dispatch against a real host+session', () => {
  it('reads tool detail through the worker command boundary in bounded pages', async () => {
    const t = await openTestHost()
    try {
      const session = await t.host.createSession({ cwd: t.dataDir })
      const appended = await session.append([
        session.ev('turn/start', { turn: 1, trigger: 'prompt' }),
        session.ev('step/start', { turn: 1, step: 1 }),
        session.ev('tool/call', { toolUseId: 'detail', name: 'read', args: { path: 'full' }, ordinal: 0 }),
        session.ev('tool/result', {
          toolUseId: 'detail',
          content: [{ type: 'text', text: 'full result'.repeat(200) }],
          isError: false,
          enforcement: { level: 'full', scope: [] },
          authz: { decisionId: 'd' },
        }),
        session.ev('step/end', { turn: 1, step: 1 }),
        session.ev('turn/end', { reason: 'completed', lastAssistantSeq: null }),
      ])
      const callSeq = appended.seqs[2] as number
      const resultSeq = appended.seqs[3] as number
      const pieces: Buffer[] = []
      let offset = 0
      for (;;) {
        const reply = (await handleCommand(
          session,
          {
            kind: 'command',
            requestId: String(offset),
            method: 'readToolDetail',
            params: { callSeq, resultSeq, offset, maxBytes: 128 },
          },
          { host: t.host, aborts: new Map() },
        )) as { ok: true; page: { data: string; nextOffset: number | null } }
        expect(reply.ok).toBe(true)
        pieces.push(Buffer.from(reply.page.data, 'base64'))
        if (reply.page.nextOffset === null) break
        offset = reply.page.nextOffset
      }
      const detail = JSON.parse(Buffer.concat(pieces).toString('utf8')) as {
        call: { args: unknown }
        result: { content: unknown }
      }
      expect(detail.call.args).toEqual({ path: 'full' })
      expect(detail.result.content).toEqual([{ type: 'text', text: 'full result'.repeat(200) }])
    } finally {
      await t.close()
    }
  })

  it('reads deliverable sources in the worker and hands the page across the frame unchanged', async () => {
    const t = await openTestHost()
    try {
      const session = await t.host.createSession({ cwd: t.dataDir })
      const structured = {
        deliverables: [],
        laneId: 'main',
        owner: 'agnes/deliverables',
        surfaceId: 'card-p',
      }
      const presented = (toolUseId: string) =>
        session.ev('tool/result', {
          toolUseId,
          content: [{ type: 'text', text: 'Presented' }],
          structured,
          isError: false,
          enforcement: { level: 'full', scope: [] },
          authz: { decisionId: `d-${toolUseId}` },
        })
      const { seqs } = await session.append([
        session.ev('turn/start', { turn: 1, trigger: 'prompt' }),
        session.ev('step/start', { turn: 1, step: 1 }),
        session.ev('tool/call', { toolUseId: 'p', name: 'present', args: { files: [] }, ordinal: 0 }),
        session.ev('tool/call', { toolUseId: 'q', name: 'present', args: { files: [] }, ordinal: 1 }),
        presented('p'),
        presented('q'),
        session.ev('step/end', { turn: 1, step: 1 }),
        session.ev('turn/end', { reason: 'completed', lastAssistantSeq: null }),
      ])
      const link = {
        alive: true,
        async command(method: string, params: Record<string, unknown>) {
          const result = await handleCommand(
            session,
            { kind: 'command', requestId: '1', method: method as 'readDeliverables', params },
            { host: t.host, aborts: new Map() },
          )
          return JSON.parse(encodeFrame({ kind: 'reply', requestId: '1', result }).toString()).result
        },
      }
      const remote = new RemoteSession(session.key, 'writer', 1, link as never, t.dataDir)
      const item = (toolUseId: string, callSeq?: number, resultSeq?: number) => ({
        callSeq,
        resultSeq,
        toolUseId,
        turnId: 'turn:1',
        structured,
      })
      await expect(remote.readDeliverablesPage({ afterSeq: 0, limit: 1 })).resolves.toEqual({
        ok: true,
        page: { upto: seqs[4], items: [item('p', seqs[2], seqs[4])], nextAfterSeq: seqs[4] },
      })
      await expect(remote.readDeliverablesPage({ afterSeq: seqs[4] as number, limit: 100 })).resolves.toEqual(
        {
          ok: true,
          page: { upto: session.lastSeq, items: [item('q', seqs[3], seqs[5])] },
        },
      )
      await expect(remote.readDeliverablesPage({ afterSeq: session.lastSeq + 1, limit: 1 })).resolves.toEqual(
        {
          ok: false,
          reason: 'after-seq-out-of-range',
        },
      )
    } finally {
      await t.close()
    }
  })

  it('reads navigation cards in the worker and hands the page across the frame unchanged', async () => {
    const t = await openTestHost()
    try {
      const session = await t.host.createSession({ cwd: t.dataDir })
      const card = (id: string) => ({
        surface: {
          id,
          revision: 1,
          title: `Card ${id}`,
          placement: { inline: true, workbench: false, preferred: 'inline' },
          components: [
            {
              id: 'detail',
              kind: 'detail-card',
              dataKey: 'summary',
              fields: [{ key: 'status', label: 'Status' }],
            },
          ],
          data: { summary: { status: 'Ready' } },
          actions: [],
        },
        navigation: { label: `Open ${id}`, pageId: 'items.detail', selection: { id } },
      })
      const turn = (turnNumber: number, id: string) => [
        session.ev('turn/start', { turn: turnNumber, trigger: 'prompt' }),
        session.ev(
          'x/core/turn-navigation-card',
          {
            version: 1,
            packageId: '@acme/demo',
            source: { kind: 'tool', toolUseId: `call-${id}`, callSeq: turnNumber },
            card: card(id),
          },
          { origin: 'system', trust: 'trusted', ignorable: true },
        ),
        session.ev('turn/end', { reason: 'completed', lastAssistantSeq: null }),
      ]
      const first = (await session.append(turn(1, 'c1'))).seqs
      const second = (await session.append(turn(2, 'c2'))).seqs
      const link = {
        alive: true,
        async command(method: string, params: Record<string, unknown>) {
          const result = await handleCommand(
            session,
            { kind: 'command', requestId: '1', method: method as 'readNavigationCardsPage', params },
            { host: t.host, aborts: new Map() },
          )
          return JSON.parse(encodeFrame({ kind: 'reply', requestId: '1', result }).toString()).result
        },
      }
      const remote = new RemoteSession(session.key, 'writer', 1, link as never, t.dataDir)
      await expect(remote.readNavigationCardsPage({ afterSeq: 0, limit: 1 })).resolves.toEqual({
        ok: true,
        page: {
          upto: first[2],
          nextAfterSeq: first[2],
          items: [
            {
              seq: first[1],
              completedSeq: first[2],
              turnId: 'turn:1',
              packageId: '@acme/demo',
              source: { kind: 'tool', toolUseId: 'call-c1', callSeq: 1 },
              ...card('c1'),
            },
          ],
        },
      })
      await expect(
        remote.readNavigationCardsPage({ afterSeq: first[2] as number, limit: 100 }),
      ).resolves.toEqual({
        ok: true,
        page: {
          upto: session.lastSeq,
          items: [
            {
              seq: second[1],
              completedSeq: second[2],
              turnId: 'turn:2',
              packageId: '@acme/demo',
              source: { kind: 'tool', toolUseId: 'call-c2', callSeq: 2 },
              ...card('c2'),
            },
          ],
        },
      })
      await expect(
        remote.readNavigationCardsPage({ afterSeq: session.lastSeq + 1, limit: 1 }),
      ).resolves.toEqual({
        ok: false,
        reason: 'after-seq-out-of-range',
      })
    } finally {
      await t.close()
    }
  })

  it('maps enqueue/run/latest/scan and aborts a run by runId', async () => {
    const t = await openTestHost({ script: [say('hi')] })
    const session = await t.host.createSession({ cwd: t.dataDir })
    const aborts = new Map<string, AbortController>()
    const seq = await handleCommand(
      session,
      {
        kind: 'command',
        requestId: '1',
        method: 'enqueue',
        params: {
          target: 'next-turn',
          msg: { content: [{ type: 'text', text: 'hi' }], actor, kind: 'prompt' },
        },
      },
      { host: t.host, aborts },
    )
    expect(typeof seq).toBe('number')
    const queued = (await session.projectUI()).pendingInputs?.[0]
    if (!queued) throw new Error('missing queued input')
    expect(
      await handleCommand(
        session,
        {
          kind: 'command',
          requestId: 'send-now',
          method: 'sendQueuedNow',
          params: { itemId: queued.itemId, actor, admissionId: 'worker-send-now' },
        },
        { host: t.host, aborts },
      ),
    ).toEqual(expect.any(Number))
    const out = (await handleCommand(
      session,
      { kind: 'command', requestId: '2', method: 'run', params: { runId: 'r1', until: 'turn-end' } },
      { host: t.host, aborts },
    )) as { reason: string }
    expect(out.reason).toBe('completed')
    // The AbortController keyed by runId is removed once run() settles, whether or not it was ever
    // aborted - a leaked entry would mean a later 'abort' for a since-reused runId hits a stale
    // controller instead of a no-op.
    expect(aborts.has('r1')).toBe(false)
    const rows = (await handleCommand(
      session,
      { kind: 'command', requestId: '3', method: 'scan', params: { fromSeq: 1, limit: 10 } },
      { host: t.host, aborts },
    )) as unknown[]
    expect(rows.length).toBeGreaterThan(0)
    await expect(
      handleCommand(
        session,
        { kind: 'command', requestId: '4', method: 'bogus' as never, params: {} },
        { host: t.host, aborts },
      ),
    ).rejects.toThrow(/unknown worker method/)
    await t.close()
  })

  it('ends a prompt cancelled while it waits for resource admission as an aborted turn, not a queued leftover', async () => {
    const t = await openTestHost({ script: [say('hi')] })
    const session = await t.host.createSession({ cwd: t.dataDir })
    const aborts = new Map<string, AbortController>()
    // An admission that is held by another run, as during a resource reload.
    const waiters: Array<() => void> = []
    const resources = {
      staleMarks: 0,
      reloadedMarks: 0,
      runAdmissions: { locked: true, waiters, active: 0, idleWaiters: new Set() },
    } as unknown as NonNullable<Parameters<typeof handleCommand>[2]['resources']>
    const ctx = { host: t.host, aborts, resources }
    await handleCommand(
      session,
      {
        kind: 'command',
        requestId: '1',
        method: 'enqueue',
        params: {
          target: 'next-turn',
          msg: { content: [{ type: 'text', text: 'hi' }], actor, kind: 'prompt' },
        },
      },
      ctx,
    )
    const running = handleCommand(
      session,
      { kind: 'command', requestId: '2', method: 'run', params: { runId: 'r3', until: 'turn-end' } },
      ctx,
    )
    aborts.get('r3')?.abort()
    waiters.shift()?.()
    expect(((await running) as { reason: string }).reason).toBe('aborted')

    // The prompt it was sent for must not stay queued to run under whatever is sent next.
    const ends = (await session.scan({ type: 'turn/end', limit: 5 } as never)) as Array<{ data: unknown }>
    expect(ends.map((e) => e.data)).toEqual([expect.objectContaining({ reason: 'aborted' })])
    await t.close()
  })

  it('abort() reaches a still-running turn through the stored AbortController', async () => {
    const t = await openTestHost({ script: [say('hi')] })
    const session = await t.host.createSession({ cwd: t.dataDir })
    const aborts = new Map<string, AbortController>()
    await handleCommand(
      session,
      {
        kind: 'command',
        requestId: '1',
        method: 'enqueue',
        params: {
          target: 'next-turn',
          msg: { content: [{ type: 'text', text: 'hi' }], actor, kind: 'prompt' },
        },
      },
      { host: t.host, aborts },
    )
    const runPromise = handleCommand(
      session,
      { kind: 'command', requestId: '2', method: 'run', params: { runId: 'r2', until: 'turn-end' } },
      { host: t.host, aborts },
    )
    // The controller is registered synchronously before `run()`'s first await, so it is safe to look
    // it up and trigger it immediately after issuing the command - no artificial wait needed.
    expect(aborts.has('r2')).toBe(true)
    await handleCommand(
      session,
      { kind: 'command', requestId: '3', method: 'abort', params: { runId: 'r2' } },
      { host: t.host, aborts },
    )
    const out = (await runPromise) as { reason: string }
    expect(out.reason).not.toBe('error')
    await t.close()
  })

  it('ping reports lastSeq and projectUI/projectUIPatch cross the worker command boundary', async () => {
    const t = await openTestHost({ script: [say('hi')] })
    const session = await t.host.createSession({ cwd: t.dataDir })
    // Stands in for a level the Host resolved; this test Host ships no permission overlays.
    Object.assign(session, { preset: { ...session.preset, permission: 'read-only' } })
    const aborts = new Map<string, AbortController>()
    const ping = (await handleCommand(
      session,
      { kind: 'command', requestId: '1', method: 'ping', params: {} },
      { host: t.host, aborts },
    )) as {
      ok: boolean
      lastSeq: number
      permission?: string
    }
    expect(ping).toEqual({
      ok: true,
      lastSeq: session.lastSeq,
      preset: session.preset.name,
      permission: 'read-only',
      parent: null,
    })
    const timeline = (await handleCommand(
      session,
      { kind: 'command', requestId: '2', method: 'projectUI', params: {} },
      { host: t.host, aborts },
    )) as { upto: number }
    expect(timeline).toBeTruthy()
    const update = await handleCommand(
      session,
      {
        kind: 'command',
        requestId: '21',
        method: 'projectUIPatch',
        params: { after: timeline.upto },
      },
      { host: t.host, aborts },
    )
    expect(update).toMatchObject({
      kind: 'patch',
      patch: { from: timeline.upto, upto: timeline.upto, changes: [] },
    })
    await session.append([
      session.ev('user/message', { content: [{ type: 'text', text: 'older' }] }),
      session.ev('user/message', { content: [{ type: 'text', text: 'newer' }] }),
    ])
    const opening = (await handleCommand(
      session,
      {
        kind: 'command',
        requestId: '22',
        method: 'projectUIOpening',
        params: { maxNodes: 1, maxBytes: 16 * 1024, surface: 'tui' },
      },
      { host: t.host, aborts },
    )) as { timeline: { upto: number; nodes: unknown[] }; startIndex: number; totalNodes: number }
    expect(opening).toMatchObject({ startIndex: 1, totalNodes: 2, timeline: { nodes: [{}] } })
    const history = await handleCommand(
      session,
      {
        kind: 'command',
        requestId: '23',
        method: 'projectUIHistory',
        params: {
          cut: opening.timeline.upto,
          beforeIndex: opening.startIndex,
          limit: 1,
          maxBytes: 16 * 1024,
          surface: 'tui',
        },
      },
      { host: t.host, aborts },
    )
    expect(history).toMatchObject({ startIndex: 0, totalNodes: 2, hasEarlier: false, nodes: [{}] })
    await session.close()
    expect(session.closingOrClosed).toBe(true)
    await t.close()
  })

  it('expires the original decision before worker answer can commit', async () => {
    const t = await openTestHost()
    try {
      const session = await t.host.createSession({ cwd: t.dataDir })
      let now = Date.now()
      session.d.clock = () => now
      const handle = await session.decisions
        .port({
          owner: 'fixture',
          sourcePackage: '@fixture/plugin',
          packageVersion: '1.0.0',
          operationId: 'phase',
          alive() {},
        })
        .request({
          key: 'review',
          purpose: 'business.confirm',
          subject: 'original',
          prompt: 'Continue?',
          options: ['allow'],
        })
      now += session.preset.approval.pendingTtlMs
      await expect(
        handleCommand(
          session,
          {
            kind: 'command',
            requestId: 'answer',
            method: 'decideApproval',
            params: {
              command: {
                handle,
                revision: 1,
                commandId: 'answer',
                response: { option: 'allow', value: null },
              },
              context: { actor, category: 'human', credential: { kind: 'local' }, sourceVerified: false },
            },
          },
          { host: t.host, aborts: new Map() },
        ),
      ).rejects.toThrow('DECISION_NOT_PENDING')
      expect((await session.decisions.get(handle)).result?.reason).toBe('expired')
      expect(await session.scan({ type: 'decision/state', toSeq: session.lastSeq })).toHaveLength(2)
    } finally {
      await t.close()
    }
  })
})

/**
 * These isolate `handleCommand`'s dispatch against tiny fakes, on purpose: `setPreset`/`setModel`
 * must route through `Host.validatePresetSwitch`/`validateModelSwitch` before ever calling
 * `HostSession.setPreset`/`setModel` - the plan's own illustrative sample called a `host.presetView`
 * method that `@agnes/host`'s real `Host` interface does not have (packages/host/src/runtime/lifecycle/host.ts has no
 * such member). `decideApproval` forwards the authenticated human command to the session's decision
 * authority through `HostSession.decideApproval`.
 * A fake proves the *call shape* handleCommand makes without needing a real assembled preset table.
 */
describe('handleCommand dispatch against the real Host/HostSession shapes', () => {
  it('setPreset calls host.setSessionPreset with the session key — not session.setPreset', async () => {
    const calls: string[] = []
    const host = {
      setSessionPreset: async (sessionKey: string, name: string) => {
        calls.push(`set:${sessionKey}:${name}`)
        return 5
      },
    } as unknown as Host
    const session = { key: 'sess-1' } as unknown as HostSession
    const cmd: CommandFrame = {
      kind: 'command',
      requestId: '1',
      method: 'setPreset',
      params: { preset: 'standard' },
    }
    const out = await handleCommand(session, cmd, { host, aborts: new Map() })
    expect(out).toEqual({ effectiveFromSeq: 5 })
    expect(calls).toEqual(['set:sess-1:standard'])
  })

  it('setToolFilter narrows a real worker session and refuses an unknown name as the public rejection', async () => {
    const t = await openTestHost({
      packageDirs: { '@agnes/base': fileURLToPath(new URL('../../base', import.meta.url)) },
    })
    try {
      const session = await t.host.createSession({ cwd: t.dataDir })
      const [first, second] = session
        .currentTools()
        .list()
        .map((tool) => tool.name)
      expect(first && second).toBeTruthy()
      const send = (filter: unknown) =>
        handleCommand(
          session,
          { kind: 'command', requestId: 'tf', method: 'setToolFilter', params: { filter } },
          { host: t.host, aborts: new Map() },
        )
      await expect(send({ deny: [first] })).resolves.toEqual({
        effectiveFromSeq: expect.any(Number),
        filter: { deny: [first] },
      })
      expect(
        session
          .currentTools()
          .list()
          .map((tool) => tool.name),
      ).not.toContain(first)
      await expect(send({ deny: ['no_such_tool'] })).rejects.toMatchObject({
        code: -32011,
        data: { code: 'TOOL_FILTER_REJECTED', reason: 'unknown-tool', names: ['no_such_tool'] },
      })
      await expect(send({})).rejects.toMatchObject({ code: -32602 })
      await session.close()
      // The ledger carries the filter: a fresh open of the same session starts narrowed.
      const reopened = await t.host.createSession({ key: session.key, cwd: t.dataDir })
      expect(
        reopened
          .currentTools()
          .list()
          .map((tool) => tool.name),
      ).not.toContain(first)
      expect(reopened.toolFilter).toEqual({ deny: [first] })
    } finally {
      await t.close()
    }
  })

  it('setModel calls host.validateModelSwitch before session.setModel', async () => {
    const calls: unknown[] = []
    const host = { validateModelSwitch: (sel: unknown) => calls.push(['validate', sel]) } as unknown as Host
    const session = {
      setModel: async (sel: unknown) => {
        calls.push(['set', sel])
        return 7
      },
    } as unknown as HostSession
    const sel = { slot: 'primary', route: 'gw', model: 'm1' }
    const cmd: CommandFrame = { kind: 'command', requestId: '1', method: 'setModel', params: { sel } }
    const out = await handleCommand(session, cmd, { host, aborts: new Map() })
    expect(out).toEqual({ effectiveFromSeq: 7 })
    expect(calls).toEqual([
      ['validate', sel],
      ['set', sel],
    ])
    const guarded = { ...cmd, method: 'setModelIfCurrent' } as const
    const send = () => handleCommand(session, guarded, { host, aborts: new Map() })
    await expect(send()).rejects.toMatchObject({ code: -32602 })
    const selection = { ...sel, ifModelSwitch: null }
    guarded.params.sel = selection
    await expect(send()).resolves.toEqual({ effectiveFromSeq: 7 })
    expect(calls.slice(2)).toEqual([
      ['validate', selection],
      ['set', selection],
    ])
    for (const failure of [
      { code: 'E_CAS', detail: { reason: 'unrelated' } },
      { code: 'E_MODEL_UNKNOWN', detail: { reason: 'model-switch-conflict' } },
    ]) {
      session.setModel = async () => {
        throw failure
      }
      await expect(send()).rejects.toBe(failure)
    }
  })

  it('setYolo passes the supervisor-minted operator through to the session ledger boundary', async () => {
    let seen: unknown
    const operator: Actor = { id: 'owner', org: 'local', role: 'owner', deptPath: [], attrs: {} }
    const session = {
      setYolo: async (enabled: boolean, actor: Actor) => {
        seen = { enabled, actor }
        return 3
      },
    } as unknown as HostSession
    const cmd: CommandFrame = {
      kind: 'command',
      requestId: '1',
      method: 'setYolo',
      params: { enabled: true, actor: operator },
    }
    const out = await handleCommand(session, cmd, { host: {} as Host, aborts: new Map() })
    expect(out).toEqual({ effectiveFromSeq: 3 })
    expect(seen).toEqual({ enabled: true, actor: operator })
  })

  it('does not coerce a malformed private setYolo command into an enabled bypass', async () => {
    const setYolo = vi.fn()
    const cmd: CommandFrame = {
      kind: 'command',
      requestId: '1',
      method: 'setYolo',
      params: {
        enabled: 'false',
        actor: { id: 'owner', org: 'local', role: 'owner', deptPath: [], attrs: {} },
      },
    }
    await expect(
      handleCommand({ setYolo } as unknown as HostSession, cmd, {
        host: {} as Host,
        aborts: new Map(),
      }),
    ).rejects.toThrow('invalid setYolo command')
    expect(setYolo).not.toHaveBeenCalled()
  })

  it('decideApproval uses the session writer and rechecks current worker authority', async () => {
    const command = {
      handle: { sessionId: 's', id: 'd' },
      revision: 1,
      commandId: 'answer',
      response: { option: 'allow', value: null },
    }
    const authorize = vi.fn(async () => actor)
    const session = {
      decideApproval: async ({
        command: got,
        context,
      }: {
        command: unknown
        context: { actor: Actor; category: string; authorize(): Promise<void> }
      }) => {
        expect(got).toEqual(command)
        expect(context.actor).toEqual(actor)
        expect(context.category).toBe('human')
        await context.authorize()
        return { commandId: 'answer', digest: '0'.repeat(64), revision: 2, seq: 9 }
      },
    } as unknown as HostSession
    const cmd: CommandFrame = {
      kind: 'command',
      requestId: '1',
      method: 'decideApproval',
      params: {
        command,
        context: { actor, category: 'human', credential: { kind: 'local' }, sourceVerified: false },
      },
    }
    await expect(
      handleCommand(session, cmd, {
        host: { resolveActor: authorize } as unknown as Host,
        aborts: new Map(),
      }),
    ).resolves.toMatchObject({ seq: 9, revision: 2 })
    expect(authorize).toHaveBeenCalledWith({ kind: 'local' }, 'approval')
    authorize.mockResolvedValue({ ...actor, id: 'changed' })
    await expect(
      handleCommand(session, cmd, {
        host: { resolveActor: authorize } as unknown as Host,
        aborts: new Map(),
      }),
    ).rejects.toThrow('AUTHORITY_CHANGED')
  })

  it('resolveActor delegates to the worker Host principals seam', async () => {
    const credential = { kind: 'channel', userId: 'worker-user' }
    const resolveActor = async (got: unknown, surface: string) => {
      expect(got).toBe(credential)
      expect(surface).toBe('approval')
      return actor
    }
    const cmd: CommandFrame = {
      kind: 'command',
      requestId: '1',
      method: 'resolveActor',
      params: { credential, surface: 'approval' },
    }
    const out = await handleCommand({} as HostSession, cmd, {
      host: { resolveActor } as unknown as Host,
      aborts: new Map(),
    })
    expect(out).toBe(actor)
  })
})

/**
 * Reverse-verification of the frame protocol's error handling, against the real `JsonlDecoder`
 * (packages/daemon/src/supervisor/framing.ts) and this task's own frame types - not the plan's stale
 * illustrative code. A worker that received a malformed or oversized frame from the supervisor cannot
 * keep reading that link (the decoder never resynchronizes - see framing.ts's own comment), which is
 * exactly what worker/main.ts's `link.on('data', ...)` handler relies on to decide "this link is
 * dead, shut the worker down" rather than silently dropping or misreading whatever follows.
 */
describe('reverse-verification: internal frame protocol error handling', () => {
  it('an oversized frame is rejected as FrameTooLarge, and the decoder does not recover', () => {
    const dec = new JsonlDecoder(64) // small cap so the test does not need a real 16 MiB payload
    const hugeCommand: CommandFrame = {
      kind: 'command',
      requestId: '1',
      method: 'ping',
      params: { pad: 'x'.repeat(200) },
    }
    expect(() => dec.feed(encodeFrame(hugeCommand))).toThrow(FrameTooLarge)
    // Confirmed dead, not merely errored once: a subsequent feed on the same decoder - even with a
    // small, well-formed frame - is refused too.
    expect(() => dec.feed(encodeFrame({ kind: 'close', reason: 'x' }))).toThrow(InvalidFrame)
  })

  it('a malformed (truncated / non-JSON) frame is rejected as InvalidFrame, and the decoder does not recover', () => {
    const dec = new JsonlDecoder()
    expect(() => dec.feed(Buffer.from('{"kind":"command", not json\n'))).toThrow(InvalidFrame)
    expect(() => dec.feed(encodeFrame({ kind: 'ping' }))).toThrow(InvalidFrame)
  })

  it('a well-formed frame still round-trips correctly on a fresh decoder afterward', () => {
    const hello: WorkerHello = {
      kind: 'hello',
      token: 'tok',
      workerKey: '@shared',
      workerGeneration: 1,
      profileHash: `sha256-${'a'.repeat(64)}`,
      workerKind: 'session',
    }
    const cmd: CommandFrame = {
      kind: 'command',
      requestId: '9',
      method: 'latest',
      params: { register: 'budget.state' },
    }
    // A brand-new connection gets a brand-new decoder - one bad link does not poison the protocol for
    // the next one, which is what this asserts against the same `JsonlDecoder` class used above.
    const fresh = new JsonlDecoder()
    const decoded = fresh.feed(Buffer.concat([encodeFrame(hello), encodeFrame(cmd)]))
    expect(decoded).toEqual([hello, cmd])
  })
})
