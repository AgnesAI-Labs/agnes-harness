import { randomUUID } from 'node:crypto'
import type { ModelAdapterAttemptObservation } from '@agnes/extension-api'
import type { ModelRecord, RequestBody, ResponseMeta, RouteDecl } from '@agnes/protocol'
import { createDeploymentFetch, ensureDeploymentProxy } from '@agnes/system-node/deployment-network'
import type { AssistantMessageEvent, Context, ModelAuth, ProviderStreamOptions } from '@earendil-works/pi-ai'
import { type AdapterStreamOptions, WireAdapter, type WireEvent } from '../../adapter.js'
import { isChatModelId } from '../../chat-model.js'
import { estimatedUsage } from '../../output-budget.js'
import {
  DEFAULT_MAX_DELAY_MS,
  fileRetryLedger,
  memoryRetryLedger,
  nextRetryDelay,
  permanentClientError,
  type RetryAttemptLedger,
  type RetryCooldownCode,
  retryAttemptFresh,
} from '../../retry.js'
import {
  contentProgress,
  deadlineError,
  retryCommitFailed,
  streamException,
  withTransportFailure,
} from './attempt-events.js'
import { attemptTransport } from './attempt-fetch.js'
import { accumulateUsage, emptyAdmissionError } from './attempt-usage.js'
import { keepCacheBreakpointOnHistory, physicalPrefixCapture } from './cache-breakpoint.js'
import { framePayload, registerFrameRoute } from './computer-frames.js'
import { invalidBadRequest, statedRetryAfterMs } from './errors.js'
import { providerPayloadImageError, serializedPayloadBytes } from './input-limits.js'
import { piLocalBounds } from './local-bounds.js'
import { piLocalCount, renderedContext } from './local-count.js'
import { failedBeforeConnect } from './network.js'
import { guardedApis, sendRefused } from './physical-send.js'
import { preflight } from './preflight.js'
import { privateOutputError, producerEvents } from './private-output.js'
import { probeRoute } from './probe.js'
import { buffersToolCalls } from './providers/agnes-ai.js'
import { piOutputOptions, toPiModel, wireCompat } from './request-output.js'
import { requireAbsoluteHttpUrl } from './route-url.js'
import {
  ABORTED,
  abortableSleep,
  abortPromise,
  observeAttempt,
  observeRetry,
  StreamAttempt,
  StreamWatchdog,
} from './stream-watchdog.js'
import { measuredWireTokens, PiTerminalEvidence, translateEvent, withResponse } from './translate.js'
import { compatiblePayload, geminiToolSignatures, type PiStream, streamOverApi } from './wire.js'

/**
 * DEPLOYMENT NOTES — read these before deploying a route table, and carry them into the delivery
 * notes for any deployment that upgrades onto this adapter.
 *
 * 1. ON BEDROCK, THE ENVIRONMENT STILL DECIDES THE DESTINATION. THIS IS OPEN, NOT CLOSED, AND IT IS
 *    THE ORDINARY PRODUCTION CONFIGURATION RATHER THAN AN EXOTIC ONE.
 *
 *    `bedrock-converse-stream` pins the request to the declared base URL only for a host that is not
 *    a standard Bedrock one. For `bedrock-runtime[-fips].<region>.amazonaws.com[.cn]` — the only
 *    host a deployment that is not fronting Bedrock with its own gateway has — the library pins the
 *    endpoint only when no region and no profile are configured, and AWS_REGION is set by default on
 *    EC2, ECS, Lambda and EKS. So in the majority deployment the declared endpoint is advisory and
 *    the bound credential goes wherever the environment points it. It cannot be closed from inside
 *    this package: passing a region is itself one of the two things that turns the pinning off, no
 *    option on the library's surface sets the endpoint unconditionally, and writing a process-wide
 *    AWS variable from here would restore the environment dependency this adapter exists to remove.
 *
 *    So it is owed by whatever assembles the process this adapter runs in. Two roles, both needed —
 *    clearing only the second leaves the first free to re-point the region:
 *
 *      (a) stop the library from unpinning, by ensuring none of these is set (or setting them to the
 *          declared route's own region): AWS_REGION, AWS_DEFAULT_REGION, AWS_PROFILE.
 *      (b) once unpinned, the AWS SDK resolves the destination itself, from:
 *          AWS_ENDPOINT_URL_BEDROCK_RUNTIME (service-specific, consulted first),
 *          AWS_ENDPOINT_URL (global fallback),
 *          AWS_CONFIG_FILE and AWS_SHARED_CREDENTIALS_FILE (the same setting reached through the
 *          profile, as `endpoint_url` or `services.bedrock_runtime.endpoint_url` — so an env-only
 *          sweep is incomplete, since ~/.aws/config reaches it on the default path),
 *          AWS_USE_FIPS_ENDPOINT and AWS_USE_DUALSTACK_ENDPOINT (which host family is resolved),
 *          and AWS_REGION / AWS_DEFAULT_REGION again in their second role, because the host is
 *          rebuilt out of `config.region` — a route declaring `us-east-1` can be answered by
 *          `eu-west-1` with no endpoint variable set at all.
 *
 *    The single strongest lever is to SET AWS_IGNORE_CONFIGURED_ENDPOINT_URLS=true, which is the
 *    SDK's own opt-out; the region and profile clearing is second.
 *
 * 2. TWO BEHAVIOUR CHANGES A DEPLOYMENT CAN NOTICE.
 *
 *    AZURE_OPENAI_DEPLOYMENT_NAME_MAP is no longer honoured. It chose which model answered and what
 *    was billed, from the environment; the deployment name is now pinned to the model the request
 *    named. A deployment that renamed a model through that map states the name in its catalogue
 *    record instead, where the rest of the route table can see it.
 *
 *    A Vertex base URL holding `{location}` is refused at assembly rather than resolved. The library
 *    discards such a base URL and rebuilds the destination out of GOOGLE_CLOUD_LOCATION, which is a
 *    Google public endpoint the route never named, so the refusal is the point. A route table copied
 *    from a vendor catalogue with the path left templated hits this; the error names the route and
 *    the reason, and the fix is to write the location into the URL.
 *
 * 3. AZURE_OPENAI_API_VERSION is still read from the environment. It is not a destination — the host
 *    stays the declared one — but it shapes the request as `?api-version=`, so which version a
 *    deployment talks is chosen by its environment and not by its route table. Registered, not
 *    fixed.
 */
/** A route this package was told about, endpoint and catalogue together, rather than discovered. */
export type ManualRoute = RouteDecl & {
  models: ModelRecord[]
  /**
   * Says that this route is served without any credential. It has to be stated, because the default
   * is to refuse: a route that is silently keyless is indistinguishable from one whose credential
   * was meant to be bound and was not, and the two must not fail the same way.
   *
   * It is refused outright on the apis in `AMBIENT_CREDENTIAL_APIS`, where it would not describe the
   * request it produces.
   */
  keyless?: boolean
}

export { toPiModel } from './request-output.js'
export { requireAbsoluteHttpUrl } from './route-url.js'
export type { PiStream } from './wire.js'

const DEFAULT_MAX_RETRIES = 5
/**
 * Silence allowed inside an answer. Some endpoints, the Agnes gateway among them, send a tool call
 * only when it is complete, and writing one large file can take more than five minutes.
 */
const DEFAULT_STREAM_IDLE_MS = 600_000
/** Wait after the finish frame for trailing usage. Nothing else is held back by then. */
const MAX_FINISH_GRACE_MS = 60_000

/**
 * Speaks to anything the wire library speaks to, over routes this package was told about rather
 * than ones it discovered. Two rules shape what it does beyond translating events:
 *
 * A credential never comes from the environment. Every route needs one bound before it may stream,
 * unless it declared itself `keyless`, so a route that was meant to have a credential and did not
 * get one fails closed here instead of reaching the wire with whatever happened to be exported. On
 * the two apis whose client library has an ambient credential chain of its own, `keyless` is refused
 * as well, because there it does not describe a request without a credential.
 *
 * Retrying stops at the first event. Once a delta has been forwarded the caller has seen part of an
 * answer, and a second attempt would append a second answer to it — so a failure after that point
 * is reported, not retried.
 */
export class PiAdapter extends WireAdapter {
  readonly toolUpdate = 'schema-epoch' as const
  override readonly physicalSendGate = true
  override async count(route: string, req: RequestBody, { signal }: { signal: AbortSignal }) {
    return piLocalCount(
      this.streamImpl === streamOverApi ? this.manual.get(route) : undefined,
      req,
      signal,
      this.providerId,
    )
  }
  override localBounds(route: string, req: RequestBody) {
    return this.streamImpl === streamOverApi
      ? piLocalBounds(this.manual.get(route), req, this.providerId)
      : undefined
  }
  override readonly version = '0.0.0'
  readonly id: string
  private readonly streamLifetimeMs: number
  private readonly streamImpl: PiStream
  private readonly providerId: string | undefined
  private readonly resolveCredential:
    | ((route: string, signal: AbortSignal) => Promise<string | ModelAuth>)
    | undefined
  private readonly recoverRejectedAuth:
    | ((route: string, rejected: ModelAuth, signal: AbortSignal) => Promise<boolean>)
    | undefined
  private readonly manual: Map<string, ManualRoute>
  private readonly maxRetries: number
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>
  private readonly ledger: RetryAttemptLedger

  constructor(cfg: {
    id?: string
    /** Built-in provider identity, distinct from an account's routing name. */
    providerId?: string
    manualRoutes: ManualRoute[]
    streamLifetimeMs?: number
    /** Custom streams own their dispatch, so synchronous failures cannot be retried safely. */
    streamImpl?: PiStream
    resolveCredential?: (route: string, signal: AbortSignal) => Promise<string | ModelAuth>
    /**
     * Called once when an authenticated request is rejected before any output. Returning true says
     * the store invalidated that credential or already holds a replacement, so the adapter resolves
     * auth again and retries once.
     */
    recoverRejectedAuth?: (route: string, rejected: ModelAuth, signal: AbortSignal) => Promise<boolean>
    /** Retries after the first request. Classified transient failures default to 5. */
    maxRetries?: number
    sleep?: (ms: number, signal: AbortSignal) => Promise<void>
    ledger?: RetryAttemptLedger
    /** Durable attempt counts. The caller supplies this under its home; this package does not read the environment. */
    retryDirectory?: string
  }) {
    super()
    this.id = cfg.id ?? 'pi'
    this.providerId = cfg.providerId
    this.streamLifetimeMs = cfg.streamLifetimeMs ?? 30 * 60_000
    this.streamImpl = cfg.streamImpl ?? streamOverApi
    this.resolveCredential = cfg.resolveCredential
    this.recoverRejectedAuth = cfg.recoverRejectedAuth
    for (const r of cfg.manualRoutes) requireAbsoluteHttpUrl(r)
    this.manual = new Map(cfg.manualRoutes.map((r) => [r.route, r]))
    this.maxRetries = cfg.maxRetries ?? DEFAULT_MAX_RETRIES
    this.ledger =
      cfg.ledger ??
      (cfg.retryDirectory !== undefined ? fileRetryLedger(cfg.retryDirectory) : memoryRetryLedger())
    this.sleep = cfg.sleep ?? abortableSleep
  }

  routes(): RouteDecl[] {
    return [...this.manual.values()].map(({ models: _models, keyless: _keyless, ...decl }) => {
      if (this.streamImpl === streamOverApi) registerFrameRoute(decl, this)
      return decl
    })
  }

  models(route: string): ModelRecord[] {
    return (this.manual.get(route)?.models ?? []).filter((model) => isChatModelId(model.id))
  }

  override async probe(route: string, signal: AbortSignal) {
    return probeRoute(this, route, signal, this.manual.get(route), this.credentialFor(route))
  }

  /** Overridden by a subclass that has request headers of its own to add. */
  protected requestHeaders(_route: string, _req: RequestBody): Record<string, string> {
    return {}
  }

  protected streamOptions(
    route: string,
    req: RequestBody,
    opts: AdapterStreamOptions,
  ): ProviderStreamOptions {
    const credential = this.credentialFor(route)
    const decl = this.manual.get(route)
    return {
      signal: opts.signal,
      ...(credential !== undefined ? { apiKey: credential } : {}),
      sessionId: req.sessionKey,
      cacheRetention: 'short',
      // Nine of the ten apis send to `model.baseUrl` and read nothing else for a destination.
      // `azure-openai-responses` resolves its endpoint as `azureBaseUrl`, then AZURE_OPENAI_BASE_URL,
      // then AZURE_OPENAI_RESOURCE_NAME, and only then `model.baseUrl` — so the declared endpoint was
      // last, and either variable sent the route's own credential to a host nobody declared while the
      // declared one was never contacted. Passing the declaration as the first of those pins it. The
      // same api takes its deployment name from AZURE_OPENAI_DEPLOYMENT_NAME_MAP unless it is given
      // one, which lets the environment decide which model answers; that is pinned for the same
      // reason. A deployment that renames a model says so in its catalogue record instead.
      //
      // Both keys are inert on the other nine, which never look at them.
      ...(decl !== undefined ? { azureBaseUrl: decl.baseUrl, azureDeploymentName: req.model } : {}),
      // The library's own retry loop stays off. Whether a failure may be repeated is decided here,
      // where it is known whether the caller has already seen part of the answer.
      maxRetries: 0,
      ...(req.sampling?.temperature !== undefined ? { temperature: req.sampling.temperature } : {}),
      ...(req.sampling?.maxTokens !== undefined ? { maxTokens: req.sampling.maxTokens } : {}),
      ...(req.sampling?.thinking !== undefined && req.sampling.thinking !== 'off'
        ? { reasoningEffort: req.sampling.thinking }
        : {}),
    }
  }

  stream(route: string, req: RequestBody, opts: AdapterStreamOptions): AsyncIterable<WireEvent> {
    return accumulateUsage(this.attempts(route, req, opts))
  }
  private async *attempts(
    route: string,
    req: RequestBody,
    opts: AdapterStreamOptions,
  ): AsyncIterable<WireEvent> {
    const checked = preflight(
      route,
      req,
      this.manual.get(route),
      () => this.resolveCredential !== undefined || this.credentialFor(route) !== undefined,
    )
    if ('type' in checked) {
      yield checked
      return
    }
    const { decl, record } = checked
    let payloadError: string | undefined
    const checkPayloadBytes = (bytes: number): void => {
      if (record.inputLimits?.maxRequestBytes !== undefined && bytes > record.inputLimits.maxRequestBytes) {
        payloadError = `The model request exceeds ${record.inputLimits.maxRequestBytes} bytes. Reduce images or start a new conversation.`
        throw new Error(payloadError)
      }
    }
    ensureDeploymentProxy()
    const networkTimeouts = decl.networkTimeouts
    const requestHeaders = this.requestHeaders(route, req)
    const dropThinking = record.thinkingReplay === 'drop'
    let context: Context
    let frames: ReturnType<typeof framePayload>
    try {
      context = renderedContext(decl, record, req, this.providerId)
      frames = framePayload(req, this, context, record)
    } catch (error) {
      yield {
        type: 'error',
        reason: 'error',
        code: 'FORMAT',
        message: error instanceof Error ? error.message : 'Invalid tool parameters',
        retryable: false,
      }
      return
    }
    const transforms: Array<{ event: string; ext: string }> = []
    if (
      dropThinking &&
      req.messages.some((m) => m.role === 'assistant' && m.content.some((c) => c.type === 'thinking'))
    )
      transforms.push({ event: 'thinking_replay', ext: 'pi' })
    const compat = wireCompat(decl.api, decl.baseUrl, record)
    if (compat && Object.keys(compat).length > 0) transforms.push({ event: 'compat', ext: 'pi' })
    // These APIs accept fetch and serialize their final request before calling it. Bedrock uses
    // Smithy and cannot authorize its serialized requests here. Codex uses SSE so
    // its requests honor the same deployment proxy and account deadlines.
    if (
      ((opts.beforePhysicalSend || req.sampling?.maxTokens !== undefined) && !guardedApis.has(decl.api)) ||
      (opts.beforePhysicalSend && this.streamImpl !== streamOverApi)
    ) {
      yield sendRefused
      return
    }
    // Prefix comparisons retain the previous serialized body. Keep terminal usage independent.
    const prefix = frames ? undefined : physicalPrefixCapture(opts.observeTerminal, req, route)
    const localLimit =
      opts.beforePhysicalSend || decl.api === 'openai-codex-responses'
        ? piLocalBounds(decl, req, this.providerId, context)?.requestBytes
        : undefined
    // `wire` belongs to one attempt: an abandoned attempt's late response must not overwrite the
    // metadata of the attempt that replaced it.
    const isOpenAIStream = decl.api === 'openai-completions' || decl.api === 'openai-responses'
    const buffered = buffersToolCalls(decl.baseUrl, this.providerId)
    const firstContentMs = Math.min(opts.timeoutMs.total, networkTimeouts?.requestMs ?? 300_000)
    const firstTokenMs = buffered ? undefined : opts.timeoutMs.firstToken
    const idleMs = buffered
      ? Math.max(DEFAULT_STREAM_IDLE_MS, networkTimeouts?.requestMs ?? 0)
      : (networkTimeouts?.streamIdleMs ?? DEFAULT_STREAM_IDLE_MS)
    const network = createDeploymentFetch({
      ...networkTimeouts,
      streamIdleMs: idleMs,
      firstByteMs: Math.min(firstTokenMs ?? firstContentMs, firstContentMs),
    })
    let markDrained!: () => void
    const drained = new Promise<void>((resolve) => {
      markDrained = resolve
    })
    const watchdog = new StreamWatchdog(opts.signal, firstContentMs, this.streamLifetimeMs, firstTokenMs)
    const inner = watchdog.controller
    const deadline = watchdog.deadline
    const retryBudgetExceeded = (delay: number) =>
      delay > DEFAULT_MAX_DELAY_MS || delay >= deadline - performance.now()
    let emptyFailures = 0
    let firstSeen = false
    const readTimeout = () =>
      firstSeen || firstTokenMs === undefined ? 'total timeout' : 'first token timeout'
    // One listener for the whole run. Racing a freshly built promise per event would register a
    // listener per event, which on a long answer is a leak that grows with the answer.
    const stopped = abortPromise(inner.signal)
    const ledgerKey = `${opts.sessionKey}\0${route}\0${req.model}`
    let preservePending = true
    let cooldownFailure: string | undefined
    const captureMinimum = (attempt: number, resumeAt: number, code: RetryCooldownCode) => {
      watchdog.pauseFirst()
      preservePending = true
      try {
        this.ledger.commit(ledgerKey, opts.retry === false ? 0 : attempt + 1, resumeAt, code)
      } catch (error) {
        cooldownFailure = error instanceof Error ? error.message : 'commit failed'
      }
    }
    const {
      missingUsage,
      finishing,
      failures,
      retryPolicies,
      badRequests,
      admissionRefusals,
      physicalIds,
      refused,
      fetchBody,
    } = attemptTransport(
      opts,
      transforms,
      (bytes, extraBytes) => {
        checkPayloadBytes(bytes)
        // The local envelope includes the image markers. Only their exact Base64 delta is additional.
        if (opts.beforePhysicalSend && localLimit !== undefined && bytes > localLimit + extraBytes) {
          payloadError = 'Request exceeded its local transport bound'
          throw new Error(payloadError)
        }
      },
      network.fetch,
      isOpenAIStream ? Math.min(idleMs, MAX_FINISH_GRACE_MS) : undefined,
      captureMinimum,
      { api: decl.api, route, req, localLimit, prefix, drained, signal: inner.signal },
      frames,
    )
    try {
      const pending = this.ledger.read(ledgerKey)
      const pendingFresh = pending !== undefined && retryAttemptFresh(pending, Date.now())
      if (pending && !pendingFresh) this.forgetAttempt(ledgerKey)
      preservePending = pendingFresh && (pending?.resumeAt ?? 0) > Date.now()
      let attempt = pending !== undefined && pendingFresh ? pending.count : 0
      if (preservePending) {
        // A restored server wait consumes the first-content budget, but is not provider response time.
        watchdog.pauseFirst()
        const remaining = (pending?.resumeAt ?? 0) - Date.now()
        const budgetExceeded = retryBudgetExceeded(remaining)
        if (!budgetExceeded && !inner.signal.aborted)
          await Promise.race([this.sleep(remaining, inner.signal), stopped])
        if (inner.signal.aborted || budgetExceeded) {
          yield opts.signal.aborted
            ? { ...deadlineError(true, '', false), dispatched: false }
            : {
                type: 'error',
                reason: 'error',
                code: pending?.code ?? 'TRANSPORT',
                message: 'Provider retry cooldown is active',
                retryable: true,
                retryAfterMs: Math.max(0, (pending?.resumeAt ?? 0) - Date.now()),
                dispatched: false,
              }
          return
        }
        preservePending = false
        watchdog.armFirst()
      }
      let wireIndex = attempt
      let authRecoveryAttempted = false
      for (;;) {
        if (inner.signal.aborted) {
          yield deadlineError(opts.signal.aborted, 'network deadline', !preservePending && attempt === 0)
          return
        }
        // Per attempt, not shared: two streams in flight in one process must not draw tool-call
        // ordinals from one counter.
        const toolSignatures = dropThinking ? undefined : geminiToolSignatures(decl.api, req.model)
        let ordinal = 0
        const nextOrdinal = () => ordinal++
        let emitted = false
        let contentSeen = false
        const wire: ResponseMeta = {}
        let endpoint: string | null = null
        try {
          const url = new URL(decl.baseUrl)
          endpoint = `${url.origin}${url.pathname}`
        } catch {
          /* Non-HTTP identifier. */
        }
        const terminal =
          opts.observeTerminal || decl.api.endsWith('responses')
            ? new PiTerminalEvidence(decl.api, record.cost?.cacheWrite)
            : undefined
        const observed: ModelAdapterAttemptObservation = {
          attemptId: randomUUID(),
          index: wireIndex++,
          adapter: { id: this.id, version: this.version, api: decl.api, endpoint },
          status: 'not-sent',
        }
        const reportAttempt = () => observeAttempt(opts.reportAttempt, observed, inner.signal)
        if (opts.reportAttempt) await reportAttempt()
        let retryAfter: number | undefined
        let retryError: Extract<WireEvent, { type: 'error' }> | undefined
        let retryDiagnostic: string | undefined
        let requestAuth: ModelAuth | undefined
        if (this.resolveCredential) {
          try {
            const result = await Promise.race([this.resolveCredential(route, inner.signal), stopped])
            if (result === ABORTED || inner.signal.aborted) {
              observed.status = opts.signal.aborted ? 'cancelled' : 'failed'
              if (opts.reportAttempt) await reportAttempt()
              yield {
                type: 'error',
                reason: opts.signal.aborted ? 'aborted' : 'error',
                code: opts.signal.aborted ? 'ABORTED' : 'TIMEOUT',
                message: 'authentication interrupted',
                retryable: false,
              }
              return
            }
            requestAuth = typeof result === 'string' ? { apiKey: result } : result
            if (
              (!requestAuth.apiKey?.trim() && Object.keys(requestAuth.headers ?? {}).length === 0) ||
              (requestAuth.baseUrl !== undefined && !requestAuth.baseUrl.trim())
            )
              throw new Error('empty')
          } catch {
            observed.status = opts.signal.aborted ? 'cancelled' : 'failed'
            if (opts.reportAttempt) await reportAttempt()
            yield {
              type: 'error',
              reason: opts.signal.aborted ? 'aborted' : 'error',
              code: opts.signal.aborted ? 'ABORTED' : 'AUTH',
              message: 'authentication unavailable',
              retryable: false,
            }
            return
          }
        }
        const requestModel = toPiModel(
          requestAuth?.baseUrl ? { ...decl, baseUrl: requestAuth.baseUrl } : decl,
          record,
          Object.fromEntries(
            Object.entries({ ...requestHeaders, ...requestAuth?.headers }).filter(
              (entry): entry is [string, string] => typeof entry[1] === 'string',
            ),
          ),
        )
        if (this.providerId) requestModel.provider = this.providerId
        const output = piOutputOptions(req, requestModel, record, buffered, opts.inputTokens)
        if (typeof output === 'string') {
          yield {
            type: 'error',
            reason: 'error',
            code: 'OVERFLOW',
            dispatched: false,
            message: output,
            retryable: false,
          }
          return
        }
        const attemptWatch = new StreamAttempt(inner.signal, idleMs)
        finishing.set(wire, () => {
          watchdog.content()
          attemptWatch.finishing()
        })
        const provisional: WireEvent[] = []
        let provisionalChars = 0
        // An answer that started, with reasoning or text, and then went silent is the caller's to
        // retry. The silence alone can outlast the first-content window that bounds the retries here.
        // The SDK and the transport run idle timers of the same length, so any of them can end it.
        let stalled = false
        const noteStall = (event: { code: string }) => {
          stalled = firstSeen && event.code === 'TIMEOUT' && !inner.signal.aborted
        }
        const spentBeforeContent = () =>
          !emitted && !stalled && opts.retry !== false && this.maxRetries > 0 && attempt > 0
        const hasRetryBudget = () => opts.retry !== false && attempt < this.maxRetries
        const mayRetry = hasRetryBudget()
        const canRetryFailure = () => !emitted && !stalled && hasRetryBudget() && !inner.signal.aborted
        const observer = terminal?.streamObserver(
          opts.observeTerminal ?? {},
          attemptWatch.signal,
          () => physicalIds.get(observed),
          requestModel.provider,
          route,
        )
        const producer = producerEvents(
          decl.api,
          opts,
          inner,
          toolSignatures
            ? (chunk) => {
                toolSignatures.observe(chunk)
                observer?.(chunk)
              }
            : observer,
        )
        const localStreamError = (): Extract<WireEvent, { type: 'error' }> | undefined => {
          if (producer.exceeded()) return privateOutputError
          if (refused()) return sendRefused
          if (payloadError)
            return { type: 'error', reason: 'error', code: 'FORMAT', message: payloadError, retryable: false }
        }
        const fetch = guardedApis.has(decl.api) ? fetchBody(wire, observed, attempt, requestModel) : undefined
        let fetchEntered = false
        const streamOptions = network.run(
          (): ProviderStreamOptions => ({
            ...this.streamOptions(route, req, { ...opts, signal: attemptWatch.signal }),
            ...output,
            ...producer.options,
            ...(frames ? { cacheRetention: 'none' as const } : {}),
            onPayload: (payload) => {
              compatiblePayload(decl.api, payload, req, dropThinking)
              if (!frames) keepCacheBreakpointOnHistory(decl.api, payload, req)
              payloadError = providerPayloadImageError(payload, record.inputLimits)
              if (payloadError) throw new Error(payloadError)
              checkPayloadBytes(serializedPayloadBytes(payload))
            },
            ...(requestAuth?.apiKey === undefined ? {} : { apiKey: requestAuth.apiKey }),
            // pi-ai checks header-owned authentication in stream options before it
            // constructs a client. Model headers alone cannot authenticate Kimi OAuth.
            ...(requestAuth?.headers === undefined ? {} : { headers: requestAuth.headers }),
            ...(decl.api === 'openai-codex-responses' ? { transport: 'sse' as const } : {}),
            ...(fetch
              ? {
                  fetch: (...args) => {
                    attemptWatch.signal.throwIfAborted()
                    fetchEntered = true
                    return fetch(...args)
                  },
                }
              : {}),
            timeoutMs: networkTimeouts?.requestMs ?? 300_000,
            connectTimeoutMs: networkTimeouts?.connectMs ?? 10_000,
            streamIdleTimeoutMs: idleMs,
          }),
        )
        let delivered = false
        let iterator: AsyncIterator<AssistantMessageEvent> | undefined
        let initializationError: Extract<WireEvent, { type: 'error' }> | undefined
        try {
          const it = network.run(() =>
            this.streamImpl(requestModel, context, streamOptions)[Symbol.asyncIterator](),
          )
          iterator = it
          for (;;) {
            // Racing rather than `for await`, because a hung stream never produces the next value
            // and a loop waiting on it could not notice its own deadline passing.
            const next = await attemptWatch.next(() => network.run(() => it.next()))
            const localError = localStreamError()
            if (localError) {
              yield localError
              return
            }
            if (next.done) {
              if (!opts.signal.aborted && wire.status === 400) {
                observed.status = 'failed'
                yield { type: 'error', reason: 'error', ...invalidBadRequest, ...withResponse(wire) }
                return
              }
              break
            }
            const event =
              terminal?.normalize(next.value, attemptWatch.signal.aborted || failures.has(wire)) ?? next.value
            if (event.type === 'done' && terminal) {
              const evidence = {
                ...terminal.finish(
                  physicalIds.get(observed) ?? observed.attemptId,
                  requestModel.provider,
                  route,
                  event.message.rawStopReason,
                ),
                physical: prefix?.attempts,
              }
              opts.observeTerminal?.(evidence)
              delivered = true
            }
            if (event.type === 'error' || event.type === 'done') {
              const tokens = measuredWireTokens(
                event.type === 'error' ? event.error.usage : event.message.usage,
              )
              if (tokens) observed.providerActualTokens = tokens
            }
            if (
              event.type === 'toolcall_start' ||
              (event.type === 'thinking_end' &&
                provisional.some((w) => w.type === 'thinking_delta' && w.delta.trim()))
            ) {
              emitted = true
              yield* provisional.splice(0)
            }
            for (const translated of translateEvent(
              event,
              requestModel,
              nextOrdinal,
              wire,
              badRequests.get(wire)?.verdict,
              contentSeen,
              toolSignatures,
            )) {
              let w = withTransportFailure(translated, failures.get(wire), wire.status)
              if (
                w.type === 'usage' &&
                missingUsage.has(wire) &&
                event.type === 'done' &&
                !observed.providerActualTokens
              )
                w = estimatedUsage(w, req, event.message, opts.inputTokens)
              if (w.type === 'usage') {
                yield w
                continue
              }
              const policy = retryPolicies.get(wire)
              if (w.type === 'error' && policy) {
                if (policy.refused) w = { ...w, retryable: false }
                else if (policy.retryAt !== undefined)
                  w = { ...w, retryAfterMs: Math.max(0, Math.ceil(policy.retryAt - performance.now())) }
              }
              if (
                w.type === 'error' &&
                w.retryable &&
                w.retryAfterMs !== undefined &&
                event.type === 'error' &&
                statedRetryAfterMs(event.error.errorMessage ?? '') !== undefined &&
                policy?.retryAt === undefined
              ) {
                const retryAt = performance.now() + w.retryAfterMs
                if (!Number.isSafeInteger(Math.ceil(retryAt)) || w.retryAfterMs > 8.64e15 - Date.now()) {
                  w = { ...w, retryable: false }
                } else {
                  const resumeAt = Date.now() + w.retryAfterMs
                  retryPolicies.set(wire, { refused: false, retryAt, resumeAt })
                  captureMinimum(attempt, resumeAt, 'RATE_LIMIT')
                }
              }
              if (w.type === 'error' && cooldownFailure !== undefined)
                w = retryCommitFailed(w, cooldownFailure)
              const progress = contentProgress(w)
              if (progress !== 'none') contentSeen = true
              if (w.type === 'done') observed.status = 'completed'
              if (w.type === 'error') {
                observed.status = w.reason === 'aborted' ? 'cancelled' : 'failed'
                noteStall(w)
              }
              if (progress === 'visible') {
                firstSeen = true
                watchdog.content()
                attemptWatch.progress()
              }
              // Terminal usage does not expose an unfinished prefix, even on the last wire attempt.
              if (
                opts.retry !== false &&
                (this.maxRetries > 0 || this.recoverRejectedAuth !== undefined) &&
                !emitted &&
                (w.type === 'thinking_delta' || (w.type === 'text_delta' && progress !== 'visible'))
              ) {
                provisional.push(w)
                provisionalChars += w.delta.length
                if (provisionalChars >= 65536 || provisional.length >= 1024) {
                  emitted = true
                  yield* provisional.splice(0)
                }
                continue
              }
              if (
                w.type === 'error' &&
                w.code === 'AUTH' &&
                !policy?.refused &&
                opts.retry !== false &&
                !emitted &&
                !authRecoveryAttempted &&
                requestAuth &&
                this.recoverRejectedAuth &&
                !inner.signal.aborted
              ) {
                authRecoveryAttempted = true
                try {
                  const recovered = await Promise.race([
                    this.recoverRejectedAuth(route, requestAuth, inner.signal),
                    stopped,
                  ])
                  // Cancellation is terminal. Do not turn it into a zero-delay retry: a custom
                  // sleep/credential resolver is allowed to settle immediately and could otherwise
                  // perform one extra credential lookup after the caller has stopped the turn.
                  if (recovered === ABORTED || inner.signal.aborted) break
                  if (recovered) retryAfter = 0
                } catch {
                  // Keep the original sanitized AUTH result. Credential-store and refresh details
                  // can contain secrets and must not replace it.
                }
                if (retryAfter !== undefined) break
              }
              if (w.type === 'error' && w.retryable && canRetryFailure()) {
                retryAfter = w.retryAfterMs ?? nextRetryDelay(attempt + 1)
                retryError = w
                if (next.value.type === 'error') retryDiagnostic = next.value.error.errorMessage
                // A zero-output EOF can use the transport budget. Bound repeated discarded generation
                // separately, including output billed by the SDK without a corresponding delta.
                const billedIncomplete =
                  event.type === 'error' && event.error.usage?.output > 0 && w.code === 'TRANSPORT'
                if (billedIncomplete || provisional.length) emptyFailures++
                if (emptyFailures >= 2) {
                  yield { ...w, retryable: false }
                  return
                }
                break
              }
              // A stalled answer is shown as started, so that the caller asks for smaller steps.
              if (w.type !== 'error' || stalled) yield* provisional.splice(0)
              if (w.type === 'error' && w.retryable && (spentBeforeContent() || opts.signal.aborted))
                w = { ...w, retryable: false }
              if (
                w.type === 'error' &&
                w.reason === 'error' &&
                ((wire.status === 429 && w.code === 'RATE_LIMIT') ||
                  (wire.status === 400 && w.code === 'FORMAT')) &&
                admissionRefusals.has(wire) &&
                !contentSeen &&
                !emitted &&
                emptyAdmissionError(event)
              )
                yield {
                  type: 'usage',
                  tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  credits: 0,
                  creditSource: 'estimated',
                  ...withResponse(wire),
                }
              emitted = true
              yield w
              if (w.type === 'done' || w.type === 'error') return
            }
            if (retryAfter !== undefined) break
          }
        } catch (error) {
          const localError = localStreamError()
          if (!localError && wire.status === 400 && !opts.signal.aborted) observed.status = 'failed'
          const event =
            localError ??
            streamException(
              error,
              failures.get(wire),
              wire.status,
              contentSeen,
              attemptWatch.signal.aborted
                ? {
                    aborted: opts.signal.aborted,
                    message: attemptWatch.idleExpired ? 'stream idle timeout' : readTimeout(),
                  }
                : undefined,
            )
          const response = localError ? {} : withResponse(wire)
          if (event.retryable && (retryPolicies.get(wire)?.refused || permanentClientError(wire.status)))
            event.retryable = false
          noteStall(event)
          const knownUnsent = fetch !== undefined && this.streamImpl === streamOverApi && !fetchEntered
          const safeInitializationRetry =
            !iterator &&
            !localError &&
            knownUnsent &&
            failedBeforeConnect(error) &&
            event.retryable &&
            canRetryFailure()
          if (!iterator && !safeInitializationRetry) {
            // Finalize the attempt before the consumer can stop at its terminal event.
            if (!knownUnsent && observed.status === 'not-sent') observed.status = 'unknown'
            initializationError = { ...event, retryable: false, ...response }
          } else if (event.retryable && canRetryFailure()) {
            if (provisional.length) emptyFailures++
            if (emptyFailures >= 2) {
              yield { ...event, retryable: false, ...response }
              return
            }
            retryAfter = nextRetryDelay(attempt + 1)
            retryError = event
          } else {
            if (stalled) yield* provisional.splice(0)
            yield {
              ...event,
              ...(event.retryable && spentBeforeContent() ? { retryable: false } : {}),
              ...response,
            }
            return
          }
        } finally {
          // Abandoning an iterator without closing it leaves the previous attempt's request running
          // beside the retry. The result is not awaited: a hung generator's `return` settles only
          // when the thing it is hung on does, which is the case this exists for.
          attemptWatch.close(iterator)
          if (inner.signal.aborted) observed.status = opts.signal.aborted ? 'cancelled' : 'failed'
          else if (observed.status === 'sent') observed.status = 'failed'
          observed.response = { ...wire, ...prefix?.report(physicalIds.get(observed)) }
          if (retryError) watchdog.pauseFirst()
          if (!delivered) observer?.flush()
          if (opts.reportAttempt) await reportAttempt()
        }
        if (initializationError) {
          yield initializationError
          return
        }
        if (inner.signal.aborted) {
          // Whose cancellation it was decides what the caller is told, and the two are not the same
          // outcome: an abort is the caller's own decision and is never retried, a deadline is the
          // route's failure and may be.
          yield {
            ...deadlineError(
              opts.signal.aborted,
              readTimeout(),
              !retryPolicies.get(wire)?.refused && !preservePending && (emitted || attempt === 0),
            ),
            ...withResponse(wire),
          }
          return
        }
        if (retryAfter === undefined) {
          // A stream that ended without saying anything is a failure the caller has to see; silence
          // would otherwise read as an empty but successful answer.
          const event = {
            type: 'error',
            reason: 'error',
            code: 'TRANSPORT',
            message: 'incomplete stream',
            retryable: emitted || !mayRetry,
            ...withResponse(wire),
          } as const
          if (retryPolicies.get(wire)?.refused || permanentClientError(wire.status)) {
            yield { ...event, retryable: false }
            return
          }
          if (provisional.length) emptyFailures++
          if (emitted || !mayRetry || emptyFailures >= 2) {
            yield { ...event, retryable: emitted || (attempt === 0 && this.maxRetries === 0 && !mayRetry) }
            return
          }
          retryError = event
          retryAfter = nextRetryDelay(attempt + 1)
        }
        // A server wait that outlasts the first-content deadline would either sleep past the caller's
        // budget or, if capped, retry before the server allows it. Stop and keep the wait.
        const retryAt = retryPolicies.get(wire)?.retryAt
        if (retryError && retryAt !== undefined)
          retryAfter = Math.max(0, Math.ceil(retryAt - performance.now()))
        if (retryError && retryBudgetExceeded(retryAfter)) {
          // The caller can wait outside this request. A committed server minimum survives this return.
          yield { ...retryError, retryable: retryAt !== undefined && retryError.retryAfterMs !== undefined }
          return
        }
        // Server-classified failures must commit even when Retry-After is zero.
        // Local authentication recovery has no retryError and does not consume this ledger.
        if (retryError) {
          attempt++
          try {
            if (retryAt === undefined) this.ledger.commit(ledgerKey, attempt, Date.now() + retryAfter)
          } catch (error) {
            const diagnostic = error instanceof Error ? error.message : 'commit failed'
            yield retryCommitFailed(retryError, diagnostic)
            return
          }
          observeRetry(opts, attempt, this.maxRetries, retryAfter, retryError, wire, retryDiagnostic)
        }
        watchdog.pauseFirst()
        preservePending = !!retryError
        await Promise.race([this.sleep(retryAfter, inner.signal), stopped])
        if (!inner.signal.aborted) {
          preservePending = false
          // The event that caused a retry is suppressed, so it is not a first response from the
          // caller's perspective. Give the replacement request its own first-token deadline while
          // the first-content deadline armed when the call began keeps bounding every attempt.
          firstSeen = false
          watchdog.armFirst()
        }
      }
    } finally {
      watchdog.close()
      void network.close().then(markDrained, () => undefined)
      if (!preservePending) this.forgetAttempt(ledgerKey)
    }
  }

  /** A clear failure must not replace a result the caller already has. */
  private forgetAttempt(key: string): void {
    try {
      this.ledger.clear(key)
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'clear failed'
      process.emitWarning(`model retry ledger clear failed: ${reason}`, {
        code: 'AGH_RETRY_LEDGER_CLEAR',
      })
    }
  }
}
