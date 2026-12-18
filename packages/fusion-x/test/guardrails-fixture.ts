import type {
  HookContext,
  HookEvent,
  HookHandler,
  HookPayloadMap,
  PrimaryModelSnapshot,
  SessionModelControlPort,
  SurfaceNode,
  ToolResult,
} from '@agnes/extension-api'
import { pluginRowSource } from '@agnes/host'
import { type EventEnvelope, type JsonValue, sha256Hex, type ThinkingLevel } from '@agnes/protocol'
import { expect } from 'vitest'
import { registerHooks } from '../src/hooks.js'
import { fusionProjection, PLUGIN_EVENT_PREFIX } from '../src/projection.js'
import type {
  ConsumeStagedSelectionFn,
  FusionConfig,
  FusionPlugin,
  FusionSelection,
  NudgeKind,
  Tier,
} from '../src/types.js'

const ACTOR = { id: 'system', org: 'local', role: 'system', deptPath: [], attrs: {} }
export const selection: FusionSelection = {
  schemaVersion: 1,
  snapshotId: 'test',
  mode: { planner: 'manual', worker: 'manual' },
  planner: {
    route: 'planner-account',
    model: 'opus',
    selector: 'planner-account/opus',
    canonicalId: 'opus',
    reasoning: true,
    input: ['text', 'image'],
    supportedThinking: ['low', 'medium', 'high', 'xhigh'],
    defaultThinking: 'high',
    costKnown: true,
  },
  worker: {
    route: 'worker-account',
    model: 'flash',
    selector: 'worker-account/flash',
    canonicalId: 'flash',
    reasoning: true,
    input: ['text'],
    supportedThinking: ['low', 'medium', 'xhigh'],
    defaultThinking: 'medium',
    costKnown: true,
  },
  rationale: { strategy: 'manual', warnings: [] },
}

export const ok: ToolResult = { content: [{ type: 'text', text: 'ok' }] }
export const failed: ToolResult = { ...ok, isError: true }
export const process = (exitCode: number | null): ToolResult => ({
  ...ok,
  exitCode,
  providerExecuted: true,
  timedOut: false,
  signal: null,
})
export const imageRef: ToolResult = {
  content: [{ type: 'ref', ref: { sha256: 'b'.repeat(64), size: 37, mime: 'image/png' } }],
}
export const ROW = 'ext:agnes.fusion-x/main'
const NOTE_HASH = sha256Hex(JSON.stringify([pluginRowSource(ROW), 'fusion-x:nudge']))
export const userNote = (text: string, hash = NOTE_HASH) => `[live context ${hash}]\nfusion-x:nudge\n${text}`
const stepPayload = { turn: 1, step: 2, budget: { remaining: 30, cap: null }, depth: 0 }
export const completed = { turn: 1, step: 2, proposedReason: 'completed' } as const
const contextPayload = { sections: [], surfaceDigest: { nodes: 0, tokensEstimate: 0 }, getSurface: () => [] }
export const compactPayload = { range: [1, 2], tokensBefore: 10, tokensAfter: 4, replaceSeq: 3 } as const
export const newSession = { reason: 'new', preset: 'fusion-x', cwd: '/fixture' } as const

type ModelControl = Pick<SessionModelControlPort, 'current' | 'setPrimary' | 'catalog'>

export function harness(config: FusionConfig = {}, consume: ConsumeStagedSelectionFn = () => selection) {
  const hooks = new Map<HookEvent, unknown>()
  const rows: EventEnvelope[] = []
  let surface: SurfaceNode[] = []
  const switched: Parameters<ModelControl['setPrimary']>[0][] = []
  const allowlists: (readonly string[] | undefined)[] = []
  let state = fusionProjection.init()
  let current: PrimaryModelSnapshot = { route: 'original', model: 'base' }
  let readCount = 0
  let callCount = 0
  function append(type: string, data: JsonValue, extra: Partial<EventEnvelope> = {}) {
    const seq = rows.length + 1
    const event = {
      seq,
      ts: '2026-12-15T00:00:00Z',
      id: '01AAAAAAAAAAAAAAAAAAAAAAAA',
      actor: ACTOR,
      origin: 'system',
      trust: 'trusted',
      ...extra,
      type,
      data,
    } as EventEnvelope
    const next = fusionProjection.apply(state, event)
    if (next !== state) expect(next, `Core rejects identical state copies at ${type}`).not.toEqual(state)
    state = next
    rows.push(event)
    if (type === 'user/message' && data && typeof data === 'object' && 'kind' in data)
      surface.push({
        seq,
        type,
        messageKind: data.kind === 'runtime_context' ? 'runtime_context' : 'prompt',
      })
    const op = event.surfaceOp
    if (typeof op === 'object' && op.op === 'replace')
      surface = surface.filter((node) => node.seq < op.start || node.seq > op.end)
    return seq
  }
  const model: ModelControl = {
    current: () => current,
    catalog: () => [],
    async setPrimary(input) {
      const { route, model, thinking } = input
      const snapshot = { route, model, ...(thinking == null ? {} : { thinking }) }
      append('x/core/model-switch', { slot: 'primary', from: { ...current }, to: snapshot })
      current = snapshot
      switched.push(input)
      return current
    },
  }
  const ctx = {
    session: { key: 'fixture-session' },
    sessionModel: model,
    projections: {
      async readOwn() {
        readCount++
        return {
          status: 'available',
          asOfSeq: rows.length,
          value: state,
          stateVersion: fusionProjection.stateVersion,
          name: 'fusion',
        }
      },
    },
  } as unknown as HookContext
  const plugin = {
    hooks: {
      register<E extends HookEvent>(event: E, handler: HookHandler<E>) {
        hooks.set(event, handler)
      },
    },
    eventLog: {
      async append(name: string, data: JsonValue) {
        return append(`${PLUGIN_EVENT_PREFIX}${name}`, data)
      },
    },
    childAgents: {
      setSessionAllowlist(key: string, list: { models?: readonly string[] }) {
        if (key !== ctx.session.key) throw new Error('allowlist applied to the wrong session')
        allowlists.push(list.models)
      },
    },
  } as unknown as FusionPlugin
  registerHooks(plugin, config, consume)
  function hook<E extends HookEvent>(event: E, payload: HookPayloadMap[E], context = ctx) {
    const handler = hooks.get(event) as HookHandler<E> | undefined
    if (!handler) throw new Error(`Missing hook ${event}`)
    return handler(payload, context)
  }
  function assistant() {
    append('assistant/message', { content: [], stopReason: 'tool_use' }, { origin: 'model' })
  }
  function plan(name: string, args: JsonValue = {}, toolUseId = `tool-${++callCount}`) {
    append('tool/call', { name, args, toolUseId, ordinal: callCount })
    return {
      toolUseId,
      name,
      args,
      observe: (result: ToolResult) =>
        hook('tool_result', {
          toolUseId,
          name,
          args,
          result,
          enforcement: { level: 'none', scope: [] },
        }),
      commit: (result: ToolResult) =>
        append('tool/result', {
          toolUseId,
          content: result.content.map((block) =>
            block.type === 'text'
              ? block
              : {
                  type: 'resource_link',
                  uri: `artifact://${block.ref.sha256}`,
                  mimeType: block.mime ?? block.ref.mime,
                },
          ),
          isError: result.isError === true,
          ...(result.exitCode === undefined ? {} : { exitCode: result.exitCode }),
          ...(result.structured === undefined ? {} : { structured: result.structured as JsonValue }),
        }),
    }
  }
  async function result(name: string, value: ToolResult, args: JsonValue = {}) {
    const call = plan(name, args)
    await call.observe(value)
    call.commit(value)
  }
  const closeStep = () => append('step/end', { turn: 1, step: 1 })
  const beforeStep = () => hook('before_step', stepPayload)
  return {
    append,
    hook,
    plan,
    assistant,
    model,
    setCurrent(snapshot: PrimaryModelSnapshot) {
      current = snapshot
    },
    switched,
    allowlists,
    state: () => state,
    reads: () => readCount,
    reload: () => registerHooks(plugin, config, consume),
    async start() {
      append('session/start', { preset: newSession.preset })
      await hook('session_start', newSession)
    },
    async tier(tier: Tier, level: ThinkingLevel | null = selection[tier].defaultThinking) {
      const { route, model: id } = selection[tier]
      await model.setPrimary({ route, model: id, thinking: level })
    },
    closeStep,
    beforeStep,
    context: () => hook('context', { ...contextPayload, getSurface: () => surface }),
    async mechanicalStep(count = 1, write?: string) {
      assistant()
      for (let i = 0; i < count; i++) await result('edit', ok)
      if (write) await result('write', { content: [{ type: 'text', text: write }] })
      closeStep()
      await beforeStep()
    },
    openDefaultSessions(count: number) {
      const payload = { ...newSession, preset: 'standard' }
      for (let i = 0; i < count; i++)
        hook('session_start', payload, { ...ctx, session: { ...ctx.session, key: `default-${i}` } })
    },
    call: (name: string, args: JsonValue) => hook('tool_call', { name, args } as HookPayloadMap['tool_call']),
    deliver(text = state.activeNudge?.text ?? '') {
      return append('user/message', {
        kind: 'runtime_context',
        content: [{ type: 'text', text: userNote(text) }],
      })
    },
    compact(start: number, end: number) {
      append('x/core/compaction-begin', { range: [start, end] })
      append(
        'assistant/message',
        { content: [], stopReason: 'end_turn' },
        { surfaceOp: { op: 'replace', start, end } },
      )
      append('x/core/compaction-end', { tokensAfter: 1 })
    },
    result,
    nudges: () =>
      rows
        .filter((row) => row.type === `${PLUGIN_EVENT_PREFIX}nudge`)
        .map((row) => {
          const data = row.data as { kind: NudgeKind }
          return data.kind
        }),
  }
}
