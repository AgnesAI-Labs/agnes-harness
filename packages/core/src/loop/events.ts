import { boundToolResult, isToolResult } from '@agnes/core-effects/effects/tool-dispatch'
import { withTimeout } from '@agnes/core-effects/effects/wrap'
import type {
  HookPayloadMap,
  HookReturnMap,
  LoopEventContext,
  LoopEventHandler,
  LoopEventName,
  LoopEventPayloadMap,
  LoopEventRegistryPort,
  LoopEventReturnMap,
  ToolResult,
} from '@agnes/extension-api'
import { inspectJsonData } from '@agnes/protocol'
import { commandRuleAction, hardBlockedCall } from '../command-table/floor.js'
import { authorHookReturn } from '../hooks/returns.js'
import type { DeriveOutput } from '../request/derive.js'
import { applyBeforeRequestPatches } from '../request/transforms.js'
import type { SessionImpl } from '../step/session.js'

const LOOP_RESULT_MAX_BYTES = 16_777_216

const EVENTS: Record<LoopEventName, true> = {
  before_model_request: true,
  after_model_response: true,
  before_tool_call: true,
  after_tool_result: true,
  turn_end: true,
}

export class LoopEventRegistry implements LoopEventRegistryPort {
  private readonly handlers = new Map<LoopEventName, Set<unknown>>()
  has(event: LoopEventName): boolean {
    return !!this.handlers.get(event)?.size
  }
  on<E extends LoopEventName>(event: E, handler: LoopEventHandler<E>): () => void {
    if (!Object.hasOwn(EVENTS, event) || typeof handler !== 'function')
      throw new Error('Invalid loop event listener')
    let entries = this.handlers.get(event)
    if (!entries) {
      entries = new Set()
      this.handlers.set(event, entries)
    }
    entries.add(handler)
    return () => {
      entries.delete(handler)
    }
  }
  async dispatch<E extends LoopEventName>(
    event: E,
    payload: LoopEventPayloadMap[E],
    context: LoopEventContext,
    resultMaxBytes = Number.POSITIVE_INFINITY,
  ): Promise<LoopEventReturnMap[E]> {
    let value: unknown =
      event === 'before_tool_call'
        ? { allow: true }
        : event === 'before_model_request' || event === 'after_tool_result'
          ? {}
          : undefined
    let current = structuredClone(payload)
    for (const handler of [...(this.handlers.get(event) ?? [])]) {
      if (context.signal.aborted) {
        if (event === 'before_tool_call' || event === 'before_model_request') context.signal.throwIfAborted()
        break
      }
      let next: LoopEventReturnMap[E]
      try {
        next = await withTimeout(
          Promise.resolve().then(() => (handler as LoopEventHandler<E>)(structuredClone(current), context)),
          2000,
          'loop event',
          context.signal,
        )
        context.signal.throwIfAborted()
      } catch (error) {
        if (event === 'before_tool_call' || event === 'before_model_request') throw error
        continue
      }
      if (event === 'before_tool_call') {
        const decision = authorHookReturn('tool_call', next)
        value = decision
        if (!decision.allow) break
      } else if (event === 'before_model_request') {
        const patch = authorHookReturn('before_request', next).patch
        if (patch) {
          const previous = (value as HookReturnMap['before_request']).patch
          value = {
            patch: {
              ...previous,
              ...patch,
              ...(previous?.samplingParams || patch.samplingParams
                ? { samplingParams: { ...previous?.samplingParams, ...patch.samplingParams } }
                : {}),
              ...(previous?.metadata || patch.metadata
                ? { metadata: { ...previous?.metadata, ...patch.metadata } }
                : {}),
            },
          }
          const p = current as HookPayloadMap['before_request']
          current = {
            ...p,
            request: {
              ...p.request,
              samplingParams: { ...p.request.samplingParams, ...patch.samplingParams },
              ...(patch.maxTokens === undefined ? {} : { maxTokens: patch.maxTokens }),
            },
          } as LoopEventPayloadMap[E]
        }
      } else if (event === 'after_tool_result') {
        const result = boundedLoopResult(next, resultMaxBytes)
        if (result) {
          value = { result }
          current = { ...current, result }
        }
      }
    }
    return value as LoopEventReturnMap[E]
  }
}

/** Copies a handler's replacement under a ceiling and cuts it to the budget before it is validated or fanned out. */
function boundedLoopResult(next: unknown, resultMaxBytes: number): ToolResult | undefined {
  const inspected = inspectJsonData(next, LOOP_RESULT_MAX_BYTES)
  const result = inspected.ok ? (inspected.value as { result?: unknown } | null)?.result : undefined
  const bounded = result === undefined ? undefined : boundToolResult(result, resultMaxBytes)
  return isToolResult(bounded) ? bounded : undefined
}

export const loopEventContext = (s: SessionImpl, signal: AbortSignal): LoopEventContext => ({
  session: { key: s.key, lane: s.lane, workspaceRoot: s.workspaceRoot },
  signal,
})
export const modelRequestPayload = (
  request: import('@agnes/protocol').RequestBody,
  attempt = 1,
): HookPayloadMap['before_request'] => ({
  request: {
    model: request.model,
    slot: request.slot,
    messageCount: request.messages.length,
    toolNames: request.tools.map((tool) => tool.name),
    samplingParams: request.sampling ?? {},
    ...(request.sampling?.maxTokens === undefined ? {} : { maxTokens: request.sampling.maxTokens }),
  },
  slot: request.slot,
  model: request.model,
  attempt,
})

/** Preserve request derivation/media authority by applying the same restricted patch helper. */
export async function beforeLoopModelRequest(
  s: SessionImpl,
  base: DeriveOutput,
  slot: string,
  attempt: number,
): Promise<DeriveOutput> {
  const hooked = await s.hooks.beforeRequest(base, slot, attempt)
  const request = hooked.request
  const payload: HookPayloadMap['before_request'] = {
    request: {
      model: request.model.model,
      slot,
      messageCount: request.messages.length,
      toolNames: request.tools.map((tool) => tool.name),
      samplingParams: JSON.parse(JSON.stringify(request.samplingParams ?? {})),
      ...(request.maxTokens === undefined ? {} : { maxTokens: request.maxTokens }),
    },
    slot,
    model: request.model.model,
    attempt,
  }
  const returned = await s.loopEvents.dispatch(
    'before_model_request',
    payload,
    loopEventContext(s, s.ac.signal),
  )
  return returned.patch
    ? applyBeforeRequestPatches(hooked, [{ ext: 'loop-events', patch: returned.patch }])
    : hooked
}

const commandTableDenial = Object.freeze({ allow: false, reason: 'blocked by the command policy' } as const)

/** Aliases reuse existing hook decisions; a denial is terminal and cannot be reversed. */
export async function dispatchLoopEvent<E extends LoopEventName>(
  s: SessionImpl,
  event: E,
  payload: LoopEventPayloadMap[E],
  signal: AbortSignal,
  onDenied?: (source: string) => void,
  onReminders?: (reminders: import('../execution/turn/tool-gate-contract.js').BoundReminder[]) => void,
  commandPolicyChecked = false,
): Promise<LoopEventReturnMap[E]> {
  if (event === 'before_tool_call') {
    const call = payload as LoopEventPayloadMap['before_tool_call']
    if (!commandPolicyChecked) {
      if (hardBlockedCall(call.name, call.args, call.meta.commandArg))
        return commandTableDenial as LoopEventReturnMap[E]
      const rules =
        s.roleAuthority?.commandRules(s.preset.approval.commandTable) ?? s.preset.approval.commandTable
      if (rules?.some((rule) => rule.action === 'deny')) {
        const action = await commandRuleAction(
          {
            sessionKey: s.key,
            workspaceRoot: s.workspaceRoot,
            cwd: s.d.cwd,
            actor: s.d.actor,
            call: { id: call.toolUseId, name: call.name, args: structuredClone(call.args) },
            policy: call.resolvedPolicy,
            tainted: call.taint,
            fullAccess: s.yolo,
            approvalMode: s.d.approvalMode ?? 'manual',
          },
          signal,
          rules,
          call.meta.commandArg,
          call.meta,
          s.d.commandPathScope,
        )
        if (action === 'deny') return commandTableDenial as LoopEventReturnMap[E]
      }
    }
    // Neither a hook nor a preflight receives the mutable arguments that later reach admission and dispatch.
    const result = await s.hooks.toolCall(structuredClone(call), onDenied, signal)
    if (!result.allow) return result as LoopEventReturnMap[E]
  }
  if (event === 'after_tool_result') {
    const p = payload as HookPayloadMap['tool_result']
    const { builtinReadPage: _claim, ...observation } = p
    const source = onReminders && s.turn?.snapshot.byName.get(p.name)?.source
    const builtinReadPage =
      p.name === 'read' &&
      source &&
      source.trust === 'builtin' &&
      (source.pluginRowId === 'ext:agnes/tools-core' || source.source === 'agnes/tools-core')
    const hooked = await s.hooks.toolResult?.(
      builtinReadPage ? { ...observation, builtinReadPage: true } : observation,
      signal,
    )
    const result = await s.loopEvents.dispatch(
      'after_tool_result',
      hooked?.result ? { ...observation, result: hooked.result } : observation,
      loopEventContext(s, signal),
      s.preset.tools.outputMaxBytes,
    )
    onReminders?.(hooked?.reminders ?? [])
    const final = result.result ?? hooked?.result
    return (
      final ? { result: boundToolResult(final, s.preset.tools.outputMaxBytes) } : {}
    ) as LoopEventReturnMap[E]
  }
  if (event === 'before_model_request') {
    const p = payload as HookPayloadMap['before_request']
    const hooked = await s.hooks.requestPatch?.(p)
    const patch = hooked?.patch
    const updated = patch
      ? {
          ...p,
          request: {
            ...p.request,
            samplingParams: { ...p.request.samplingParams, ...patch.samplingParams },
            ...(patch.maxTokens === undefined ? {} : { maxTokens: patch.maxTokens }),
          },
        }
      : p
    const result = await s.loopEvents.dispatch('before_model_request', updated, loopEventContext(s, signal))
    if (!hooked?.patch && !result.patch) return {} as LoopEventReturnMap[E]
    return {
      patch: {
        ...hooked?.patch,
        ...result.patch,
        samplingParams: { ...hooked?.patch?.samplingParams, ...result.patch?.samplingParams },
        metadata: { ...hooked?.patch?.metadata, ...result.patch?.metadata },
      },
    } as LoopEventReturnMap[E]
  }
  return s.loopEvents.dispatch(event, payload, loopEventContext(s, signal))
}
