import type { ResponseMeta, ToolCall } from '@agnes/protocol'
import type { Api, AssistantMessage, AssistantMessageEvent, Model } from '@earendil-works/pi-ai'
import type { WireEvent } from '../../adapter.js'
import { type BadRequestBody, classifyPiError } from './errors.js'
import type { geminiToolSignatures } from './wire.js'

export function wireTokens(u: AssistantMessage['usage']) {
  const { input, output, cacheRead, cacheWrite, reasoning } = u
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    ...(typeof reasoning === 'number' &&
    Number.isSafeInteger(reasoning) &&
    reasoning >= 0 &&
    reasoning <= output
      ? { reasoning }
      : {}),
  }
}

export function measuredWireTokens(u: AssistantMessage['usage'] | undefined) {
  if (!u) return undefined
  const counts = [u.input, u.output, u.cacheRead, u.cacheWrite]
  if (!counts.every((v) => Number.isSafeInteger(v) && v >= 0) || !counts.some((v) => v > 0)) return undefined
  return wireTokens(u)
}

/**
 * One pi event, as zero or more outward events. Twelve kinds arrive and six leave: the bracketing
 * `*_start` / `*_end` pairs carry nothing the caller cannot see from the deltas themselves, and
 * `start` only announces a message that the opening stamp already described.
 *
 * `nextOrdinal` numbers the tool calls of one stream. It is passed in rather than kept here because
 * two streams can be in flight in one process, and a counter shared between them would hand the
 * same call two different numbers depending on interleaving.
 */
export function translateEvent(
  ev: AssistantMessageEvent,
  model: Model<Api>,
  nextOrdinal: () => number,
  wire: ResponseMeta = {},
  badRequest?: BadRequestBody,
  contentSeen = false,
  toolSignatures?: ReturnType<typeof geminiToolSignatures>,
): WireEvent[] {
  switch (ev.type) {
    case 'start':
    case 'text_start':
    case 'text_end':
    case 'thinking_start':
    case 'thinking_end':
    case 'toolcall_start':
      return []
    case 'text_delta':
      return [{ type: 'text_delta', delta: ev.delta }]
    case 'thinking_delta':
      return [{ type: 'thinking_delta', delta: ev.delta }]
    case 'toolcall_delta':
      return [{ type: 'toolcall_delta', delta: ev.delta }]
    case 'toolcall_end':
      return [
        {
          type: 'toolcall_end',
          call: {
            toolUseId: ev.toolCall.id,
            name: ev.toolCall.name,
            // Pi's JSON arrays are readonly at the type boundary; protocol consumers only read them.
            args: ev.toolCall.arguments as ToolCall['args'],
            ordinal: nextOrdinal(),
          },
        },
      ]
    case 'done': {
      // Tokens only. What they cost is priced one layer up, where the deployment's own credit rate
      // is known - an adapter pricing from the catalogue alone would produce a number in dollars for
      // a column that may not be denominated in dollars. `estimated` says a gateway did not bill it.
      const usage = translateUsage(ev.message, wire)
      // A deferred answer is not a finish this package can express yet; it reads as a stop, which is
      // the closest honest reading until the deferred path exists.
      const reason = ev.reason === 'length' ? 'length' : ev.reason === 'toolUse' ? 'toolUse' : 'stop'
      // One signature per message, because Core keeps one thinking string per message: the first
      // reasoning block that has one. The provider's own marker for where the reasoning lives
      // (e.g. `reasoning_content`) is what a later request needs to put it back in the same place.
      // Only an openai-completions stream records one, because only an openai-completions request
      // writes one back (the adapter's `replaySignature`): what the other wire protocols keep there,
      // a whole encrypted reasoning item or a redacted block's payload, would be stored and counted
      // on every step and never sent.
      const signature =
        model.api === 'openai-completions' && reason !== 'length'
          ? ev.message.content.find(
              (b) =>
                b.type === 'thinking' &&
                typeof b.thinkingSignature === 'string' &&
                b.thinkingSignature !== '',
            )
          : undefined
      const reasoning = signature?.type === 'thinking' ? signature.thinkingSignature : undefined
      const thinkingSignature =
        reason !== 'length' && toolSignatures ? toolSignatures.encode(ev.message, reasoning) : reasoning
      // Some transports deliver the truncated tool block only on the terminal message.
      // Mark its presence for Core without manufacturing a completed call or a result.
      const truncatedTool =
        reason === 'length' && ev.message.content.some((block) => block.type === 'toolCall')
      return [
        ...(truncatedTool ? [{ type: 'toolcall_delta' as const, delta: '' }] : []),
        usage,
        { type: 'done', reason, ...(thinkingSignature ? { thinkingSignature } : {}) },
      ]
    }
    case 'error': {
      // The provider ended at its token limit. pi may subsequently fail while finalizing a
      // partial tool argument. Keep the usage and length stop, never dispatch that fragment.
      if (
        ev.reason !== 'aborted' &&
        ev.error.rawStopReason === 'length' &&
        ev.error.content.some((block) => block.type === 'toolCall')
      )
        return translateEvent(
          { type: 'done', reason: 'length', message: { ...ev.error, stopReason: 'length' } },
          model,
          nextOrdinal,
          wire,
        )

      // The window comes from the model this request actually went to. Passing nothing here left one
      // arm of the classification with a single supplier - a test - and unreachable for a user: an
      // overflow the provider did not spell out is only visible against the declared window.
      const c = classifyPiError(ev.error, model.contextWindow, wire.status, badRequest, contentSeen)
      const measured = measuredWireTokens(ev.error.usage)
      return [
        ...(measured ? [translateUsage(ev.error, wire)] : []),
        {
          type: 'error',
          reason: ev.reason === 'aborted' ? 'aborted' : 'error',
          code: c.code,
          message: c.message,
          retryable: c.retryable,
          ...(c.retryAfterMs !== undefined ? { retryAfterMs: c.retryAfterMs } : {}),
          ...(ev.error.responseId ? { requestId: ev.error.responseId } : {}),
          ...withResponse(wire, ev.error.responseId, ev.error.responseModel),
        },
      ]
    }
  }
}

// Header values recorded verbatim. Every other header is recorded by name only: a value can be a
// cookie, a token or an account id, while a name - a local proxy's `x-litellm-*`, say - is the signal
// that tells a reviewer which hop actually answered.
const HEADER_VALUES = new Set([
  'x-request-id',
  'x-oneapi-request-id',
  'request-id',
  'server',
  'via',
  'cf-ray',
  'openai-processing-ms',
  'x-ratelimit-limit-requests',
  'x-ratelimit-limit-tokens',
  'x-ratelimit-remaining-requests',
  'x-ratelimit-remaining-tokens',
  'x-ratelimit-reset-requests',
  'x-ratelimit-reset-tokens',
  'retry-after',
  'retry-after-ms',
])

/** What the HTTP response itself says about who answered: status, allowlisted values, all names. */
export function responseMeta(res: Response): ResponseMeta {
  const names = [...new Set([...res.headers.keys()].map((n) => n.toLowerCase().slice(0, 128)))].sort()
  const headers: Record<string, string> = {}
  for (const name of names) {
    const value = HEADER_VALUES.has(name) ? res.headers.get(name) : null
    if (value !== null) headers[name] = value.slice(0, 256)
  }
  return {
    status: res.status,
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
    ...(names.length > 0 ? { headerNames: names.slice(0, 64) } : {}),
  }
}

/** The `response` member of a usage or error event, or nothing when nothing was learned. */
export function withResponse(wire: ResponseMeta, id?: string, model?: string): { response?: ResponseMeta } {
  const response: ResponseMeta = {
    ...wire,
    ...(id ? { id: id.slice(0, 128) } : {}),
    ...(model ? { model: model.slice(0, 256) } : {}),
  }
  return Object.keys(response).length > 0 ? { response } : {}
}

// Pi has already subtracted cache hits from Responses and DeepSeek prompt totals.
// Reasoning is reported separately for inspection and is included in output.
function translateUsage(message: AssistantMessage, wire: ResponseMeta): WireEvent {
  return {
    type: 'usage',
    tokens: wireTokens(message.usage),
    creditSource: 'estimated',
    ...withResponse(wire, message.responseId, message.responseModel),
  }
}
