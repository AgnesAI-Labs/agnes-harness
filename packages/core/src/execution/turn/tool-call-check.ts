import type { EventInput } from '@agnes/core-common/types'
import type { JsonValue } from '@agnes/protocol'
import {
  type ResolvedToolPolicyEnvelope,
  resolveValidatedToolCallPolicy,
} from '../../registry/tool-policy.js'
import { usesLayeredAssembly } from '../../request/context-layers.js'
import { isBuiltinBaseTool } from '../../step/model-tools.js'
import type { SessionImpl } from '../../step/session.js'
import { toolArgumentError } from '../../step/tool-args.js'
import {
  argumentFallback,
  recordToolArgumentCheck,
  toolArgumentsDisabled,
} from '../../step/tool-argument-recovery.js'
import { checkAction } from './action-evidence.js'
import { independentWorkRefusal, minimalRequest, unattendedMinimalCode } from './independent-work.js'
import { currentCatalogTool, missingToolMessage } from './mcp-catalog.js'
import { minimalShellParameters } from './request-tools.js'
import { toolAvailability } from './tool-availability.js'
import { discloseRefusedCall } from './tool-disclosure.js'

/** The same bound `tool_describe` puts on the parameters it shows. */
const SCHEMA_MAX_BYTES = 8192
const capUtf8 = (value: string, bytes: number): string => {
  const encoded = new TextEncoder().encode(value)
  return encoded.byteLength <= bytes
    ? value
    : new TextDecoder().decode(encoded.slice(0, bytes)).replace(/\ufffd$/, '')
}

type Refusal = {
  code:
    | 'TOOL_NOT_FOUND'
    | 'TOOL_ARGS_INVALID'
    | 'TOOL_ARGS_EXHAUSTED'
    | 'TOOL_POLICY_INVALID'
    | 'TOOL_NOT_DISCLOSED'
  text: string
}
/** Validate one model call before any policy/effect, retaining the audit beside its refusal. */
export function checkModelToolCall(
  s: SessionImpl,
  call: { name: string; args: unknown },
  offered: ReadonlySet<string>,
  toolUseId: string,
): { refusal?: Refusal; policy?: ResolvedToolPolicyEnvelope; events: EventInput[] } {
  const def = s.turn?.snapshot.byName.get(call.name)
  if (!def) return { refusal: { code: 'TOOL_NOT_FOUND', text: missingToolMessage(s, call.name) }, events: [] }
  if (!currentCatalogTool(s, def))
    return {
      refusal: {
        code: 'TOOL_NOT_FOUND',
        text: `MCP tool ${call.name} was retired or replaced; search the current catalog.`,
      },
      events: [],
    }
  if (toolArgumentsDisabled(s, call.name))
    return {
      refusal: { code: 'TOOL_ARGS_EXHAUSTED', text: argumentFallback },
      events: recordToolArgumentCheck(s, def, undefined, toolUseId).events,
    }
  if (!offered.has(call.name)) {
    const availability = toolAvailability(s, call.name)
    if (availability.status === 'deferred' && !usesLayeredAssembly(s))
      return {
        refusal: {
          code: 'TOOL_NOT_DISCLOSED',
          text: `tool ${call.name}: not offered in this request, so this call did not run. It is now loaded for the next request; call it again with arguments matching its parameters: ${capUtf8(JSON.stringify(def.parameters), SCHEMA_MAX_BYTES)}. Loading grants no permission.`,
        },
        events: discloseRefusedCall(s, call.name),
      }
    return {
      refusal: { code: 'TOOL_NOT_DISCLOSED', text: `tool ${call.name}: ${availability.message}` },
      events: [],
    }
  }
  // Older clients can still submit an approval description. Only narrow hints after a real refusal.
  const error = toolArgumentError(def.parameters, call.args)
  const shown = error && def.name === 'shell' ? minimalShellParameters(s) : undefined
  const hint = shown ? (toolArgumentError(shown, call.args) ?? error) : error
  const check = recordToolArgumentCheck(s, def, hint, toolUseId)
  if (check.error) return { refusal: { code: 'TOOL_ARGS_INVALID', text: check.error }, events: check.events }
  if (unattendedMinimalCode(s) && isBuiltinBaseTool(def, 'agnes/tools-core')) {
    const request =
      call.name === 'shell' ? minimalRequest(s, s.surface(), s.op()?.meta.triggerSeq) : undefined
    const text = independentWorkRefusal(call.name, call.args, request)
    if (text) return { refusal: { code: 'TOOL_POLICY_INVALID', text }, events: check.events }
  }
  try {
    const policy = resolveValidatedToolCallPolicy(def, call.args as JsonValue)
    const rejected = checkAction(s, def, call.args, offered)
    if (rejected) return { refusal: { code: 'TOOL_POLICY_INVALID', text: rejected }, events: check.events }
    return { policy, events: check.events }
  } catch (error) {
    return {
      refusal: {
        code: 'TOOL_POLICY_INVALID',
        text: error instanceof Error ? error.message : 'tool policy classifier failed',
      },
      events: check.events,
    }
  }
}
