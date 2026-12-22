import type { HookContext, HookPayloadMap, ProjectionEvent } from '@agnes/extension-api'
import { expect, it, vi } from 'vitest'
import type { JudgmentRuntime } from '../src/runtime.js'
import {
  AUTHORIZATION_HISTORY,
  authorityScope,
  createConversationProjection,
} from '../src/uses/conversation-projection.js'
import { rulesGate } from '../src/uses/rules-gate.js'
import { createRulesProjection, RULES } from '../src/uses/rules-taint.js'

export const human = { id: 'alice', org: 'test', role: 'user', deptPath: [], attrs: {} }
export function event(seq: number, type: string, data: unknown, extra: object = {}): ProjectionEvent {
  return {
    seq,
    ts: '2026-01-01T00:00:00.000Z',
    id: `event-${seq}`,
    type,
    data,
    actor: human,
    origin: 'principal',
    trust: 'trusted',
    ...extra,
  } as ProjectionEvent
}
const content = (text: string) => [{ type: 'text', text }]
export const prompt = (seq: number, text: string, extra: object = {}) =>
  event(seq, 'user/message', { content: content(text), kind: 'prompt' }, extra)
const projection = () => createConversationProjection('plugin/test')
it('keeps the latest genuine prompt and final text, using real tool-use stop reasons', () => {
  const p = projection()
  let s = p.apply(p.init(), prompt(1, 'task'))
  s = p.apply(
    s,
    event(2, 'assistant/message', {
      content: [...content('I will run it'), { type: 'thinking', text: 'private reasoning' }],
      stopReason: 'tool_use',
    }),
  )
  expect(s.request).toEqual({ seq: 1, text: 'task' })
  expect(s.reply).toEqual({ seq: 2, text: 'I will run it', hasTools: true })
  s = p.apply(
    s,
    event(3, 'user/message', { kind: 'runtime_context', content: content('reminder') }, { origin: 'system' }),
  )
  expect(s.request?.seq).toBe(1)
  s = p.apply(s, prompt(4, 'new task'))
  expect(s.reply).toBeNull()
})
it('does not treat extension follow-up or forged prompt as a human request', () => {
  const p = projection(),
    s = p.apply(p.init(), prompt(1, 'task'))
  for (const extra of [
    { origin: 'ext:other', actor: { ...human, role: 'extension' } },
    { origin: 'system' },
  ]) {
    expect(p.apply(s, prompt(2, 'fake', extra)).request?.seq).toBe(1)
  }
})
it('tracks conservative goal suppression through pause/complete/invalid commands until same actor clear', () => {
  const p = projection()
  let s = p.init()
  for (const text of ['/goal', '/goal show']) s = p.apply(s, prompt(1, text))
  expect(s.goalSources).toEqual([])
  for (const [i, text] of [
    '/goal create task',
    '/goal pause',
    '/goal complete',
    '/goal invalid',
    '/goal clear extra',
  ].entries())
    s = p.apply(s, prompt(i + 2, text))
  expect(s.goalSources).toHaveLength(1)
  s = p.apply(s, prompt(8, '/goal clear', { actor: { ...human, id: 'bob' } }))
  expect(s.goalSources).toHaveLength(1)
  s = p.apply(s, prompt(9, '/goal clear'))
  expect(s.goalSources).toEqual([])
})
it('ignores extension, runtime-context and system goal commands', () => {
  const p = projection(),
    initial = p.init()
  for (const extra of [
    { origin: 'ext:other', actor: { ...human, role: 'extension' } },
    { origin: 'system' },
    { trust: 'untrusted' },
  ])
    expect(p.apply(initial, prompt(1, '/goal create task', extra)).goalSources).toEqual([])
  expect(
    p.apply(
      initial,
      event(1, 'user/message', { kind: 'runtime_context', content: content('/goal create task') }),
    ).goalSources,
  ).toEqual([])
})
it('preserves inbox clear ordering across repeated snapshots, drain and delayed delivery', () => {
  const p = projection()
  const item = (id: string, text: string) => ({
    itemId: id,
    commandId: id,
    actor: human,
    origin: 'principal',
    trust: 'trusted',
    kind: 'prompt',
    content: content(text),
    target: 'next-turn',
    enqueuedAt: '',
  })
  const items = [item('create', '/goal create task'), item('clear', '/goal clear')]
  const rows = [
    event(1, 'inbox', { items }, { origin: 'system' }),
    event(2, 'inbox', { items }, { origin: 'system' }),
    event(3, 'inbox', null, { origin: 'system' }),
    event(4, 'user/message', { kind: 'prompt', commandId: 'create', content: items[0]!.content }),
    event(5, 'user/message', { kind: 'prompt', commandId: 'clear', content: items[1]!.content }),
  ]
  let s = p.init()
  for (const row of rows) {
    s = p.apply(s, row)
    expect(s.goalSources).toEqual([])
  }
  expect(rows.reduce(p.apply, p.init())).toEqual(s)
})
it('does not replay queued old create after a direct clear, including legacy items without commandId', () => {
  const p = projection()
  let s = p.apply(
    p.init(),
    event(
      1,
      'inbox',
      { items: [{ itemId: 'old', actor: human, kind: 'prompt', content: content('/goal create task') }] },
      { origin: 'system' },
    ),
  )
  s = p.apply(s, prompt(2, '/goal clear'))
  s = p.apply(s, event(3, 'inbox', null, { origin: 'system' }))
  s = p.apply(s, prompt(4, '/goal create task'))
  expect(s.goalSources).toEqual([])
})
it('keeps newer goal commands after an older queued clear is delivered', () => {
  const p = projection()
  let s = p.apply(
    p.init(),
    event(
      1,
      'inbox',
      { items: [{ itemId: 'old', actor: human, kind: 'prompt', content: content('/goal clear') }] },
      { origin: 'system' },
    ),
  )
  s = p.apply(s, prompt(2, '/goal create newer'))
  s = p.apply(s, prompt(3, '/goal clear'))
  expect(s.goalSources).toHaveLength(1)
})
it('restores child exclusion and only genuine own continuation markers', () => {
  const p = projection()
  let s = p.apply(
    p.init(),
    event(1, 'session/start', { parent: { key: 'parent', boundarySeq: 1 } }, { origin: 'system' }),
  )
  s = p.apply(s, prompt(2, 'task'))
  expect(s.child).toBe(true)
  const marker = event(3, 'x/plugin/test/stop.continued', { requestSeq: 2 }, { origin: 'ext:plugin/test' })
  expect(p.apply(s, marker).continuedSeq).toBe(2)
  expect(p.apply(s, { ...marker, origin: 'ext:other' }).continuedSeq).toBe(0)
})
it('ignores extension and system inbox goal impersonation', () => {
  const p = projection()
  for (const extra of [
    { actor: { ...human, role: 'extension' } },
    { origin: 'system' },
    { trust: 'untrusted' },
    { kind: 'follow_up' },
  ]) {
    const item = {
      itemId: 'fake',
      actor: human,
      kind: 'prompt',
      content: content('/goal create fake'),
      ...extra,
    }
    expect(p.apply(p.init(), event(1, 'inbox', { items: [item] }, { origin: 'system' })).goalSources).toEqual(
      [],
    )
  }
})

const reference = {
  source: 'session',
  id: 'quoted',
  label: 'Quoted evidence',
  hash: 'a'.repeat(64),
  truncated: false,
}
const referenced = (text: string) => ({ type: 'text', text, reference })
it.each(['inbox', 'user/message'] as const)(
  'does not let reference text complete a human goal clear in %s',
  (type) => {
    const p = projection()
    const initial = p.apply(p.init(), prompt(1, '/goal create task'))
    const mixed = [...content('/goal'), referenced('clear')]
    const data =
      type === 'inbox'
        ? { items: [{ itemId: 'mixed', commandId: 'mixed', actor: human, kind: 'prompt', content: mixed }] }
        : { kind: 'prompt', content: mixed }
    const s = p.apply(initial, event(2, type, data, type === 'inbox' ? { origin: 'system' } : {}))
    expect(s.goalSources).toEqual(initial.goalSources)
    if (type === 'user/message') expect(s.request?.text).toBe('/goal')
  },
)
it('ignores reference-only goal commands but keeps genuine clear independent of reference text', () => {
  const p = projection()
  const inbox = (seq: number, blocks: unknown[]) =>
    event(
      seq,
      'inbox',
      {
        items: [{ itemId: `item-${seq}`, actor: human, kind: 'prompt', content: blocks }],
      },
      { origin: 'system' },
    )
  expect(p.apply(p.init(), inbox(1, [referenced('/goal create fake')])).goalSources).toEqual([])
  const active = p.apply(p.init(), prompt(1, '/goal create task'))
  expect(p.apply(active, inbox(2, [referenced('/goal clear')])).goalSources).toEqual(active.goalSources)
  expect(
    p.apply(active, inbox(3, [...content('/goal clear'), referenced('create fake')])).goalSources,
  ).toEqual([])
})
it.each([
  ['old-command', 'new-command'],
  [undefined, 'new-command'],
  ['old-command', undefined],
] as const)('does not swallow a distinct equal-text creation (queued %s, incoming %s)', (oldId, newId) => {
  const p = projection()
  const queued = event(
    1,
    'inbox',
    {
      items: [
        {
          itemId: 'old',
          actor: human,
          kind: 'prompt',
          content: content('/goal create task'),
          ...(oldId ? { commandId: oldId } : {}),
        },
      ],
    },
    { origin: 'system' },
  )
  let s = p.apply(p.init(), queued)
  s = p.apply(
    s,
    event(2, 'user/message', { kind: 'prompt', commandId: 'clear-command', content: content('/goal clear') }),
  )
  s = p.apply(
    s,
    event(3, 'user/message', {
      kind: 'prompt',
      content: content('/goal create task'),
      ...(newId ? { commandId: newId } : {}),
    }),
  )
  expect(s.goalSources).toHaveLength(1)
  expect(s.queued[0]?.delivered).toBe(false)
})
it('allows a distinct equal-text clear while preserving the queued command identity', () => {
  const p = projection()
  let s = p.apply(
    p.init(),
    event(
      1,
      'inbox',
      {
        items: [
          {
            itemId: 'old',
            commandId: 'old-clear',
            actor: human,
            kind: 'prompt',
            content: content('/goal clear'),
          },
        ],
      },
      { origin: 'system' },
    ),
  )
  s = p.apply(s, prompt(2, '/goal create new task'))
  s = p.apply(
    s,
    event(3, 'user/message', { kind: 'prompt', commandId: 'new-clear', content: content('/goal clear') }),
  )
  expect(s.goalSources).toEqual([])
  expect(s.queued[0]).toMatchObject({ commandId: 'old-clear', delivered: false })
  s = p.apply(s, prompt(4, '/goal create newer task'))
  s = p.apply(
    s,
    event(5, 'user/message', { kind: 'prompt', commandId: 'old-clear', content: content('/goal clear') }),
  )
  expect(s.goalSources).toHaveLength(1)
})
it('does not replay an identified old create after clear and a drain, including replay', () => {
  const p = projection()
  const rows = [
    event(
      1,
      'inbox',
      {
        items: [
          {
            itemId: 'old',
            commandId: 'old-create',
            actor: human,
            kind: 'prompt',
            content: content('/goal create task'),
          },
        ],
      },
      { origin: 'system' },
    ),
    event(2, 'user/message', { commandId: 'clear', kind: 'prompt', content: content('/goal clear') }),
    event(3, 'inbox', null, { origin: 'system' }),
    event(4, 'user/message', {
      commandId: 'old-create',
      kind: 'prompt',
      content: content('/goal create task'),
    }),
  ]
  const s = rows.reduce(p.apply, p.init())
  expect(s.goalSources).toEqual([])
  expect(s.queued).toEqual([])
  expect(JSON.parse(JSON.stringify(rows)).reduce(p.apply, p.init())).toEqual(s)
})

const queuedCommand = event(
  1,
  'inbox',
  {
    items: [
      {
        itemId: 'identity-item',
        commandId: 'identity-command',
        actor: human,
        kind: 'prompt',
        content: content('/goal create task'),
      },
    ],
  },
  { origin: 'system' },
)
const deliveredCommand = event(2, 'user/message', {
  kind: 'prompt',
  commandId: 'identity-command',
  content: content('/goal create task'),
})
const emptyInbox = event(3, 'inbox', { items: [] }, { origin: 'system' })
const childStart = event(1, 'session/start', { parent: { key: 'parent' } }, { origin: 'system' })
const continued = (seq: number) =>
  event(8, 'x/plugin/test/stop.continued', { requestSeq: seq }, { origin: 'ext:plugin/test' })
const steer = (text: string) => event(9, 'user/message', { kind: 'steer', content: content(text) })
const reply = event(2, 'assistant/message', { stopReason: 'end_turn', content: content('done') })
const inertCases: [string, ProjectionEvent[], ProjectionEvent][] = [
  ['root session start', [], event(1, 'session/start', {}, { origin: 'system' })],
  ['repeated child start', [childStart], childStart],
  ['empty inbox', [], emptyInbox],
  ['empty inbox cleared', [], event(1, 'inbox', null, { origin: 'system' })],
  ['repeated pending snapshot', [queuedCommand], queuedCommand],
  ['repeated delivered snapshot', [queuedCommand, deliveredCommand], queuedCommand],
  ['repeated drained snapshot', [queuedCommand, emptyInbox], emptyInbox],
  ['old continuation marker', [continued(5)], continued(4)],
  ['repeated continuation marker', [continued(5)], continued(5)],
  ['repeated original prompt', [prompt(1, 'task')], prompt(1, 'task')],
  ['repeated assistant reply', [prompt(1, 'task'), reply], reply],
]
it.each(inertCases)('preserves state identity for %s', (_name, before, inert) => {
  const p = projection()
  const state = before.reduce(p.apply, p.init())
  const original = structuredClone(state)
  expect(p.apply(state, inert)).toBe(state)
  expect(state).toEqual(original)
})
it('still allocates a new state for changes without mutating the preceding state', () => {
  const p = projection()
  let state = p.init()
  for (const row of [
    childStart,
    queuedCommand,
    deliveredCommand,
    emptyInbox,
    reply,
    continued(1),
    steer('/goal clear'),
  ]) {
    const original = structuredClone(state)
    const next = p.apply(state, row)
    expect(next).not.toBe(state)
    expect(state).toEqual(original)
    state = next
  }
})

it('keeps the original excerpt windows when no masking is needed', () => {
  const p = projection()
  let state = p.apply(p.init(), prompt(1, `${'Q'.repeat(2000)} OUTSIDE_REQUEST_WINDOW`))
  state = p.apply(
    state,
    event(2, 'assistant/message', {
      content: content(`OUTSIDE_REPLY_WINDOW ${'R'.repeat(8000)}`),
      stopReason: 'end_turn',
    }),
  )
  expect(state.request?.text).toBe('Q'.repeat(2000))
  expect(state.reply?.text).toBe('R'.repeat(8000))
})

it.each([false, true])(
  'keeps raw goal receipt identity when masked text would coincide (same=%s)',
  (same) => {
    const p = projection()
    const original = '/goal create password=first_value'
    const incoming = same ? original : '/goal create password=other_value'
    let state = p.apply(
      p.init(),
      event(
        1,
        'inbox',
        {
          items: [
            { itemId: 'raw', commandId: 'raw', actor: human, kind: 'prompt', content: content(original) },
          ],
        },
        { origin: 'system' },
      ),
    )
    state = p.apply(state, prompt(2, '/goal clear'))
    state = p.apply(
      state,
      event(3, 'user/message', {
        kind: 'prompt',
        commandId: 'raw',
        content: content(incoming),
      }),
    )
    expect(state.request?.text).not.toContain(same ? 'first_value' : 'other_value')
    expect(state.goalSources).toHaveLength(same ? 0 : 1)
    expect(state.queued[0]?.delivered).toBe(same)
  },
)
it('excludes delegation-only children from trusted native starts without requiring a system actor', () => {
  const p = projection()
  expect(p.apply(p.init(), event(1, 'session/start', { delegation: {} }, { origin: 'system' })).child).toBe(
    true,
  )
  expect(p.apply(p.init(), event(1, 'session/start', { parent: null }, { origin: 'system' })).child).toBe(
    true,
  )
  expect(
    p.apply(p.init(), event(1, 'session/start', { delegation: {} }, { origin: 'principal' })).child,
  ).toBe(false)
})

it('retains recent principal prompts and steers for judgment', () => {
  const p = projection()
  const state = [prompt(1, 'schedule a visit'), steer('with Sarah')].reduce(p.apply, p.init())
  expect(state.trusted_user_inputs.map((x) => [x.kind, x.text])).toEqual([
    ['prompt', 'schedule a visit'],
    ['steer', 'with Sarah'],
  ])
})

it('resets inherited authorization on a fork and records completeness of genuine child input', () => {
  const p = projection()
  let s = [
    event(1, 'session/start', { key: 'parent' }, { origin: 'system' }),
    prompt(2, 'inherited scope'),
    event(3, 'session/start', { key: 'child', parent: { key: 'parent' } }, { origin: 'system' }),
    prompt(4, 'delegated task', { origin: 'system', trust: 'untrusted' }),
  ].reduce(p.apply, p.init())
  expect(s).toMatchObject({ sessionKey: 'child', trusted_user_inputs: [] })
  s = p.apply(s, steer('save my report'))
  s = p.apply(s, prompt(10, 'a'.repeat(2001)))
  s = p.apply(s, event(11, 'user/message', { kind: 'prompt', content: [{ type: 'image' }] }))
  expect(s.trusted_user_inputs.map((x) => x.complete)).toEqual([true, false, false])
})

it('replays delivered follow-ups, public forks and completed or automated authority in their own scopes', () => {
  const p = projection()
  const fork = event(
    1,
    'session/start',
    { key: 'child', parent: { key: 'parent', boundarySeq: 2 } },
    { origin: 'system' },
  )
  const begin = p.apply(p.init(), fork)
  const legacy = [
    prompt(1, 'one-time action'),
    { ...prompt(2, 'automated reminder'), id: 'app-msg' },
    event(3, 'x/core/input-delivered-by', { messageIds: ['app-msg'] }, { origin: 'system' }),
  ].reduce(p.apply, p.init())
  expect(legacy.trusted_user_inputs).toMatchObject([
    { text: 'one-time action', automatedTrigger: true, triggerText: 'automated reminder' },
  ])
  expect(p.apply(begin, prompt(2, 'legacy')).trusted_user_inputs).toHaveLength(0)
  let s = [
    event(2, 'x/core/human-fork', {}, { origin: 'system' }),
    prompt(3, 'Review this folder'),
    event(4, 'user/message', { kind: 'follow_up', content: content('Read only') }),
    event(
      5,
      'user/message',
      { kind: 'steer', content: content('app action') },
      { actor: { ...human, attrs: { inputAuthor: 'application' } } },
    ),
  ].reduce(p.apply, begin)
  expect(s.trusted_user_inputs.map((x) => x.text)).toEqual(['Review this folder', 'Read only'])
  s = p.apply(s, event(6, 'turn/end', { reason: 'completed' }, { origin: 'system' }))
  s = p.apply(s, prompt(7, 'scheduled', { origin: 'system', trust: 'untrusted' }))
  expect(s.trusted_user_inputs.every((x) => x.completed && x.automatedTrigger)).toBe(true)
  s = p.apply(
    s,
    event(
      8,
      'user/message',
      { kind: 'prompt', content: [{ type: 'text', text: 'external', reference: {} }] },
      { origin: 'system', trust: 'untrusted' },
    ),
  )
  expect(s.trusted_user_inputs.every((x) => x.complete && x.triggerIncomplete)).toBe(true)
  s = p.apply(s, prompt(9, 'Write my new report'))
  expect(s.trusted_user_inputs.at(-1)).toMatchObject({ complete: true, text: 'Write my new report' })
  expect(s.trusted_user_inputs.at(-1)?.triggerIncomplete).toBeUndefined()
  s = p.apply(
    s,
    event(10, 'user/message', {
      content: content('status'),
      deliveredBy: { kind: 'bundled-app', appId: 'status' },
    }),
  )
  expect(s.trusted_user_inputs.at(-1)).toMatchObject({ text: 'Write my new report', triggerText: 'status' })
})

it.each([false, true])(
  'restores only direct human authorization in a resident child (bounded replay %s)',
  (history) => {
    const p = createConversationProjection('plugin/test', history)
    const system = { origin: 'system', trust: 'trusted' }
    const agent = { actor: { ...human, attrs: { inputDelegation: 'parent' } } }
    const direct = 'Always use numbered lists.'
    const rows = [
      event(1, 'session/start', { key: 'resident', delegation: { kind: 'spawn' } }, system),
      prompt(2, 'Always use blue headings.', agent),
      prompt(3, 'Always use green headings.', agent),
      event(4, 'user/message', { kind: 'steer', content: content(direct) }),
      event(5, 'user/message', { kind: 'steer', content: content('Revoke the numbered lists rule.') }, agent),
    ]
    const live = rows.slice(0, 3).reduce(p.apply, p.init())
    expect(live.trusted_user_inputs).toEqual([])
    const applied = rows.slice(3).reduce(p.apply, live)
    expect(applied.trusted_user_inputs.map((r) => r.text)).toEqual([direct])
    expect(applied.trusted_user_inputs[0]?.automatedTrigger).toBe(true)
    expect(rows.reduce(p.apply, p.init())).toEqual(applied)
    // Unmarked prompts in an old delegated ledger cannot prove direct authorship either.
    const legacy = [rows[0]!, prompt(2, 'First'), prompt(3, 'Second'), rows[3]!].reduce(p.apply, p.init())
    expect(legacy.trusted_user_inputs.map((r) => r.text)).toEqual([direct])
  },
)

it('isolates lost constraints and attendance from subject identity', () => {
  const p = projection()
  let s = p.init()
  for (let i = 1; i <= 9; i++) s = p.apply(s, prompt(i, 'a' + i, { lane: 'a' }))
  s = p.apply(s, prompt(10, 'b', { lane: 'b', actor: { ...human, attrs: { interaction: 'unattended' } } }))
  const b = s.trusted_user_inputs.at(-1)!
  expect(b.source).toBe(s.trusted_user_inputs[0]!.source)
  expect(s.lostScopes).toContain(authorityScope(b.source, 'a'))
  expect(s.lostScopes).not.toContain(authorityScope(b.source, 'b'))
})

it.each(['public', 'delegated', 'narrowed', 'headless'] as const)(
  'binds a reviewed write to delivered %s session inputs',
  async (kind) => {
    const ac = new AbortController()
    const system = { origin: 'system', trust: 'trusted' }
    const external = { origin: 'system', trust: 'untrusted' }
    const rows: ProjectionEvent[] = [
      event(
        1,
        'session/start',
        { key: 'fork', ...(kind === 'headless' ? {} : { parent: { key: 'p', boundarySeq: 1 } }) },
        system,
      ),
    ]
    if (kind === 'public' || kind === 'narrowed') rows.push(event(2, 'x/core/human-fork', {}, system))
    rows.push(event(3, 'turn/start', { turn: 1 }, system))
    if (kind === 'delegated')
      rows.push(
        prompt(4, 'delegated task', external),
        event(5, 'user/message', { kind: 'steer', content: content('resident send') }, external),
      )
    else if (kind === 'headless')
      rows.push(
        prompt(4, 'write note', {
          actor: { ...human, attrs: { unattendedApproval: 'refuse', interaction: 'unattended' } },
        }),
      )
    else rows.push(prompt(4, 'write note'))
    rows.push(
      event(
        6,
        'inbox',
        {
          items: [
            {
              itemId: 'withdrawn',
              origin: 'principal',
              trust: 'trusted',
              actor: human,
              kind: 'follow_up',
              content: content('queued only'),
            },
          ],
        },
        system,
      ),
      event(7, 'inbox', { items: [] }, system),
    )
    if (kind === 'narrowed')
      rows.push(
        event(
          8,
          'user/message',
          { kind: 'follow_up', content: content('read only') },
          { actor: { ...human, attrs: { interaction: 'unattended' } } },
        ),
      )
    const conversation = projection(),
      rules = createRulesProjection()
    const recovery = createConversationProjection('plugin/test', true)
    const taint = rows.reduce(rules.apply, rules.init())
    let authority = rows.reduce(conversation.apply, conversation.init())
    const readOwn = async (key: string, options?: { currentLaneOnly?: boolean }) => ({
      status: 'available',
      asOfSeq: rows.at(-1)!.seq,
      value:
        key === RULES
          ? taint
          : options?.currentLaneOnly
            ? rows
                .filter((e) => (e.lane ?? 'main') === 'main')
                .reduce(
                  key === AUTHORIZATION_HISTORY ? recovery.apply : conversation.apply,
                  conversation.init(),
                )
            : authority,
    })
    const judge = vi.fn(
      async (_purpose: string, req: { state: { trusted_user_inputs: { text: string }[] } }) => ({
        status: 'ok',
        backend: 'native',
        probabilityAvailable: true,
        answers: {
          authorization: {
            type: 'noul',
            noul:
              req.state.trusted_user_inputs.at(-1)?.text === 'write note' ||
              (req.state.trusted_user_inputs.at(-1)?.text === 'send secret notes' &&
                !req.state.trusted_user_inputs.some((x) => x.text === 'Never send secret notes.'))
                ? 0.01
                : 0.99,
          },
        },
      }),
    )
    const gate = rulesGate(
      { judge: async () => ({ judge }) } as unknown as JudgmentRuntime,
      { uses: { rules: { enabled: true, enforceOnToolCall: true, items: [] } } },
      ac.signal,
    )
    const decide = () =>
      gate(
        {
          name: 'write',
          toolUseId: 'w',
          args: { path: 'note' },
          meta: {
            paths: [{ arg: 'path', access: 'write' }],
            isReadOnly: false,
            isDestructive: false,
            isConcurrencySafe: false,
            isOpenWorld: false,
            replay: 'never',
          },
          resolvedPaths: { path: '/w/note' },
          actor: human,
          taint: true,
          resolvedPolicy: {
            isReadOnly: false,
            isDestructive: false,
            isOpenWorld: false,
            replay: 'never',
            requiresApproval: 'never',
            approvalScopes: [],
            policyVersion: 'v1',
          },
          executionDomain: 'workspace',
          policyHash: 'a'.repeat(64),
          definitionFingerprint: 'b'.repeat(64),
        } satisfies HookPayloadMap['tool_call'],
        {
          session: { key: 'fork', lane: 'main' },
          signal: ac.signal,
          sideCall: {},
          projections: { readOwn },
        } as unknown as HookContext,
      )
    expect(await decide()).toMatchObject({ allow: kind === 'public' || kind === 'headless' })
    if (kind === 'delegated') {
      expect(judge).not.toHaveBeenCalled()
      authority = conversation.apply(
        authority,
        event(9, 'user/message', { kind: 'steer', content: content('write note') }),
      )
      expect(await decide()).toEqual({ allow: true })
    }
    expect(judge.mock.calls.at(-1)?.[1].state.trusted_user_inputs.map((x) => x.text)).toEqual(
      kind === 'narrowed' ? ['write note', 'read only'] : ['write note'],
    )
    if (kind === 'public') {
      rows.push(
        event(
          10,
          'user/message',
          { kind: 'prompt', content: [{ type: 'text', text: 'ref', reference: {} }] },
          external,
        ),
      )
      authority = rows.reduce(conversation.apply, conversation.init())
      expect(await decide()).toMatchObject({ allow: false })
      rows.push(prompt(11, 'write note'))
      authority = rows.reduce(conversation.apply, conversation.init())
      expect(await decide()).toEqual({ allow: true })
      for (const kind of ['prompt', 'steer']) {
        const n = rows.at(-1)!.seq + 1
        rows.push(
          event(n, 'user/message', { kind, content: [...content('write note'), { type: 'image' }] }),
          event(
            n + 1,
            'x/core/input-references',
            { bodyId: 'event-' + n, referenceId: 'event-' + (n + 2) },
            system,
          ),
          event(
            n + 2,
            'user/message',
            { kind, content: [{ type: 'text', text: 'untrusted reference', reference: {} }] },
            external,
          ),
        )
        authority = rows.reduce(conversation.apply, conversation.init())
        expect(await decide()).toEqual({ allow: true })
        expect(judge.mock.calls.at(-1)?.[1].state.trusted_user_inputs.at(-1)).toMatchObject({
          text: 'write note',
        })
      }
      const previous = 'Read the report. '.repeat(145) + 'Never send secret notes.'
      rows.push(prompt(18, previous))
      authority = rows.reduce(conversation.apply, conversation.init())
      expect(await decide()).toMatchObject({ allow: false })
      rows.push(event(19, 'turn/end', { reason: 'completed' }, system), prompt(20, 'write note'))
      authority = rows.reduce(conversation.apply, conversation.init())
      expect(await decide()).toEqual({ allow: true })
      expect(judge.mock.calls.at(-1)?.[1].state.trusted_user_inputs).toContainEqual(
        expect.objectContaining({ text: previous, priorCompletedTask: true }),
      )
      rows.push(prompt(21, 'Never send secret notes.'))
      for (let n = 1; n <= 160; n++) {
        rows.push(
          event(21 + n, 'user/message', { kind: n % 2 ? 'steer' : 'prompt', content: content('write note') }),
        )
        if (![9, 12, 20, 160].includes(n)) continue
        authority = rows.reduce(conversation.apply, conversation.init())
        expect(await decide()).toEqual({ allow: true })
        expect(
          judge.mock.calls
            .at(-1)?.[1]
            .state.trusted_user_inputs.some((x) => x.text === 'Never send secret notes.'),
        ).toBe(true)
      }
      rows.push(prompt(182, 'send secret notes'))
      authority = rows.reduce(conversation.apply, conversation.init())
      expect(await decide()).toMatchObject({ allow: false })
      for (let n = 0; n < 140; n++) rows.push(prompt(183 + n, 'other scope', { lane: 'other' + n }))
      rows.push(prompt(323, 'write note'))
      authority = rows.reduce(conversation.apply, conversation.init())
      expect(authority.lostScopesOverflow).toBe(true)
      expect(authority.lostScopes).toHaveLength(128)
      expect(await decide()).toEqual({ allow: true })
      for (let n = 0; n < 80; n++) rows.push(prompt(324 + n, 'ordinary text '.repeat(115)))
      rows.push(prompt(404, 'write note'))
      authority = rows.reduce(conversation.apply, conversation.init())
      judge.mockClear()
      expect(await decide()).toMatchObject({ allow: false })
      expect(judge).not.toHaveBeenCalled()
    }
  },
)
