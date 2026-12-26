import { randomUUID } from 'node:crypto'
import {
  CoreError,
  canonicalJson,
  checkSideCallImages,
  type SideCallContent,
  sha256Hex,
  sideCallContent,
  sideCallEnvelope,
  sideCallLabel,
} from '@agnes/core'
import {
  estimateTokens,
  type ProfileModelCall,
  type SideCallFailure,
  type SideCallFinish,
  type SideCallResult,
  type SideCallUsage,
  type SideModelEntry,
} from '@agnes/extension-api'
import { estimateRequestTokens } from '@agnes/extension-api/host'
import { publicSideModel } from '@agnes/host-extensions/ext-host/side-models'
import type { ManagedModelsCaller, ManagedModelsFactory } from '@agnes/host-extensions/profile/managed-models'
import { reportsPhysicalDispatch } from '@agnes/host-providers/assemble/provider'
import {
  type InferenceEvent,
  type JsonValue,
  type ModelRecord,
  type Provider,
  type RequestBody,
  rpcError,
} from '@agnes/protocol'
import { abortable } from '../sessions/session-side-call.js'
import type { PluginModelSpend, PluginModelUsage } from './plugin-model-usage.js'

/** Calls one plugin may have in flight, as many as one conversation may run child agents. */
const CONCURRENT_CALLS = 16
/** The longest one call may stream, as in a conversation. */
const LIFETIME_MS = 30 * 60_000
const MIN_DEADLINE_MS = 100
/** One mebi-unit of UTF-16 text and a one hour retry hint: the limits session side calls have. */
const MAX_OUTPUT_TEXT = 1_048_576
const MAX_RETRY_AFTER_MS = 3_600_000

/** The configured models. Both members read the configuration in force at the time of the call. */
export type PluginModelSource = Readonly<{
  list(): readonly SideModelEntry[]
  /** Runs one request against one image of the configuration, even if it changes meanwhile. */
  run<T>(operation: (provider: Provider) => Promise<T>): Promise<T>
}>

type Usage = Extract<InferenceEvent, { type: 'usage' }>
type Failure = Extract<InferenceEvent, { type: 'error' }>
/** What one stream showed until it ended or was cut. */
type Seen = {
  text: string
  thinking: string
  sent: boolean
  usage?: Usage
  error?: Failure
  done?: Extract<InferenceEvent, { type: 'done' }>['reason']
}

const NO_TOKENS = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
const stopped = () => new Error('cancelled')

/** First come, first served slots. */
class Slots {
  private free = CONCURRENT_CALLS
  private readonly waiting = new Set<() => void>()

  async take(signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted()
    if (this.free > 0) this.free--
    else {
      let next!: () => void
      const turn = new Promise<void>((resolve) => {
        next = resolve
      })
      this.waiting.add(next)
      try {
        await abortable(turn, signal, stopped)
      } catch (error) {
        // A slot handed over in the same tick as the abort goes to the next caller.
        if (!this.waiting.delete(next)) this.release()
        throw error
      }
    }
    return () => this.release()
  }

  private release(): void {
    const [next] = this.waiting
    if (!next) this.free++
    else {
      this.waiting.delete(next)
      next()
    }
  }
}

/**
 * Serves `init.models` of managed services: the plugin's own text to one configured model, with no
 * session behind it. Managed services may start before the models are assembled; their calls wait.
 */
export function createPluginModels(input: {
  usage: PluginModelUsage
  /** Whether the installed package is still enabled and trusted as reviewed. */
  trusted(packageId: string, integrity: string): boolean
  clock(): number
}) {
  const slots = new Map<string, Slots>()
  const waits = new Map<string, number>()
  let bind!: (source: PluginModelSource) => void
  const bound = new Promise<PluginModelSource>((resolve) => {
    bind = resolve
  })

  const factory: ManagedModelsFactory = (caller) => {
    // Billing is ready once the models are; a call counted earlier would never reach it.
    void bound.then(() => input.usage.sweep())
    const authorize = () => {
      caller.assertCurrent()
      if (!input.trusted(caller.packageId, caller.integrity)) throw rpcError('CAPABILITY_DENIED')
    }
    return Object.freeze({
      async list() {
        authorize()
        const models = await abortable(bound, caller.signal, stopped).catch(() => {
          throw rpcError('CAPABILITY_DENIED')
        })
        return Object.freeze(models.list().map(publicSideModel))
      },
      async invoke(options: ProfileModelCall, signal: AbortSignal) {
        authorize()
        const call = checkCall(options, signal)
        const queue = slots.get(caller.packageId) ?? new Slots()
        slots.set(caller.packageId, queue)
        return runCall({ call, caller, signal, bound, queue, waits, authorize, ...input })
      },
    })
  }
  return { factory, bind, usage: input.usage }
}
export type PluginModels = ReturnType<typeof createPluginModels>

type CheckedCall = Readonly<{
  label: string
  target: Readonly<{ route: string; model: string }>
  deadlineMs: number | undefined
  content: SideCallContent
}>

function checkCall(options: ProfileModelCall, signal: AbortSignal): CheckedCall {
  const given: Partial<ProfileModelCall> = options ?? {}
  if (!(signal instanceof AbortSignal)) throw sideCallEnvelope('signal', 'Model call needs an AbortSignal')
  const label = sideCallLabel(given)
  const { deadlineMs } = given
  if (
    deadlineMs !== undefined &&
    !(Number.isSafeInteger(deadlineMs) && deadlineMs >= MIN_DEADLINE_MS && deadlineMs <= LIFETIME_MS)
  )
    throw sideCallEnvelope('deadline', `Model call deadlineMs must be ${MIN_DEADLINE_MS} to ${LIFETIME_MS}`)
  const target = { route: String(given.target?.route), model: String(given.target?.model) }
  return { label, target, deadlineMs, content: sideCallContent(given) }
}

function resolveModel(provider: Provider, { target, content }: CheckedCall): ModelRecord {
  const record = provider.models().find((m) => m.route === target.route && m.id === target.model)
  if (!record)
    throw new CoreError('E_MODEL_UNKNOWN', 'Model call target is not in the model catalog', {
      reason: 'target-unknown',
    })
  checkSideCallImages(record, content.messages)
  return record
}

/** The request as the adapter receives it: the plugin's text, no tools, within the model's output limit. */
function requestOf(record: ModelRecord, call: CheckedCall, rowId: string): RequestBody {
  const { system, messages, payload, sampling: requested } = call.content
  // Without the plugin's own limit the adapter applies its default for the model; some wires refuse
  // any explicit one.
  const sampling =
    requested?.maxTokens === undefined
      ? requested
      : { ...requested, maxTokens: Math.min(requested.maxTokens, record.maxTokens, record.contextWindow) }
  const body = {
    system,
    messages,
    ...(payload === undefined ? {} : { payload }),
    ...(sampling ? { sampling } : {}),
  }
  return {
    kind: 'inference',
    sessionKey: `plugin:${rowId}`,
    slot: record.slot ?? 'primary',
    route: record.route,
    model: record.id,
    contractId: record.contract_id,
    derivedHash: sha256Hex(canonicalJson({ label: call.label, target: call.target, ...body })),
    tools: [],
    ...body,
  }
}

async function runCall(input: {
  call: CheckedCall
  caller: ManagedModelsCaller
  signal: AbortSignal
  bound: Promise<PluginModelSource>
  queue: Slots
  /** Until when a vendor asked for no more requests, by session key, route and model. */
  waits: Map<string, number>
  usage: PluginModelUsage
  authorize(): void
  clock(): number
}): Promise<SideCallResult> {
  const { call, caller, usage } = input
  const invocationId = randomUUID()
  const timer = new AbortController()
  const limit = (ms: number) => setTimeout(() => timer.abort(), ms)
  const signal = AbortSignal.any([input.signal, caller.signal, timer.signal])
  const timers = call.deadlineMs === undefined ? [] : [limit(call.deadlineMs)]
  let started = input.clock()
  const failed = (
    reason: SideCallFailure,
    rest: Partial<Extract<SideCallResult, { status: 'failed' }>> = {},
  ): SideCallResult =>
    Object.freeze({
      status: 'failed',
      invocationId,
      reason,
      ...(reason === 'deadline' ? { code: 'TIMEOUT' as const } : {}),
      retryable: reason === 'deadline',
      dispatch: 'not-sent',
      ...rest,
      latencyMs: Math.max(0, input.clock() - started),
      replayed: false,
    })
  const cut = () => (timer.signal.aborted ? 'deadline' : 'cancelled')
  let release: (() => void) | undefined
  try {
    let models: PluginModelSource
    try {
      models = await abortable(input.bound, signal, stopped)
    } catch {
      return failed(cut())
    }
    // An unknown target is refused before the call waits for a slot.
    await models.run(async (provider) => void resolveModel(provider, call))
    try {
      release = await input.queue.take(signal)
    } catch {
      return failed(cut())
    }
    started = input.clock()
    timers.push(limit(LIFETIME_MS))
    return await models.run(async (provider) => {
      input.authorize()
      const record = resolveModel(provider, call)
      const wire = requestOf(record, call, caller.rowId)
      const payload = wire.payload === undefined ? 0 : estimateTokens(JSON.stringify(wire.payload))
      const expected = { ...NO_TOKENS, input: estimateRequestTokens(wire) + payload }
      let id: string
      try {
        const { packageId, rowId } = caller
        id = await usage.begin({ packageId, rowId, route: record.route, model: record.id, tokens: expected })
      } catch {
        return Object.freeze({ status: 'refused', invocationId, reason: 'usage-unrecorded' })
      }
      if (signal.aborted) {
        usage.discard(id)
        return failed(cut())
      }
      const seen = await stream(provider, wire, signal, reportsPhysicalDispatch(record.api))
      const error = adapterError(
        seen,
        input.waits,
        `${caller.rowId}\0${record.route}\0${record.id}`,
        input.clock(),
      )
      if (!seen.sent) {
        usage.discard(id)
        return signal.aborted ? failed(cut()) : failed('adapter-error', error)
      }
      const completed = seen.done !== undefined
      const spend: PluginModelSpend = {
        tokens: seen.usage?.tokens ?? {
          ...(rejected(seen) ? NO_TOKENS : expected),
          output: estimateTokens(seen.text + seen.thinking),
        },
        ...(seen.usage?.credits === undefined ? {} : { credits: seen.usage.credits }),
        creditSource: seen.usage?.creditSource ?? 'unknown',
        ...(seen.usage?.billing ? { billing: seen.usage.billing } : {}),
        interrupted: !completed,
      }
      usage.settle(id, spend)
      const spent = { dispatch: 'may-have-sent' as const, usage: usageOf(spend, seen.usage) }
      if (!completed)
        return signal.aborted ? failed(cut(), spent) : failed('adapter-error', { ...error, ...spent })
      const finish: { finishReason?: SideCallFinish } =
        seen.done === 'stop' || seen.done === 'length' ? { finishReason: seen.done } : {}
      if (seen.text.length > MAX_OUTPUT_TEXT) return failed('invalid-output', { ...finish, ...spent })
      let json: { json?: JsonValue } = {}
      if (call.content.output === 'json')
        try {
          json = { json: JSON.parse(seen.text) as JsonValue }
        } catch {
          return failed('invalid-output', { ...finish, ...(seen.text ? { text: seen.text } : {}), ...spent })
        }
      const { response } = seen.usage ?? {}
      return Object.freeze({
        status: 'ok',
        invocationId,
        text: seen.text,
        ...json,
        ...finish,
        usage: spent.usage,
        latencyMs: Math.max(0, input.clock() - started),
        ...(response && (response.id || response.model)
          ? {
              response: {
                ...(response.id ? { id: response.id } : {}),
                ...(response.model ? { model: response.model } : {}),
              },
            }
          : {}),
        replayed: false,
      })
    })
  } finally {
    release?.()
    for (const each of timers) clearTimeout(each)
  }
}

/** Reads one stream to its end. A cut stream keeps what arrived; it may already have cost money. */
async function stream(
  provider: Provider,
  wire: RequestBody,
  signal: AbortSignal,
  reportsDispatch: boolean,
): Promise<Seen> {
  const seen: Seen = { text: '', thinking: '', sent: false }
  let opened = false
  let iterator: AsyncIterator<InferenceEvent> | undefined
  try {
    iterator = provider
      .infer(wire, {
        signal,
        toolNames: [],
        retry: false,
        onPhysicalDispatch: () => {
          opened = true
        },
      })
      [Symbol.asyncIterator]()
    while (!seen.done && !seen.error) {
      const next = await abortable(iterator.next(), signal, stopped)
      if (next.done) break
      const event = next.value
      // The facade also yields `sent` before an adapter's own refusal, so it proves nothing here.
      if (event.type === 'sent') continue
      if (event.type === 'error') seen.error = event
      else opened = true
      // Text past the limit fails the call; it is read on for the usage that follows it.
      if (event.type === 'text_delta') {
        if (seen.text.length <= MAX_OUTPUT_TEXT) seen.text += event.delta
      } else if (event.type === 'thinking_delta') seen.thinking += event.delta
      else if (event.type === 'usage') seen.usage = event
      else if (event.type === 'done') seen.done = event.reason
    }
    // One more read lets the provider finish its own records after the last event.
    if (seen.done)
      await abortable(iterator.next(), AbortSignal.any([signal, AbortSignal.timeout(1000)]), stopped)
  } catch {
    // Cut or broken off: `seen` holds what is known.
  } finally {
    void Promise.resolve(iterator?.return?.()).catch(() => undefined)
  }
  // A wire that does not report the moment of sending may have sent before a loss or a rate limit.
  seen.sent = opened || (!reportsDispatch && (!rejected(seen) || seen.error?.code === 'RATE_LIMIT'))
  return seen
}

/** Whether the vendor or the adapter turned the request down; only a lost stream may have used tokens. */
function rejected({ error, text, thinking }: Seen): boolean {
  if (!error || error.reason === 'aborted' || text || thinking) return false
  return error.code !== 'TRANSPORT' && error.code !== 'TIMEOUT'
}

/**
 * The error of a call and when to try again. The adapter shares a wait the vendor asked for among all
 * calls to one model, and ends a call that would wait too long with a final timeout, unsent; here the
 * plugin decides, so it learns that it may try again and when.
 */
function adapterError({ error, sent }: Seen, waits: Map<string, number>, key: string, now: number) {
  const wait = error?.retryAfterMs
  const hint = typeof wait === 'number' && Number.isFinite(wait) && wait >= 0 ? Math.ceil(wait) : undefined
  if (hint !== undefined && hint <= MAX_RETRY_AFTER_MS) {
    waits.set(key, now + hint)
    return {
      code: error?.code ?? ('TRANSPORT' as const),
      retryable: error?.retryable ?? true,
      retryAfterMs: hint,
    }
  }
  const rest = (waits.get(key) ?? 0) - now
  if (rest <= 0) waits.delete(key)
  if (!sent && error?.code === 'TIMEOUT')
    return rest > 0
      ? { code: 'RATE_LIMIT' as const, retryable: true, retryAfterMs: rest }
      : { code: error.code, retryable: true }
  return { code: error?.code ?? ('TRANSPORT' as const), retryable: error?.retryable ?? true }
}

function usageOf(spend: PluginModelSpend, seen: Usage | undefined): SideCallUsage {
  const { ttftMs, durationMs } = seen?.timing ?? {}
  const timing = {
    ...(typeof ttftMs === 'number' ? { ttftMs } : {}),
    ...(typeof durationMs === 'number' ? { durationMs } : {}),
  }
  const priced = spend.creditSource !== 'unknown' && spend.credits !== undefined
  return Object.freeze({
    tokens: spend.tokens,
    credits: priced ? spend.credits! : 0,
    creditSource: spend.creditSource === 'gateway' ? 'gateway' : 'estimated',
    ...(spend.billing ? { billing: spend.billing } : {}),
    ...(priced ? {} : { unpriced: true as const }),
    ...(Object.keys(timing).length ? { timing } : {}),
  })
}
