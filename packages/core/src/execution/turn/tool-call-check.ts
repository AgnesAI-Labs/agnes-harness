import type { EventInput } from '@agnes/core-common/types'
import type { JsonValue } from '@agnes/protocol'
import {
  type ResolvedToolPolicyEnvelope,
  resolveValidatedToolCallPolicy,
} from '../../registry/tool-policy.js'
import { usesLayeredAssembly } from '../../request/context-layers.js'
import { closedBookRefusal } from '../../step/eval-closed-book.js'
import type { SessionImpl } from '../../step/session.js'
import { toolArgumentError } from '../../step/tool-args.js'
import {
  argumentFallback,
  recordToolArgumentCheck,
  toolArgumentsDisabled,
} from '../../step/tool-argument-recovery.js'
import { checkAction } from './action-evidence.js'
import { currentCatalogTool, missingToolMessage } from './mcp-catalog.js'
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
  const check = recordToolArgumentCheck(s, def, toolArgumentError(def.parameters, call.args), toolUseId)
  if (check.error) return { refusal: { code: 'TOOL_ARGS_INVALID', text: check.error }, events: check.events }
  // Bench build (`closed-book`): a call that would look the task up or start a ready-made engine is
  // not run. After the argument check, so a malformed call still gets its argument feedback first.
  const closedBook = s.preset.tools.evalTweaks.includes('closed-book')
    ? closedBookRefusal(call.args, {
        rerunReply: s.preset.tools.evalTweaks.includes('engine-reply-rerun'),
        probeOk: s.preset.tools.evalTweaks.includes('engine-probe-ok'),
        formalIdOk: s.preset.tools.evalTweaks.includes('formal-id-ok'),
      })
    : undefined
  if (closedBook) return { refusal: { code: 'TOOL_POLICY_INVALID', text: closedBook }, events: check.events }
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
