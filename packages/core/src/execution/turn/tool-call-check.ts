import type { EventInput } from '@agnes/core-common/types'
import type { JsonValue } from '@agnes/protocol'
import {
  type ResolvedToolPolicyEnvelope,
  resolveValidatedToolCallPolicy,
} from '../../registry/tool-policy.js'
import type { RegisteredTool } from '../../registry/tools.js'
import { usesLayeredAssembly } from '../../request/context-layers.js'
import { modelToolSchema } from '../../request/tool-schema.js'
import { diagnoseCall } from '../../step/model-tools.js'
import type { SessionImpl } from '../../step/session.js'
import { diagnoseToolArguments } from '../../step/tool-args.js'
import {
  argumentFallback,
  recordToolArgumentCheck,
  toolArgumentsDisabled,
} from '../../step/tool-argument-recovery.js'
import { resultOnly } from '../../step/turn-restore.js'
import { checkAction } from './action-evidence.js'
import { currentCatalogTool, missingToolMessage } from './mcp-catalog.js'
import { toolAvailability } from './tool-availability.js'
import { discloseRefusedCall } from './tool-disclosure.js'

const SCHEMA_MAX_BYTES = 2048
const WRAPPER_HINT =
  'Put parameters directly in the arguments object. Remove the outer key that repeats the tool name.'

function closedParameters(schema: RegisteredTool['parameters']): boolean {
  return schema.type === 'object' && schema.additionalProperties === false && !schema.patternProperties
}

function deferredParameterPreview(def: RegisteredTool): string | undefined {
  if (def.source.trust !== 'builtin' || def.meta.isOpenWorld) return undefined
  if (!closedParameters(def.parameters) || !closedParameters(def.modelParameters ?? def.parameters))
    return undefined
  const schema = JSON.stringify(modelToolSchema(def).parameters)
  const bytes = new TextEncoder().encode(schema)
  // Discard any incomplete code point at the preview boundary.
  return new TextDecoder().decode(bytes.subarray(0, SCHEMA_MAX_BYTES), { stream: true })
}

function isObject(value: unknown): value is object {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function hasToolNameWrapper(def: RegisteredTool, args: unknown): boolean {
  const schema = def.parameters
  if (!closedParameters(schema) || Object.hasOwn(schema.properties ?? {}, def.name) || !isObject(args))
    return false
  const [key, extra] = Object.keys(args)
  return (
    key === def.name && extra === undefined && isObject(Object.getOwnPropertyDescriptor(args, key)?.value)
  )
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
    if (availability.status === 'deferred' && !usesLayeredAssembly(s)) {
      const preview = deferredParameterPreview(def)
      return {
        refusal: {
          code: 'TOOL_NOT_DISCLOSED',
          text: `tool ${call.name}: not offered in this request, so this call did not run. It is now loaded for the next request; call it again with arguments matching its parameters${preview === undefined ? ' in the next request' : `: ${preview}`}. Loading grants no permission.`,
        },
        events: discloseRefusedCall(s, call.name),
      }
    }
    return {
      refusal: { code: 'TOOL_NOT_DISCLOSED', text: `tool ${call.name}: ${availability.message}` },
      events: [],
    }
  }
  let diagnostic = diagnoseCall(def, call.args)
  // Name only the fields this turn's shell was shown with; its hidden `description` is still taken.
  if (diagnostic && def.name === 'shell' && def.modelParameters && s.turn && resultOnly(s, s.turn))
    diagnostic = diagnoseToolArguments(def.modelParameters, call.args) ?? diagnostic
  const check = recordToolArgumentCheck(s, def, diagnostic, toolUseId)
  if (check.error) {
    const text =
      check.retryable && hasToolNameWrapper(def, call.args) ? `${check.error} ${WRAPPER_HINT}` : check.error
    return { refusal: { code: 'TOOL_ARGS_INVALID', text }, events: check.events }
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
