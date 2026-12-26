import { randomUUID } from 'node:crypto'
import type { ModelAdapterAttemptObservation } from '@agnes/extension-api'
import type { RequestBody, ResponseMeta } from '@agnes/protocol'
import type { Api, Model } from '@earendil-works/pi-ai'
import type { AdapterStreamOptions } from '../../adapter.js'
import { sha256Hex } from '../../hash.js'
import { observeBounded } from '../../passive-observer.js'
import { type RetryCooldownCode, responseRetryPolicy } from '../../retry.js'
import { observeAdmissionResponse } from './bad-request-response.js'
import type { physicalPrefixCapture } from './cache-breakpoint.js'
import type { BadRequestBody } from './errors.js'
import { networkFailure, watchResponse } from './network.js'
import { sendRefused } from './physical-send.js'
import { decodedOutputBody, physicalOutput } from './request-output.js'
import { responseMeta } from './translate.js'

/** All observations belong to one HTTP attempt, including headers arriving after cancellation. */
export function attemptTransport(
  opts: AdapterStreamOptions,
  transforms: Array<{ event: string; ext: string }>,
  checkPayloadBytes: (size: number) => void,
  send: typeof fetch,
  finishGraceMs: number | undefined,
  onMinimum: (retryCount: number, resumeAt: number, code: RetryCooldownCode) => void,
  physical: Readonly<{
    api: string
    route: string
    req: RequestBody
    localLimit: number | undefined
    prefix: ReturnType<typeof physicalPrefixCapture>
    drained: Promise<void>
    signal: AbortSignal
  }>,
) {
  const missingUsage = new WeakSet<ResponseMeta>()
  const finishing = new WeakMap<ResponseMeta, () => void>()
  const failures = new WeakMap<ResponseMeta, NonNullable<ReturnType<typeof networkFailure>>>()
  const retryPolicies = new WeakMap<ResponseMeta, ReturnType<typeof responseRetryPolicy>>()
  // Private per-response evidence. Only the protocol's existing metadata is copied into events.
  const badRequests = new WeakMap<ResponseMeta, { verdict: BadRequestBody }>()
  const admissionRefusals = new WeakSet<ResponseMeta>()
  const physicalIds = new WeakMap<ModelAdapterAttemptObservation, string>()
  let refused = false
  const fetchBody = (
    wire: ResponseMeta,
    observed: ModelAdapterAttemptObservation,
    retryCount: number,
    model: Model<Api>,
  ): typeof globalThis.fetch => {
    let fetches = 0
    return async (input, init) => {
      const attemptId = fetches++ === 0 ? observed.attemptId : randomUUID()
      admissionRefusals.delete(wire)
      const request = new Request(input, init)
      const bytes = new Uint8Array(await request.clone().arrayBuffer())
      checkPayloadBytes(bytes.byteLength)
      const body = decodedOutputBody(bytes, request.headers.get('content-encoding'), physical.localLimit)
      const sentHash = sha256Hex(bytes)
      opts.reportSent?.({ sentHash, transforms })
      const reportRequest = opts.reportRequest
      if (reportRequest) {
        try {
          await observeBounded(request.signal, () =>
            reportRequest(JSON.parse(new TextDecoder().decode(body)), attemptId),
          )
        } catch {
          /* JSON capture is passive and never includes transport headers. */
        }
      }
      observed.adapter.endpoint = `${new URL(request.url).origin}${new URL(request.url).pathname}`
      const { uncovered, ...output } = physicalOutput(
        physical.api,
        body,
        physical.req.sampling?.maxTokens,
        !!opts.beforePhysicalSend,
      )
      if (opts.beforePhysicalSend || uncovered) {
        try {
          if (refused) throw new Error()
          const check = await opts.beforePhysicalSend?.(
            { attemptId, route: physical.route, model: physical.req.model, sentHash, ...output },
            { drained: physical.drained, signal: physical.signal },
          )
          if (uncovered) throw new Error()
          physical.signal.throwIfAborted()
          check?.()
        } catch {
          refused = true
          const observer = opts.observeTerminal
          if (observer && 'observeNotSent' in observer && typeof observer.observeNotSent === 'function')
            await observer.observeNotSent(attemptId, sentHash)
          throw new Error(sendRefused.message)
        }
      }
      physicalIds.set(observed, attemptId)
      observed.status = 'sent'
      try {
        failures.delete(wire)
        const sending = send(request, opts.beforePhysicalSend ? { redirect: 'error' } : undefined)
        try {
          opts.reportDispatch?.()
          physical.prefix?.record(attemptId, bytes, sentHash, observed.adapter.endpoint)
        } catch {
          /* Transport already owns the request. */
        }
        const response = await sending
        const policy = responseRetryPolicy(response.headers)
        retryPolicies.set(wire, policy)
        if (
          !response.ok &&
          !policy.refused &&
          policy.resumeAt !== undefined &&
          (response.status === 408 || response.status === 429 || response.status >= 500)
        )
          onMinimum(
            retryCount,
            policy.resumeAt,
            response.status === 429 ? 'RATE_LIMIT' : response.status === 408 ? 'TIMEOUT' : 'TRANSPORT',
          )
        Object.assign(wire, responseMeta(response))
        const singleSend = opts.retry === false && !!opts.beforePhysicalSend && fetches === 1
        if (response.status === 400 || (response.status === 429 && singleSend)) {
          const receipt = await observeAdmissionResponse(response, model, request.signal)
          if (receipt.badRequest) badRequests.set(wire, { verdict: receipt.badRequest })
          if (singleSend && fetches === 1 && receipt.refusedBeforeInference) admissionRefusals.add(wire)
        } else badRequests.delete(wire)
        if (finishGraceMs !== undefined && response.ok) missingUsage.add(wire)
        return watchResponse(
          response,
          (error) => {
            const failure = networkFailure(error, 'body')
            if (failure) failures.set(wire, failure)
          },
          finishGraceMs,
          finishing.get(wire),
          () => missingUsage.delete(wire),
        )
      } catch (error) {
        const failure = networkFailure(error, 'connect')
        if (failure) failures.set(wire, failure)
        throw error
      }
    }
  }
  return {
    missingUsage,
    finishing,
    failures,
    retryPolicies,
    badRequests,
    admissionRefusals,
    physicalIds,
    refused: () => refused,
    fetchBody,
  }
}
