import type { Event } from '@agnes/core-common/types'
import { UI_PROJECTION_DEFAULT_MAX_BYTES, validateAgainst } from '@agnes/protocol'
import { UINode, UITimeline } from '@agnes/protocol/gen/agnes-v1'
import { expect, it } from 'vitest'
import { turnsForNodes } from '../src/project/turns.js'
import {
  boundedTimelinePage,
  projectUI,
  type SlotFillRunner,
  turnCharge,
  UIProjectionCell,
} from '../src/project/ui.js'
import { answeredDecision, pendingDecision } from '../testkit/decision.js'

const EMOJI = '\u{1F600}'

function builder(actorId = 'u') {
  let seq = 0
  return (type: string, data: Event['data'], extra: Partial<Event> = {}): Event => {
    seq += 1
    return {
      seq,
      ts: new Date(Date.UTC(2026, 8, 24, 0, 0, seq)).toISOString(),
      id: `01K0000000000000000000${String(seq).padStart(4, '0')}`,
      type,
      data,
      actor: { id: actorId, org: 'local', role: 'owner', deptPath: [], attrs: {} },
      origin: 'system',
      trust: 'trusted',
      ...extra,
    }
  }
}

/** No unpaired surrogate anywhere in the text. */
function wellFormed(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false
      i += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) return false
  }
  return true
}

function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value)
  else if (Array.isArray(value)) for (const item of value) strings(item, out)
  else if (value && typeof value === 'object') for (const item of Object.values(value)) strings(item, out)
  return out
}

/** The published schema counts `maxLength` in UTF-16 code units; every string must also stay well formed. */
function expectPublishable(timeline: Awaited<ReturnType<typeof projectUI>>): void {
  const checked = validateAgainst(UITimeline, { ...timeline, generation: 1 })
  expect(checked.ok ? [] : checked.errors).toEqual([])
  expect(strings(timeline).filter((text) => !wellFormed(text))).toEqual([])
}

function toolTurn(args: Record<string, string>, result: string, name = 'shell', actorId = 'u') {
  const event = builder(actorId)
  return [
    event('user/message', { content: [{ type: 'text', text: 'go' }] }),
    event('turn/start', { turn: 1, trigger: 'prompt' }),
    event('tool/call', { toolUseId: 'tool-1', name, args, ordinal: 0 }),
    event('tool/result', { toolUseId: 'tool-1', content: [{ type: 'text', text: result }], isError: false }),
    event('turn/end', { reason: 'completed', lastAssistantSeq: null }),
  ]
}

it('uses the original candidate membership for inline re-cut and current membership for returned turns', async () => {
  const event = builder()
  const cell = new UIProjectionCell('bounds')
  cell.apply([
    event('user/message', { content: [{ type: 'text', text: `go ${EMOJI}` }] }),
    event('turn/start', { turn: 1, trigger: 'prompt' }),
    event('tool/call', { toolUseId: 'call', name: 'shell', args: {}, ordinal: 0 }),
    event('effect/intent', { effectId: 'run', kind: 'tool', tool: { toolUseId: 'call', name: 'shell' } }),
    event('turn/end', { reason: 'parked' }),
    event('turn/start', { turn: 2, trigger: 'prompt' }),
  ])
  const inlineFills: SlotFillRunner = async () => [
    { slot: 'tool.card.inline', extId: 'test/ext', payload: { title: EMOJI.repeat(50) } },
  ]
  const opts = { surface: 'tui', inlineFills, maxNodes: 10 } as const
  const before = await cell.view(opts)
  const [owner] = before.turns
  if (!owner) throw new Error('Expected a tool turn')
  const turnBytes = (turn: (typeof before.turns)[number]) => Buffer.byteLength(JSON.stringify(turn))
  const maxBytes = Buffer.byteLength(JSON.stringify(before.nodes)) + turnBytes(owner) + 2
  expect((await cell.opening({ ...opts, maxBytes: maxBytes - 1, turnBytes })).startIndex).toBe(1)
  expect((await cell.opening({ ...opts, maxBytes, turnBytes })).timeline.nodes).toEqual(before.nodes)
  expect((await cell.opening({ maxNodes: 0, maxBytes })).timeline.turns).toEqual(before.turns)

  let enter!: () => void
  let release!: () => void
  const entered = new Promise<void>((resolve) => {
    enter = resolve
  })
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const opening = cell.opening({
    ...opts,
    maxBytes,
    turnBytes,
    inlineFills: async (...args) => {
      enter()
      await held
      return inlineFills(...args)
    },
  })
  expect(await Promise.race([entered.then(() => true), opening.then(() => false)])).toBe(true)
  cell.apply([
    event('tool/result', { toolUseId: 'call', content: [{ type: 'text', text: 'late' }], isError: false }),
    event('turn/end', { reason: 'aborted' }),
  ])
  release()
  const full = await cell.view()
  expect(await opening).toMatchObject({
    hasEarlier: false,
    startIndex: 0,
    timeline: { upto: full.upto, nodes: before.nodes, turns: full.turns },
  })
  expect(full.turns.map(({ status }) => status)).toEqual(['waiting', 'cancelled'])
  expect(turnsForNodes(full.turns, full.nodes.slice(-1), false)).toHaveLength(2)
  for (const budget of [maxBytes - 1, maxBytes, maxBytes * 2, maxBytes]) {
    const page = boundedTimelinePage(
      full.nodes,
      full.nodes.length,
      10,
      budget,
      turnCharge(full.turns, turnBytes),
    )
    expect(cell.history(full.upto, full.nodes.length, 10, budget, turnBytes)).toEqual({
      sessionId: 'bounds',
      cut: full.upto,
      ...page,
      turns: turnsForNodes(full.turns, page.nodes, false),
    })
  }

  cell.apply([
    event('session/start', {
      key: 'bounds',
      parent: { key: 'parent', boundarySeq: full.upto },
      preset: 'standard',
      resolvedProfileHash: null,
      agnesVersion: '0.0.1',
    }),
  ])
  const inherited = full.turns.map((turn) => ({ ...turn, inherited: true }))
  expect(cell.history(cell.upto, full.nodes.length, 1, maxBytes, turnBytes).turns).toEqual(inherited)
})

it('fits repeated model failures in a default page without dropping attempts or changing the ledger', async () => {
  const event = builder()
  const events = [event('turn/start', { turn: 1, trigger: 'prompt' })]
  const message = JSON.stringify({ message: '请求过于频繁。'.repeat(435) })
  for (let i = 0; i < 6; i++) {
    const effectId = `model-${i}`
    events.push(event('effect/intent', { effectId }))
    for (let attempt = 1; attempt <= 5; attempt++) {
      const retry = { attempt, maxRetries: 5, delayMs: 500, code: 'RATE_LIMIT', status: 429, message }
      events.push(event('x/core/model-retry', { effectId, retry }))
    }
    events.push(event('effect/settled', { effectId, outcome: 'ok' }))
  }
  events.push(event('turn/end', { reason: 'completed' }))
  const timeline = await projectUI(events, { sessionKey: 'bounds' })
  const groups = timeline.turns[0]?.modelRetries ?? []
  expect(Buffer.byteLength(JSON.stringify(timeline))).toBeLessThan(UI_PROJECTION_DEFAULT_MAX_BYTES)
  expect(groups).toHaveLength(6)
  for (const group of groups) {
    expect(group.outcome).toBe('ok')
    expect(group.attempts.map((retry) => retry.attempt)).toEqual([1, 2, 3, 4, 5])
  }
  expect(groups[0]?.attempts[0]).toMatchObject({ status: 429, delayMs: 500, code: 'RATE_LIMIT' })
  expect(groups[0]?.attempts[0]).not.toHaveProperty('message')
  expect(groups.at(-1)?.attempts.at(-1)?.message).toBe(message)
  expect(events[2]?.data).toMatchObject({ retry: { message } })
  expectPublishable(timeline)
})

it('keeps tool previews of astral characters within the published limits', async () => {
  const events = toolTurn({ cmd: EMOJI.repeat(1100) }, EMOJI.repeat(3000))
  const presentation = {
    title: 'Review selected report',
    description: 'Read the source before signing',
    summary: 'Verify record-1',
  }
  const call = events[2]!.data
  if (!call || typeof call !== 'object' || Array.isArray(call)) throw new Error('Expected call object')
  Object.assign(call, { presentation })
  const review = {
    scopePreview: { args: 'printf reviewed', cwd: '/synthetic', mode: 'workspace-write' },
    model: 'demo',
    promptHash: 'a'.repeat(64),
    argsHash: 'b'.repeat(64),
    scopeHash: 'c'.repeat(64),
    decision: 'deny',
    risk: 'high',
    reason: 'Human rejected after reviewer budget exhaustion',
    latencyMs: 0,
    cost: 0,
    costSource: 'unavailable',
    source: 'human-override',
  }
  for (const event of events.slice(3)) event.seq += 1
  events.splice(3, 0, {
    ...events[2]!,
    seq: 4,
    type: 'x/approval/review',
    sourceEventSeqs: [3],
    data: { toolUseId: 'tool-1', review },
  })
  const subject = { call: { name: 'shell', args: { command: EMOJI.repeat(1100) }, cwd: '/synthetic' } }
  events.push({
    ...events.at(-1)!,
    seq: events.at(-1)!.seq + 1,
    type: 'decision/state',
    register: 'decision/state',
    data: pendingDecision('review', { subject, sessionId: 'bounds', operationId: 'tool-1' }),
  })
  const timeline = await projectUI(events, {
    sessionKey: 'bounds',
  })
  const tool = timeline.nodes.find((node) => node.kind === 'tool')
  expect(tool?.kind === 'tool' && tool.argsPreview?.length).toBeLessThanOrEqual(2048)
  expect(tool?.kind === 'tool' && tool.resultPreview?.length).toBeLessThanOrEqual(4096)
  expect(tool?.kind === 'tool' && tool.review).toEqual(review)
  expect(tool?.kind === 'tool' && tool.presentation).toEqual(presentation)
  const approval = timeline.nodes.find((node) => node.kind === 'approval')
  expect(approval?.kind === 'approval' && JSON.parse(approval.subjectText!)).toEqual(subject)
  expect(approval?.kind === 'approval' && approval.toolName).toBe('shell')
  expect(approval?.kind === 'approval' && approval.toolUseId).toBe('tool-1')
  expect(validateAgainst(UINode, approval).ok).toBe(true)
  expect(validateAgainst(UINode, { ...approval, reconcile: { tool: 'shell' } }).ok).toBe(false)

  // A review may itself contain an argument preview. Neither the action nor its trace span may expose it.
  Object.assign(call, { name: 'computer_use', args: { method: 'paste', params: { text: 'PRIVATE' } } })
  const computer = await projectUI(events.slice(0, -1), { sessionKey: 'bounds' })
  expect(JSON.stringify(computer)).not.toMatch(/printf reviewed|PRIVATE|Review selected report/)
  expect(computer.turns[0]?.nodeIds.filter((id) => id === tool?.id)).toHaveLength(1)
  expectPublishable(timeline)
})

it('never splits a surrogate pair at the cut', async () => {
  // `{"a":"` is 6 code units, so the emoji occupies units 2047-2048 and the 2048-unit cut falls inside it.
  const timeline = await projectUI(toolTurn({ a: `${'x'.repeat(2041)}${EMOJI}tail` }, 'ok'), {
    sessionKey: 'bounds',
  })
  const tool = timeline.nodes.find((node) => node.kind === 'tool')
  expect(tool?.kind === 'tool' && tool.argsPreview).toBe(`{"a":"${'x'.repeat(2041)}`)
  expectPublishable(timeline)
})

it('keeps the user actor label and a long tool name within their limits', async () => {
  const name = `${'n'.repeat(255)}${EMOJI}`
  const timeline = await projectUI(toolTurn({}, 'ok', name, EMOJI.repeat(100)), { sessionKey: 'bounds' })
  const user = timeline.nodes.find((node) => node.kind === 'user')
  expect(user?.kind === 'user' && user.actorLabel?.length).toBeLessThanOrEqual(128)
  expectPublishable(timeline)
})

it('bounds extension-supplied context section and contribution conflict names', async () => {
  const event = builder()
  const long = `${'s'.repeat(300)}${EMOJI}`
  const timeline = await projectUI(
    [
      event('user/message', { content: [{ type: 'text', text: 'go' }] }),
      event(
        'x/core/context-breakdown',
        { sections: [{ id: long, order: 0, source: long, tokens: 1 }] },
        { ignorable: true },
      ),
      event('x/core/contribute-conflict', { key: long, ops: [long, 'b'] }, { ignorable: true }),
    ],
    { sessionKey: 'bounds' },
  )
  expect(timeline.nodes.map((node) => node.kind)).toEqual(['user', 'context-sections', 'contribute-conflict'])
  expectPublishable(timeline)
})

it('projects durable automatic permission evidence beside its tool without a pending approval card', async () => {
  const event = builder()
  const actor = {
    id: 'owner',
    org: 'local',
    role: 'system',
    deptPath: [],
    attrs: { permissionPolicy: 'full-access' },
  }
  const timeline = await projectUI(
    [
      event('tool/call', { toolUseId: 'call', name: 'plugin_test', args: {}, ordinal: 0 }),
      event(
        'x/core/permission-auto-allowed',
        {
          requestId: 'candidate-test',
          sessionKey: 'bounds',
          toolUseId: 'call',
          scope: 'plugin.test',
          summary: 'Run candidate',
          bindingHash: 'exact',
          verdict: 'allowed-once',
          reason: 'full-access',
          answeredBy: actor,
        },
        { ignorable: true },
      ),
    ],
    { sessionKey: 'bounds' },
  )
  expectPublishable(timeline)
  expect(timeline.nodes.find((node) => node.kind === 'tool')).toMatchObject({
    permissionDecision: { reason: 'full-access', decisionId: 'candidate-test', actor },
  })
  expect(timeline.nodes.find((node) => node.kind === 'approval')).toMatchObject({
    state: 'decided',
    toolName: 'plugin_test',
    toolUseId: 'call',
    decision: { reason: 'full-access' },
    options: [],
  })
})

it('projects one safe computer action live and on replay, accepting only bound Core phases', async () => {
  const event = builder()
  const cell = new UIProjectionCell('local')
  const events: Event[] = []
  const append = (...rows: Event[]) => {
    events.push(...rows)
    cell.apply(rows)
  }
  const privateMarkers = 'private@example.invalid https://secret.invalid clipboard-body query-word'
  const input = {
    key: 'PRIVATE_KEY',
    text: 'PRIVATE_TEXT',
    title: 'PRIVATE_TITLE',
    point: [719283, 456789],
  }
  const call = {
    toolUseId: 'cu',
    name: 'computer_use',
    ordinal: 0,
    args: {
      method: 'click',
      params: {
        ...input,
        clickCount: 2,
        appHandle: privateMarkers,
        windowId: privateMarkers.repeat(70),
        appLabel: privateMarkers,
        command: 'new_note',
      },
    },
  }
  append(event('tool/call', call, { origin: 'model' }))
  const initial = (await cell.view()).nodes[0]
  expect(initial).toMatchObject({
    status: 'planned',
    computerAction: { action: 'click', detail: { count: 2 } },
  })
  const fact = {
    v: 1,
    toolUseId: 'cu',
    callSeq: 1,
    action: 'click',
    revision: 1,
    phase: 'waiting',
    appLabel: 'No\u202etes',
  }
  const phase = (data = {}, extra: Partial<Event> = {}) =>
    event('x/core/computer-action', { ...fact, ...data }, extra)
  append(
    phase({}, { origin: 'model' }),
    phase({}, { lane: 'other' }),
    phase({ phase: 'forged' }),
    phase({}, { trust: 'untrusted' }),
    phase({ callSeq: 2 }),
    phase({ action: 'pressKey' }),
    phase({ v: 2 }),
    phase({ toolUseId: 'other' }),
    phase({ revision: 0 }),
  )
  expect((await cell.view()).nodes).toEqual([initial])
  append(phase(), phase({ revision: 1, phase: 'executing' }))
  expect((await cell.view()).nodes).toMatchObject([
    { id: initial?.id, computerAction: { phase: 'waiting', appLabel: 'Notes' } },
  ])
  append(
    phase({ revision: 2, phase: 'verifying' }),
    phase({ revision: 3, phase: 'waiting' }),
    phase({ revision: 4, phase: 'executing' }),
  )
  append(
    phase({
      revision: 5,
      phase: 'settled',
      outcome: 'sent',
      detail: { command: 'new_note', body: privateMarkers, ...input },
    }),
  )
  expect((await cell.view()).nodes[0]).not.toMatchObject({ status: 'completed' })
  append(
    event('tool/result', {
      toolUseId: 'cu',
      isError: false,
      content: [{ type: 'text', text: privateMarkers }],
      structured: { outcome: 'confirmed', ...input },
    }),
  )
  const end = await cell.view()
  expect(end.nodes).toMatchObject([
    {
      id: initial?.id,
      status: 'completed',
      computerAction: { outcome: 'sent', durationMs: 1000, detail: { command: 'new_note' } },
    },
  ])
  append(phase({ revision: 6, phase: 'settled', outcome: 'confirmed' }))
  const replay = await projectUI(events, { sessionKey: 'local' })
  expect(replay.nodes).toEqual(end.nodes)
  expect(JSON.stringify(replay)).not.toMatch(
    /private@|secret.invalid|clipboard-body|query-word|PRIVATE_|719283|456789/,
  )
  expectPublishable(replay)
})

it('does not trust computer labels from discovery, tool results or ordinary calls', async () => {
  const event = builder()
  const events = ['findApps', 'unknown_action', 'getState', 'getState', 'getState', 'pressKey'].flatMap(
    (action, i) => {
      const toolUseId = String(i)
      const call = event('tool/call', {
        toolUseId,
        name: i === 5 ? 'other' : 'computer_use',
        ordinal: i,
        args: { method: action, params: { query: 'PRIVATE', key: 'PRIVATE' } },
      })
      return [
        call,
        event('x/core/computer-action', {
          v: 1,
          toolUseId,
          callSeq: call.seq,
          action,
          revision: 1,
          phase: 'settled',
          appLabel: 'PRIVATE',
          outcome: 'confirmed',
        }),
        event('tool/result', {
          toolUseId,
          isError: true,
          code: 'CANCELLED',
          dispatchPhase: i === 2 ? 'not_sent' : 'may_have_sent',
          content: [],
        }),
      ]
    },
  )
  const replay = await projectUI(events, { sessionKey: 'local' })
  expect(replay.nodes).toHaveLength(6)
  expect(replay.nodes[1]).toMatchObject({ computerAction: { action: 'unknown' } })
  expect(replay.nodes[2]).toMatchObject({ status: 'cancelled', computerAction: { outcome: 'not_sent' } })
  expect(replay.nodes[3]).toMatchObject({ status: 'cancelled', computerAction: { outcome: 'unknown' } })
  expect(replay.nodes[5]).not.toHaveProperty('computerAction')
  expect(JSON.stringify(replay.nodes.slice(0, 2))).not.toContain('PRIVATE')
  const other = builder()
  const sameName = await projectUI(
    [
      other('tool/call', {
        name: 'computer_use',
        toolUseId: 'fake',
        ordinal: 0,
        executionDomain: 'workspace',
        args: { method: 'click', params: {} },
      }),
      other('x/core/computer-action', {
        v: 1,
        toolUseId: 'fake',
        callSeq: 1,
        revision: 1,
        action: 'click',
        phase: 'executing',
        appLabel: 'PRIVATE',
      }),
    ],
    { sessionKey: 'local' },
  )
  expect(JSON.stringify(sameName.nodes)).not.toContain('PRIVATE')
})

it.each([
  { outcome: 'paused' },
  { outcome: 'cancelled' },
  { outcome: 'expired' },
  { outcome: 'revoked' },
  { outcome: 'not_applied' },
  { outcome: 'already_satisfied' },
  { outcome: 'failed' },
  { outcome: 'not_sent', errorCode: 'USER_BUSY' },
  { outcome: 'sent', errorCode: 'USER_BUSY' },
  { outcome: 'unknown', errorCode: 'USER_BUSY' },
  { outcome: 'sent', errorCode: 'PARTIAL' },
  { outcome: 'sent', errorCode: 'READBACK_FAILED' },
  { outcome: 'confirmed' },
])(
  'preserves a bare native call and its $outcome fact ($errorCode) in live and replay',
  async ({ outcome, errorCode }) => {
    const event = builder()
    const action =
      outcome === 'already_satisfied'
        ? 'activate'
        : ['not_applied', 'not_sent', 'sent', 'unknown', 'confirmed'].includes(outcome)
          ? 'click'
          : outcome === 'failed'
            ? 'getState'
            : 'handoff'
    const toolUseId = 'native'
    const call = event('tool/call', {
      toolUseId,
      ordinal: 0,
      name: 'computer_use',
      args: { method: action, params: { windowId: 'PRIVATE' } },
    })
    const events = [
      call,
      event('x/core/computer-action', {
        toolUseId,
        v: 1,
        callSeq: call.seq,
        action,
        revision: 1,
        phase: 'settled',
        outcome,
        ...(errorCode ? { errorCode } : {}),
      }),
      event('tool/result', {
        toolUseId,
        content: [],
        isError: !['already_satisfied', 'not_applied', 'confirmed'].includes(outcome),
        dispatchPhase: 'responded',
      }),
    ]
    const cell = new UIProjectionCell('local')
    for (const row of events) cell.apply([row])
    const live = await cell.view()
    expect(live.nodes).toMatchObject([{ computerAction: { action, phase: 'settled', outcome } }])
    if (errorCode) expect(live.nodes[0]).toMatchObject({ computerAction: { errorCode } })
    expect(JSON.stringify(live.nodes)).not.toContain('PRIVATE')
    expect((await projectUI(events, { sessionKey: 'local' })).nodes).toEqual(live.nodes)
    expectPublishable(live)
  },
)

it.each(['pending', 'answered', 'consumed', 'expired', 'withdrawn'] as const)(
  'keeps a %s historical outcome question off live and replayed approval surfaces',
  async (state) => {
    const event = builder()
    const pending = pendingDecision('old', { owner: 'core/unknown-outcome', operationId: 'call' })
    pending.request.spec.purpose = 'unknown-outcome'
    const decision = (data: typeof pending) => event('decision/state', data, { register: 'decision/state' })
    const rows = [
      event('turn/start', { turn: 1, trigger: 'prompt' }),
      event('tool/call', { toolUseId: 'call', ordinal: 0, name: 'shell', args: {} }),
      decision(pending),
      event('turn/end', { reason: 'parked', lastAssistantSeq: null }),
    ]
    const answered = answeredDecision(pending, 5)
    const at = '2026-09-13T00:10:00.000Z'
    if (state === 'expired')
      rows.push(decision({ ...pending, revision: 2, result: { reason: 'expired', code: 'deadline', at } }))
    else if (state !== 'pending') rows.push(decision(answered))
    if (state === 'consumed')
      rows.push(
        decision({
          ...answered,
          revision: 3,
          consumption: { operationId: 'call', effectId: null, at: answered.result!.at },
        }),
      )
    if (state === 'withdrawn')
      rows.push(decision({ ...answered, revision: 3, invalidation: { at, code: 'withdrawn' } }))
    const cell = new UIProjectionCell('k')
    for (const row of rows) {
      cell.apply([row])
      const live = await cell.view()
      expect(live.nodes.some((node) => node.kind === 'approval')).toBe(false)
      expect(live.nodes[0]).not.toMatchObject({ status: 'awaiting_approval' })
      expect(live.opState?.phase).not.toBe('parked')
    }
    const replay = await projectUI(rows, { sessionKey: 'k' })
    expect(replay.nodes).toEqual((await cell.view()).nodes)
    expect(replay.turns).toMatchObject([{ status: 'failed', reason: 'parked' }])
    expect(replay.opState?.phase).not.toBe('parked')
  },
)

it.each([false, true])(
  'keeps a late retired question separate from a waiting permission (%s)',
  async (permission) => {
    const event = builder()
    const old = pendingDecision('old', {
      owner: 'core/unknown-outcome',
      operationId: 'old-call',
      subject: { turn: 1, toolUseId: 'old-call' },
    })
    const decision = (data: typeof old) => event('decision/state', data, { register: 'decision/state' })
    const rows = [
      event('turn/start', { turn: 1, trigger: 'prompt' }),
      event('tool/call', { toolUseId: 'old-call', ordinal: 0, name: 'shell', args: {} }),
      ...(permission ? [decision(pendingDecision('ordinary', { operationId: 'other' }))] : []),
      event('turn/end', { reason: 'parked', lastAssistantSeq: null }),
      decision(old),
    ]
    const cell = new UIProjectionCell('k')
    for (const row of rows) cell.apply([row])
    const live = await cell.view()
    expect(live.turns).toMatchObject([{ status: permission ? 'waiting' : 'failed', reason: 'parked' }])
    expect(live.nodes.filter((node) => node.kind === 'approval')).toHaveLength(permission ? 1 : 0)
    expect((await projectUI(rows, { sessionKey: 'k' })).turns).toEqual(live.turns)
  },
)

it('retains the public action across a pending decision and a refusal without a dispatch', async () => {
  const event = builder()
  const call = event('tool/call', {
    toolUseId: 'get',
    ordinal: 0,
    name: 'computer_use',
    args: { method: 'getApp', params: { selector: 'SECRET' } },
  })
  const pending = pendingDecision('request', { operationId: 'get', sessionId: 'local' })
  const events = [call, event('decision/state', pending, { register: 'decision/state' })]
  const cell = new UIProjectionCell('local')
  cell.apply(events)
  expect((await cell.view()).nodes[0]).toMatchObject({
    id: call.id,
    status: 'awaiting_approval',
    computerAction: { action: 'getApp' },
  })
  const rejected = [
    event('decision/state', answeredDecision(pending, 3, 'rejected'), { register: 'decision/state' }),
    event('tool/result', {
      toolUseId: 'get',
      code: 'APPROVAL_REJECTED',
      isError: true,
      content: [{ type: 'text', text: 'SECRET' }],
    }),
  ]
  cell.apply(rejected)
  const live = await cell.view()
  expect(live.nodes[0]).toMatchObject({
    id: call.id,
    status: 'failed',
    computerAction: { action: 'getApp', outcome: 'not_sent', errorCode: 'ACCESS_CANCELLED' },
  })
  expect((await projectUI([...events, ...rejected], { sessionKey: 'local' })).nodes).toEqual(live.nodes)
  expect(JSON.stringify(live.nodes[0])).not.toContain('SECRET')
})

it('retains only supported shortcuts and never promotes a tool-supplied outcome', async () => {
  const event = builder()
  const keys: Array<[string, string[]]> = [
    ['n', ['meta']],
    ['x', []],
    ['n', []],
    ['meta+n', []],
  ]
  const events = keys.flatMap(([key, modifiers], i) => {
    const toolUseId = String(i)
    return [
      event('tool/call', {
        name: 'computer_use',
        ordinal: i,
        toolUseId,
        args: { method: 'pressKey', params: { key, modifiers } },
      }),
      event(
        'tool/result',
        {
          toolUseId,
          isError: false,
          content: [],
          structured: { appLabel: 'SECRET', outcome: 'confirmed', command: 'new_note' },
        },
        { origin: 'tool:computer_use', trust: 'untrusted' },
      ),
    ]
  })
  const { nodes } = await projectUI(events, { sessionKey: 'local' })
  expect(nodes[0]).toMatchObject({
    computerAction: { action: 'pressKey', detail: { key: 'meta+n' }, outcome: 'unknown' },
  })
  expect(JSON.stringify(nodes.slice(1))).not.toMatch(/"key":|SECRET|new_note|confirmed/)
})
