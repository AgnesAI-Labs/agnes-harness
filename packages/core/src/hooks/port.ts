import { CoreError } from '@agnes/core-common/types'
import { acceptHookResult } from '@agnes/core-effects/effects/tool-dispatch'
import type { HookContext, HookPayloadMap, HookReturnMap } from '@agnes/extension-api'
import { inspectJsonData, type JsonValue } from '@agnes/protocol'
import { checkDelivery } from '../loop/delivery.js'
import type { HookSnapshot } from '../registry/hooks.js'
import type { PromptSection } from '../request/contribute.js'
import type { DeriveOutput } from '../request/derive.js'
import { applyBeforeRequestPatches, applyContextResults, type ContextResult } from '../request/transforms.js'
import { raisedRisk } from '../step/approval-ask.js'
import type { HookPort } from '../step/session.js'
import { type DispatchContext, HOOK_UNHANDLED, type HookEngine } from './engine.js'
import { discoverResources, type ResourceDiscovery, type ResourceDiscoveryInputs } from './resources.js'
import { reconcileStreamPreviews, retainsResultContent } from './stream-previews.js'

type CachedContextResult = { ext: string; result: ContextResult; hook?: number }

import { contextReturnToWire } from './returns.js'

export type SessionHookInputs = {
  /** Host-owned scope that cancels only this stop decision when new human input is committed. */
  turnStoppingScope?(
    run: (signal: AbortSignal) => Promise<Awaited<ReturnType<HookPort['turnStopping']>>>,
  ): ReturnType<HookPort['turnStopping']>
  discovery?: ResourceDiscoveryInputs
  context(): DispatchContext
  budget(): HookPayloadMap['before_step']['budget']
  surface(): ReturnType<HookPayloadMap['context']['getSurface']>
  surfaceDigest(): HookPayloadMap['context']['surfaceDigest']
  verifierTier(): 0 | 1 | 2
  contextOverflow(data: { ext: string; bytes: number }): unknown
  /** A second `before_compact` plan showed up after the built-in layer's; it is dropped, not fatal
   *  (design third-party-transform-directive-hooks §3 item 5). Fired once per dropped plan. */
  compactPlanIgnored(data: { ext: string }): unknown
}

function json(value: unknown): JsonValue {
  const checked = inspectJsonData(value, Number.MAX_SAFE_INTEGER)
  if (!checked.ok) throw new CoreError('E_ENVELOPE', 'invalid hook input')
  return checked.value
}
function rejected(): never {
  throw new CoreError('E_ENVELOPE', 'hook rejected transformation')
}

/** One adapter per assembled session. Live state comes from that session, never a shared default. */
export class SessionHookPort implements HookPort {
  private discovered?: ResourceDiscovery | undefined

  resources(): ResourceDiscovery['resources'] {
    return structuredClone(this.discovered?.resources ?? [])
  }

  private turnSnapshot: HookSnapshot | undefined
  private contextResults: CachedContextResult[] = []

  private snapshot(): HookSnapshot {
    this.turnSnapshot ??= this.engine.snapshot()
    return this.turnSnapshot
  }

  constructor(
    private readonly engine: HookEngine,
    private readonly inputs: SessionHookInputs,
  ) {}

  async sessionStart(p: { reason: 'new' | 'resume'; preset: string; cwd: string }): Promise<void> {
    this.discovered = undefined
    await this.engine.dispatch('session_start', () => p, {
      ...this.inputs.context(),
      replayed: p.reason === 'resume',
    })
    if (this.inputs.discovery)
      this.discovered = await discoverResources(this.engine, this.inputs.discovery, {
        ...this.inputs.context(),
        replayed: p.reason === 'resume',
      })
  }

  async turnEnd(payload: HookPayloadMap['turn_end']): Promise<void> {
    await this.engine.dispatch(
      'turn_end',
      () => payload,
      {
        ...this.inputs.context(),
        signal: new AbortController().signal,
        replayed: false,
      },
      { snapshot: this.snapshot() },
    )
  }

  async shutdown(): Promise<void> {
    // Session execution is already cancelled; cleanup receives its own bounded dispatch signal.
    try {
      await this.engine.dispatch('shutdown', () => ({ reason: 'close' }), {
        ...this.inputs.context(),
        signal: new AbortController().signal,
        replayed: false,
      })
    } finally {
      this.turnSnapshot = undefined
      this.discovered = undefined
      this.contextResults = []
    }
  }

  async shutdownExtension(source: string, reason: 'revoke' | 'reload'): Promise<void> {
    if (!source) throw new CoreError('E_ENVELOPE', 'invalid extension shutdown source')
    await this.engine.dispatch(
      'shutdown',
      () => ({ reason }),
      {
        ...this.inputs.context(),
        signal: new AbortController().signal,
        replayed: false,
      },
      { snapshot: this.engine.snapshot(source) },
    )
  }

  resetTurn(): void {
    this.turnSnapshot = this.engine.snapshot()
    this.contextResults = []
    this.engine.resetTurn()
  }

  async beforeStep(p: Parameters<HookPort['beforeStep']>[0]): ReturnType<HookPort['beforeStep']> {
    const result = await this.engine.dispatch(
      'before_step',
      () => ({ ...p, budget: this.inputs.budget() }),
      this.inputs.context(),
      {
        snapshot: this.snapshot(),
        terminal: (value) => value.block === true || value.park === true,
      },
    )
    if (result.kind === 'rejected') return { block: true, reason: result.reason }
    return result.results.find((entry) => entry.value.block || entry.value.park)?.value ?? {}
  }

  private callContext(signal?: AbortSignal) {
    const ctx = this.inputs.context()
    return signal ? { ...ctx, signal: AbortSignal.any([signal, ctx.signal]) } : ctx
  }

  hasToolCall() {
    return this.snapshot().entries('tool_call').length > 0
  }

  async toolCall(
    p: Parameters<HookPort['toolCall']>[0],
    onDenied?: (source: string) => void,
    signal?: AbortSignal,
  ): ReturnType<HookPort['toolCall']> {
    let args: JsonValue
    try {
      args = json(p.args)
    } catch {
      return { allow: false, reason: 'invalid hook input' }
    }
    const result = await this.engine.dispatch('tool_call', () => ({ ...p, args }), this.callContext(signal), {
      snapshot: this.snapshot(),
      terminal: (value) => !value.allow,
    })
    if (result.kind === 'rejected') {
      onDenied?.(result.source)
      return { allow: false, reason: result.reason }
    }
    const deny = result.results.find((entry) => !entry.value.allow)
    if (deny) onDenied?.(deny.source)
    return deny?.value ?? { allow: true }
  }

  async turnStopping(p: Parameters<HookPort['turnStopping']>[0]): ReturnType<HookPort['turnStopping']> {
    const reason = p.proposedReason
    if (reason !== 'completed' && reason !== 'max_steps' && reason !== 'budget') rejected()
    const context = this.inputs.context()
    const dispatch = async (signal: AbortSignal): ReturnType<HookPort['turnStopping']> => {
      const result = await this.engine.dispatch(
        'turn_stopping',
        () => ({
          turn: p.turn,
          step: p.step,
          proposedReason: reason,
          ...(p.verifier
            ? {
                verifier: {
                  passed: p.verifier.verdict === 'pass',
                  reasons: p.verifier.reasons,
                  tier: this.inputs.verifierTier(),
                },
              }
            : {}),
        }),
        { ...context, signal },
        { snapshot: this.snapshot(), terminal: (value) => value.action === 'continue' },
      )
      if (signal.aborted || result.kind === 'rejected') return { action: 'stop' }
      return result.results.find((entry) => entry.value.action === 'continue')?.value ?? { action: 'stop' }
    }
    return this.inputs.turnStoppingScope ? this.inputs.turnStoppingScope(dispatch) : dispatch(context.signal)
  }

  async refreshContext(base: PromptSection[], offersTool?: HookContext['offersTool']) {
    return this.context(base, offersTool, true)
  }

  async context(
    base: PromptSection[],
    offersTool?: HookContext['offersTool'],
    refreshOnly = false,
  ): Promise<{ sections: PromptSection[]; additionalContext: string; untrustedContext: string }> {
    const registrations = this.snapshot().entries('context')
    const results: CachedContextResult[] = structuredClone(
      refreshOnly && registrations.length ? this.contextResults : (this.discovered?.contributions ?? []),
    )
    const refresh = new Set(
      results.filter((entry) => entry.result.refreshOnRequest).map((entry) => entry.hook),
    )
    const initial = applyContextResults(base, results)
    let sections = initial.sections
    let additionalContext = initial.additionalContext
    let untrustedContext = initial.untrustedContext
    let overflow = initial.overflow
    for (const [hook, registration] of registrations.entries()) {
      if (refreshOnly && !refresh.has(hook)) continue
      const outcome = await this.engine.dispatch(
        'context',
        () => ({
          sections: sections.map(({ text, ...section }) => ({ ...section, content: text })),
          surfaceDigest: this.inputs.surfaceDigest(),
          getSurface: () => this.inputs.surface(),
        }),
        { ...this.inputs.context(), ...(offersTool ? { offersTool } : {}) },
        {
          snapshot: { entries: () => [registration] },
          accept: (value, source) => {
            const entry = { ext: source, result: contextReturnToWire(value), hook }
            const index = refreshOnly ? results.findIndex((item) => item.hook === hook) : -1
            if (index < 0) results.push(entry)
            else results[index] = entry
            const applied = applyContextResults(base, results)
            sections = applied.sections
            additionalContext = applied.additionalContext
            untrustedContext = applied.untrustedContext
            overflow = applied.overflow
          },
        },
      )
      if (outcome.kind === 'rejected') {
        if (outcome.blocked) throw outcome.blocked
        // Dispatch already recorded hook-failed. Context is optional guidance, not authorization.
        // Drop stale contributions too, and leave an empty refreshable slot so recovery is live.
        const index = results.findIndex((item) => item.hook === hook)
        const empty = { ext: outcome.source, hook, result: { refreshOnRequest: true } }
        if (index >= 0) results[index] = empty
        else results.push(empty)
        const applied = applyContextResults(base, results)
        sections = applied.sections
        additionalContext = applied.additionalContext
        untrustedContext = applied.untrustedContext
        overflow = applied.overflow
      }
    }
    for (const item of overflow) {
      try {
        void Promise.resolve(this.inputs.contextOverflow(item)).catch(() => undefined)
      } catch {
        /* diagnostic isolation */
      }
    }
    this.contextResults = structuredClone(results)
    return { sections, additionalContext, untrustedContext }
  }

  async toolResult(
    p: HookPayloadMap['tool_result'],
    signal?: AbortSignal,
  ): ReturnType<NonNullable<HookPort['toolResult']>> {
    const reminders = new Map<string, import('../execution/turn/tool-gate-contract.js').BoundReminder>()
    const { originalResult: _original, ...payload } = p
    let result = p.result
    let exposeOriginal = true
    // Each handler must see the *current* accumulated result, not the original one: otherwise a
    // handler placed after another (e.g. a third-party hook after hooks-runner's own tool-result
    // interception) would read stale data and its accepted return would silently wipe out an
    // earlier accepted rewrite instead of building on it.
    const outcome = await this.engine.dispatch(
      'tool_result',
      () => ({ ...payload, ...(exposeOriginal ? { originalResult: p.result } : {}), result }),
      this.callContext(signal),
      {
        resultOwner: p,
        checkDelivery: () => checkDelivery(p.result),
        snapshot: this.snapshot(),
        accept: (value, _source, pluginRowId) => {
          if (value.reminder && pluginRowId) {
            const reminder = {
              source: pluginRowId,
              reasonCode: value.reminder.reasonCode,
              ruleIds: [...value.reminder.ruleIds].sort(),
              secretRedacted: value.reminder.secretRedacted === true,
            }
            reminders.set(JSON.stringify(reminder), reminder)
          }
          if (value.result) {
            acceptHookResult(value.result)
            // Later handlers may inspect originalResult for provenance until a transform masks the source.
            exposeOriginal &&= retainsResultContent(result, value.result) && !value.reminder?.secretRedacted
            result = reconcileStreamPreviews(result, value.result)
          }
        },
      },
    )
    if (outcome.kind === 'rejected') rejected()
    return { result, ...(reminders.size ? { reminders: [...reminders.values()] } : {}) }
  }

  async approvalRequest(
    p: HookPayloadMap['approval_request'],
  ): Promise<HookReturnMap['approval_request'] & { rewrittenBy?: readonly string[] }> {
    let request: HookReturnMap['approval_request']['request']
    const rewrittenBy = new Set<string>()
    // Same reasoning as toolResult above: fold the accumulated override back into the payload's own
    // `request` so a later handler builds on earlier accepted changes instead of overwriting them.
    // `risk`/`context`/`summary` are the only fields a return may touch, and `ApprovalRequest`
    // already requires them, so the merged payload still satisfies its own schema.
    const outcome = await this.engine.dispatch(
      'approval_request',
      () => ({ ...p, request: { ...p.request, ...request } }),
      this.inputs.context(),
      {
        snapshot: this.snapshot(),
        accept: (value, source) => {
          if (!value.request) return
          // The risk only moves up along the waterfall: a later handler cannot undo an earlier raise.
          const risk = raisedRisk(request?.risk ?? p.request.risk, value.request.risk)
          request = { ...request, ...value.request, risk }
          if (value.request.summary !== undefined || value.request.context !== undefined)
            rewrittenBy.add(source)
        },
      },
    )
    if (outcome.kind === 'rejected') rejected()
    // `exactOptionalPropertyTypes` refuses `{ request: undefined }` as a stand-in for "absent": the
    // key itself must be missing when no waterfall member supplied an override.
    return request === undefined ? {} : { request, rewrittenBy: [...rewrittenBy] }
  }

  async requestError(p: HookPayloadMap['request_error']): Promise<void> {
    await this.engine.dispatch('request_error', () => p, this.inputs.context(), { snapshot: this.snapshot() })
  }

  async formatDeviation(p: HookPayloadMap['format_deviation']): Promise<void> {
    await this.engine.dispatch('format_deviation', () => p, this.inputs.context(), {
      snapshot: this.snapshot(),
    })
  }

  async subagentStart(p: HookPayloadMap['subagent_start']): Promise<void> {
    await this.engine.dispatch('subagent_start', () => p, this.inputs.context(), {
      snapshot: this.snapshot(),
    })
  }

  async subagentEnd(p: HookPayloadMap['subagent_end']): Promise<void> {
    await this.engine.dispatch('subagent_end', () => p, this.inputs.context(), {
      snapshot: this.snapshot(),
    })
  }

  async beforeCompact(
    p: HookPayloadMap['before_compact'],
  ): ReturnType<NonNullable<HookPort['beforeCompact']>> {
    const snapshot = this.snapshot()
    if (snapshot.entries('before_compact').length === 0) return { kind: 'unhandled' }
    const outcome = await this.engine.dispatch('before_compact', () => p, this.inputs.context(), {
      snapshot,
    })
    if (outcome.kind === 'rejected') rejected()
    const participating = outcome.results.filter((entry) => entry.value !== (HOOK_UNHANDLED as unknown))
    if (participating.length === 0) return { kind: 'unhandled' }
    // Results are already in dispatch order (built-in layer first, per the registry's hookRank
    // sort): the first real plan wins, matching "whoever runs first decides"; every later plan is
    // dropped, not fatal, since a third party is now free to register on this event too.
    const plans = participating.flatMap((entry) => (entry.value === null ? [] : [entry]))
    for (const dropped of plans.slice(1)) {
      try {
        void Promise.resolve(this.inputs.compactPlanIgnored({ ext: dropped.source })).catch(() => undefined)
      } catch {
        /* diagnostic isolation */
      }
    }
    return { kind: 'handled', plan: plans[0]?.value ?? null }
  }

  async compact(p: HookPayloadMap['compact']): Promise<void> {
    await this.engine.dispatch('compact', () => p, this.inputs.context(), { snapshot: this.snapshot() })
  }

  async requestPatch(payload: HookPayloadMap['before_request']): Promise<HookReturnMap['before_request']> {
    let patch: NonNullable<HookReturnMap['before_request']['patch']> = {}
    const outcome = await this.engine.dispatch(
      'before_request',
      () => ({
        ...payload,
        request: {
          ...payload.request,
          samplingParams: { ...payload.request.samplingParams, ...patch.samplingParams },
          ...(patch.maxTokens === undefined ? {} : { maxTokens: patch.maxTokens }),
        },
      }),
      this.inputs.context(),
      {
        snapshot: this.snapshot(),
        accept: (value: HookReturnMap['before_request']) => {
          if (value.patch)
            patch = {
              ...patch,
              ...value.patch,
              samplingParams: { ...patch.samplingParams, ...value.patch.samplingParams },
              metadata: { ...patch.metadata, ...value.patch.metadata },
            }
        },
      },
    )
    if (outcome.kind === 'rejected') rejected()
    return Object.keys(patch).length ? { patch } : {}
  }

  freezeContext() {
    const discovery = this.discovered
    const snapshot = this.snapshot()
    const check = () => {
      if (
        this.hasRequestTransform() ||
        this.snapshot() !== snapshot ||
        this.discovered !== discovery ||
        (this.inputs.discovery && !discovery)
      )
        throw new CoreError('E_BUDGET', 'resource discovery or hook context is not stable')
    }
    check()
    return {
      check,
      context: async (base: PromptSection[]) => {
        check()
        if (this.hasContextHooks())
          throw new CoreError('E_BUDGET', 'primary context needs a matching foreground assembly')
        return applyContextResults(base, discovery?.contributions ?? [])
      },
    }
  }

  hasCompactionInterceptor(): boolean {
    // The bundled hooks runner observes PreCompact and always returns HOOK_UNHANDLED.
    return this.snapshot()
      .entries('before_compact')
      .some(({ meta }) => meta.trust !== 'builtin' || meta.pluginRowId !== 'ext:agnes/hooks-runner')
  }

  hasContextHooks(): boolean {
    return this.snapshot().entries('context').length > 0
  }

  hasRequestTransform(): boolean {
    return this.snapshot().entries('before_request').length > 0
  }

  async beforeRequest(base: DeriveOutput, slot: string, attempt: number): Promise<DeriveOutput> {
    let current = base
    const outcome = await this.engine.dispatch(
      'before_request',
      () => ({
        request: {
          model: current.request.model.model,
          slot,
          messageCount: current.request.messages.length,
          toolNames: current.request.tools.map((tool) => tool.name),
          samplingParams: json(current.request.samplingParams ?? {}) as Record<string, JsonValue>,
          ...(current.request.maxTokens === undefined ? {} : { maxTokens: current.request.maxTokens }),
        },
        slot,
        model: current.request.model.model,
        attempt,
      }),
      this.inputs.context(),
      {
        snapshot: this.snapshot(),
        accept: (value: HookReturnMap['before_request'], source) => {
          if (value.patch) current = applyBeforeRequestPatches(current, [{ ext: source, patch: value.patch }])
        },
      },
    )
    if (outcome.kind === 'rejected') rejected()
    return current
  }
}
