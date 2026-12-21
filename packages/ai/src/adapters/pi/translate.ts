import type { ResponseMeta, ToolCall } from '@agnes/protocol'
import type { Api, AssistantMessage, AssistantMessageEvent, Model } from '@earendil-works/pi-ai'
import type { WireEvent } from '../../adapter.js'
import { canonicalJson } from '../../hash.js'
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

const rawCount = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null

/** Read the provider's own counters before the SDK replaces omitted counters with zero. */
export class PiTerminalEvidence {
  private readonly finishReasons: string[] = []
  private inputTotal: number | null = null
  private output: number | null = null
  private cachedRead: number | null = null
  private reasoning: number | null = null
  private split?: { input: number; cacheRead: number; cacheWrite: number }
  private pendingUsageTrailer: string | undefined
  private usages = 0
  constructor(
    private readonly api: string,
    private readonly cacheWriteRate?: number,
  ) {}

  normalize(event: AssistantMessageEvent, interrupted: boolean): AssistantMessageEvent {
    const usage = this.lengthUsage()
    if (!usage || event.type !== 'error' || event.reason === 'aborted' || interrupted) return event
    return {
      type: 'done',
      reason: 'length',
      message: { ...event.error, stopReason: 'length', usage: { ...event.error.usage, ...usage } },
    }
  }

  private lengthUsage() {
    if (
      !this.api.endsWith('responses') ||
      this.usages !== 1 ||
      this.finishReasons.length !== 1 ||
      this.finishReasons[0] !== 'length' ||
      this.inputTotal === null ||
      this.output === null
    )
      return
    const cacheRead = this.cachedRead ?? 0
    if (cacheRead > this.inputTotal) return
    return {
      ...(this.split ?? { input: this.inputTotal - cacheRead, cacheRead, cacheWrite: 0 }),
      output: this.output,
      totalTokens: this.inputTotal + this.output,
      ...(this.reasoning !== null && this.reasoning <= this.output ? { reasoning: this.reasoning } : {}),
    }
  }

  private observeInclusiveSplit(total: number | null, read: unknown, write: unknown) {
    const cacheRead = rawCount(read)
    const cacheWrite = write === undefined && this.cacheWriteRate === 0 ? 0 : rawCount(write)
    if (total !== null && cacheRead !== null && cacheWrite !== null && cacheRead + cacheWrite <= total)
      this.split = { input: total - cacheRead - cacheWrite, cacheRead, cacheWrite }
  }

  observe(value: unknown) {
    if (!value || typeof value !== 'object') return
    const event = value as {
      type?: string
      id?: string
      model?: string
      choices?: { finish_reason?: unknown; usage?: Record<string, unknown> }[]
      usage?: Record<string, unknown>
      message?: { usage?: Record<string, unknown> }
      delta?: { stop_reason?: string }
      response?: {
        status?: string
        incomplete_details?: { reason?: string }
        error?: unknown
        output?: { type?: string; status?: string; content?: { type?: string }[] }[]
        usage?: Record<string, unknown>
      }
    }
    if (this.api === 'openai-completions' || this.api === 'mistral-conversations') {
      const pending = this.pendingUsageTrailer
      this.pendingUsageTrailer = undefined
      if (!Array.isArray(event.choices)) return
      for (const choice of event.choices)
        if (typeof choice?.finish_reason === 'string') this.finishReasons.push(choice.finish_reason)
      const usage = event.usage ?? event.choices[0]?.usage
      if (usage) {
        // Some Completions servers repeat the finish frame's cumulative usage in the
        // following empty-choice trailer. Accept one identical, response-bound copy.
        const stamp =
          typeof event.id === 'string' && event.id && typeof event.model === 'string' && event.model
            ? canonicalJson([event.id, event.model, usage])
            : undefined
        if (!event.choices.length && pending && stamp === pending) return
        if (!this.usages && event.choices.length === 1 && event.choices[0]?.finish_reason === 'stop')
          this.pendingUsageTrailer = stamp
        this.usages++
        this.inputTotal = rawCount(usage.prompt_tokens)
        this.cachedRead = rawCount(
          usage.prompt_cache_hit_tokens ??
            (usage.prompt_tokens_details as { cached_tokens?: unknown } | undefined)?.cached_tokens ??
            usage.cached_tokens,
        )
        this.output = rawCount(usage.completion_tokens)
        const detail = usage.prompt_tokens_details as Record<string, unknown> | undefined
        this.observeInclusiveSplit(
          this.inputTotal,
          detail?.cached_tokens ?? usage.prompt_cache_hit_tokens ?? usage.cached_tokens,
          detail?.cache_write_tokens,
        )
      }
    } else if (
      this.api.endsWith('responses') &&
      typeof event.type === 'string' &&
      ['response.completed', 'response.incomplete', 'response.failed'].includes(event.type)
    ) {
      const response = event.response
      // Responses names a normal stop on the envelope. An incomplete, failed or
      // refused response cannot authorize a summary even when it streamed text.
      const completed =
        event.type === 'response.completed' &&
        response?.status === 'completed' &&
        !response.error &&
        !response.incomplete_details &&
        Array.isArray(response.output) &&
        response.output.every(
          (item) =>
            (item.type === 'message' || item.type === 'reasoning') &&
            (item.status === undefined || item.status === 'completed') &&
            !item.content?.some((part) => part.type === 'refusal'),
        )
      const length =
        event.type === 'response.incomplete' &&
        response?.status === 'incomplete' &&
        !response.error &&
        ['max_output_tokens', 'length'].includes(response.incomplete_details?.reason ?? '')
      this.finishReasons.push(completed ? 'stop' : length ? 'length' : event.type)
      this.usages++
      this.inputTotal = rawCount(response?.usage?.input_tokens)
      this.cachedRead = rawCount(
        (response?.usage?.input_tokens_details as { cached_tokens?: unknown } | undefined)?.cached_tokens,
      )
      this.output = rawCount(response?.usage?.output_tokens)
      this.reasoning = rawCount(
        (response?.usage?.output_tokens_details as { reasoning_tokens?: unknown } | undefined)
          ?.reasoning_tokens,
      )
      const detail = response?.usage?.input_tokens_details as Record<string, unknown> | undefined
      this.observeInclusiveSplit(this.inputTotal, detail?.cached_tokens, detail?.cache_write_tokens)
    } else if (this.api === 'anthropic-messages') {
      if (event.type === 'message_start') {
        const u = event.message?.usage
        const buckets = [u?.input_tokens, u?.cache_read_input_tokens, u?.cache_creation_input_tokens].map(
          rawCount,
        )
        this.cachedRead = rawCount(u?.cache_read_input_tokens)
        const [input, cacheRead, cacheWrite] = buckets
        if (input != null && cacheRead != null && cacheWrite != null)
          this.split = { input, cacheRead, cacheWrite }
        this.inputTotal = buckets.every((n) => n !== null)
          ? rawCount(buckets.reduce((total, n) => total + n, 0))
          : null
      }
      if (event.type === 'message_delta' && typeof event.delta?.stop_reason === 'string') {
        this.usages++
        this.finishReasons.push(event.delta.stop_reason)
        this.output = rawCount(event.usage?.output_tokens)
      }
    }
  }

  streamObserver(
    observer: object,
    signal: AbortSignal,
    attemptId: () => string | undefined,
    provider: string,
    account: string,
  ) {
    let stopped = false
    const flush = () => {
      stopped = true
      const id = attemptId()
      if (id && 'observeLateUsage' in observer && typeof observer.observeLateUsage === 'function') {
        const evidence = this.finish(id, provider, account)
        if (evidence.finishReasons.length || evidence.inputTotal !== null || evidence.output !== null)
          observer.observeLateUsage(evidence)
      }
    }
    return Object.assign(
      (chunk: unknown) => {
        this.observe(chunk)
        if (stopped || signal.aborted) flush()
      },
      { flush },
    )
  }

  finish(attemptId: string, provider: string, account: string, raw?: string) {
    return {
      attemptId,
      provider,
      account,
      finishReasons:
        this.finishReasons.length ||
        !raw ||
        this.api === 'openai-completions' ||
        this.api === 'mistral-conversations'
          ? [...this.finishReasons]
          : [raw],
      cachedRead: this.usages === 1 ? this.cachedRead : null,
      inputTotal: this.usages === 1 ? this.inputTotal : null,
      output: this.usages === 1 ? this.output : null,
      ...(this.usages === 1 && this.split && this.output !== null
        ? { buckets: { ...this.split, output: this.output } }
        : {}),
    }
  }
}
