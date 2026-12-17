import { boundHookToolResult, isToolResult } from '@agnes/core-effects/effects/tool-dispatch'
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
import { toolAuthentication } from '@agnes/extension-api/host'
import { automaticPermissionDecision, inspectJsonData } from '@agnes/protocol'
import { preflightDeclaredPaths } from '../execution/turn/preflight-paths.js'
import { withToolResultHooks } from '../execution/turn/tool-settle.js'
import { authorHookReturn, HOOK_TOOL_RESULT_MAX_BYTES } from '../hooks/returns.js'
import { reconcileStreamPreviews } from '../hooks/stream-previews.js'
import { resolveValidatedToolCallPolicy } from '../registry/tool-policy.js'
import type { DeriveOutput } from '../request/derive.js'
import { applyBeforeRequestPatches } from '../request/transforms.js'
import { verifiedToolMeta } from '../step/history.js'
import type { SessionImpl } from '../step/session.js'
import { toolArgumentError } from '../step/tool-args.js'
import { sessionTool } from '../step/tool-policy.js'

import { checkDelivery, inheritDelivery, readableDelivery } from './delivery.js'

const EVENTS: Record<LoopEventName, true> = {
  before_model_request: true,
  after_model_response: true,
  before_tool_call: true,
  after_tool_result: true,
  turn_end: true,
}

export type CoreLoopEventRegistry = LoopEventRegistryPort & {
  hasHandlers?(event: LoopEventName): boolean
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
  hasHandlers(event: LoopEventName): boolean {
    return !!this.handlers.get(event)?.size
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
          Promise.resolve().then(() => {
            checkDelivery(payload)
            return (handler as LoopEventHandler<E>)(structuredClone(current), context)
          }),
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
        const replacement = boundedLoopResult(next, resultMaxBytes, payload)
        if (replacement) {
          const result = reconcileStreamPreviews(
            (current as HookPayloadMap['tool_result']).result,
            replacement,
          )
          value = { result }
          current = { ...current, result }
        }
      }
    }
    return value as LoopEventReturnMap[E]
  }
}

/** Copies a handler's replacement under a ceiling and cuts it to the budget before it is validated or fanned out. */
function boundedLoopResult(next: unknown, resultMaxBytes: number, owner: object): ToolResult | undefined {
  const inspected = inspectJsonData(next, HOOK_TOOL_RESULT_MAX_BYTES)
  const result = inspected.ok ? (inspected.value as { result?: unknown } | null)?.result : undefined
  const bounded = result === undefined ? undefined : boundHookToolResult(result, resultMaxBytes, owner)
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

// Direct loop events have no persisted call envelope. Rebuild it from the backend definition
// and apply the same selected policy and ancestor floors before any hook receives the arguments.
async function directToolCall(s: SessionImpl, input: HookPayloadMap['tool_call'], signal: AbortSignal) {
  const { name, toolUseId, args, taint } = structuredClone(input)
  const def = sessionTool(s, name)
  if (!def || toolArgumentError(def.parameters, args)) return
  const meta = await verifiedToolMeta(s.d.log, def.meta)
  const resolvedPaths: Record<string, string> = Object.create(null)
  const turn = s.op()?.meta.turn ?? 0
  if (await preflightDeclaredPaths(s, { name, toolUseId, args }, turn, meta, signal, resolvedPaths)) return
  const envelope = resolveValidatedToolCallPolicy(def, args)
  const settings = await s.d.toolPolicySettings?.(s.preset.approval.policy ?? 'default', signal)
  const tainted = taint || s.laneTaint()
  const policy = envelope.resolvedPolicy
  const actor = s.d.actor
  const decision = await s.toolPolicy(settings?.policy).decide(
    structuredClone({
      sessionKey: s.key,
      workspaceRoot: s.workspaceRoot,
      cwd: s.d.cwd,
      actor,
      call: {
        id: toolUseId,
        name,
        args,
        description: def.description,
        parameters: def.parameters as import('@agnes/protocol').JsonValue,
        definitionFingerprint: def.definitionFingerprint,
      },
      category: def.meta.isOpenWorld ? 'external' : policy.isReadOnly ? 'read' : 'write',
      policy,
      tainted,
      fullAccess: s.yolo || automaticPermissionDecision(s.permissionContext) !== undefined,
      approvalMode: s.d.approvalMode ?? 'manual',
      ...(settings?.config === undefined ? {} : { config: settings.config }),
    }),
    signal,
  )
  if (decision.effect !== 'allow' && decision.effect !== 'ask') return
  if (sessionTool(s, name)?.definitionFingerprint !== def.definitionFingerprint) return
  return {
    name,
    toolUseId,
    args,
    actor,
    meta,
    taint: tainted,
    resolvedPaths,
    ...toolAuthentication(def.parameters),
    ...envelope,
  }
}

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
    const supplied = payload as LoopEventPayloadMap['before_tool_call']
    const call = commandPolicyChecked ? supplied : await directToolCall(s, supplied, signal)
    if (!call) return commandTableDenial as LoopEventReturnMap[E]
    const result = await s.hooks.toolCall(structuredClone(call), onDenied, signal)
    if (!result.allow) return result as LoopEventReturnMap[E]
    return s.loopEvents.dispatch('before_tool_call', call, loopEventContext(s, signal)) as Promise<
      LoopEventReturnMap[E]
    >
  }
  if (event === 'after_tool_result') {
    const original = payload as HookPayloadMap['tool_result']
    return withToolResultHooks(s, original, async (bind) => {
      const {
        builtinReadPage: _claim,
        authenticationArgs: _declared,
        originalResult: _original,
        ...resultInput
      } = original
      const observation = {
        ...resultInput,
        ...toolAuthentication(sessionTool(s, original.name)?.parameters),
      }
      const source = onReminders && s.turn?.snapshot.byName.get(original.name)?.source
      const builtinReadPage =
        original.name === 'read' &&
        source &&
        source.trust === 'builtin' &&
        (source.pluginRowId === 'ext:agnes/tools-core' || source.source === 'agnes/tools-core')
      const p = bind(
        inheritDelivery(
          builtinReadPage ? { ...observation, builtinReadPage: true as const } : { ...observation },
          original,
        ),
      )
      if (!readableDelivery(p.result)) return {} as LoopEventReturnMap[E]
      const hooked = await s.hooks.toolResult?.(p, signal).catch((error: unknown) => {
        if (readableDelivery(p.result)) throw error
        return undefined
      })
      if (!readableDelivery(p.result)) return {} as LoopEventReturnMap[E]
      const transformed = hooked?.result && reconcileStreamPreviews(observation.result, hooked.result)
      const result = await s.loopEvents.dispatch(
        'after_tool_result',
        bind(inheritDelivery(transformed ? { ...observation, result: transformed } : observation, p.result)),
        loopEventContext(s, signal),
        s.preset.tools.outputMaxBytes,
      )
      onReminders?.(hooked?.reminders ?? [])
      const final = result.result ?? transformed
      // A hook may replace the result; the replacement meets the same budget as the tool's own.
      return (
        final ? { result: boundHookToolResult(final, s.preset.tools.outputMaxBytes, p) } : {}
      ) as LoopEventReturnMap[E]
    })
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
