import { ToolPolicyRegistry } from '@agnes/core-effects/effects/tool-providers'
import { projectUI } from '@agnes/core-ledger/project/ui'
import type { ToolContext, ToolDef } from '@agnes/extension-api'
import type { JsonValue } from '@agnes/protocol'
import { Type } from '@sinclair/typebox'
import { expect, it } from 'vitest'
import type { ActionPermitProof, ActionReady, ActionReviewPort } from '../src/index.js'
import { ToolRegistry } from '../src/registry/tools.js'
import { fixture } from './helpers/context-pipeline.js'
import { fakeProvider, toolTurn } from './helpers/fake-provider.js'
import { fakeSeams } from './helpers/fake-seams.js'
import { actor, openSession, readTool } from './helpers/open-session.js'
import { reviewedAction } from './helpers/reviewed-action.js'

const ready = {
  kind: 'write',
  reviewId: 'review',
  operationId: 'op',
  actionId: 'action',
  subjectRevision: 'subject',
  planRevision: 'plan',
  cancelEpoch: 0,
  expiresAt: '2030-01-01T00:00:00Z',
  mode: 'step',
  risk: 'outward',
  approval: 'outward_once',
  summary: 'Send the reviewed draft to A',
} as const satisfies ActionReady
const source = {
  source: 'test/official',
  trust: 'trusted',
  packageIdentity: '@test/official',
  packageVersion: '1',
  executionDomain: 'host-native-action',
} as const
const exampleParams = {
  getCapabilities: {},
  closeWindow: { appHandle: 'a', windowId: 'window' },
  click: { appHandle: 'a', snapshotId: 's', elementId: 'e' },
  listWindows: { appHandle: 'a' },
  findApps: { query: 'Editor' },
  getApp: { selector: 'Editor' },
  invoke: { appHandle: 'a', snapshotId: 's', elementId: 'e' },
  typeText: { appHandle: 'a', text: 'sample' },
  show: { appHandle: 'a' },
  paste: { appHandle: 'a', text: 'sample' },
  handoff: { appHandle: 'a', windowId: 'window', reason: 'login' },
}
async function run(
  scenario: string,
  denial = 'private-failure-detail',
  native?: { method: keyof typeof exampleParams; result?: JsonValue; review?: ActionReady },
) {
  const args = native ? { method: native.method, params: exampleParams[native.method] } : {}
  const requested = new AbortController()
  let current = true
  let grants = 0
  const prepared: ActionReady =
    native?.review ??
    (scenario === 'read' || scenario === 'handoff'
      ? {
          kind: scenario,
          reviewId: 'r',
          subjectRevision: 's',
          actionId: 'a',
          operationId: 'op',
          cancelEpoch: 0,
          expiresAt: ready.expiresAt,
        }
      : scenario === 'local-edit'
        ? {
            ...ready,
            mode: 'app',
            risk: 'critical',
            approval: 'human_once',
            localPreview: true,
            expiresAt: new Date(1_757_203_210_000).toISOString(),
          }
        : scenario === 'human'
          ? { ...ready, risk: 'critical', approval: 'human_once' }
          : scenario === 'ordinary'
            ? { ...ready, risk: 'ordinary', approval: 'covered' }
            : scenario === 'expired'
              ? { ...ready, expiresAt: '2020-01-01T00:00:00Z' }
              : scenario === 'covered' || scenario === 'mandatory'
                ? ({ ...ready, mode: 'app', risk: 'critical', approval: 'covered' } as const)
                : scenario.startsWith('local')
                  ? { ...ready, expiresAt: new Date(1_757_203_210_000).toISOString() }
                  : ready)
  const previews: string[] = []
  const approvals: string[] = []
  const proofs: ActionPermitProof[] = []
  const sent: string[] = []
  let toolBytes: number | undefined
  let reviewedBytes: number | undefined
  const sources: unknown[] = []
  const port: ActionReviewPort = {
    ...(scenario.startsWith('local')
      ? {
          async present(_call, _ready, ticket) {
            previews.push(ticket.id)
            return async () => scenario !== 'local-blocked'
          },
        }
      : {}),
    generation: 'g',
    instanceId: 'i',
    integrity: 'digest',
    textModelParameters: () => ({ ...def.parameters, description: 'Text-only operations' }),
    prepare: async (_, __, ___, input) => {
      sources.push(input)
      if (native?.method && scenario === 'deny') throw Error(denial)
      return scenario === 'access' && !grants
        ? { kind: 'access', subjectRevision: 'scope' }
        : scenario === 'deny' || scenario === 'unpaired'
          ? { kind: 'deny', code: scenario === 'unpaired' ? 'PAIRING_INCOMPLETE' : denial }
          : prepared
    },
    requestAccess: async () => {
      grants++
      return true
    },
    recheck: async () => {
      if (scenario === 'recheck') throw new Error(denial)
      return scenario === 'drift' ? { ...ready, planRevision: 'changed' } : prepared
    },
    commitCheck: () => current && scenario !== 'revoked',
    issuePermit: async (_, proof) => {
      proofs.push(proof)
      return 'private-permit'
    },
    invocation: (permit) => ({
      invoke: (_id, _args, _signal, _stage, _turn, outputMaxBytes) => {
        reviewedBytes = outputMaxBytes
        sent.push(permit)
        if (native?.method === 'findApps' && scenario === 'read') throw Error(denial)
        if (scenario === 'sync failure') throw Error('private-failure-detail')
        if (scenario === 'queue string failure') throw Error('DESKTOP_QUEUE_TIMEOUT')
        if (
          scenario === 'background refusal' ||
          scenario === 'wrong operation failure' ||
          scenario === 'wrong epoch failure'
        ) {
          const proof = proofs[0]
          if (!proof) throw Error('missing proof')
          const refused = scenario === 'background refusal'
          throw Object.defineProperty(
            Error(refused ? 'BACKGROUND_RESTORE_UNAVAILABLE' : 'DESKTOP_QUEUE_TIMEOUT'),
            'details',
            {
              value: Object.freeze({
                actionId: proof.actionId,
                effectId: proof.effectId,
                operationId: scenario === 'wrong operation failure' ? 'foreign' : proof.operationId,
                epoch: scenario === 'wrong epoch failure' ? proof.cancelEpoch + 1 : proof.cancelEpoch,
                connection: 'private-failure-detail',
                ...(refused && { dispatched: false }),
                dispatch: 'not_sent',
                effect: 'not_attempted',
                cleanup: 'clear',
              }),
            },
          )
        }
        if (scenario === 'async failure') return Promise.reject(Error('private-failure-detail'))
        return Promise.resolve(native?.result ?? null)
      },
    }),
  }
  const registry = new ToolRegistry()
  const def: ToolDef = readTool(async (_, ctx: ToolContext) => {
    toolBytes = ctx.outputMaxBytes
    const facet = ctx.nativeActionInvocation
    if (!facet || Object.keys(ctx).includes('nativeActionInvocation')) throw Error('missing private binding')
    const raw = await facet.invoke(
      ctx.session.toolUseId,
      args,
      AbortSignal.any([ctx.signal, requested.signal]),
    )
    try {
      await facet.invoke(ctx.session.toolUseId, args, ctx.signal)
      return { content: [{ type: 'text', text: 'duplicate execution' }], isError: true }
    } catch {
      /* consumed */
    }
    return {
      content: [{ type: 'text', text: 'sent' }],
      isError: (raw as { ok?: boolean } | null)?.ok === false,
    }
  })
  const name = native || scenario === 'draft' ? 'computer_use' : 'trusted_action'
  registry.add(
    {
      ...def,
      ...(native
        ? {
            parameters: Type.Object(
              {
                method: Type.Literal(native.method),
                params: Type.Object(
                  Object.fromEntries(
                    Object.keys(exampleParams[native.method]).map((key) => [key, Type.String()]),
                  ),
                  { additionalProperties: false },
                ),
              },
              { additionalProperties: false },
            ),
          }
        : {}),
      name,
      meta: {
        ...def.meta,
        isReadOnly: !!native?.method && scenario === 'read',
        isDestructive: !(native?.method && scenario === 'read'),
        isConcurrencySafe: false,
        replay: 'never',
        requiresApproval: 'always',
      },
    },
    { ...source, ...(native ? { packageIdentity: '@agnes/computer-use' } : {}), actionReview: port },
  )
  const toolPolicies = new ToolPolicyRegistry(scenario !== 'mandatory')
  if (scenario === 'mandatory')
    toolPolicies.register('test', {
      id: 'default',
      version: '1',
      decide: () => ({ effect: 'ask', reason: 'independent' }),
    })
  const script = toolTurn(name, args)
  if (scenario === 'draft')
    script.splice(1, 0, {
      type: 'text_delta',
      delta: 'Here is the draft for review:\n\n```agh-draft\nMoon\nLight\n```',
    })
  const provider = fakeProvider([script])
  const { session, log } = await openSession({
    provider,
    registry,
    toolPolicies,
    hostToolDispatch: {
      dispatch: async (input) =>
        scenario === 'not_sent'
          ? { phase: 'not_sent', error: 'offline' }
          : { phase: 'responded', result: await input.invoke() },
    },
    seams: fakeSeams({
      approval: {
        ask: async (request) => {
          approvals.push(request.summary)
          return {
            verdict: scenario === 'reject' ? 'rejected' : 'allowed-once',
            answeredBy: scenario === 'local-other' ? { ...actor, id: 'other' } : actor,
          }
        },
      },
    }),
  })
  if (scenario === 'revoked during execution' || scenario === 'cancelled before dispatch')
    session.onAppended((events) => {
      if (
        events.some(
          (e) => e.type === 'x/core/computer-action' && (e.data as { phase: string }).phase === 'executing',
        )
      ) {
        if (scenario === 'cancelled before dispatch') requested.abort()
        else current = false
      }
    })
  await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'go' }] })
  await session.acceptInput()
  await session.runInference()
  if (scenario === 'draft') {
    const tool = provider.requests[0]?.tools.find((t) => t.name === name)
    expect(tool?.parameters).toMatchObject({ description: 'Text-only operations' })
    expect(registry.resolve(name)?.parameters).toEqual(def.parameters)
  }
  await expect(session.invokeTool(name, {}, { depth: 1 })).rejects.toMatchObject({ code: 'TOOL_NOT_FOUND' })
  if (scenario === 'local-blocked' || scenario === 'local-other')
    await expect(session.runToolsPhase()).rejects.toThrow('DECISION_PREVIEW_REQUIRED')
  else await session.runToolsPhase()
  const rows = await log.scan({ fromSeq: 1, toSeq: log.lastSeq })
  const intent = rows.find((e) => e.type === 'effect/intent' && (e.data as { kind: string }).kind === 'tool')
  expect(JSON.stringify(rows)).not.toContain('private-permit')
  const projected = native
    ? (await projectUI(rows, { sessionKey: session.key })).nodes.find((n) => n.kind === 'tool')
    : undefined
  return {
    decisions: rows.filter((e) => e.type === 'decision/state').map((e) => e.data),
    projected: projected?.kind === 'tool' ? projected.computerAction : undefined,
    phases: rows.filter((e) => e.type === 'x/core/computer-action').map((e) => e.data),
    callSeq: rows.find((e) => e.type === 'tool/call')?.seq,
    sources,
    toolBytes,
    reviewedBytes,
    previews,
    approvals,
    proofs,
    sent,
    intent,
    grants,
    result: rows.find((e) => e.type === 'tool/result')?.data,
  }
}

it.each([
  'current',
  'revoked',
  'missing gate',
  'unmounted',
  'replaced at recheck',
  'replaced at permit',
] as const)('checks layered authorization at the native boundary when the request is %s', async (status) => {
  const registry = new ToolRegistry()
  const registration = reviewedAction()
  let active = status !== 'unmounted'
  let prepared = false
  const sent: JsonValue[] = []
  const args = { method: 'typeText', params: { appHandle: 'a', text: 'sample' } }
  const params = Type.Object({ appHandle: Type.String(), text: Type.String() })
  const parameters = Type.Object({ method: Type.String(), params })
  const textOnly = Type.Object({ method: Type.Literal('typeText'), params })
  const tool: ToolDef = readTool(async (_, ctx) => {
    if (!ctx.nativeActionInvocation) throw Error('missing invocation')
    await ctx.nativeActionInvocation.invoke(ctx.session.toolUseId, args, ctx.signal)
    return { content: [{ type: 'text', text: 'sent' }] }
  })
  registry.add(
    {
      ...tool,
      name: 'computer_use',
      parameters,
      meta: {
        ...tool.meta,
        isReadOnly: false,
        isDestructive: true,
        isConcurrencySafe: false,
        replay: 'never',
        requiresApproval: 'never',
      },
    },
    {
      ...registration,
      packageIdentity: '@agnes/computer-use',
      actionReviewCurrent: () => active,
      actionReview: {
        ...registration.actionReview,
        async prepare(...args) {
          prepared = true
          return registration.actionReview.prepare(...args)
        },
        async recheck(...args) {
          if (status === 'replaced at recheck') active = false
          return registration.actionReview.recheck(...args)
        },
        async issuePermit(...args) {
          if (status === 'replaced at permit') active = false
          return registration.actionReview.issuePermit(...args)
        },
        textModelParameters: () => textOnly,
        invocation: () => ({
          invoke: async (_, input) => {
            sent.push(input)
            return { dispatched: true }
          },
        }),
      },
    },
  )
  const { session, fake, revoke, log } = await fixture([toolTurn('computer_use', args)], {
    deps: {
      registry,
      hostToolDispatch: {
        dispatch: async () => {
          throw Error('missing physical gate')
        },
      },
      ...(status === 'missing gate'
        ? {}
        : {
            dispatchContextTool: async (input, authorize) => {
              const check = await authorize()
              check()
              return { phase: 'responded', result: await input.invoke() }
            },
          }),
    },
  })
  await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'go' }] })
  await session.acceptInput()
  await session.runInference()
  const offered = fake.requests[0]?.tools.find((t) => t.name === 'computer_use')
  if (status === 'unmounted') {
    expect(offered).toBeUndefined()
    await session.runToolsPhase()
    expect(prepared).toBe(false)
    expect(sent).toEqual([])
    return
  }
  expect(offered?.parameters).toMatchObject({ properties: { method: { const: 'typeText' } } })
  expect(registry.resolve('computer_use')?.parameters).toEqual(parameters)
  if (status === 'revoked')
    session.onAppended((events) => {
      if (
        events.some(
          (e) => e.type === 'x/core/computer-action' && (e.data as { phase: string }).phase === 'executing',
        )
      )
        revoke()
    })
  await session.runToolsPhase()
  if (status === 'replaced at recheck' || status === 'replaced at permit') {
    expect(prepared).toBe(true)
    expect(active).toBe(false)
    expect(sent).toEqual([])
    return
  }
  if (status === 'missing gate') {
    expect(sent).toEqual([])
    expect((await log.scan({ type: 'tool/result', limit: 1 }))[0]?.data).toMatchObject({
      code: 'HOST_DISPATCH_UNAVAILABLE',
    })
    const intents = await log.scan({ type: 'effect/intent', fromSeq: 1, toSeq: log.lastSeq })
    expect(intents.some((e) => (e.data as { kind: string }).kind === 'tool')).toBe(false)
    return
  }
  const phases = await log.scan({ type: 'x/core/computer-action', fromSeq: 1, toSeq: log.lastSeq })
  expect(phases.map((e) => e.data)).toMatchObject([
    { phase: 'executing' },
    { phase: 'settled', outcome: status === 'current' ? 'sent' : 'not_sent' },
  ])
  expect(sent).toEqual(status === 'current' ? [args] : [])
})

it('requires the same witnessed decision for a private edit in application mode', async () => {
  const r = await run('local-edit', undefined, { method: 'typeText', result: { dispatched: true } })
  expect(r.approvals).toEqual([ready.summary])
  expect(r.sent).toHaveLength(1)
  expect(r.previews).toEqual([r.proofs[0]?.decisionId])
  expect(r.decisions[0]).toMatchObject({ request: { spec: { subject: { localPreview: true } } } })
  expect(JSON.stringify(r.decisions)).not.toContain(exampleParams.typeText.text)
})

it('requires a human decision for step mode paste and reports only dispatch', async () => {
  const r = await run('human', undefined, { method: 'paste', result: { dispatched: true } })
  expect(r.decisions[0]).toMatchObject({
    request: {
      spec: { subject: { call: { args: { contentRef: { seq: r.callSeq, hash: expect.any(String) } } } } },
    },
  })
  expect(JSON.stringify(r.decisions)).not.toContain(exampleParams.paste.text)
  expect(r.approvals).toEqual([ready.summary])
  expect(r.phases).toMatchObject([
    { phase: 'waiting' },
    { phase: 'verifying' },
    { phase: 'executing' },
    { phase: 'settled', outcome: 'sent' },
  ])
  expect(r.projected).toMatchObject({ action: 'paste', phase: 'settled', outcome: 'sent' })
})
it.each([
  [
    'read',
    'getCapabilities',
    {
      platform: 'darwin',
      permissions: { accessibility: true, screenRecording: false },
      appLevelAccessibility: true,
      systemInput: false,
      keyboard: ['app'],
      sessionLocked: false,
      methods: ['listApps'],
      coordinateSpace: 'screenshot-pixels',
      browser: false,
    },
    'confirmed',
  ],
  ['read', 'listWindows', [], 'confirmed'],
  ['covered', 'getApp', { running: true, appHandle: 'a', name: 'Editor' }, 'confirmed'],
  ['covered', 'invoke', { ok: true, receipt: { dispatch: 'sent' } }, 'unknown'],
  ['covered', 'typeText', { dispatched: true }, 'sent'],
  ['covered', 'show', { dispatched: false }, 'not_sent'],
  ['covered', 'show', { dispatched: false, windowId: null, foregroundChanged: false }, 'not_sent'],
  ['covered', 'show', { dispatched: true, windowId: 'parked-B', foregroundChanged: false }, 'sent'],
  [
    'covered',
    'show',
    { dispatched: false, windowId: 'parked-B', foregroundChanged: false },
    'already_satisfied',
  ],
  ['handoff', 'handoff', { handoffId: 'ticket', state: 'waiting_for_user' }, 'waiting_for_user'],
  ['handoff', 'handoff', { state: 'waiting_for_user' }, 'unknown'],
  ['handoff', 'handoff', { handoffId: 'ticket', state: 'paused' }, 'unknown'],
] as const)(
  'reports native %s progress for %s without persisting its result (case %#)',
  async (scenario, method, result, outcome) => {
    const r = await run(scenario, undefined, { method, result: structuredClone(result) as JsonValue })
    if (scenario === 'read') {
      expect(r.toolBytes).toBeGreaterThan(0)
      expect(r.reviewedBytes).toBe(r.toolBytes)
    }
    expect(r.phases.at(-1)).toMatchObject({ phase: 'settled', action: method, outcome })
    expect(r.projected).toMatchObject({ phase: 'settled', action: method, outcome })
    expect(JSON.stringify(r.phases)).not.toContain('ticket')
  },
)

it('preserves a verified background refusal on show without treating it as satisfied', async () => {
  const r = await run('background refusal', undefined, { method: 'show' })
  expect(r.projected).toMatchObject({
    action: 'show',
    outcome: 'not_sent',
    errorCode: 'BACKGROUND_RESTORE_UNAVAILABLE',
  })
  expect(r.result).toMatchObject({ isError: true, code: 'TOOL_REJECTED_BEFORE_EFFECT' })
  expect(JSON.stringify(r.result)).toContain('Refresh the window list')
  expect(JSON.stringify(r.result)).toContain('directed input')
})

it.each([
  ['read', 'IMAGE_VALIDATION_FAILED', 'failed', 'IMAGE_VALIDATION_FAILED'],
  ['read', 'IMAGE_DELIVERY_FAILED', 'failed', 'IMAGE_DELIVERY_FAILED'],
  ['read', 'CATALOG_TIMEOUT', 'failed', 'CATALOG_TIMEOUT'],
  ['read', 'private-failure-detail', 'failed', 'READ_FAILED'],
  ['read', 'CONTROL_LOST', 'failed', 'CONTROL_LOST'],
  ['read', 'INVALID_REQUEST', 'failed', 'INVALID_REQUEST'],
  ['deny', 'DESKTOP_UNAVAILABLE', 'not_sent', 'DESKTOP_UNAVAILABLE'],
  ['deny', 'INPUT_ISOLATED', 'not_sent', 'INPUT_ISOLATED'],
  ['deny', 'SESSION_LOCKED', 'not_sent', 'SESSION_LOCKED'],
  ['deny', 'PERMISSION_REQUIRED', 'not_sent', 'PERMISSION_REQUIRED'],
  ['deny', 'RESOURCE_BUSY', 'not_sent', 'RESOURCE_BUSY'],
  ['deny', 'DESKTOP_UPDATE_REQUIRED', 'not_sent', 'DESKTOP_UPDATE_REQUIRED'],
  ['deny', 'private-failure-detail', 'not_sent', 'PREPARE_FAILED'],
])(
  'reports %s failure for findApps without a decision or private details (%s)',
  async (scenario, error, outcome, errorCode) => {
    const r = await run(scenario, error, { method: 'findApps' })
    expect(r.projected).toMatchObject({ action: 'findApps', phase: 'settled', outcome, errorCode })
    expect(r.approvals).toEqual([])
    expect(r.sent).toHaveLength(scenario === 'read' ? 1 : 0)
    expect(r.result).toMatchObject({ isError: true })
    if (scenario === 'deny') expect(r.result).toMatchObject({ code: 'ACTION_PREPARE_FAILED' })
    expect(JSON.stringify(r.result)).toContain(errorCode)
    expect(JSON.stringify([r.result, r.phases])).not.toContain('private-failure-detail')
  },
)

it.each([
  ['outward', 'covered', true],
  ['outward', 'human_once', false],
  ['outward', 'outward_once', true],
  ['ordinary', 'human_once', true],
  ['critical', 'human_once', true],
  ['critical', 'outward_once', false],
] as const)('checks app approval against the reviewed effect (%s %s)', async (risk, approval, accepted) => {
  const r = await run('app', undefined, {
    method: 'invoke',
    review: { ...ready, mode: 'app', risk, approval },
    result: { dispatched: true },
  })
  if (accepted) {
    expect(r.approvals).toEqual(approval === 'covered' ? [] : [ready.summary])
    if (approval === 'covered') expect(r.proofs[0]).not.toHaveProperty('decisionId')
    else expect(r.proofs).toMatchObject([{ decisionId: expect.any(String) }])
    expect(r.sent).toEqual(['private-permit'])
  } else {
    expect(r.result).toMatchObject({ isError: true, code: 'ACTION_REVIEW_DENIED' })
    expect(r.proofs).toEqual([])
    expect(r.sent).toEqual([])
  }
})

it.each(['paste', 'closeWindow'] as const)(
  'uses the app grant for %s without another decision',
  async (action) => {
    const r = await run('covered', undefined, { method: action, result: { dispatched: true } })
    expect(r.approvals).toEqual([])
    expect(r.decisions).toEqual([])
    expect(r.sent).toEqual(['private-permit'])
    expect(r.projected).toMatchObject({ action, phase: 'settled', outcome: 'sent' })
  },
)

it.each([
  ['revoked during execution', 'not_sent'],
  ['cancelled before dispatch', 'not_sent'],
  ['sync failure', 'unknown'],
  ['async failure', 'unknown'],
  ['queue string failure', 'unknown'],
  ['wrong operation failure', 'unknown'],
  ['wrong epoch failure', 'unknown'],
  ['recheck', 'not_sent'],
])('closes trusted progress on %s', async (scenario, outcome) => {
  const r = await run(scenario, undefined, { method: 'click' })
  expect(r.result).toMatchObject({ isError: true })
  expect(r.sent).toHaveLength(scenario.endsWith('failure') ? 1 : 0)
  if (outcome === 'unknown') {
    expect(r.result).toMatchObject({ code: 'TOOL_OUTCOME_UNKNOWN' })
    expect(JSON.stringify(r.result)).not.toMatch(/DESKTOP_QUEUE_TIMEOUT|private-failure-detail/)
  }
  expect(r.phases.at(-1)).toMatchObject({ phase: 'settled', outcome })
  expect(r.projected).toMatchObject({ phase: 'settled', outcome })
  expect(JSON.stringify(r.phases)).not.toContain('private-failure-detail')
})

it('binds local presentation to the same Core decision and denies an unwitnessed answer', async () => {
  const ok = await run('local')
  expect(ok.previews).toEqual([ok.proofs[0]?.decisionId])
  expect(ok.sent).toEqual(['private-permit'])
  expect((await run('local-other')).sent).toEqual([])
  const denied = await run('local-blocked')
  expect(denied.proofs).toEqual([])
  expect(denied.intent).toBeUndefined()
})
it('refuses self-attestation', () => {
  const registry = new ToolRegistry()
  const def = { ...(readTool() as ToolDef), actionReview: {} }
  expect(() => registry.add(def, source)).toThrow(/Host review/)
})
it.each(['step', 'covered', 'access', 'not_sent', 'read'])(
  'binds a one-shot permit to a committed intent (%s)',
  async (scenario) => {
    const r = await run(scenario)
    expect(r.approvals).toEqual(['covered', 'read'].includes(scenario) ? [] : [ready.summary])
    expect(r.grants).toBe(scenario === 'access' ? 1 : 0)
    expect(r.proofs).toMatchObject([
      {
        effectId: (r.intent?.data as { effectId: string })?.effectId,
        intentSeq: String(r.intent?.seq),
        attempt: 1,
        ...(['covered', 'read'].includes(scenario) ? {} : { decisionId: expect.any(String) }),
      },
    ])
    expect(r.sent).toEqual(scenario === 'not_sent' ? [] : ['private-permit'])
    if (scenario === 'not_sent') expect(r.result).toMatchObject({ code: 'TOOL_DISPATCH_NOT_SENT' })
  },
)
it.each(['drift', 'revoked', 'deny', 'unpaired', 'reject', 'mandatory', 'expired'])(
  'withholds intent and permit on %s',
  async (scenario) => {
    const r = await run(scenario)
    expect(r.approvals).toEqual(
      ['mandatory', 'deny', 'unpaired', 'expired'].includes(scenario) ? [] : [ready.summary],
    )
    expect(r.result).toMatchObject({ isError: true })
    if (scenario === 'unpaired')
      expect(JSON.stringify(r.result)).toMatch(
        /local connection failed.*app session.*cause is unknown.*do not retry/i,
      )
    if (scenario === 'deny') expect(JSON.stringify(r.result)).not.toContain('private-failure-detail')
    expect(r.intent).toBeUndefined()
    expect(r.proofs).toEqual([])
    expect(r.sent).toEqual([])
  },
)

it.each([
  ['VISION_UNAVAILABLE', /cannot read screenshots/i],
  ['STALE_TARGET', /STALE_TARGET.*reference.*do not repeat/i],
  ['EXPIRED_PLAN', /new plan/i],
  ['STALE_REVIEW', /new plan/i],
  ['PERMISSION_REQUIRED', /system permissions/i],
  ['USER_BUSY', /not dispatched.*wait for the user.*do not retry automatically/i],
  ['DESKTOP_QUEUE_TIMEOUT', /queue.*not dispatched.*do not retry/i],
  ['APP_ACCESS_REVOKED', /revoked.*stop.*do not/i],
  ['CLEANUP_FAILED', /stop.*release/i],
  ['INPUT_ISOLATED', /not dispatched.*release.*check again.*do not retry/i],
  ['DEVICE_UNAVAILABLE', /Plugins.*Computer Use/i],
  ['RESOURCE_BUSY', /wait until the resource is available/i],
  ['AMBIGUOUS', /ask the user.*target/i],
  ['WINDOW_NOT_EXPOSED', /WINDOW_NOT_EXPOSED.*window metadata.*controls/i],
  ['CONTROL_LOST', /connection.*user/i],
  ['UNVERIFIED', /user.*verify/i],
  ['DENIED', /denied.*do not retry/i],
  ['UNAVAILABLE', /unavailable.*authorized reads/i],
  ['TIMEOUT', /timed out.*target.*authorized/i],
  ['UNKNOWN_OUTCOME', /verify only through authorized reads.*do not repeat/i],
  ['private-failure-detail', /stop/i, /check the target again/i],
  ['USER_BUSY private-failure-detail', /stop/i, /check the target again/i],
] as const)(
  'gives safe recovery guidance for %s without dispatch',
  async (code, hint, recheckHint = hint) => {
    for (const phase of ['deny', 'recheck']) {
      const r = await run(phase, code)
      expect(r.result).toMatchObject({
        isError: true,
        code: phase === 'deny' ? 'ACTION_REVIEW_DENIED' : 'STALE_REVIEW',
      })
      const feedback = JSON.stringify(r.result)
      if (['STALE_TARGET', 'WINDOW_NOT_EXPOSED', 'VISION_UNAVAILABLE'].includes(code))
        expect(feedback).not.toMatch(/listWindows|getState|findApps|getApp|reopen|activate|use AX/i)
      expect(feedback).toMatch(phase === 'deny' ? hint : recheckHint)
      expect(feedback).not.toMatch(/private-failure-detail|pairing|status menu|menu bar/i)
      expect(r.grants).toBe(0)
      expect(r.approvals).toEqual(phase === 'deny' ? [] : [ready.summary])
      expect(r.intent).toBeUndefined()
      expect(r.proofs).toEqual([])
      expect(r.sent).toEqual([])
    }
  },
)

it('does not derive an input draft from assistant text', async () => {
  const { sources } = await run('draft')
  expect(sources).toEqual([{ seq: expect.any(Number), text: 'go' }])
})

it.each([
  'success',
  'failure',
  'revoked',
  'revoked during budget',
  'reasoning frame',
  'unbounded frame',
  'frame with prompt override',
  'changed route',
  'paused',
  'cancelled',
  'expired',
  'unsupported',
  'route inspection failed',
  'invalid geometry',
])('oneShotFrame %s keeps pixels out of results, recounts and history', async (scenario) => {
  const { mediaPng } = await import('./helpers/request-media-png.js')
  const { fakeModel } = await import('@agnes/ai/testkit')
  const { textTurn } = await import('./helpers/fake-provider.js')
  const name = 'computer_use'
  const args = { method: 'screenshot', params: { appHandle: 'a', windowId: 'window' } }
  const provider = fakeProvider([
    toolTurn(name, args),
    scenario === 'failure'
      ? [{ type: 'error', code: 'TRANSPORT', message: 'offline', reason: 'error', retryable: true }]
      : textTurn('received'),
    textTurn('later'),
  ])
  const mapped = ['reasoning frame', 'unbounded frame', 'frame with prompt override'].includes(scenario)
  const success = scenario === 'success' || scenario === 'reasoning frame'
  let model = fakeModel({ route: 'default', id: 'm', input: ['text', 'image'] })
  if (mapped) {
    const { getApiKeyProvider } = await import('@agnes/ai')
    const adapter = await getApiKeyProvider('deepseek')!.createAdapter({ modelIds: ['deepseek-flash'] })
    const flash = adapter.models('deepseek')[0]!
    model = { ...flash, route: 'default', id: 'm' }
    if (scenario === 'frame with prompt override')
      model = { ...model, compat: { chatTemplateKwargs: { instruction: 'extra prompt' } } }
    if (scenario !== 'unbounded frame')
      provider.localBounds = (wire) =>
        adapter.localBounds?.('deepseek', { ...wire, route: 'deepseek', model: flash.id })
  }
  const production = mapped
    ? (await import('@agnes/host')).createProductionImageInputTokenFallback()
    : undefined
  provider.models = () => [model]
  const received: string[] = []
  const counted: string[] = []
  const remoteImages: string[] = []
  provider.count = async (wire) => {
    for (const m of wire.messages)
      for (const b of m.content) if (b.type === 'image') remoteImages.push(b.data)
    return { source: 'unsupported' }
  }
  const delivered: boolean[] = []
  let active = true
  const bindComputerFrames = (_wire: unknown, frames: { consume(): string }[]) => {
    for (const f of frames) {
      received.push(f.consume())
      expect(() => f.consume()).toThrow()
    }
  }
  let digest = '1'.repeat(64)
  if (scenario === 'route inspection failed')
    provider.describeRoute = () => {
      throw Error('private route unavailable')
    }
  else if (scenario !== 'unsupported')
    provider.describeRoute = () => ({
      adapter: { id: 'pi', version: '0' },
      api: model.api,
      endpointHost: null,
      routeDigest: digest,
      bindComputerFrames,
    })
  const registry = new ToolRegistry()
  const read = {
    kind: 'read',
    reviewId: 'r',
    subjectRevision: 's',
    actionId: 'a',
    operationId: 'op',
    cancelEpoch: 0,
    expiresAt: ready.expiresAt,
  } as const
  let invoked = false
  let feedback: AbortSignal | undefined
  const port: ActionReviewPort = {
    generation: 'g',
    instanceId: 'i',
    integrity: 'digest',
    prepare: async () => read,
    recheck: async () => read,
    commitCheck: () => true,
    issuePermit: async () => 'permit',
    invocation: () => ({
      invoke: async (_id, _args, signal, stage, turnSignal) => {
        feedback = turnSignal
        invoked = true
        if (!stage) throw Error('missing frame port')
        const bytes = mediaPng.slice()
        try {
          await stage(
            {
              bytes,
              width: scenario === 'invalid geometry' ? 17 : 16,
              height: 16,
              frame: 'f',
              grantRevision: 1,
              until: performance.now() + (scenario === 'expired' ? -1 : 9000),
              current: () => active,
              settle: (ok: boolean) => delivered.push(ok),
            },
            signal,
          )
        } finally {
          bytes.fill(0)
        }
        return { windowId: 'window', coordinateSpace: 'screenshot-pixels' }
      },
    }),
  }
  const def: ToolDef = readTool(async (input, ctx) => {
    if (!ctx.nativeActionInvocation) throw Error('missing invocation')
    const result = await ctx.nativeActionInvocation.invoke(ctx.session.toolUseId, input as never, ctx.signal)
    if (JSON.stringify(result).includes('private-token')) throw Error('private token escaped')
    return { content: [{ type: 'text', text: 'captured, not saved' }] }
  })
  registry.add(
    {
      ...def,
      name,
      parameters: Type.Object({
        method: Type.String(),
        params: Type.Object({ appHandle: Type.String(), windowId: Type.String() }),
      }),
      meta: {
        ...def.meta,
        isReadOnly: false,
        isDestructive: true,
        isConcurrencySafe: false,
        replay: 'never',
        requiresApproval: 'never',
        isOpenWorld: true,
      },
    },
    { ...source, packageIdentity: '@agnes/computer-use', actionReview: port },
  )
  const { session, log } = await openSession({
    provider,
    registry,
    hostToolDispatch: { dispatch: async (input) => ({ phase: 'responded', result: await input.invoke() }) },
    requestMedia: {
      readArtifact: () => {
        throw Error('unexpected read')
      },
      mediaLimits: {
        maxManifestEntries: 4,
        maxSelectedImages: 4,
        maxSelectedBlocks: 8,
        maxBytesPerImage: 1024,
        maxDimensionPerImage: 1456,
        maxPixelsPerImage: 1024,
        maxSelectedBytes: 4096,
        maxSelectedPixels: 4096,
      },
      surfaceLimits: {
        maxLedgerEvents: 32,
        maxSurfaceNodes: 32,
        maxContentBlocks: 32,
        maxManifestEntries: 4,
        maxCandidateBytes: 4096,
        maxCandidatePixels: 4096,
      },
      toolImages: {
        host: 'worker',
        highResolution: false,
        capture: { maxImagesPerModelRequest: 4, maxBytesPerImage: 1024, maxImageDimension: 1456 },
        maxInspections: 8,
        nonRead: { maxImages: 4, maxPixels: 4096 },
      },
    },
    imageInputTokenFallback: (input) => {
      const { imageCount, wire } = input
      for (const m of wire.messages) for (const b of m.content) if (b.type === 'image') counted.push(b.data)
      if (scenario === 'revoked during budget') active = false
      return production ? production(input) : { tokens: 512, imageCount }
    },
  })
  await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'go' }] })
  await session.acceptInput()
  await session.runInference()
  await session.runToolsPhase()
  const results = await log.scan({ fromSeq: 1, toSeq: log.lastSeq, type: 'tool/result' })
  const noTransport = scenario === 'unsupported' || scenario === 'route inspection failed'
  if (noTransport || ['expired', 'invalid geometry'].includes(scenario)) {
    expect(results.map((r) => r.data)).toMatchObject([{ isError: true }])
    expect(invoked).toBe(!noTransport)
    if (noTransport) expect(JSON.stringify(results)).toContain('VISION_UNAVAILABLE')
    expect(received).toEqual([])
    return
  }
  expect(results.map((r) => r.data)).toMatchObject([
    { isError: false, content: [{ type: 'text', text: 'captured, not saved' }] },
  ])
  expect(received).toEqual([])
  const phases = await log.scan({ fromSeq: 1, toSeq: log.lastSeq, type: 'x/core/computer-action' })
  expect(phases.map((event) => event.data)).toMatchObject([
    { action: 'screenshot', revision: 1, phase: 'executing' },
    { action: 'screenshot', revision: 2, phase: 'settled' },
  ])
  expect(JSON.stringify(phases)).not.toMatch(/private-token|window|imageRef|image\/png/)
  expect(feedback?.aborted).toBe(false)
  if (scenario === 'paused') {
    await session.controls.apply('pause', actor, 'pause-feedback')
    expect(feedback?.aborted).toBe(true)
  }
  if (scenario === 'revoked') active = false
  if (scenario === 'changed route') digest = '2'.repeat(64)
  if (scenario === 'cancelled' || scenario === 'paused') await session.abort()
  else {
    const outcome = await session.runInference()
    if (mapped && !success) expect(outcome).toMatchObject({ phase: 'terminal', reason: 'budget' })
    if (scenario === 'failure' || scenario === 'revoked during budget')
      expect(outcome.phase).toBe('failure_drain')
  }
  if (success && session.op()) await session.endTurn('completed')
  if (success || scenario === 'cancelled') expect(feedback?.aborted).toBe(true)
  const image = Buffer.from(mediaPng).toString('base64')
  if (success || ['failure', 'revoked during budget'].includes(scenario)) {
    expect(counted.length).toBeGreaterThan(0)
    for (const placeholder of counted) {
      expect(placeholder).toHaveLength(image.length)
      expect(placeholder).not.toBe(image)
    }
  }
  expect(received).toEqual(success || scenario === 'failure' ? [image] : [])
  expect(remoteImages).toEqual([])
  expect(delivered).toEqual([success])
  active = false
  const rows = await log.scan({ fromSeq: 1, toSeq: log.lastSeq })
  expect(JSON.stringify([rows, provider.requests])).not.toContain(image)
})
