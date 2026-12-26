import { artifactUri, toLedgerContent } from '@agnes/core-effects/effects/tool-result'
import type { ToolDef } from '@agnes/extension-api'
import { Type } from '@sinclair/typebox'
import { describe, expect, it, vi } from 'vitest'
import { settleToolGate, toolReview } from '../src/execution/turn/tool-gate-contract.js'
import { ToolRegistry } from '../src/registry/tools.js'
import { fakeProvider, textTurn, toolTurn } from './helpers/fake-provider.js'
import { actor, openSession, readTool, testFsOps, testWorkspaceInvocation } from './helpers/open-session.js'

const ref = { sha256: 'a'.repeat(64), size: 3, mime: 'image/png' }

describe('toLedgerContent', () => {
  it('maps author blocks to protocol ContentBlock', () => {
    expect(
      toLedgerContent([
        { type: 'text', text: 'hi' },
        { type: 'image', ref, mime: 'image/png' },
        { type: 'ref', ref: { ...ref, mime: 'text/csv' } },
      ]),
    ).toEqual([
      { type: 'text', text: 'hi' },
      { type: 'resource_link', uri: `artifact://${'a'.repeat(64)}`, mimeType: 'image/png', name: 'image' },
      { type: 'resource_link', uri: `artifact://${'a'.repeat(64)}`, mimeType: 'text/csv', name: 'artifact' },
    ])
    expect(artifactUri(ref)).toBe(`artifact://${'a'.repeat(64)}`)
  })

  // ArtifactRef carries `mime` as a required key, so a `ref` block with no block-level mime still
  // gets one from the ref. Walked here because it is the shape base's tools actually produce: an
  // artifact handed back without restating its type.
  it('a ref block with no block-level mime takes the mime off the ref', () => {
    expect(toLedgerContent([{ type: 'ref', ref }])).toEqual([
      { type: 'resource_link', uri: `artifact://${'a'.repeat(64)}`, mimeType: 'image/png', name: 'artifact' },
    ])
  })

  // The block-level mime is what the author said this use of the artifact is, so it wins over the
  // type the artifact was stored under. Walked because the two disagree only here, and a converter
  // that read the ref first would look right in every other case.
  it('a block-level mime overrides the one on the ref', () => {
    expect(toLedgerContent([{ type: 'ref', ref, mime: 'text/csv' }])).toEqual([
      { type: 'resource_link', uri: `artifact://${'a'.repeat(64)}`, mimeType: 'text/csv', name: 'artifact' },
    ])
  })
})

describe('the tools phase records converted blocks', () => {
  // The conversion is only worth anything where it is wired in. A tool handing back an artifact is
  // the case the author shape exists for, and the row it lands on is what the next request shows the
  // model - so the assertion is on the ledger, not on the converter called a second time.
  it('an artifact a tool returns reaches the ledger as a resource_link', async () => {
    const registry = new ToolRegistry()
    registry.add(
      {
        name: 'read',
        description: 'read',
        parameters: Type.Object({}),
        meta: {
          isReadOnly: true,
          isDestructive: false,
          isConcurrencySafe: true,
          isOpenWorld: false,
          replay: 'safe',
          costHint: undefined,
          deferLoading: undefined,
          requiresApproval: undefined,
        },
        execute: async () => ({ content: [{ type: 'ref', ref, mime: 'text/csv' }] }),
      } as never,
      { source: 's', trust: 'builtin' },
    )
    const { session, log } = await openSession({
      provider: fakeProvider([toolTurn('read', { x: 1 }), textTurn('done')]),
      registry,
    })
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'go' }], actor })
    await session.run({ until: 'turn-end', signal: new AbortController().signal })
    const rows = await log.scan({ type: 'tool/result', limit: 5 })
    expect(rows[0]?.data).toMatchObject({ artifactRefs: [ref] })
    expect((rows[0]?.data as { content?: unknown })?.content).toEqual([
      { type: 'resource_link', uri: `artifact://${'a'.repeat(64)}`, mimeType: 'text/csv', name: 'artifact' },
    ])
  })

  it('projects a failed execution receipt beside its own tool-use ID on the ledger and provider request', async () => {
    const registry = new ToolRegistry()
    const receipt = { exitCode: 42, signal: null, timedOut: false, providerExecuted: true as const }
    registry.add(
      {
        ...(readTool() as ToolDef),
        name: 'shell',
        execute: async () => ({
          ...receipt,
          isError: true,
          content: [{ type: 'text', text: 'build failed' }],
        }),
      },
      { source: 's', trust: 'builtin' },
    )
    const provider = fakeProvider([toolTurn('shell', {}), textTurn('done')])
    const { session, log } = await openSession({ provider, registry })
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'build' }], actor })
    await session.run({ until: 'turn-end', signal: new AbortController().signal })
    const rows = await log.scan({ type: 'tool/result', limit: 5 })
    expect(rows).toHaveLength(1)
    expect(rows[0]?.data).toMatchObject({ ...receipt, isError: true, toolUseId: expect.any(String) })
    const { toolUseId } = rows[0]!.data as { toolUseId: string }
    expect(provider.requests[1]?.messages.filter((m) => m.role === 'tool_result')).toMatchObject([
      { ...receipt, isError: true, toolUseId },
    ])
  })

  it('records only the public structured result and never UI-only details', async () => {
    const registry = new ToolRegistry()
    const def = readTool() as ToolDef
    def.execute = async () => ({
      content: [{ type: 'text', text: 'human result' }],
      structured: { rows: 2, source: 'public' },
      details: { selectedTab: 'private-ui' },
    })
    registry.add(def, { source: 's', trust: 'builtin' })
    const { session, log } = await openSession({
      provider: fakeProvider([toolTurn('read', {}), textTurn('done')]),
      registry,
    })
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'go' }], actor })
    await session.run({ until: 'turn-end', signal: new AbortController().signal })
    const data = (await log.scan({ type: 'tool/result', limit: 5 }))[0]?.data
    expect(data).toMatchObject({ structured: { rows: 2, source: 'public' } })
    expect(data).not.toHaveProperty('providerExecuted')
    expect(JSON.stringify(data)).not.toContain('private-ui')
  })
})

it.each([
  ['shell', { code: 'SHELL_EXIT', sandbox_denial: 'sandbox-policy' }, 'process-sandbox', 'exec'],
  ['shell', { code: 'SHELL_EXIT', sandbox_denial: 'sigsys' }, 'process-sandbox', 'exec'],
  ['shell', { code: 'SHELL_EXIT', sandbox_denial: 'permission' }, null, 'exec'],
  ['shell', { code: 'SHELL_EXIT', stderr: 'cat: resource: Permission denied' }, null, 'exec'],
  ['web_fetch', { code: 'WEB_BLOCKED_URL' }, 'public-web', 'egress'],
  ['read', { code: 'E_FS_DENIED' }, 'workspace-path', 'file'],
] as const)(
  'carries the %s boundary decision without echoing captured private output',
  async (name, diagnostic, policyId, channel) => {
    const registry = new ToolRegistry()
    const def = readTool() as ToolDef
    const sigsys = 'sandbox_denial' in diagnostic && diagnostic.sandbox_denial === 'sigsys'
    const receipt =
      name === 'shell'
        ? {
            providerExecuted: true as const,
            exitCode: sigsys ? null : 1,
            signal: sigsys ? 'SIGSYS' : null,
            timedOut: false,
          }
        : undefined
    registry.add(
      {
        ...def,
        name,
        meta: {
          ...def.meta,
          ...(name === 'read' ? { paths: [{ arg: 'path', access: 'read' as const }] } : {}),
        },
        execute: async () => ({
          ...receipt,
          content: [{ type: 'text', text: 'private backend sample' }],
          isError: true,
          ...(name === 'read'
            ? { structured: { truncated: false }, details: diagnostic }
            : { structured: { ...diagnostic, ...(name === 'shell' ? { exitCode: 1 } : {}) } }),
        }),
      },
      { source: 'test', trust: 'builtin' },
    )
    const provider = fakeProvider([toolTurn(name, { path: 'a' }), textTurn('done')])
    const { session, log } = await openSession({ provider, registry })
    await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'go' }] })
    await session.run({ until: 'turn-end', signal: new AbortController().signal })
    const [row] = await log.scan({ type: 'tool/result', limit: 1 })
    expect(row?.data).toMatchObject({
      isError: true,
      structured: { code: expect.any(String), policyId, channel, reason: expect.any(String) },
    })
    const reply = provider.requests.at(-1)?.messages.find((m) => m.role === 'tool_result')
    const identity = {
      code: policyId === 'process-sandbox' ? 'POLICY_DENIED' : diagnostic.code,
      channel,
      policyId,
    }
    expect(row?.data).toMatchObject({ structured: identity })
    for (const [key, value] of Object.entries(identity))
      expect(reply?.content).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            text: expect.stringContaining(`${JSON.stringify(key)}:${JSON.stringify(value)}`),
          }),
        ]),
      )
    if (receipt) {
      expect(row?.data).toMatchObject({
        ...receipt,
        structured: { exitCode: receipt.exitCode, exit_code: receipt.exitCode },
      })
      expect(reply).toMatchObject(receipt)
    }
    expect(JSON.stringify([row?.data, provider.requests.at(-1)?.messages])).not.toContain(
      'private backend sample',
    )
  },
)

describe('the toolResult hook can override what the tools phase records and returns', () => {
  it('passes the real enforcement shape and applies the override to the ledger row', async () => {
    const registry = new ToolRegistry()
    const reader = readTool() as ToolDef
    registry.add(
      {
        ...reader,
        meta: { ...reader.meta, paths: [{ arg: 'path', access: 'read' }] },
        execute: async () => ({
          content: [
            { type: 'text', text: 'summary' },
            { type: 'text', text: 'account 1234567890123456789' },
          ],
          structured: {
            capture: [{ stdout: 'account 1234567890123456789', stderr: 'summary', bytes: 27 }],
            exitCode: 0,
          },
          details: { chunks: [{ STDOUT: ['account 1234567890123456789'] }], status: 'done' },
        }),
      },
      { source: 's', trust: 'builtin' },
    )
    const provider = fakeProvider([toolTurn('read', { path: 'a' }), textTurn('done')])
    const { session, log } = await openSession({
      cwd: '/w/sub',
      workspaceInvocation: testWorkspaceInvocation({
        ...testFsOps(),
        resolveResource: async (path) => '/w/' + path,
      }),
      provider,
      registry,
    })
    let observer: unknown
    session.loopEvents.on('after_tool_result', (p) => {
      observer = p.result
      return {}
    })
    let seenEnforcement: unknown
    let seenArgs: unknown
    session.hooks = {
      ...session.hooks,
      toolCall: async (call) => {
        expect(call.resolvedPaths).toEqual({ path: '/w/a' })
        return { allow: true }
      },
      toolResult: async (p) => {
        seenEnforcement = p.enforcement
        seenArgs = p.args
        return {
          result: {
            ...p.result,
            content: [
              { type: 'text', text: 'summary' },
              { type: 'text', text: 'account ****6789' },
            ],
          },
        }
      },
    }
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'go' }], actor })
    await session.run({ until: 'turn-end', signal: new AbortController().signal })
    // The real shape `s.d.runtime.enforcement()` returns — {level, scope} — not the placeholder the
    // design's sample code left in `{ level: enforcement(), scope: [] }`.
    expect(seenEnforcement).toEqual({ level: 'full', scope: ['file', 'network', 'process'] })
    expect(seenArgs).toEqual({ path: 'a' })
    const rows = await log.scan({ type: 'tool/result', limit: 5 })
    expect(rows[0]?.data).toMatchObject({
      content: [
        { type: 'text', text: 'summary' },
        { type: 'text', text: 'account ****6789' },
      ],
      structured: { capture: [{ stderr: 'summary', bytes: 27 }], exitCode: 0 },
    })
    expect(observer).toMatchObject({ details: { chunks: [{ STDOUT: [null] }], status: 'done' } })
    expect(JSON.stringify([rows[0]?.data, observer, provider.requests.at(-1)?.messages])).not.toContain(
      '1234567890123456789',
    )
  })
})

it('delivers fixed platform reminders after both parallel results, preserving a later loop rewrite', async () => {
  const registry = new ToolRegistry()
  registry.add(readTool(), { source: 's', trust: 'builtin' })
  const batch = toolTurn('read', { path: 'a' })
  batch.splice(2, 0, toolTurn('read', { path: 'b' }, 1)[1]!)
  const provider = fakeProvider([batch, textTurn('done')])
  const { session, log } = await openSession({ provider, registry })
  session.hooks.toolResult = async () => ({
    reminders: [{ source: 'plugin/test', ruleIds: ['internal_rule'], reasonCode: 'violation' }],
  })
  session.loopEvents.on('after_tool_result', () => ({
    result: { content: [{ type: 'text', text: 'rewritten' }] },
  }))
  await session.enqueue('next-turn', { content: [{ type: 'text', text: 'read' }], actor })
  await session.run({ until: 'turn-end', signal: new AbortController().signal })
  const rows = await log.scan({ type: ['tool/result', 'user/message'], limit: 20 })
  const reminder = rows.filter(
    (r) => r.type === 'user/message' && JSON.stringify(r.data).includes('triggered a security rule'),
  )
  const results = rows.filter((r) => r.type === 'tool/result')
  expect(results).toHaveLength(2)
  expect(reminder).toHaveLength(2)
  expect(reminder[0]!.seq).toBeGreaterThan(results[1]!.seq)
  expect(reminder[0]).toMatchObject({ origin: 'system', trust: 'trusted' })
  const wire = JSON.stringify(provider.requests[1]?.messages)
  expect(wire).toContain('triggered a security rule')
  expect(wire).not.toContain('internal_rule')
})

it('acknowledges only reminder sequences included in a delivery, even across another result and replay', async () => {
  const { session, log } = await openSession({ provider: fakeProvider([textTurn('ok')]) })
  await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'review' }] })
  await session.acceptInput()
  const marker = (id: string) =>
    session.ev('x/core/tool-reminder', { toolUseId: id, reminders: [] }, { ignorable: true })
  const first = await log.append([marker('first')])
  const append = log.append.bind(log)
  let second = 0
  const race = vi.spyOn(log, 'append').mockImplementation(async (rows, opts) => {
    if (!second && rows.some((row) => row.type === 'x/core/reminder-delivered'))
      second = (await append([marker('second')])).firstSeq
    return append(rows, opts)
  })
  await settleToolGate(session, 1)
  expect(session.state.pendingReminder.has(session.lane)).toBe(false)
  race.mockRestore()
  await settleToolGate(session, 1)
  await settleToolGate(session, 1)
  const notices = (await log.scan({ type: 'user/message', limit: 10 })).filter(
    (row) => (row.data as { kind?: string }).kind === 'runtime_context',
  )
  expect(notices.map((n) => n.sourceEventSeqs)).toEqual([[first.firstSeq], [second]])
})

it.each(['restricted', 'session-file://999/1'])(
  'completes local path admission before semantic review, approval or dispatch (%s)',
  async (path) => {
    const registry = new ToolRegistry()
    const reader = readTool() as ToolDef
    registry.add(
      {
        ...reader,
        meta: {
          ...reader.meta,
          paths: [{ arg: 'path', access: 'read', nonWorkspaceSchemes: ['session-file'] }],
        },
      },
      { source: 's', trust: 'builtin' },
    )
    const { session, log } = await openSession({
      registry,
      provider: fakeProvider([
        toolTurn('read', path.startsWith('session-file:') ? { path, save_to: 'copy.txt' } : { path }),
        textTurn('done'),
      ]),
      workspaceInvocation: testWorkspaceInvocation({
        ...testFsOps(),
        preflight: async () => {
          throw Object.assign(new Error('restricted'), { code: 'E_FS_DENIED' })
        },
      }),
    })
    const gate = vi.fn(async () => ({ allow: true as const }))
    session.hooks = { ...session.hooks, toolCall: gate }
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'read' }], actor })
    await session.run({ until: 'turn-end', signal: new AbortController().signal })
    expect(gate).not.toHaveBeenCalled()
    const [row] = await log.scan({ type: 'tool/result', limit: 1 })
    expect(row?.data).toMatchObject({
      code: path === 'restricted' ? 'E_FS_DENIED' : 'ATTACHMENT_UNAVAILABLE',
    })
    expect(await log.scan({ type: 'decision/state', limit: 1 })).toEqual([])
    expect(
      (await log.scan({ type: 'effect/intent', limit: 20 })).some(
        (row) => (row.data as { kind: string }).kind === 'tool',
      ),
    ).toBe(false)
    await session.close()
  },
)

it('dispatches read for artifact cursors and ordered session images', async () => {
  const executed: unknown[] = []
  const reader = readTool(async (args) => {
    executed.push(args)
    return { content: [{ type: 'text', text: 'read' }] }
  }) as ToolDef
  const registry = new ToolRegistry()
  registry.add(
    {
      ...reader,
      meta: {
        ...reader.meta,
        paths: [{ arg: 'path', access: 'read', nonWorkspaceSchemes: ['artifact', 'session-image'] }],
      },
    },
    { source: 'fixture', trust: 'builtin' },
  )
  const scripts = [toolTurn('read', { path: `artifact://${ref.sha256}?size=3&cursor=1` })]
  const { session, log } = await openSession({ registry, provider: fakeProvider(scripts) })
  try {
    const image = { type: 'image', mimeType: 'image/png', data: 'YQ==' }
    const row = await log.append([session.ev('user/message', { content: [image, image] })])
    const path = `session-image://${row.firstSeq}/2,${row.firstSeq}/1`
    scripts.push(toolTurn('read', { path }), textTurn('done'))
    await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'read' }] })
    await session.run({ until: 'turn-end', signal: session.ac.signal })
    expect(executed).toEqual([{ path: `artifact://${ref.sha256}?size=3&cursor=1` }, { path }])
  } finally {
    await session.close()
  }
})

it('binds approval, target recheck and safe dispatch recovery to the same provider identity', async () => {
  let destination = '/w/original'
  const { session, log } = await openSession({
    provider: fakeProvider([textTurn('done')]),
    workspaceInvocation: testWorkspaceInvocation({
      ...testFsOps(),
      resolveResource: async () => destination,
    }),
  })
  const meta = { ...(readTool() as ToolDef).meta, paths: [{ arg: 'path', access: 'read' as const }] }
  const call = { name: 'read', args: { path: 'alias' }, toolUseId: 't', argsSeq: 1 } as Parameters<
    typeof toolReview
  >[1]
  // Rehydrate the open lane's durable security revision before the isolated admission check.
  await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'check' }] })
  await session.step()
  const make = () => toolReview(session, call, meta, {}, 1, session.ac.signal)
  session.hooks = { ...session.hooks, hasToolCall: () => false }
  const withoutHooks = make()
  await withoutHooks.preflight()
  expect(withoutHooks.intentRows()).toHaveLength(1)
  expect(withoutHooks.approvedArgs()).toEqual({ path: destination })
  destination = '/w/changed'
  await expect(withoutHooks.recheck()).rejects.toThrow('destination changed')
  destination = '/w/original'
  await log.append([
    session.ev('x/core/tool-reminder', { toolUseId: 'sibling', reminders: [] }, { ignorable: true }),
  ])
  expect(() => withoutHooks.commitCheck()).not.toThrow()
  // A registered veto hook additionally binds the lane's security revision.
  session.hooks = { ...session.hooks, hasToolCall: () => true }
  const first = make()
  expect(await first.preflight()).toBeUndefined()
  expect(first.approvedArgs()).toEqual({ path: destination })
  const rows = first.intentRows()
  expect(rows).toHaveLength(1)
  const receipt = await log.append(rows)
  const recovered = make()
  await recovered.recover(receipt.firstSeq - 1)
  expect(recovered.boundResources.get('alias')).toBe(destination)
  destination = '/w/other'
  await expect(first.recheck()).rejects.toThrow('destination changed')
  await expect(make().recover(receipt.firstSeq - 1)).rejects.toThrow('Recovered destination')
  const next = make()
  await next.preflight()
  expect(next.approvalBinding()).not.toEqual(first.approvalBinding())
  await session.close()
})

it.each([
  ['.', '/w/child'],
  ['src', '/w/child/src'],
])('reviews and lists the same path under a nested cwd (%s)', async (requested, expected) => {
  const listed: string[] = [],
    reviewed: unknown[] = []
  const registry = new ToolRegistry()
  const tool = readTool(async (args, ctx) => {
    await ctx.fs.list((args as { path?: string }).path ?? ctx.cwd)
    return { content: [{ type: 'text', text: 'done' }] }
  }) as ToolDef
  registry.add(
    {
      ...tool,
      name: 'ls',
      meta: { ...tool.meta, paths: [{ arg: 'path', access: 'read', relativeTo: 'cwd', default: '.' }] },
    },
    { source: 'builtin', trust: 'builtin' },
  )
  const { session } = await openSession({
    registry,
    provider: fakeProvider([toolTurn('ls', requested === '.' ? {} : { path: requested }), textTurn('done')]),
    cwd: '/w/child',
    workspaceInvocation: testWorkspaceInvocation({
      ...testFsOps(),
      resolveResource: async (p) => p,
      list: async (p) => {
        listed.push(p)
        return []
      },
    }),
  })
  session.hooks.toolCall = async (call) => {
    reviewed.push(call.resolvedPaths)
    return { allow: true }
  }
  await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'list directory' }] })
  await session.run({ until: 'turn-end', signal: session.ac.signal })
  expect(reviewed).toEqual([{ path: expected }])
  expect(listed).toEqual([expected])
  await session.close()
})
