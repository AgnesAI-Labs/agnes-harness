import type { ModelRetryAttempt } from '../gen/ts/agnes-v1.js'
import type {
  AiErrorCode,
  CountResult,
  InferenceEvent,
  ModelRecord,
  RequestBody,
  SlotName,
  TokenCounts,
} from '../gen/ts/model.js'

// The two closed sets model.json spells as enums, restated once as runtime tuples so callers can
// iterate them (a doctor listing every slot, an error-code mapping table) without reaching into a
// generated TypeBox union. `satisfies` pins every element to a real member; test/model-schema.test.ts
// pins the other direction, that neither tuple is a subset of its enum.
export const AI_ERROR_CODES = [
  'AUTH',
  'RATE_LIMIT',
  'QUOTA',
  'OVERFLOW',
  'TIMEOUT',
  'NO_MODEL',
  'NO_ADAPTER',
  'FORMAT',
  'TRANSPORT',
  'CONTRACT_MISMATCH',
  'ABORTED',
] as const satisfies readonly AiErrorCode[]

export const SLOT_NAMES = [
  'primary',
  'escalation',
  'fast',
  'compaction',
  'verifier',
  'image',
  'video',
] as const satisfies readonly SlotName[]

// The model-layer seam: exactly one implementation is fitted per assembled session, and the kernel
// calls it every step. It lives here rather than beside its implementation because both sides of the
// seam — the caller that fits it and the package that implements it — must agree on one declaration,
// and this package is the only one both of them may depend on. It carries methods, so it is written
// by hand instead of being generated from a data schema.
//
// `infer` takes the plain request shape, not a branded one: the brand that marks a request as having
// gone through the single derivation point belongs to the package that mints it and does not travel
// across this boundary, or no other package could construct a request at all — including in tests.
//
export type RenderedBounds = Readonly<{
  /** Infinity denotes an unknown bound for this part of a multimodal request. */
  inputTokens: number
  requestBytes: number
  /** Serialization may impose a minimum or omit a limit entirely. Null denotes unbounded. */
  outputTokens?: number | null
  minimumOutputTokens?: number
}>
export type CatalogPricing = Readonly<{
  unit: 'USD/1M tokens'
  rounding: 'nearest-microcredit'
  rates: ModelRecord['cost']
  creditsPerUsd: number
}>

type QuoteInputs = [rates: ModelRecord['cost'], tokens: TokenCounts, creditsPerUsd: number]
type CatalogBill = { credits: number; microCredits: number }

/** Round once per physical request. Tree settlement consumes the integer on the itemized bill. */
export function catalogCredits(...input: [...QuoteInputs, 'itemized']): CatalogBill
export function catalogCredits(...input: QuoteInputs): number
export function catalogCredits(...[rates, t, creditsPerUsd, format]: [...QuoteInputs, 'itemized'?]) {
  const usdMicros =
    t.input * rates.input +
    t.output * rates.output +
    t.cacheRead * rates.cacheRead +
    t.cacheWrite * rates.cacheWrite
  const rounded = Math.max(0, Math.round(usdMicros * creditsPerUsd))
  const microCredits = Number.isSafeInteger(rounded) ? rounded : NaN
  const credits = microCredits / 1e6
  return format === 'itemized' ? { credits, microCredits } : credits
}

type PhysicalTerminal = Readonly<{
  attemptId: string
  provider: string
  account: string
  finishReasons: readonly string[]
  inputTotal: number | null
  output: number | null
  /** Disjoint counters established by the raw transport for this attempt. */
  buckets?: TokenCounts
}>

// `count` is optional. An implementation without it, or one answering `{ source: 'unsupported' }` for
// the route in hand, means the caller falls back to its own estimate rather than failing the turn.
//
// `describeRoute` is optional too. It names the adapter and endpoint that would serve a route and
// model: the adapter identity and wire API, the endpoint host only (never a path or credentials), and
// a digest of the full routing configuration. The host is what an audit row records; the digest lets a
// caller detect, between two calls, that the same route name now resolves to a different target
// without the base URL itself ever leaving the provider. An implementation without it, or one that
// does not know the route, returns undefined.
//
// `audio` is optional as well: the payload facts of the payload-only audio adapter, for a caller that
// must check and size a voice payload before it sends one without depending on the AI package. An
// implementation without it serves no voice calls.
export interface Provider {
  /** Deployment pricing bound to the physical attempt. Implementing this capability makes its
   * quote authoritative for reservations. An unavailable quote refuses the reservation.
   * Ordinary v1 providers without the capability use their model record and the ledger projection.
   * A structured summary is quoted from it when it returns a price; when it returns none, the
   * summary is admitted on the ledger projection like primary inference, unless a hard cap needs
   * the exact price. */
  catalogPricing?(route: string, model: string): CatalogPricing | undefined
  /** Synchronous, offline upper bounds including contract, transport serialization and model framing. */
  localBounds?(req: RequestBody): RenderedBounds | undefined
  /** This provider rejects gated calls before dispatch on transports without physical authorization. */
  readonly physicalSendGate?: true
  /** retry=false disables adapter retries for this call without changing shared defaults. */
  infer(
    req: RequestBody,
    opts: {
      signal: AbortSignal
      toolNames: string[]
      retry?: false
      inputTokens?: number
      /** Synchronous Core limit at the raw adapter boundary, before decoding or trace retention. */
      checkPrivateDelta?: (stream: 'text_delta' | 'thinking_delta', delta: string) => void
      onPhysicalDispatch?: () => void
      /** An optional synchronous check runs on the same stack as dispatch, after all asynchronous admission. */
      beforePhysicalSend?: (
        attempt: Readonly<{
          attemptId: string
          route: string
          model: string
          sentHash: string
          outputTokens?: number | null
          pricing?: CatalogPricing
        }>,
        /** Resolves after the physical dispatcher drains, including after cancellation. */
        transport?: Readonly<{ drained?: Promise<void>; signal?: AbortSignal }>,
      ) => Promise<void | (() => void)>
      /** Process-local evidence from the physical response. Kept outside the v1 event schema. */
      observeTerminal?: {
        (evidence: PhysicalTerminal): void
        /** Accounting only. A stopped transport can still deliver evidence for its dispatched attempt. */
        observeLateUsage?(evidence: PhysicalTerminal): void
      }
      reportRetry?: (retry: ModelRetryAttempt) => void
    },
  ): AsyncIterable<InferenceEvent>
  /** Pin the deployment conversion and model tariff for this finalized transport request. */
  bindPricing?: ((req: RequestBody, model: ModelRecord) => number | undefined) | undefined
  models(): ModelRecord[]
  count?(req: RequestBody, opts: { signal: AbortSignal }): Promise<CountResult>
  describeRoute?(
    route: string,
    model: string,
  ):
    | Readonly<{
        adapter: Readonly<{ id: string; version: string | null }>
        api: string
        endpointHost: string | null
        routeDigest: string
      }>
    | undefined
  audio?: ProviderAudioFacts | undefined
}

/** The format of a base64 PCM WAV, read from its header; `dataBytes` is the sound after the header. */
export type ProviderWavFacts = Readonly<{
  sampleRate: number
  channels: number
  bits: number
  byteRate: number
  dataBytes: number
}>

export type ProviderAudioFacts = Readonly<{
  /** Undefined when the text is not base64 or does not start with a RIFF/WAVE/PCM header. */
  wav(base64: string): ProviderWavFacts | undefined
  /** The units a payload is accounted in (audio seconds rounded up, or UTF-8 bytes of speech text). */
  units(payload: unknown): number | undefined
}>
